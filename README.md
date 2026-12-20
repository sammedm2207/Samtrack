# SAMTRACK – Motorcycle GPS Tracking Dashboard

Lightweight real-time GPS dashboard: Node.js + Express + SQLite on the server, vanilla HTML/CSS/JS + Leaflet in the browser.
Real-time updates use Server-Sent Events. **No fake data is ever generated** – until your hardware sends a position the dashboard shows
`DEVICE NOT CONNECTED – WAITING FOR REAL GPS DATA.`

```
GPS module → ESP32 → 4G/LTE modem (SIM) → Internet → SAMTRACK backend (Render) → Dashboard (any browser)
```
A GPS module only receives coordinates; the cellular modem is what sends them to the server. The bike needs its own power, GPS and SIM –
it does not depend on Wi-Fi, a hotspot, Bluetooth or your phone.

## Files
`server.js` (API, database, SSE, alerts) · `public/` (dashboard) · `render.yaml` · `.env.example` · `package.json`

## Run locally
```bash
npm install
cp .env.example .env          # then edit DEVICE_API_TOKEN (e.g. openssl rand -hex 32)
npm run dev                   # set DEVICE_API_TOKEN, ADMIN_USERNAME and ADMIN_PASSWORD in .env
```
Open http://localhost:3000. Health check: `curl http://localhost:3000/api/health`

Send a test point (it becomes a real record in your database – delete the `data/` folder afterwards if it was only a test):
```bash
curl -X POST http://localhost:3000/api/device/location \
  -H "Authorization: Bearer YOUR_DEVICE_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"deviceId":"SAMTRACK001","latitude":16.8524,"longitude":74.5815,"speed":42.5,"altitude":550,"accuracy":5,"satellites":9,"timestamp":"2026-12-09T10:30:00Z"}'
```

## Environment variables
| Variable | Required | Purpose |
|---|---|---|
| `DEVICE_API_TOKEN` | **Yes** | Secret the hardware sends. Without it, device submissions are refused (503). Never put it in browser code. |
| `DB_PATH` | Production | SQLite file path. On Render use `/var/data/samtrack.db` (persistent disk). Default `./data/samtrack.db`. |
| `ADMIN_USERNAME` | **Yes** | Single administrator username. Used only on initial account setup. |
| `ADMIN_PASSWORD` | **Yes** | Initial administrator password. At least 12 characters is recommended. It is hashed with scrypt and never stored in plaintext. |
| `DEVICE_ID` | Optional | Only accept this device ID (e.g. `SAMTRACK001`). |
| `CORS_ORIGIN` | Optional | Allow another website origin to read the API. Not needed when this app serves the dashboard. |
| `PORT` | Auto | Set by Render. |

## GitHub
```bash
git init
git add .
git commit -m "SAMTRACK initial version"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/samtrack.git
git push -u origin main
```
`.env` and `data/` are git-ignored.

## Deploy on Render
1. Push the repo to GitHub.
2. Render → **New → Blueprint** → select the repo. `render.yaml` creates the web service, a 1 GB persistent disk at `/var/data`, and generates `DEVICE_API_TOKEN`.
   (Persistent disks need a paid instance type; without a disk the database is wiped on every deploy.)
3. Open the service → **Environment**: copy `DEVICE_API_TOKEN` into your firmware and set `ADMIN_USERNAME` and `ADMIN_PASSWORD`.
4. Open `https://YOUR-SERVICE.onrender.com`. The dashboard requires the secure administrator login; `/api/health` is the public health check.

## Hardware API
`POST /api/device/location` with header `Authorization: Bearer <DEVICE_API_TOKEN>` (or `X-Device-Token`) and a JSON body:

| Field | Required | Notes |
|---|---|---|
| `deviceId` | yes | letters, digits, `-`, `_` (max 40) |
| `latitude`, `longitude` | yes for a position | −90..90 / −180..180; `0,0` is rejected |
| `speed` | no | **km/h**, 0–400 (TinyGPS++ `gps.speed.kmph()`) |
| `altitude` (m), `accuracy` (m), `satellites` | no | |
| `timestamp` | no | ISO 8601 UTC from the GPS; defaults to server time. Must be newer than the last stored point (otherwise 409) |
| `battery` | no | Device battery percentage, 0–100. Leave omitted when unavailable; it is never simulated |

- **No GPS fix?** Send only `{"deviceId":"SAMTRACK001"}` as a heartbeat. The server replies 202, shows "GPS signal unavailable" and raises one *GPS signal lost* alert; nothing is stored as a location.
- Send every 3–10 s while moving (limit 120 requests/min). Use HTTPS (Render provides it); your modem (e.g. SIM7600) must support TLS.
- Responses: `201` stored, `202` heartbeat, `400` invalid data (not stored), `401` bad token, `409` stale timestamp, `429` rate limited.
- Typical ESP32 stack: TinyGPSPlus (GPS) + TinyGSM/ArduinoHttpClient (modem). Build the JSON, POST it, buffer and retry on failure.

## Behaviour notes
- **Offline:** no data for `offline_timeout_sec` (default 120 s, in Settings) raises *Device disconnected*; the next data raises *Device reconnected*.
- **Overspeed:** one alert when speed crosses the limit, then none until speed drops back below it and 60 s have passed. Buffered points older than 2 minutes don't raise live alerts.
- **Trips:** a new trip starts when GPS points are more than `trip_gap_min` (default 10 min) apart. Start/end are shown as coordinates (no reverse geocoding).
- **Maps:** Esri World Imagery (satellite/hybrid) and OpenStreetMap (street). These are online tiles and need internet on the viewing device. Heavy use may require your own tile provider or licence.
- **Stats** (max/average speed, distance) cover all stored data; average speed counts only points moving at 1 km/h or more.

## Verification status
The API, validation, token auth, SQLite persistence, SSE, alerts, geofences, CSV export and dashboard were tested with hand-made HTTP requests and a headless browser. **Real GPS hardware has not yet submitted data to this system**, so tracking from an actual bike is unverified until your device does so.
