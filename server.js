'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const Database = require('better-sqlite3');

// ---------- Config (all from environment) ----------
const PORT = process.env.PORT || 3000;
const DEVICE_TOKEN = process.env.DEVICE_API_TOKEN || '';
const ADMIN_PIN = process.env.ADMIN_PIN || '';          // optional: protects settings/geofence changes
const DEVICE_ID = process.env.DEVICE_ID || '';          // optional: only accept this device ID
const CORS_ORIGIN = process.env.CORS_ORIGIN || '';      // optional: allow another origin to read the API
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'samtrack.db');
const OVERSPEED_COOLDOWN_MS = 60 * 1000;
const FRESH_MS = 2 * 60 * 1000;                         // only raise live alerts for fresh GPS points

if (!DEVICE_TOKEN) console.warn('WARNING: DEVICE_API_TOKEN is not set. Device submissions are disabled.');

// ---------- Database ----------
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY, device_id TEXT NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL, speed REAL, altitude REAL, accuracy REAL, satellites INTEGER,
  ts TEXT NOT NULL, received_at TEXT NOT NULL, seg_m REAL NOT NULL DEFAULT 0, trip_id INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_loc_ts ON locations(ts);
CREATE INDEX IF NOT EXISTS idx_loc_trip ON locations(trip_id, ts);
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, severity TEXT NOT NULL, description TEXT NOT NULL, ts TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_alert_ts ON alerts(ts);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS geofences (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, radius REAL NOT NULL, inside INTEGER);
`);

const DEFAULTS = { bike_name: 'MY BIKE', speed_limit: 60, offline_timeout_sec: 120, trip_gap_min: 10 };
const RULES = { // numeric ranges for settings
  speed_limit: [5, 300], offline_timeout_sec: [30, 3600], trip_gap_min: [1, 720],
};
const insSetting = db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)');
for (const [k, v] of Object.entries(DEFAULTS)) insSetting.run(k, String(v));

function getSettings() {
  const out = { ...DEFAULTS };
  for (const r of db.prepare('SELECT key,value FROM settings').all()) {
    if (r.key in DEFAULTS) out[r.key] = typeof DEFAULTS[r.key] === 'number' ? Number(r.value) : r.value;
  }
  return out;
}

// ---------- Helpers ----------
const iso = (d = new Date()) => d.toISOString();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
const isNil = (v) => v === undefined || v === null;

function haversine(lat1, lng1, lat2, lng2) { // meters
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

const toApi = (r) => r && ({
  id: r.id, deviceId: r.device_id, latitude: r.lat, longitude: r.lng, speed: r.speed, altitude: r.altitude,
  accuracy: r.accuracy, satellites: r.satellites, timestamp: r.ts, receivedAt: r.received_at, tripId: r.trip_id,
});

// ---------- Live state ----------
const lastLoc = () => db.prepare('SELECT * FROM locations ORDER BY id DESC LIMIT 1').get();
const state = { lastComm: null, gpsLost: false, offlineFlagged: false, overspeed: false, lastOver: 0, lastKey: null, deviceId: null };
{
  const l = lastLoc();
  if (l) {
    state.lastComm = l.received_at; state.deviceId = l.device_id;
    state.offlineFlagged = Date.now() - Date.parse(l.received_at) > getSettings().offline_timeout_sec * 1000;
  }
}

function status() {
  if (!state.lastComm) return { state: 'waiting', deviceId: state.deviceId, lastComm: null, ageSec: null };
  const ageSec = Math.round((Date.now() - Date.parse(state.lastComm)) / 1000);
  const st = ageSec > getSettings().offline_timeout_sec ? 'disconnected' : state.gpsLost ? 'no_gps' : 'connected';
  return { state: st, deviceId: state.deviceId, lastComm: state.lastComm, ageSec };
}

function stats() {
  const r = db.prepare(`SELECT COUNT(*) points, MAX(speed) maxSpeed, AVG(CASE WHEN speed >= 1 THEN speed END) avgSpeed,
    COALESCE(SUM(seg_m),0) distanceM FROM locations`).get();
  r.overspeedCount = db.prepare("SELECT COUNT(*) c FROM alerts WHERE type='overspeed'").get().c;
  return r;
}

// ---------- SSE ----------
const clients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) c.write(msg);
}
setInterval(() => { for (const c of clients) c.write(': ping\n\n'); }, 25000).unref();

// ---------- Alerts ----------
const insAlert = db.prepare('INSERT INTO alerts(type,severity,description,ts) VALUES(?,?,?,?)');
function addAlert(type, severity, description, ts = iso()) {
  const id = insAlert.run(type, severity, description, ts).lastInsertRowid;
  broadcast('alert', { id: Number(id), type, severity, description, ts });
}

function touch(now) { // device communicated
  state.lastComm = iso(now);
  if (state.offlineFlagged) {
    state.offlineFlagged = false;
    addAlert('device_reconnected', 'info', 'Device is back online.');
  }
}

// Device offline watcher
setInterval(() => {
  const st = status();
  if (st.state === 'disconnected' && !state.offlineFlagged) {
    state.offlineFlagged = true;
    addAlert('device_disconnected', 'critical', `No data from device for more than ${getSettings().offline_timeout_sec} seconds.`);
  }
  if (st.state !== state.lastKey) { state.lastKey = st.state; broadcast('status', { status: st }); }
}, 10000).unref();

// ---------- App ----------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' https://unpkg.com; style-src 'self' 'unsafe-inline' https://unpkg.com; " +
      "img-src 'self' data: https://tile.openstreetmap.org https://server.arcgisonline.com; connect-src 'self'; frame-ancestors 'self'",
  });
  if (CORS_ORIGIN && req.path.startsWith('/api')) {
    res.set({ 'Access-Control-Allow-Origin': CORS_ORIGIN, 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Device-Token, X-Admin-Pin',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE', Vary: 'Origin' });
    if (req.method === 'OPTIONS') return res.sendStatus(204);
  }
  next();
});
app.use(express.json({ limit: '10kb' }));
app.use('/api', rateLimit({ windowMs: 60000, limit: 300, standardHeaders: true, legacyHeaders: false, skip: (r) => r.path === '/events' }));
const deviceLimiter = rateLimit({ windowMs: 60000, limit: 120, standardHeaders: true, legacyHeaders: false });
app.use(express.static(path.join(__dirname, 'public')));

const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

function deviceAuth(req, res, next) {
  if (!DEVICE_TOKEN) return bad(res, 'Device submissions are disabled: server has no DEVICE_API_TOKEN.', 503);
  const h = req.get('authorization') || '';
  const given = h.startsWith('Bearer ') ? h.slice(7) : req.get('x-device-token') || '';
  if (!given || !safeEq(given, DEVICE_TOKEN)) return bad(res, 'Unauthorized', 401);
  next();
}
function adminAuth(req, res, next) {
  if (!ADMIN_PIN || safeEq(req.get('x-admin-pin') || '', ADMIN_PIN)) return next();
  bad(res, 'Admin PIN required', 401);
}

// ---------- Device ingest ----------
const insLoc = db.prepare(`INSERT INTO locations(device_id,lat,lng,speed,altitude,accuracy,satellites,ts,received_at,seg_m,trip_id)
  VALUES(?,?,?,?,?,?,?,?,?,?,?)`);

function optNum(v, min, max, name) { // returns [value, error]
  if (isNil(v)) return [null, null];
  const n = num(v);
  return Number.isFinite(n) && n >= min && n <= max ? [n, null] : [null, `${name} must be a number between ${min} and ${max}`];
}

app.post('/api/device/location', deviceLimiter, deviceAuth, (req, res) => {
  const b = req.body || {};
  if (typeof b.deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(b.deviceId)) return bad(res, 'deviceId is required (letters, digits, - _ , max 40)');
  if (DEVICE_ID && b.deviceId !== DEVICE_ID) return bad(res, 'Unknown deviceId', 403);

  const now = new Date();
  // Heartbeat without GPS fix: device is alive but has no valid position.
  if (isNil(b.latitude) && isNil(b.longitude)) {
    state.deviceId = b.deviceId;
    touch(now);
    if (!state.gpsLost) {
      state.gpsLost = true;
      addAlert('gps_lost', 'warning', 'Device is online but reports no GPS fix.');
    }
    state.lastKey = status().state; broadcast('status', { status: status() });
    return res.status(202).json({ ok: true, stored: false, reason: 'no GPS fix' });
  }

  const lat = num(b.latitude), lng = num(b.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return bad(res, 'latitude/longitude out of range');
  if (lat === 0 && lng === 0) return bad(res, 'Coordinates 0,0 are treated as "no fix"');

  const [speed, e1] = optNum(b.speed, 0, 400, 'speed');
  const [altitude, e2] = optNum(b.altitude, -500, 10000, 'altitude');
  const [accuracy, e3] = optNum(b.accuracy, 0, 10000, 'accuracy');
  const [sats, e4] = optNum(b.satellites, 0, 64, 'satellites');
  if (e1 || e2 || e3 || e4) return bad(res, e1 || e2 || e3 || e4);

  let tsMs = now.getTime();
  if (!isNil(b.timestamp)) {
    tsMs = typeof b.timestamp === 'string' ? Date.parse(b.timestamp) : NaN;
    if (!Number.isFinite(tsMs)) return bad(res, 'timestamp must be an ISO 8601 string');
    if (tsMs > now.getTime() + 5 * 60 * 1000) return bad(res, 'timestamp is in the future');
  }
  const ts = iso(new Date(tsMs));
  const prev = lastLoc();
  if (prev && ts <= prev.ts) return bad(res, 'timestamp is not newer than the last stored point', 409);

  const s = getSettings();
  const newTrip = !prev || tsMs - Date.parse(prev.ts) > s.trip_gap_min * 60000;
  const tripId = !prev ? 1 : newTrip ? prev.trip_id + 1 : prev.trip_id;
  let seg = newTrip ? 0 : haversine(prev.lat, prev.lng, lat, lng);
  if (seg < 2) seg = 0; // ignore GPS jitter

  const id = insLoc.run(b.deviceId, lat, lng, speed, altitude, accuracy, isNil(sats) ? null : Math.round(sats), ts, iso(now), seg, tripId).lastInsertRowid;
  state.deviceId = b.deviceId;
  touch(now);
  if (state.gpsLost) { state.gpsLost = false; addAlert('gps_restored', 'info', 'GPS signal restored.'); }

  const fresh = now.getTime() - tsMs < FRESH_MS;
  // Overspeed: alert on crossing the limit, then wait for speed to drop and the cooldown to pass.
  if (speed !== null && speed > s.speed_limit) {
    if (!state.overspeed && fresh && now.getTime() - state.lastOver > OVERSPEED_COOLDOWN_MS) {
      state.lastOver = now.getTime();
      addAlert('overspeed', 'warning', `Speed ${speed.toFixed(1)} km/h exceeded the ${s.speed_limit} km/h limit.`, ts);
    }
    state.overspeed = true;
  } else state.overspeed = false;

  // Geofences: alert only when inside/outside state changes.
  for (const g of db.prepare('SELECT * FROM geofences').all()) {
    const inside = haversine(lat, lng, g.lat, g.lng) <= g.radius ? 1 : 0;
    if (g.inside !== inside) {
      db.prepare('UPDATE geofences SET inside=? WHERE id=?').run(inside, g.id);
      if (g.inside !== null && fresh) {
        addAlert(inside ? 'geofence_enter' : 'geofence_exit', 'info', `Motorcycle ${inside ? 'entered' : 'exited'} geofence "${g.name}".`, ts);
      }
    }
  }

  const st = status(); state.lastKey = st.state;
  broadcast('location', { location: toApi(db.prepare('SELECT * FROM locations WHERE id=?').get(id)), stats: stats(), status: st });
  res.status(201).json({ ok: true, stored: true, id: Number(id), tripId });
});

// ---------- Public read API ----------
app.get('/api/health', (req, res) => {
  db.prepare('SELECT 1').get();
  res.json({ ok: true, uptimeSec: Math.round(process.uptime()), deviceTokenConfigured: !!DEVICE_TOKEN, device: status().state });
});

app.get('/api/location', (req, res) => res.json({ location: toApi(lastLoc()) || null, status: status(), stats: stats() }));
app.get('/api/stats', (req, res) => res.json(stats()));
app.get('/api/settings', (req, res) => res.json({ ...getSettings(), adminProtected: !!ADMIN_PIN }));

function parseRange(q) {
  const out = {};
  for (const k of ['from', 'to']) {
    if (q[k]) { const t = Date.parse(q[k]); if (Number.isFinite(t)) out[k] = iso(new Date(t)); }
  }
  return out;
}

function queryPoints(q, defLimit, maxLimit) {
  const { from, to } = parseRange(q);
  const where = [], args = [];
  if (q.trip === 'latest') where.push('trip_id = (SELECT MAX(trip_id) FROM locations)');
  else if (q.trip && Number.isInteger(+q.trip)) { where.push('trip_id = ?'); args.push(+q.trip); }
  if (from) { where.push('ts >= ?'); args.push(from); }
  if (to) { where.push('ts < ?'); args.push(to); }
  const limit = Math.min(Math.max(parseInt(q.limit, 10) || defLimit, 1), maxLimit);
  const sql = `SELECT * FROM locations ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ts DESC LIMIT ${limit}`;
  return db.prepare(sql).all(...args).reverse();
}

app.get('/api/history', (req, res) => res.json(queryPoints(req.query, 5000, 20000).map(toApi)));

app.get('/api/history.csv', (req, res) => {
  const rows = queryPoints(req.query, 100000, 100000);
  const head = 'trip_id,timestamp_utc,latitude,longitude,speed_kmh,altitude_m,accuracy_m,satellites\n';
  const body = rows.map((r) => [r.trip_id, r.ts, r.lat, r.lng, r.speed ?? '', r.altitude ?? '', r.accuracy ?? '', r.satellites ?? ''].join(',')).join('\n');
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="samtrack-history.csv"' });
  res.send(head + body + (body ? '\n' : ''));
});

app.get('/api/trips', (req, res) => {
  const { from, to } = parseRange(req.query);
  const where = [], args = [];
  if (from) { where.push('ts >= ?'); args.push(from); }
  if (to) { where.push('ts < ?'); args.push(to); }
  const trips = db.prepare(`SELECT trip_id id, MIN(ts) start, MAX(ts) end, COUNT(*) points, SUM(seg_m) distanceM, MAX(speed) maxSpeed,
    AVG(CASE WHEN speed >= 1 THEN speed END) avgSpeed FROM locations ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    GROUP BY trip_id ORDER BY trip_id DESC LIMIT 200`).all(...args);
  const firstQ = db.prepare('SELECT lat, lng FROM locations WHERE trip_id=? ORDER BY ts ASC LIMIT 1');
  const lastQ = db.prepare('SELECT lat, lng FROM locations WHERE trip_id=? ORDER BY ts DESC LIMIT 1');
  for (const t of trips) {
    t.startLocation = firstQ.get(t.id); t.endLocation = lastQ.get(t.id);
  }
  res.json(trips);
});

app.get('/api/alerts', (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  const rows = req.query.type
    ? db.prepare('SELECT * FROM alerts WHERE type=? ORDER BY id DESC LIMIT ?').all(String(req.query.type), limit)
    : db.prepare('SELECT * FROM alerts ORDER BY id DESC LIMIT ?').all(limit);
  res.json(rows);
});

app.get('/api/events', (req, res) => {
  if (clients.size >= 100) return bad(res, 'Too many live connections', 503);
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write(`retry: 3000\nevent: status\ndata: ${JSON.stringify({ status: status() })}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

// ---------- Settings & geofences (optionally PIN-protected) ----------
app.put('/api/settings', adminAuth, (req, res) => {
  const b = req.body || {};
  const upd = db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const changes = {};
  for (const [k, v] of Object.entries(b)) {
    if (!(k in DEFAULTS)) continue;
    if (k === 'bike_name') {
      if (typeof v !== 'string' || !v.trim() || v.length > 30) return bad(res, 'bike_name must be 1-30 characters');
      changes[k] = v.trim();
    } else {
      const n = num(v), [min, max] = RULES[k];
      if (!Number.isFinite(n) || n < min || n > max) return bad(res, `${k} must be between ${min} and ${max}`);
      changes[k] = n;
    }
  }
  for (const [k, v] of Object.entries(changes)) upd.run(k, String(v));
  res.json({ ...getSettings(), adminProtected: !!ADMIN_PIN });
});

app.get('/api/geofences', (req, res) => res.json(db.prepare('SELECT id,name,lat latitude,lng longitude,radius,inside FROM geofences ORDER BY id').all()));

app.post('/api/geofences', adminAuth, (req, res) => {
  const b = req.body || {};
  const lat = num(b.latitude), lng = num(b.longitude), radius = num(b.radius);
  if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 40) return bad(res, 'name must be 1-40 characters');
  if (!(lat >= -90 && lat <= 90) || !(lng >= -180 && lng <= 180)) return bad(res, 'latitude/longitude out of range');
  if (!(radius >= 5 && radius <= 100000)) return bad(res, 'radius must be 5-100000 meters');
  const l = lastLoc();
  const inside = l ? (haversine(l.lat, l.lng, lat, lng) <= radius ? 1 : 0) : null; // initial state, no alert
  const id = db.prepare('INSERT INTO geofences(name,lat,lng,radius,inside) VALUES(?,?,?,?,?)').run(b.name.trim(), lat, lng, radius, inside).lastInsertRowid;
  res.status(201).json({ id: Number(id) });
});

app.delete('/api/geofences/:id', adminAuth, (req, res) => {
  db.prepare('DELETE FROM geofences WHERE id=?').run(+req.params.id);
  res.json({ ok: true });
});

// ---------- Errors ----------
app.use('/api', (req, res) => bad(res, 'Not found', 404));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const code = err.status && err.status < 500 ? err.status : 500;
  if (code === 500) console.error(err);
  bad(res, code === 500 ? 'Server error' : 'Bad request', code);
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`SAMTRACK listening on port ${PORT} (db: ${DB_PATH})`));
}
module.exports = app;
