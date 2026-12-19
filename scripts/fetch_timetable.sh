#!/usr/bin/env sh
set -eu

REPOSITORY="${TIMETABLE_REPOSITORY:-}"
if [ -z "$REPOSITORY" ]; then
  echo "ERROR: TIMETABLE_REPOSITORY is required (for example owner/BrnoMHD)." >&2
  exit 1
fi

mkdir -p data
DB_TMP="data/timetable.db.download"
DB_PATH="data/timetable.db"
CHECKSUM_TMP="${DB_TMP}.sha256"
rm -f "$DB_TMP" "$CHECKSUM_TMP"

BASE_URL="https://github.com/${REPOSITORY}/releases/download/gtfs-latest"
echo "Downloading timetable database from ${BASE_URL}/timetable.db"

curl_args="-fL --retry 3 --connect-timeout 15"
if [ -n "${GH_TOKEN:-}" ]; then
  curl $curl_args -H "Authorization: Bearer ${GH_TOKEN}" "${BASE_URL}/timetable.db" -o "$DB_TMP"
  curl $curl_args -H "Authorization: Bearer ${GH_TOKEN}" "${BASE_URL}/timetable.db.sha256" -o "$CHECKSUM_TMP" || true
else
  curl $curl_args "${BASE_URL}/timetable.db" -o "$DB_TMP"
  curl $curl_args "${BASE_URL}/timetable.db.sha256" -o "$CHECKSUM_TMP" || true
fi

if [ ! -s "$DB_TMP" ]; then
  echo "ERROR: Downloaded timetable database is missing or empty." >&2
  rm -f "$DB_TMP"
  exit 1
fi

if [ -s "$CHECKSUM_TMP" ]; then
  if command -v sha256sum >/dev/null 2>&1; then
    echo "$(awk '{print $1}' "$CHECKSUM_TMP")  $DB_TMP" | sha256sum -c -
  else
    echo "WARNING: sha256sum unavailable; checksum verification skipped." >&2
  fi
fi

python3 - "$DB_TMP" <<'PY'
import sqlite3
import sys

path = sys.argv[1]
with open(path, "rb") as database:
    if database.read(16) != b"SQLite format 3\0":
        raise SystemExit("ERROR: Downloaded timetable database does not have a SQLite header.")

connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
try:
    result = connection.execute("PRAGMA integrity_check").fetchone()
    if not result or result[0] != "ok":
        raise SystemExit(f"ERROR: Downloaded timetable database failed integrity_check: {result}")
    for table in ("stops", "trips", "stop_times"):
        count = connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        if count == 0:
            raise SystemExit(f"ERROR: Downloaded timetable database has empty required table {table}.")
finally:
    connection.close()
PY

mv "$DB_TMP" "$DB_PATH"
rm -f "$CHECKSUM_TMP"
echo "Timetable database downloaded and verified."
