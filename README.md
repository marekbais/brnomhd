# Brno Odjezdy

A mobile-friendly Progressive Web App for tracking Brno public transport departures. Organize stop, line, and direction combinations into tabs and see a chronological board with countdowns and live delay indicators.

## How it works

- A weekly GitHub Actions workflow downloads KORDIS JMK static GTFS data and builds `data/timetable.db`.
- A FastAPI backend combines the static timetable with fresh GTFS Realtime vehicle positions to estimate delays using GPS interpolation between scheduled stops.
- The vanilla JavaScript frontend stores tabs and tracked lines in browser `localStorage`.
- The app can be deployed to Vercel and installed on mobile devices as a PWA.

## Run locally

Requires Python 3.12 or newer.

```sh
pip install -r requirements.txt
python scripts/build_gtfs.py
uvicorn api.index:app --reload
```

Open [http://localhost:8000](http://localhost:8000). The timetable build requires an internet connection.

Alternatively, to use the published rolling release database:

```sh
TIMETABLE_REPOSITORY=owner/BrnoMHD sh scripts/fetch_timetable.sh
uvicorn api.index:app --reload
```

Set `TIMETABLE_REPOSITORY` to the GitHub `owner/repository` containing the `gtfs-latest` release. Configure the same environment variable in Vercel; Vercel's build command downloads and verifies `timetable.db` before deployment.

## Rolling timetable release

The `.github/workflows/update-timetable.yml` workflow runs weekly and can be started manually. It builds `data/timetable.db`, creates a checksum, replaces assets on the `gtfs-latest` rolling release, and POSTs to `VERCEL_DEPLOY_HOOK_URL` when configured as a GitHub Actions secret. The workflow needs repository `contents: write` permission.

## Data attribution

Static and realtime transit data are provided by KORDIS JMK / IDS JMK under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
