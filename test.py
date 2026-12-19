import sqlite3, httpx
from google.transit import gtfs_realtime_pb2

headers = {"User-Agent": "Mozilla/5.0 (compatible; BrnoCommuteApp/1.0)"}

async def main():
    async with httpx.AsyncClient(timeout=5.0) as client:
        r = await client.get("https://kordis-jmk.cz/gtfs/gtfsReal.dat", headers=headers, follow_redirects=True)
        print(r)
if __name__ == "__main__":
    import asyncio
    asyncio.run(main())