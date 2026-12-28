# AstroPulse

Live health monitoring for a smart space suit: **pulse, blood oxygen (SpO2) and gravity load**, with accounts, a database, alerts, CSV export and a space-themed dashboard. One small Node.js server does everything. There are no npm packages to install.

```
MAX30102 (pulse, SpO2) ─┐
                        ├─ ESP32 ── Wi-Fi ── HTTPS ──> AstroPulse server ──> SQLite database
MPU6050 (gravity)      ─┘                               │  ├─ accounts and sessions
                                                         │  ├─ alert engine
ThingSpeak channel (optional bridge) ───────────────────>│  └─ CSV export
                                                         ▼
                                              Dashboard in the browser (live over SSE)
```

## What you get

- **Real accounts:** sign up, log in, log out, change password, delete account. Passwords are hashed with scrypt, sessions use random tokens in HttpOnly cookies, and login attempts are rate limited.
- **Suits:** each account can have several suits. Every suit has its own secret key for the ESP32. Keys are stored hashed and can be replaced at any time.
- **Storage:** every reading and alert is stored in SQLite and survives restarts. Old readings are removed after 90 days (configurable).
- **Alerts (decided by the server):** heart rate, SpO2, gravity load and "suit went quiet", with acknowledge buttons and a persistent history.
- **Dashboard:** separate pulse and SpO2 panels, gravity gauge, live updates, 24 h stats, space theme.
- **CSV export:** readings or alerts for the last hour, day, week, month or everything.
- **Demo suit:** a simulated mission (ground, launch, orbit, re-entry) that runs through the real pipeline, so you can try everything without hardware.
- **ThingSpeak bridge (optional):** point a suit at a ThingSpeak channel and the server imports it.

## Run it on your computer

You need **Node.js 22.13 or newer**.

```bash
cd AstroPulse
npm start
# open http://localhost:3000, sign up, and click "Try a demo suit"
npm test    # runs the 10 backend tests
```

Data is stored in `./data/astropulse.db`.

## Put it on the internet

AstroPulse needs **HTTPS** (browsers refuse secure cookies otherwise) and a **persistent disk** for the SQLite file. The database is one file, so the app runs as a single instance.

### Option A: Render (blueprint included)
1. Push this folder to a GitHub repository.
2. In Render choose **New > Blueprint** and select the repository. `render.yaml` sets up the Docker service, the 1 GB disk at `/data` and the health check.
3. A disk requires a paid instance type (the blueprint uses *starter*). On the free tier the database is erased on every restart, so do not use the free tier for real data.

### Option B: Any Docker host (Fly.io, Railway, a VPS)
```bash
docker build -t astropulse .
docker run -d --name astropulse -p 3000:3000 -v astropulse-data:/data \
  -e NODE_ENV=production astropulse
```
Put it behind HTTPS (Caddy, nginx, or your platform's built-in TLS) and keep `TRUST_PROXY=true`. `docker-compose.yml` is included for a quick local container.

### After the first deploy
1. Open your site and **sign up** with your own account.
2. Set `ALLOW_SIGNUP=false` and redeploy if you do not want strangers creating accounts.

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | 3000 | Port to listen on |
| `DATA_DIR` | ./data | Folder for the database (mount a persistent volume here) |
| `NODE_ENV` | | Set to `production` on HTTPS hosts (secure cookies, HSTS) |
| `TRUST_PROXY` | true in production | Read the client IP from `X-Forwarded-For` (needed behind Render, Fly, nginx) |
| `ALLOW_SIGNUP` | true | `false` closes sign up |
| `SESSION_DAYS` | 30 | How long a login lasts |
| `RETENTION_DAYS` | 90 | Readings and alert history older than this are deleted (demo suits keep 1 day) |
| `STALE_SECONDS` | 60 | A suit silent for this long raises a "no readings" alert |
| `MAX_DEVICES` | 10 | Suits per account |

Alert thresholds live in `src/config.js`:

| Signal | Warning | Critical |
|---|---|---|
| Heart rate | below 50 or above 120 BPM | below 40 or above 140 BPM |
| SpO2 | below 94% | below 90% |
| Gravity load | 3 g or more | 5 g or more |

## Connect the ESP32

1. In the dashboard open **Suits**, add a suit and **copy its key** (it is shown once).
2. Wire the sensors as described at the top of `esp32/AstroPulse_ESP32/AstroPulse_ESP32.ino`.
3. Plug the board into your computer with a USB data cable. On your site press **Install on ESP32** in desktop Chrome or Edge, enter your Wi-Fi details and press **Install and connect**. The page flashes the firmware, creates the suit key and sends your settings. No Arduino IDE needed. (Classic ESP32 only.)
4. Rest a finger on the MAX30102. The dashboard turns *Live*.

### Rebuilding the firmware
The Docker build compiles the sketch automatically. To rebuild by hand, install `arduino-cli`, the `esp32:esp32` core (3.3.13) and the SparkFun MAX3010x library (1.1.2), then run `sh scripts/build-firmware.sh`.

The current firmware reads the MAX30102 only; it does not yet read the MPU6050 or send gravity.

Gravity is sent in **g**: about 1.0 when still on Earth, near 0 in free fall.

### Test without hardware
```bash
curl -X POST https://YOUR-SITE/api/ingest \
  -H "X-Device-Key: ap_YOUR_KEY" -H "Content-Type: application/json" \
  -d '{"heartRate":72,"spo2":98,"gravity":1.0}'
```

### Already sending to ThingSpeak?
Open **Suits > Details** on a suit, enter the ThingSpeak channel ID (and the read key for a private channel) and the field numbers. The server checks the channel every 15 seconds and imports new entries, so history, alerts and CSV export work the same way. Leave the channel empty if the ESP32 sends directly to AstroPulse.

## API reference

Browser calls use the login cookie. Devices use the `X-Device-Key` header (or `Authorization: Bearer <key>`).

| Method and path | Auth | Purpose |
|---|---|---|
| `POST /api/auth/signup`, `/login`, `/logout` | none | Account session |
| `GET /api/auth/me` | cookie | Current user |
| `POST /api/auth/password`, `DELETE /api/auth/account` | cookie | Change password, delete account |
| `GET/POST /api/devices`, `PATCH/DELETE /api/devices/:id` | cookie | Manage suits |
| `POST /api/devices/:id/rotate-key` | cookie | Replace a suit's key |
| `GET /api/devices/:id/overview` | cookie | Latest readings, 24 h stats, alerts |
| `GET /api/devices/:id/history?hours=&limit=` | cookie | Readings |
| `GET /api/devices/:id/stream` | cookie | Live server-sent events (`reading`, `alerts`) |
| `GET /api/devices/:id/export.csv?hours=` | cookie | Readings CSV (`hours=all` for everything) |
| `GET /api/devices/:id/alerts`, `/alerts.csv` | cookie | Alert state and history |
| `POST /api/devices/:id/alerts/:key/ack` | cookie | Acknowledge `hr`, `spo2`, `g` or `stale` |
| `POST /api/ingest` | device key | Send a reading: `{"heartRate":72,"spo2":98,"gravity":1.0}` |
| `GET /healthz` | none | Health check |

Ingest limits: `heartRate` 20 to 300, `spo2` 50 to 100, `gravity` 0 to 30 g (optional), at most one reading per second per suit.

## Security notes

- Passwords: scrypt with a random salt per user. Sessions: 256-bit random tokens, stored only as hashes, HttpOnly + SameSite=Lax cookies (Secure in production).
- Device keys are stored as SHA-256 hashes. A key can only write readings for its own suit.
- Login is limited to 8 failed attempts per address and email per 15 minutes. Sign up is limited per address.
- State-changing browser requests must come from the same site (origin check) and be JSON.
- Responses carry a Content-Security-Policy, `nosniff`, no-framing and HSTS (production).
- Each user can only see their own suits. This is covered by the tests.
- The ThingSpeak read key is stored in the database in plain text because the server needs to use it.
- The charts load Chart.js from cdnjs. To serve it yourself, download `chart.umd.min.js` into `public/`, change the `<script src>` in `public/index.html`, and remove the cdnjs entry from the Content-Security-Policy in `src/server.js`.

## Backups

Everything is in `DATA_DIR/astropulse.db` (plus `-wal` and `-shm` files while running). For a safe copy use `sqlite3 astropulse.db ".backup backup.db"`, or stop the app and copy the file.

## Not included yet

- **Email:** no email verification or "forgot password", because both need an email service. Until then a forgotten password can only be reset by editing the database.
- **Two-factor login**, admin screens and multiple instances (the live-update hub and rate limiters are in memory).
- **Medical use:** this is a research and educational prototype, not a certified medical device.

## Project layout

```
src/        server, database, auth, alert engine, live updates, demo, ThingSpeak bridge
public/     the website (index.html, app.css, app.js, logo.svg)
test/       backend tests (node --test)
esp32/      firmware for the suit
```

### Low-vital popup notifications

The dashboard now shows an in-page, dismissible warning popup when a **new** low-heart-rate or low-SpO2 alert is raised through the live stream. It uses the existing server thresholds (`src/config.js`): heart rate below 50 BPM or SpO2 below 94% (with critical levels below 40 BPM or 90% respectively). The popup does not repeat for every reading; it displays again if an alert is raised anew or escalates. Existing alert history and acknowledgement remain unchanged. Enable **Sound on** in the dashboard to hear a beep. The website must be open and receiving data to show the popup. This is an educational prototype, not a clinical alarm.
