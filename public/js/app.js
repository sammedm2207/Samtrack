(() => {
'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fix = (v, d = 1) => (v === null || v === undefined || Number.isNaN(+v) ? '--' : (+v).toFixed(d));
const dt = (ts) => (ts ? new Date(ts).toLocaleString() : '--');
const dOnly = (ts) => new Date(ts).toLocaleDateString();
const tOnly = (ts) => new Date(ts).toLocaleTimeString();
const coord = (p) => (p ? `${p.lat.toFixed(5)}, ${p.lng.toFixed(5)}` : '--');
const dur = (a, b) => { const s = Math.max(0, Math.round((Date.parse(b) - Date.parse(a)) / 1000)); return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m ${s % 60}s`; };

// ---------- Icons ----------
const ICONS = {
  menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
  grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/>',
  nav: '<polygon points="3 11 22 2 13 21 11 13 3 11"/>',
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  gauge: '<path d="M12 14l4-4"/><path d="M3.3 17a10 10 0 1 1 17.4 0"/>',
  pin: '<path d="M21 10c0 7-9 13-9 13S3 17 3 10a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>',
  cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M1 9h3M1 15h3M20 9h3M20 15h3"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  locate: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
  expand: '<path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M16 21h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/>',
  chart: '<path d="M3 3v18h18"/><path d="M7 16l4-5 4 3 5-7"/>',
  logout: '<path d="M10 17l5-5-5-5M15 12H3M14 3h7v18h-7"/>',
};
$$('[data-icon]').forEach((el) => {
  el.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[el.dataset.icon]}</svg>`;
});

// ---------- API ----------
async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  const r = await fetch('/api' + path, { ...opts, headers });
  if (r.status === 401) { location.replace('/login.html'); throw new Error('Authentication required'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}

// ---------- State ----------
let settings = { bike_name: 'MY BIKE', speed_limit: 60, offline_timeout_sec: 120 };
let status = { state: 'waiting' };
let loc = null, stats = {}, alerts = [], fences = [];
let lastId = 0, sseUp = false, page = 'overview';
const speeds = [];

// ---------- Map ----------
const map = L.map('map', { preferCanvas: true, zoomControl: false }).setView([20.59, 78.96], 5);
L.control.zoom({ position: 'bottomright' }).addTo(map);
const esri = 'https://server.arcgisonline.com/ArcGIS/rest/services/';
const imagery = L.tileLayer(esri + 'World_Imagery/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19, attribution: 'Tiles © Esri — Esri, Maxar, Earthstar Geographics, and the GIS User Community' });
const labels = L.tileLayer(esri + 'Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 });
const roads = L.tileLayer(esri + 'Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}', { maxZoom: 19 });
const osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors' });
const MAPS = { satellite: [imagery], hybrid: [imagery, roads, labels], street: [osm] };
let tileErrors = 0;
for (const l of [imagery, labels, roads, osm]) {
  l.on('tileerror', () => { if (++tileErrors >= 6) showMapMsg('Map tiles failed to load. Check your internet connection; online maps need internet on this device.'); });
  l.on('tileload', () => { tileErrors = 0; showMapMsg(''); });
}
function showMapMsg(t) { const m = $('#mapMsg'); m.textContent = t; m.hidden = !t; }
function setMapType(t) {
  [imagery, labels, roads, osm].forEach((l) => map.removeLayer(l));
  MAPS[t].forEach((l) => l.addTo(map));
  $$('#mapType button').forEach((b) => b.classList.toggle('active', b.dataset.type === t));
  localStorage.setItem('mapType', t);
}
$('#mapType').addEventListener('click', (e) => e.target.dataset.type && setMapType(e.target.dataset.type));
setMapType(MAPS[localStorage.getItem('mapType')] ? localStorage.getItem('mapType') : 'hybrid');

const trail = L.polyline([], { color: '#38bdf8', weight: 4, opacity: .9 }).addTo(map);
const routeLayer = L.layerGroup().addTo(map);
const fenceLayer = L.layerGroup().addTo(map);
const bikeIcon = L.divIcon({ className: '', html: '<div class="bike" id="bikeEl">🏍️</div>', iconSize: [40, 40], iconAnchor: [20, 20] });
let marker = null;

function applyLocation(l) {
  if (!l || l.id <= lastId) return;
  lastId = l.id; loc = l;
  const ll = [l.latitude, l.longitude];
  trail.addLatLng(ll);
  speeds.push(l.speed); if (speeds.length > 60) speeds.shift();
  if (!marker) { marker = L.marker(ll, { icon: bikeIcon, keyboard: false }).addTo(map); map.setView(ll, 16); }
  else marker.setLatLng(ll);
  if ($('#follow').checked) map.panTo(ll);
}
$('#locateBtn').onclick = () => { if (marker) map.setView(marker.getLatLng(), Math.max(map.getZoom(), 16)); };
$('#fsBtn').onclick = () => toggleFs();
function toggleFs(force) { $('#mapPanel').classList.toggle('fs', force); setTimeout(() => map.invalidateSize(), 50); }
document.addEventListener('keydown', (e) => e.key === 'Escape' && toggleFs(false));
map.on('click', (e) => { if (page === 'geofence') { $('#gLat').value = e.latlng.lat.toFixed(6); $('#gLng').value = e.latlng.lng.toFixed(6); } });
map.on('dragstart', () => { $('#follow').checked = false; });

// ---------- Navigation ----------
function go(p) {
  page = p;
  $$('.page').forEach((s) => s.classList.toggle('active', s.id === 'page-' + p));
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.page === p));
  const slot = $('#slot-' + p);
  if (slot) { slot.appendChild($('#mapPanel')); setTimeout(() => map.invalidateSize(), 50); }
  document.body.classList.remove('menu-open');
  if (history.replaceState) history.replaceState(null, '', '#' + p);
  if (p === 'history') loadTrips();
  if (p === 'alerts' || p === 'speed') loadAlerts();
  if (p === 'geofence') loadFences();
  if (p === 'analytics') loadAnalytics();
  const titles = { overview:'Overview', live:'Live Tracking', history:'Trip History', speed:'Speed Monitoring', geofence:'Geofence Management', alerts:'Notifications', device:'Device Health', analytics:'Analytics', settings:'Settings' };
  $('#pageTitle').textContent = titles[p] || p;
  $('#notificationBtn').onclick = () => go('alerts');
  $('#logoutBtn').onclick = async () => { try { await api('/auth/logout', { method:'POST' }); } finally { location.replace('/login.html'); } };
  render();
}
$('#nav').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) go(b.dataset.page); });
$('#menuBtn').onclick = () => document.body.classList.toggle('menu-open');
$('#scrim').onclick = () => document.body.classList.remove('menu-open');

// ---------- Rendering ----------
const CARDS = [
  ['bike', 'Bike status', 'main'], ['speed', 'Current speed'], ['dist', 'Total distance'], ['battery', 'Device battery'],
  ['max', 'Maximum speed'], ['avg', 'Average speed (moving)'],
  ['signal', 'GPS signal'], ['acc', 'GPS accuracy'], ['sats', 'Satellites'], ['lat', 'Latitude'], ['lng', 'Longitude'],
  ['upd', 'Last GPS update'], ['conn', 'Device connectivity'],
];
$('#cards').innerHTML = CARDS.map(([id, label, cls]) => `<div class="card ${cls || ''}" id="c-${id}"><small>${label}</small><div class="v" id="v-${id}">--</div><div class="sub" id="s-${id}"></div></div>`).join('');
const setCard = (id, v, unit, sub) => { $('#v-' + id).innerHTML = unit && v !== '--' ? `${esc(v)}<em>${unit}</em>` : esc(v); if (sub !== undefined) $('#s-' + id).textContent = sub; };

const STATE_TEXT = {
  waiting: ['WAITING', 'DEVICE NOT CONNECTED – WAITING FOR REAL GPS DATA.'],
  connected: ['GPS ONLINE', ''],
  no_gps: ['NO GPS FIX', 'GPS SIGNAL UNAVAILABLE – device is online but has no position fix. Showing last known location.'],
  disconnected: ['OFFLINE', 'DEVICE DISCONNECTED – no recent data. Showing last known location.'],
};
const isLive = () => status.state === 'connected';
const overspeed = () => isLive() && loc && loc.speed !== null && loc.speed > settings.speed_limit;

function render() {
  const st = status.state || 'waiting';
  $('#bikeName').textContent = settings.bike_name;
  $('#gpsPill').className = 'pill ' + st;
  $('#gpsPillText').textContent = STATE_TEXT[st][0];
  const banner = $('#banner');
  const msg = !sseUp ? 'Live connection lost – reconnecting…' : STATE_TEXT[st][1];
  banner.hidden = !msg; banner.textContent = msg; banner.className = 'banner ' + (!sseUp ? 'link' : st);
  $('#lastUpdated').textContent = loc ? tOnly(loc.timestamp) : '--';
  const el = $('#bikeEl'); if (el) el.classList.toggle('stale', !isLive());

  const over = overspeed();
  const sp = isLive() && loc ? loc.speed : null;
  setCard('speed', fix(sp, 0), 'km/h', `Limit ${settings.speed_limit} km/h${over ? ' – OVERSPEED' : ''}`);
  $('#c-speed').classList.toggle('over', over);
  let bar = $('#c-speed .bar'); if (!bar) { $('#c-speed').insertAdjacentHTML('beforeend', '<div class="bar"><i></i></div>'); bar = $('#c-speed .bar'); }
  bar.firstChild.style.width = Math.min(100, ((sp || 0) / settings.speed_limit) * 100) + '%';
  setCard('max', fix(stats.maxSpeed), 'km/h');
  setCard('avg', fix(stats.avgSpeed), 'km/h');
  setCard('dist', stats.points ? fix(stats.distanceM / 1000, 2) : '--', 'km');
  setCard('signal', { connected: 'Fix OK', no_gps: 'No fix', disconnected: 'Unknown', waiting: '--' }[st]);
  setCard('acc', fix(loc?.accuracy), 'm');
  setCard('sats', loc?.satellites ?? '--');
  setCard('lat', loc ? loc.latitude.toFixed(6) : '--', '', loc ? 'Last valid' : '');
  setCard('lng', loc ? loc.longitude.toFixed(6) : '--', '', loc ? 'Last valid' : '');
  setCard('upd', loc ? tOnly(loc.timestamp) : '--', '', loc ? dOnly(loc.timestamp) : '');
  setCard('conn', { connected: 'Online', no_gps: 'Online', disconnected: 'Offline', waiting: 'Waiting' }[st], '', status.ageSec != null ? `Last data ${ago(status.ageSec)}` : '');
  $('#coords').textContent = loc ? `Lat ${loc.latitude.toFixed(6)} · Lng ${loc.longitude.toFixed(6)}` : 'Lat -- · Lng --';
  setCard('bike', { waiting:'Waiting', connected:'Connected', no_gps:'GPS unavailable', disconnected:'Disconnected' }[st], '', loc ? 'Last valid position available' : 'Waiting for real GPS data');
  setCard('battery', loc?.battery != null ? fix(loc.battery, 0) : '--', loc?.battery != null ? '%' : '', loc?.battery != null ? 'Reported by device' : 'Not supplied by hardware');

  if (page === 'speed') renderSpeed(over, sp);
  if (page === 'device') renderDevice();
}
const ago = (s) => (s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`);

function renderSpeed(over, sp) {
  $('#spBig').textContent = fix(sp, 0);
  $('#spLimit').textContent = settings.speed_limit;
  $('#spMax').textContent = fix(stats.maxSpeed);
  $('#spCount').textContent = stats.overspeedCount ?? 0;
  const chip = $('#spState');
  chip.className = 'chip ' + (over ? 'over' : isLive() ? 'ok' : '');
  chip.textContent = over ? 'OVERSPEED' : isLive() ? 'Within limit' : 'No live data';
  const pts = speeds.filter((v) => v !== null), max = Math.max(settings.speed_limit * 1.2, ...pts, 1);
  const y = (v) => 90 - (v / max) * 84 - 3;
  const line = pts.map((v, i) => `${(i / Math.max(pts.length - 1, 1)) * 600},${y(v)}`).join(' ');
  $('#spark').innerHTML = `<svg viewBox="0 0 600 90" preserveAspectRatio="none"><line x1="0" x2="600" y1="${y(settings.speed_limit)}" y2="${y(settings.speed_limit)}" stroke="#ef4444" stroke-dasharray="6 5" vector-effect="non-scaling-stroke"/>` +
    (pts.length > 1 ? `<polyline points="${line}" fill="none" stroke="#38bdf8" stroke-width="2.5" vector-effect="non-scaling-stroke"/>` : '') + '</svg>';
  const rows = alerts.filter((a) => a.type === 'overspeed');
  $('#overRows').innerHTML = rows.length ? rows.map((a) => `<tr><td>${dOnly(a.ts)}</td><td>${tOnly(a.ts)}</td><td class="wrap">${esc(a.description)}</td></tr>`).join('') : '<tr><td colspan="3" class="empty">No overspeed events recorded.</td></tr>';
}

function renderDevice() {
  const rows = [
    ['Device ID', status.deviceId || '--'],
    ['Device status', { waiting: 'Waiting for first GPS data', connected: 'Connected', no_gps: 'Connected – GPS signal unavailable', disconnected: 'Disconnected' }[status.state]],
    ['Last communication', status.lastComm ? `${dt(status.lastComm)} (${ago(status.ageSec)})` : '--'],
    ['GPS status', { connected: 'Fix OK', no_gps: 'No fix', disconnected: 'Unknown (device offline)', waiting: '--' }[status.state]],
    ['Last valid latitude', loc ? loc.latitude.toFixed(6) : '--'],
    ['Last valid longitude', loc ? loc.longitude.toFixed(6) : '--'],
    ['GPS accuracy', loc?.accuracy != null ? loc.accuracy + ' m' : '--'],
    ['Satellites', loc?.satellites ?? '--'],
    ['Battery', loc?.battery != null ? loc.battery + ' %' : 'Unavailable'],
    ['Offline timeout', settings.offline_timeout_sec + ' s'],
  ];
  $('#deviceKv').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
}

const ALERT_NAMES = { overspeed: 'Overspeed detected', gps_lost: 'GPS signal lost', gps_restored: 'GPS signal restored', device_disconnected: 'Device disconnected',
  device_reconnected: 'Device reconnected', geofence_enter: 'Entered geofence', geofence_exit: 'Exited geofence' };
function renderAlerts() {
  $('#alertRows').innerHTML = alerts.length ? alerts.map((a) => `<tr><td>${a.read_at ? '<span class="sev info">READ</span>' : '<span class="sev warning">UNREAD</span>'}</td><td>${ALERT_NAMES[a.type] || esc(a.type)}</td><td>${dOnly(a.ts)}</td><td>${tOnly(a.ts)}</td><td class="wrap">${esc(a.description)}</td></tr>`).join('') : '<tr><td colspan="5" class="empty">No notifications yet.</td></tr>';
  const unread = alerts.filter((a) => !a.read_at).length;
  $('#notificationDot').hidden = unread === 0;
  $('#alertBadge').hidden = unread === 0;
  $('#alertBadge').textContent = String(unread);
  if (page === 'speed') render();
}

// ---------- Data loaders ----------
async function loadAlerts() { alerts = await api('/alerts?limit=200'); renderAlerts(); }
$('#markRead')?.addEventListener('click', async () => { await api('/alerts/read', { method:'POST' }); await loadAlerts(); });
async function loadTrail() {
  const pts = await api('/history?trip=latest&limit=5000');
  trail.setLatLngs(pts.map((p) => [p.latitude, p.longitude]));
  speeds.length = 0; pts.slice(-60).forEach((p) => speeds.push(p.speed));
}
async function loadAll() {
  const [s, l] = await Promise.all([api('/settings'), api('/location')]);
  settings = s; status = l.status; stats = l.stats;
  await loadTrail();
  lastId = 0; if (l.location) applyLocation(l.location);
  await loadAlerts(); await loadFences();
  render();
}

// ---------- Live events (SSE) ----------
let backoff = 1000, first = true;
function connect() {
  const es = new EventSource('/api/events');
  es.onopen = () => { sseUp = true; backoff = 1000; if (!first) loadAll().catch(() => {}); first = false; render(); };
  es.addEventListener('location', (e) => { const d = JSON.parse(e.data); stats = d.stats; status = d.status; applyLocation(d.location); render(); });
  es.addEventListener('status', (e) => { status = JSON.parse(e.data).status; render(); });
  es.addEventListener('alert', (e) => {
    const a = JSON.parse(e.data); alerts.unshift(a); alerts = alerts.slice(0, 200);
    if (a.type === 'overspeed') stats.overspeedCount = (stats.overspeedCount || 0) + 1;
    if (page !== 'alerts') { const b = $('#alertBadge'); b.hidden = false; b.textContent = +b.textContent + 1; }
    renderAlerts(); render();
  });
  es.onerror = () => { sseUp = false; es.close(); render(); setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 30000); };
}
$('#nav [data-page=alerts]').addEventListener('click', () => { $('#alertBadge').hidden = true; $('#alertBadge').textContent = '0'; });

// ---------- Trip history ----------
const dayRange = () => {
  const f = $('#hFrom').value, t = $('#hTo').value, q = new URLSearchParams();
  if (f) q.set('from', new Date(f + 'T00:00:00').toISOString());
  if (t) { const d = new Date(t + 'T00:00:00'); d.setDate(d.getDate() + 1); q.set('to', d.toISOString()); }
  return q;
};
async function loadTrips() {
  const trips = await api('/trips?' + dayRange());
  $('#tripNote').textContent = trips.length
    ? `Trips are detected automatically: a new trip starts after ${settings.trip_gap_min || 10} minutes with no GPS points. Start and end are shown as coordinates.`
    : 'No GPS records stored yet. Trips appear here once the device sends valid positions.';
  $('#tripRows').innerHTML = trips.length ? trips.map((t) => `<tr><td>${dOnly(t.start)}</td><td>${tOnly(t.start)}</td><td>${tOnly(t.end)}</td><td>${coord(t.startLocation)}</td><td>${coord(t.endLocation)}</td>
    <td>${fix(t.distanceM / 1000, 2)} km</td><td>${fix(t.maxSpeed)} km/h</td><td>${fix(t.avgSpeed)} km/h</td><td>${dur(t.start, t.end)}</td><td><button class="btn ghost" data-trip="${t.id}">View route</button></td></tr>`).join('')
    : '<tr><td colspan="10" class="empty">No trips for this period.</td></tr>';
}
$('#tripRows').addEventListener('click', async (e) => {
  const id = e.target.dataset.trip; if (!id) return;
  const pts = await api(`/history?trip=${id}&limit=20000`);
  routeLayer.clearLayers();
  if (!pts.length) return;
  const ll = pts.map((p) => [p.latitude, p.longitude]);
  L.polyline(ll, { color: '#f5b942', weight: 5 }).addTo(routeLayer);
  L.circleMarker(ll[0], { radius: 7, color: '#22c55e', fillOpacity: 1 }).bindTooltip('Start').addTo(routeLayer);
  L.circleMarker(ll[ll.length - 1], { radius: 7, color: '#ef4444', fillOpacity: 1 }).bindTooltip('End').addTo(routeLayer);
  $('#follow').checked = false;
  map.fitBounds(ll, { padding: [40, 40] });
  $('#mapPanel').scrollIntoView({ behavior: 'smooth', block: 'center' });
});
$('#hApply').onclick = loadTrips;
$('#hClear').onclick = () => routeLayer.clearLayers();
$('#hExport').onclick = () => { location.href = '/api/history.csv?' + dayRange(); };

// ---------- Geofences ----------
async function loadFences() {
  fences = await api('/geofences');
  fenceLayer.clearLayers();
  fences.forEach((g) => L.circle([g.latitude, g.longitude], { radius: g.radius, color: '#a78bfa', weight: 2, fillOpacity: .12 }).bindTooltip(g.name, { permanent: true, direction: 'center' }).addTo(fenceLayer));
  $('#fenceRows').innerHTML = fences.length ? fences.map((g) => `<tr><td>${esc(g.name)}</td><td>${g.latitude}</td><td>${g.longitude}</td><td>${g.radius} m</td><td>${g.inside === null ? 'Unknown' : g.inside ? 'Inside' : 'Outside'}</td><td><button class="btn danger" data-del="${g.id}">Delete</button></td></tr>`).join('')
    : '<tr><td colspan="6" class="empty">No geofences yet. Add one above.</td></tr>';
}
$('#gAdd').onclick = async () => {
  try {
    await api('/geofences', { method: 'POST', body: JSON.stringify({ name: $('#gName').value, latitude: $('#gLat').value, longitude: $('#gLng').value, radius: $('#gRad').value }) });
    $('#gName').value = ''; await loadFences();
  } catch (e) { alert(e.message); }
};
$('#gUse').onclick = () => { if (loc) { $('#gLat').value = loc.latitude; $('#gLng').value = loc.longitude; } else alert('No GPS location received yet.'); };
$('#fenceRows').addEventListener('click', async (e) => {
  const id = e.target.dataset.del;
  if (id && confirm('Delete this geofence?')) { try { await api('/geofences/' + id, { method: 'DELETE' }); await loadFences(); } catch (err) { alert(err.message); } }
});

// ---------- Settings ----------
function fillSettings() {
  $('#sName').value = settings.bike_name; $('#sLimit').value = settings.speed_limit;
  $('#sTimeout').value = settings.offline_timeout_sec; $('#sGap').value = settings.trip_gap_min;
}
$('#sSave').onclick = async () => {
  try {
    settings = await api('/settings', { method: 'PUT', body: JSON.stringify({ bike_name: $('#sName').value, speed_limit: $('#sLimit').value, offline_timeout_sec: $('#sTimeout').value, trip_gap_min: $('#sGap').value }) });
    $('#sMsg').textContent = 'Settings saved.'; render();
  } catch (e) { $('#sMsg').textContent = 'Not saved: ' + e.message; }
};
$('#nav [data-page=settings]').addEventListener('click', fillSettings);

$('#passwordSave').onclick = async () => {
  try {
    await api('/auth/password', { method:'PUT', body:JSON.stringify({ currentPassword:$('#oldPassword').value, newPassword:$('#newPassword').value }) });
    $('#passwordMsg').textContent = 'Password changed. Please sign in again.';
    setTimeout(() => location.replace('/login.html'), 800);
  } catch (e) { $('#passwordMsg').textContent = 'Not changed: ' + e.message; }
};

async function loadAnalytics() {
  const trips = await api('/trips?limit=200');
  const now = Date.now();
  const sumSince = (ms) => trips.filter((t) => Date.parse(t.end) >= now - ms).reduce((n,t) => n + (t.distanceM || 0), 0) / 1000;
  const total = trips.reduce((n,t) => n + (t.distanceM || 0), 0) / 1000;
  $('#aDaily').innerHTML = fix(sumSince(24*60*60*1000),2) + '<em>km</em>';
  $('#aWeekly').innerHTML = fix(sumSince(7*24*60*60*1000),2) + '<em>km</em>';
  $('#aMonthly').innerHTML = fix(sumSince(30*24*60*60*1000),2) + '<em>km</em>';
  $('#aTrips').textContent = trips.length;
  $('#aAverage').innerHTML = fix(trips.length ? total/trips.length : null,2) + '<em>km</em>';
  $('#aMax').innerHTML = fix(trips.length ? Math.max(...trips.map((t) => t.maxSpeed || 0)) : null,0) + '<em>km/h</em>';
  const latest = trips.slice(0,10).reverse();
  const max = Math.max(...latest.map((t) => t.distanceM/1000),1);
  $('#analyticsChart').innerHTML = latest.length ? latest.map((t) => `<div class="analytics-bar" style="height:${Math.max(6,(t.distanceM/1000)/max*180)}px"><span>${fix(t.distanceM/1000,1)}</span></div>`).join('') : '<span class="note">No recorded trip data yet.</span>';
}

// ---------- Clock ----------
setInterval(() => {
  const n = new Date();
  $('#clock').textContent = n.toLocaleTimeString();
  $('#dateLine').textContent = n.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  if (status.lastComm) { status.ageSec = Math.round((Date.now() - Date.parse(status.lastComm)) / 1000); if (page === 'overview' || page === 'device') render(); }
}, 1000);

// ---------- Start ----------
const start = location.hash.slice(1);
go(['overview', 'live', 'history', 'speed', 'geofence', 'alerts', 'device', 'analytics', 'settings'].includes(start) ? start : 'overview');
api('/auth/me').then((me) => { $('#adminName').textContent = me.username; $('#profileName').value = me.username; }).catch(() => location.replace('/login.html'));
loadAll().catch((e) => { $('#banner').hidden = false; $('#banner').className = 'banner link'; $('#banner').textContent = 'Could not load data: ' + e.message; }).finally(connect);
})();
