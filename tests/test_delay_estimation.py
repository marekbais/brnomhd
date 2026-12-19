import sqlite3
import time
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

from google.transit import gtfs_realtime_pb2

from api.index import (
    MAX_PING_AGE_SEC,
    format_service_time,
    haversine_m,
    parse_vehicle_delays,
)


PRAGUE = ZoneInfo("Europe/Prague")


class VehicleDelayTests(unittest.TestCase):
    def setUp(self):
        self.conn = sqlite3.connect(":memory:")
        self.conn.executescript(
            """
            CREATE TABLE stops (
                stop_id TEXT PRIMARY KEY,
                stop_lat REAL,
                stop_lon REAL
            );
            CREATE TABLE stop_times (
                trip_id TEXT,
                stop_id TEXT,
                stop_sequence INTEGER,
                departure_sec INTEGER
            );
            """
        )

    def tearDown(self):
        self.conn.close()

    def add_stop(self, trip_id, stop_id, sequence, departure_sec, lat, lon):
        self.conn.execute(
            "INSERT INTO stops VALUES (?, ?, ?)",
            (stop_id, lat, lon),
        )
        self.conn.execute(
            "INSERT INTO stop_times VALUES (?, ?, ?, ?)",
            (trip_id, stop_id, sequence, departure_sec),
        )

    def feed_with_vehicle(
        self, trip_id, stop_id, timestamp, status, position=None
    ):
        feed = gtfs_realtime_pb2.FeedMessage()
        vehicle = feed.entity.add().vehicle
        vehicle.trip.trip_id = trip_id
        vehicle.stop_id = stop_id
        vehicle.timestamp = timestamp
        vehicle.current_status = status
        if position:
            vehicle.position.latitude = position[0]
            vehicle.position.longitude = position[1]
        return feed

    def test_stopped_vehicle_uses_scheduled_departure(self):
        trip_id = "trip-stopped"
        stop_id = "stop"
        timestamp = int(time.time())
        vehicle_sec = datetime.fromtimestamp(timestamp, PRAGUE)
        vehicle_sec = vehicle_sec.hour * 3600 + vehicle_sec.minute * 60 + vehicle_sec.second
        scheduled_sec = max(0, vehicle_sec - 120)
        self.add_stop(trip_id, stop_id, 4, scheduled_sec, 49.2, 16.6)
        feed = self.feed_with_vehicle(
            trip_id, stop_id, timestamp, 1, position=(49.2, 16.6)
        )

        delays = parse_vehicle_delays(feed, self.conn)

        self.assertEqual(delays[trip_id], (vehicle_sec - scheduled_sec, 4))

    def test_zero_padded_feed_stop_id_matches_timetable(self):
        trip_id = "trip-padded-stop-id"
        timestamp = int(time.time())
        vehicle_time = datetime.fromtimestamp(timestamp, PRAGUE)
        vehicle_sec = (
            vehicle_time.hour * 3600
            + vehicle_time.minute * 60
            + vehicle_time.second
        )
        scheduled_sec = max(0, vehicle_sec - 120)
        self.add_stop(trip_id, "U1381Z2", 4, scheduled_sec, 49.2, 16.6)
        feed = self.feed_with_vehicle(
            trip_id, "U01381Z02", timestamp, 1, position=(49.2, 16.6)
        )

        self.assertEqual(
            parse_vehicle_delays(feed, self.conn)[trip_id],
            (vehicle_sec - scheduled_sec, 4),
        )

    def test_in_transit_vehicle_interpolates_between_adjacent_stops(self):
        trip_id = "trip-moving"
        timestamp = int(time.time())
        now = datetime.fromtimestamp(timestamp, PRAGUE)
        vehicle_sec = now.hour * 3600 + now.minute * 60 + now.second
        previous_sec = max(0, vehicle_sec - 300)
        current_sec = previous_sec + 120
        self.add_stop(trip_id, "previous", 2, previous_sec, 49.2, 16.6)
        self.add_stop(trip_id, "current", 3, current_sec, 49.201, 16.6)
        feed = self.feed_with_vehicle(
            trip_id,
            "current",
            timestamp,
            0,
            position=(49.2005, 16.6),
        )

        delays = parse_vehicle_delays(feed, self.conn)

        expected_delay = max(0, round(vehicle_sec - (previous_sec + 60)))
        self.assertEqual(delays[trip_id], (expected_delay, 3))

    def test_repeated_stop_is_ignored_as_ambiguous(self):
        trip_id = "trip-loop"
        timestamp = int(time.time())
        self.add_stop(trip_id, "previous", 1, 0, 49.2, 16.6)
        self.add_stop(trip_id, "U1381Z2", 2, 60, 49.201, 16.6)
        self.add_stop(trip_id, "next", 3, 120, 49.202, 16.6)
        self.add_stop(trip_id, "U01381Z02", 4, 180, 49.203, 16.6)
        feed = self.feed_with_vehicle(trip_id, "U01381Z02", timestamp, 1)

        self.assertEqual(parse_vehicle_delays(feed, self.conn), {})

    def test_stale_ping_is_ignored(self):
        trip_id = "trip-stale"
        stop_id = "stop"
        timestamp = int(time.time()) - MAX_PING_AGE_SEC - 1
        self.add_stop(trip_id, stop_id, 1, 0, 49.2, 16.6)
        feed = self.feed_with_vehicle(trip_id, stop_id, timestamp, 1)

        self.assertEqual(parse_vehicle_delays(feed, self.conn), {})

    def test_empty_realtime_feed_is_handled(self):
        self.assertEqual(
            parse_vehicle_delays(gtfs_realtime_pb2.FeedMessage(), self.conn),
            {},
        )

    def test_haversine_returns_distance_in_meters(self):
        self.assertAlmostEqual(haversine_m(0, 0, 0, 1), 111194.9, delta=1)

    def test_format_service_time_includes_delay_and_wraps_after_midnight(self):
        self.assertEqual(format_service_time(9 * 3600 + 20 * 60 + 120), "09:22")
        self.assertEqual(format_service_time(24 * 3600 + 4 * 60), "00:04")


if __name__ == "__main__":
    unittest.main()
