import logging
import math
import os
import re
import sqlite3
import time
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import httpx
from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from google.transit import gtfs_realtime_pb2
from google.protobuf.message import DecodeError


PROJECT_ROOT = Path(__file__).resolve().parents[1]
DB_PATH = PROJECT_ROOT / "data" / "timetable.db"
RT_URL = "https://kordis-jmk.cz/gtfs/gtfsReal.dat"
LOOKBACK_SEC = 1800
MAX_PING_AGE_SEC = 300
PRAGUE = ZoneInfo("Europe/Prague")

_rt_cache = {"ts": 0.0, "trip_delays": {}}
logger = logging.getLogger(__name__)

app = FastAPI()


def get_connection():
    return sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)


def get_active_services(conn, target_date):
    date_str = target_date.strftime("%Y%m%d")
    day_col = [
        "monday",
        "tuesday",
        "wednesday",
        "thursday",
        "friday",
        "saturday",
        "sunday",
    ][target_date.weekday()]
    services = {
        row[0]
        for row in conn.execute(
            f"""
            SELECT service_id FROM calendar
            WHERE start_date <= ? AND end_date >= ? AND {day_col} = 1
            """,
            (date_str, date_str),
        )
    }

    for service_id, exception_type in conn.execute(
        "SELECT service_id, exception_type FROM calendar_dates WHERE date = ?",
        (date_str,),
    ):
        if exception_type == 1:
            services.add(service_id)
        elif exception_type == 2:
            services.discard(service_id)
    return services


def haversine_m(lat1, lon1, lat2, lon2):
    radius = 6_371_000.0
    lat1_rad, lat2_rad = math.radians(lat1), math.radians(lat2)
    delta_lat = math.radians(lat2 - lat1)
    delta_lon = math.radians(lon2 - lon1)
    value = (
        math.sin(delta_lat / 2) ** 2
        + math.cos(lat1_rad)
        * math.cos(lat2_rad)
        * math.sin(delta_lon / 2) ** 2
    )
    return 2 * radius * math.asin(math.sqrt(value))


def format_service_time(service_seconds):
    minutes = service_seconds // 60
    return f"{(minutes // 60) % 24:02d}:{minutes % 60:02d}"


def normalize_stop_id(stop_id):
    return re.sub(
        r"\d+", lambda match: match.group(0).lstrip("0") or "0", stop_id
    )


def parse_vehicle_delays(feed, conn):
    vehicles = []
    now_epoch = time.time()
    for entity in feed.entity:
        if not entity.HasField("vehicle"):
            continue
        vehicle = entity.vehicle
        if not (vehicle.trip.trip_id and vehicle.stop_id and vehicle.timestamp):
            continue
        if abs(now_epoch - vehicle.timestamp) > MAX_PING_AGE_SEC:
            continue
        position = (
            (vehicle.position.latitude, vehicle.position.longitude)
            if vehicle.HasField("position")
            else None
        )
        vehicles.append(
            (
                vehicle.trip.trip_id,
                vehicle.stop_id,
                vehicle.timestamp,
                vehicle.current_status,
                position,
            )
        )

    if not vehicles:
        return {}

    trip_ids = list({vehicle[0] for vehicle in vehicles})
    trips_stops = {}
    for start in range(0, len(trip_ids), 500):
        batch = trip_ids[start : start + 500]
        placeholders = ",".join("?" for _ in batch)
        rows = conn.execute(
            f"""
            SELECT st.trip_id, st.stop_id, st.stop_sequence, st.departure_sec,
                   s.stop_lat, s.stop_lon
            FROM stop_times st
            JOIN stops s ON s.stop_id = st.stop_id
            WHERE st.trip_id IN ({placeholders})
            ORDER BY st.trip_id, st.stop_sequence
            """,
            batch,
        ).fetchall()
        for trip_id, stop_id, sequence, departure_sec, latitude, longitude in rows:
            trips_stops.setdefault(trip_id, []).append(
                {
                    "stop_id": stop_id,
                    "normalized_stop_id": normalize_stop_id(stop_id),
                    "seq": sequence,
                    "dep": departure_sec,
                    "lat": latitude,
                    "lon": longitude,
                }
            )

    trip_delays = {}
    for trip_id, stop_id, timestamp, current_status, position in vehicles:
        stops = trips_stops.get(trip_id)
        if not stops:
            continue

        normalized_stop_id = normalize_stop_id(stop_id)
        matches = [
            index
            for index, stop in enumerate(stops)
            if stop["normalized_stop_id"] == normalized_stop_id
        ]
        if len(matches) != 1:
            continue

        index = matches[0]
        current = stops[index]
        if current_status == 1:
            if (
                position
                and current["lat"]
                and haversine_m(position[0], position[1], current["lat"], current["lon"]) > 500
            ):
                continue
            anchor = current["dep"]
        else:
            if index == 0 or not position or not current["lat"]:
                continue
            previous = stops[index - 1]
            if not previous["lat"]:
                continue
            span = haversine_m(
                previous["lat"], previous["lon"], current["lat"], current["lon"]
            )
            to_previous = haversine_m(
                position[0], position[1], previous["lat"], previous["lon"]
            )
            to_current = haversine_m(
                position[0], position[1], current["lat"], current["lon"]
            )
            if span < 30 or to_previous + to_current > max(span * 2, span + 1000):
                continue
            progress = to_previous / max(to_previous + to_current, 1.0)
            anchor = previous["dep"] + progress * (current["dep"] - previous["dep"])

        observed = datetime.fromtimestamp(timestamp, tz=PRAGUE)
        vehicle_sec = observed.hour * 3600 + observed.minute * 60 + observed.second
        if anchor >= 86400 and vehicle_sec < 14400:
            vehicle_sec += 86400

        delay_sec = round(vehicle_sec - anchor)
        if abs(delay_sec) > 7200:
            continue
        trip_delays[trip_id] = (max(0, delay_sec), current["seq"])

    return trip_delays


async def get_realtime_delays(conn):
    now = time.monotonic()
    if _rt_cache["ts"] and now - _rt_cache["ts"] <= 15.0:
        return _rt_cache["trip_delays"]

    trip_delays = {}
    try:
        async with httpx.AsyncClient(timeout=5.0) as client:
            response = await client.get(RT_URL, headers={"User-Agent": "Mozilla/5.0 (compatible; BrnoCommuteApp/1.0)"}, follow_redirects=True)
            response.raise_for_status()
        feed = gtfs_realtime_pb2.FeedMessage()
        feed.ParseFromString(response.content)
        trip_delays = parse_vehicle_delays(feed, conn)
        _rt_cache.update(
            {"ts": now, "trip_delays": trip_delays}
        )
    except (httpx.HTTPError, DecodeError):
        logger.warning("Unable to refresh KORDIS GTFS Realtime feed", exc_info=True)
        if now - _rt_cache["ts"] < 300.0:
            return _rt_cache["trip_delays"]
        trip_delays = {}
        _rt_cache.update({"ts": now, "trip_delays": trip_delays})
    return trip_delays


@app.get("/api/stops")
def get_stops():
    conn = get_connection()
    try:
        rows = conn.execute(
            "SELECT stop_name FROM stops GROUP BY stop_name ORDER BY stop_name"
        ).fetchall()
        names = [row[0] for row in rows]
    finally:
        conn.close()
    return JSONResponse(
        content=names,
        headers={"Cache-Control": "public, s-maxage=86400"},
    )


@app.get("/api/departures")
async def get_departures(
    stops: str = Query(...),
    window: int = Query(30, ge=0, le=180),
):
    window_minutes = window
    stop_names = list(dict.fromkeys(name.strip() for name in stops.split(",") if name.strip()))
    if len(stop_names) > 15:
        raise HTTPException(status_code=422, detail="A maximum of 15 stops is allowed")
    if not stop_names:
        raise HTTPException(status_code=422, detail="At least one stop is required")

    now = datetime.now(PRAGUE)
    now_sec = now.hour * 3600 + now.minute * 60 + now.second
    window_sec = window_minutes * 60

    conn = get_connection()
    try:
        trip_delays = await get_realtime_delays(conn)
        logger.debug("Estimated delays for %d active vehicle trips", len(trip_delays))
        placeholders = ",".join("?" for _ in stop_names)
        stop_ids = [
            row[0]
            for row in conn.execute(
                f"SELECT stop_id FROM stops WHERE stop_name IN ({placeholders})",
                stop_names,
            )
        ]
        if not stop_ids:
            rows = []
        else:
            today_services = get_active_services(conn, now.date())
            yesterday_services = (
                get_active_services(conn, now.date() - timedelta(days=1))
                if now.hour < 4
                else set()
            )
            id_placeholders = ",".join("?" for _ in stop_ids)
            rows = []

            if today_services:
                service_placeholders = ",".join("?" for _ in today_services)
                today_rows = conn.execute(
                    f"""
                    SELECT st.trip_id, st.stop_id, s.stop_name,
                           t.route_short_name, t.trip_headsign,
                           t.wheelchair_accessible, st.departure_sec,
                           st.stop_sequence
                    FROM stop_times st
                    JOIN trips t ON t.trip_id = st.trip_id
                    JOIN stops s ON s.stop_id = st.stop_id
                    WHERE st.stop_id IN ({id_placeholders})
                      AND t.service_id IN ({service_placeholders})
                      AND st.departure_sec BETWEEN ? AND ?
                    """,
                    tuple(stop_ids)
                    + tuple(today_services)
                    + (now_sec - LOOKBACK_SEC, now_sec + window_sec),
                ).fetchall()
                rows.extend((row, row[6]) for row in today_rows)

            if yesterday_services:
                service_placeholders = ",".join("?" for _ in yesterday_services)
                yesterday_rows = conn.execute(
                    f"""
                    SELECT st.trip_id, st.stop_id, s.stop_name,
                           t.route_short_name, t.trip_headsign,
                           t.wheelchair_accessible, st.departure_sec,
                           st.stop_sequence
                    FROM stop_times st
                    JOIN trips t ON t.trip_id = st.trip_id
                    JOIN stops s ON s.stop_id = st.stop_id
                    WHERE st.stop_id IN ({id_placeholders})
                      AND t.service_id IN ({service_placeholders})
                      AND st.departure_sec BETWEEN ? AND ?
                    """,
                    tuple(stop_ids)
                    + tuple(yesterday_services)
                    + (
                        now_sec + 86400 - LOOKBACK_SEC,
                        now_sec + 86400 + window_sec,
                    ),
                ).fetchall()
                rows.extend(
                    (row, row[6] - 86400 if row[6] >= 86400 else row[6])
                    for row in yesterday_rows
                )
    finally:
        conn.close()

    departures = []
    for row, effective_departure_sec in rows:
        (
            trip_id,
            stop_id,
            stop_name,
            line,
            headsign,
            wheelchair,
            scheduled_sec,
            stop_sequence,
        ) = row
        if effective_departure_sec != scheduled_sec:
            scheduled_sec = effective_departure_sec
        realtime = trip_delays.get(trip_id)
        if realtime is not None:
            delay_sec, vehicle_sequence = realtime
            if stop_sequence < vehicle_sequence:
                continue
            has_gps = True
            delay_minutes = round(delay_sec / 60)
            effective_sec = scheduled_sec + delay_sec
        else:
            has_gps = False
            delay_minutes = None
            effective_sec = scheduled_sec
        minutes_until = math.floor((effective_sec - now_sec) / 60)
        if 0 <= minutes_until <= window_minutes:
            departures.append(
                {
                    "stopName": stop_name,
                    "line": line,
                    "headsign": headsign,
                    "minutesUntil": minutes_until,
                    "departureTime": format_service_time(effective_sec),
                    "delayMinutes": delay_minutes,
                    "hasGps": has_gps,
                    "isLowFloor": wheelchair == 1,
                }
            )

    departures.sort(key=lambda item: (item["minutesUntil"], item["line"]))
    return JSONResponse(
        content={
            "fetchedAt": now.isoformat(timespec="seconds"),
            "departures": departures,
        },
        headers={"Cache-Control": "public, s-maxage=15, max-age=10"},
    )


if os.getenv("VERCEL") is None:
    app.mount(
        "/",
        StaticFiles(directory=PROJECT_ROOT / "public", html=True),
        name="public",
    )
