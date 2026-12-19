import csv
import io
import os
import sqlite3
import urllib.request
import zipfile


GTFS_URL = "https://kordis-jmk.cz/gtfs/gtfs.zip"
OUTPUT_PATH = os.path.join("data", "timetable.db")


def read_csv(zf, name):
    with zf.open(name) as stream:
        text = io.TextIOWrapper(stream, encoding="utf-8-sig", newline="")
        yield from csv.DictReader(text)


def seconds_since_midnight(value):
    hours, minutes, seconds = (int(part) for part in value.split(":"))
    return hours * 3600 + minutes * 60 + seconds


def validate_gtfs_archive(zf):
    available = set(zf.namelist())
    required = {
        "routes.txt",
        "stops.txt",
        "trips.txt",
        "stop_times.txt",
        "calendar.txt",
        "calendar_dates.txt",
    }
    missing = sorted(required - available)
    if missing:
        raise RuntimeError(
            "Downloaded GTFS archive is incomplete or has changed format. "
            f"Missing required files: {', '.join(missing)}. "
            f"Files present: {', '.join(sorted(available))}"
        )

    schemas = {
        "routes.txt": {"route_id", "route_short_name"},
        "stops.txt": {"stop_id", "stop_name", "stop_lat", "stop_lon"},
        "trips.txt": {
            "route_id",
            "trip_id",
            "service_id",
            "trip_headsign",
        },
        "stop_times.txt": {"trip_id", "stop_id", "stop_sequence", "departure_time"},
        "calendar.txt": {
            "service_id",
            "monday",
            "tuesday",
            "wednesday",
            "thursday",
            "friday",
            "saturday",
            "sunday",
            "start_date",
            "end_date",
        },
        "calendar_dates.txt": {"service_id", "date", "exception_type"},
    }
    for name, required_columns in schemas.items():
        with zf.open(name) as stream:
            reader = csv.DictReader(
                io.TextIOWrapper(stream, encoding="utf-8-sig", newline="")
            )
            columns = set(reader.fieldnames or ())
        missing_columns = sorted(required_columns - columns)
        if missing_columns:
            raise RuntimeError(
                f"{name} has an invalid schema. Missing columns: "
                f"{', '.join(missing_columns)}"
            )


def build_database(gtfs_zip):
    with zipfile.ZipFile(gtfs_zip) as zf:
        validate_gtfs_archive(zf)

    os.makedirs(os.path.dirname(OUTPUT_PATH), exist_ok=True)
    tmp_path = OUTPUT_PATH + ".tmp"
    if os.path.exists(tmp_path):
        os.remove(tmp_path)

    conn = sqlite3.connect(tmp_path)
    try:
        conn.executescript(
            """
            CREATE TABLE stops (
                stop_id TEXT PRIMARY KEY,
                stop_name TEXT NOT NULL,
                stop_lat REAL,
                stop_lon REAL
            );
            CREATE INDEX idx_stops_name ON stops(stop_name);

            CREATE TABLE calendar (
                service_id TEXT PRIMARY KEY,
                monday INTEGER NOT NULL,
                tuesday INTEGER NOT NULL,
                wednesday INTEGER NOT NULL,
                thursday INTEGER NOT NULL,
                friday INTEGER NOT NULL,
                saturday INTEGER NOT NULL,
                sunday INTEGER NOT NULL,
                start_date TEXT NOT NULL,
                end_date TEXT NOT NULL
            );

            CREATE TABLE calendar_dates (
                service_id TEXT NOT NULL,
                date TEXT NOT NULL,
                exception_type INTEGER NOT NULL
            );
            CREATE INDEX idx_caldates_date ON calendar_dates(date);

            CREATE TABLE trips (
                trip_id TEXT PRIMARY KEY,
                route_short_name TEXT NOT NULL,
                service_id TEXT NOT NULL,
                trip_headsign TEXT NOT NULL,
                wheelchair_accessible INTEGER DEFAULT 0
            );

            CREATE TABLE stop_times (
                trip_id TEXT NOT NULL,
                stop_id TEXT NOT NULL,
                stop_sequence INTEGER NOT NULL,
                departure_sec INTEGER NOT NULL
            );
            CREATE INDEX idx_st_stop_dep ON stop_times(stop_id, departure_sec);
            """
        )

        with zipfile.ZipFile(gtfs_zip) as zf:
            routes = {
                row["route_id"]: row["route_short_name"]
                for row in read_csv(zf, "routes.txt")
            }

            conn.executemany(
                "INSERT INTO stops(stop_id, stop_name, stop_lat, stop_lon) VALUES (?, ?, ?, ?)",
                (
                    (
                        row["stop_id"],
                        row["stop_name"],
                        float(row["stop_lat"] or 0),
                        float(row["stop_lon"] or 0),
                    )
                    for row in read_csv(zf, "stops.txt")
                ),
            )

            if "calendar.txt" in zf.namelist():
                conn.executemany(
                    """
                    INSERT INTO calendar
                    (service_id, monday, tuesday, wednesday, thursday,
                     friday, saturday, sunday, start_date, end_date)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        (
                            row["service_id"],
                            int(row["monday"]),
                            int(row["tuesday"]),
                            int(row["wednesday"]),
                            int(row["thursday"]),
                            int(row["friday"]),
                            int(row["saturday"]),
                            int(row["sunday"]),
                            row["start_date"],
                            row["end_date"],
                        )
                        for row in read_csv(zf, "calendar.txt")
                    ),
                )

            if "calendar_dates.txt" in zf.namelist():
                conn.executemany(
                    "INSERT INTO calendar_dates(service_id, date, exception_type) VALUES (?, ?, ?)",
                    (
                        (row["service_id"], row["date"], int(row["exception_type"]))
                        for row in read_csv(zf, "calendar_dates.txt")
                    ),
                )

            conn.executemany(
                """
                INSERT INTO trips
                (trip_id, route_short_name, service_id, trip_headsign, wheelchair_accessible)
                VALUES (?, ?, ?, ?, ?)
                """,
                (
                    (
                        row["trip_id"],
                        routes[row["route_id"]],
                        row["service_id"],
                        row["trip_headsign"],
                        int(row.get("wheelchair_accessible") or 0),
                    )
                    for row in read_csv(zf, "trips.txt")
                ),
            )

            conn.executemany(
                "INSERT INTO stop_times(trip_id, stop_id, stop_sequence, departure_sec) VALUES (?, ?, ?, ?)",
                (
                    (
                        row["trip_id"],
                        row["stop_id"],
                        int(row["stop_sequence"]),
                        seconds_since_midnight(row["departure_time"]),
                    )
                    for row in read_csv(zf, "stop_times.txt")
                ),
            )

        conn.commit()
        conn.execute("VACUUM")
    finally:
        conn.close()

    check = sqlite3.connect(tmp_path)
    try:
        integrity = check.execute("PRAGMA integrity_check").fetchone()
        if not integrity or integrity[0] != "ok":
            raise RuntimeError(f"Built SQLite database failed integrity check: {integrity}")
        required_counts = {
            table: check.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in ("stops", "trips", "stop_times")
        }
        if any(count == 0 for count in required_counts.values()):
            raise RuntimeError(
                "Built SQLite database contains empty required tables: "
                + ", ".join(f"{name}={count}" for name, count in required_counts.items())
            )
    finally:
        check.close()

    if os.path.getsize(tmp_path) == 0:
        raise RuntimeError("Built SQLite database is empty")
    os.replace(tmp_path, OUTPUT_PATH)


def main():
    print(f"Downloading {GTFS_URL}")
    request = urllib.request.Request(GTFS_URL, headers={"User-Agent": "BrnoMHD/1.0"})
    with urllib.request.urlopen(request, timeout=60) as response:
        gtfs_zip = io.BytesIO(response.read())
    build_database(gtfs_zip)

    conn = sqlite3.connect(OUTPUT_PATH)
    try:
        counts = {
            table: conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in ("stops", "calendar", "calendar_dates", "trips", "stop_times")
        }
    finally:
        conn.close()
    print(counts)


if __name__ == "__main__":
    main()
