'use strict';
/* =========================================================================
   AstroPulse dashboard. Talks to the backend over /api (cookie session),
   gets live readings from a server-sent-events stream.
   ========================================================================= */
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const G_MAX = 6;

let toastTimer = null;
function toast(msg){
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 3200);
}

async function api(method, path, body){
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (method !== 'GET') { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body || {}); }
  let res;
  try { res = await fetch('/api' + path, opts); }
  catch (e) { throw new Error('Cannot reach the server. Check your connection.'); }
  let data = null;
  try { data = await res.json(); } catch (e) { /* no body */ }
  if (!res.ok) {
    const err = new Error((data && data.error) || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/* ---------- state ---------- */
let user = null;
let config = null;
let devices = [];
let currentId = null;
let es = null, sseUp = false, wasDown = false;
let lastReadingAt = 0;
let latestHR = null;
let lastG = null;
let refWorld = null;           // {g, name} chosen with the world chips
let activeAlerts = [];
let alertEvents = [];
let soundOn = false, audioCtx = null;
const chartLabels = [], chartHR = [], chartSpO2 = [], chartG = [];
const MAX_POINTS = 60;
const charts = {};
const makeStats = () => ({ min: Infinity, max: -Infinity, sum: 0, n: 0 });
let hrStats = makeStats(), spo2Stats = makeStats(), gStats = makeStats();
const addStat = (s, v) => { s.min = Math.min(s.min, v); s.max = Math.max(s.max, v); s.sum += v; s.n++; };
const currentDevice = () => devices.find((d) => d.id === currentId) || null;
const fmt = (v, d = 0) => (Number.isFinite(v) ? v.toFixed(d) : '—');

/* =========================================================================
   AstroPulse: logo, starfield, mission clock and interactive touches
   ========================================================================= */
const REDUCED_MOTION = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

/* Logo: a planet with a pulse line through it and a satellite on the orbit ring */
function logoSVG(){
  const orbit = 'M 4 32 A 28 10 0 1 1 60 32 A 28 10 0 1 1 4 32';
  const sat = REDUCED_MOTION
    ? '<circle cx="60" cy="32" r="3" fill="#F2B84B"/>'
    : `<circle r="3" fill="#F2B84B"><animateMotion dur="7s" repeatCount="indefinite" path="${orbit}"/></circle>`;
  return `<svg viewBox="0 0 64 64" aria-hidden="true">
    <defs>
      <linearGradient id="lgPlanet" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0" stop-color="#7BF0DE"/><stop offset="1" stop-color="#3B7FD4"/>
      </linearGradient>
    </defs>
    <circle cx="9" cy="10" r="1.2" fill="#E7ECF5"/><circle cx="55" cy="9" r="1" fill="#E7ECF5"/><circle cx="52" cy="56" r="1.2" fill="#E7ECF5"/>
    <g transform="rotate(-25 32 32)">
      <path d="M 4 32 A 28 10 0 0 1 60 32" fill="none" stroke="#4FD8C4" stroke-opacity=".45" stroke-width="2"/>
    </g>
    <circle cx="32" cy="32" r="14" fill="url(#lgPlanet)"/>
    <g transform="rotate(-25 32 32)">
      <path d="M 4 32 A 28 10 0 0 0 60 32" fill="none" stroke="#4FD8C4" stroke-width="2.2"/>
      ${sat}
    </g>
    <polyline points="20,33 26,33 29,26 33,40 36,30 38,33 44,33" fill="none" stroke="#0A0F1C" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`;
}
document.querySelectorAll('[data-logo]').forEach((el) => {
  el.innerHTML = logoSVG();
  el.addEventListener('click', () => {
    const r = el.getBoundingClientRect();
    for (let i = 0; i < 3; i++) setTimeout(() => spawnShoot(r.left + r.width / 2, r.top + r.height / 2), i * 160);
    toast('AstroPulse is go for launch.');
  });
});

/* Starfield: twinkling stars that drift with the mouse, plus shooting stars */
let spawnShoot = () => {};
(function starfield(){
  const cv = $('stars'), ctx = cv.getContext('2d');
  let W = 0, H = 0, dpr = 1, stars = [], shoots = [];
  let tx = 0, ty = 0, mx = 0, my = 0, nextShoot = 4000;

  function resize(){
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth; H = window.innerHeight;
    cv.width = W * dpr; cv.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = clamp(Math.round(W * H / 6500), 70, 240);
    stars = Array.from({ length: n }, () => ({
      x: Math.random() * W, y: Math.random() * H,
      z: 0.2 + Math.random() * 0.8,
      r: 0.4 + Math.random() * 1.1,
      ph: Math.random() * 6.28, sp: 0.5 + Math.random() * 1.6,
      hue: Math.random() < 0.15 ? '242,184,75' : Math.random() < 0.3 ? '139,124,246' : '231,236,245',
    }));
  }
  window.addEventListener('resize', resize);
  window.addEventListener('mousemove', (e) => { tx = e.clientX / W - 0.5; ty = e.clientY / H - 0.5; }, { passive: true });
  resize();

  spawnShoot = (x, y) => {
    if (REDUCED_MOTION) return;
    const a = (Math.PI / 5) + (Math.random() - 0.5) * 0.4;
    const v = 9 + Math.random() * 5;
    shoots.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1 });
  };

  let last = performance.now();
  function frame(now){
    const dt = Math.min(now - last, 50); last = now;
    ctx.clearRect(0, 0, W, H);
    mx += (tx - mx) * 0.05; my += (ty - my) * 0.05;
    const t = now / 1000;

    for (const s of stars) {
      if (!REDUCED_MOTION) { s.y += s.z * 0.012 * dt; if (s.y > H + 2) { s.y = -2; s.x = Math.random() * W; } }
      const px = s.x - mx * s.z * 36, py = s.y - my * s.z * 36;
      const tw = REDUCED_MOTION ? 0.7 : 0.55 + 0.45 * Math.sin(t * s.sp + s.ph);
      ctx.fillStyle = `rgba(${s.hue},${(tw * (0.35 + s.z * 0.55)).toFixed(3)})`;
      ctx.beginPath(); ctx.arc(px, py, s.r * (0.6 + s.z * 0.6), 0, 6.283); ctx.fill();
    }

    if (!REDUCED_MOTION) {
      nextShoot -= dt;
      if (nextShoot <= 0) { spawnShoot(Math.random() * W * 0.8, Math.random() * H * 0.35); nextShoot = 7000 + Math.random() * 9000; }
    }
    for (let i = shoots.length - 1; i >= 0; i--) {
      const m = shoots[i];
      m.x += m.vx * dt / 16; m.y += m.vy * dt / 16; m.life -= dt / 900;
      if (m.life <= 0) { shoots.splice(i, 1); continue; }
      const g = ctx.createLinearGradient(m.x, m.y, m.x - m.vx * 9, m.y - m.vy * 9);
      g.addColorStop(0, `rgba(231,236,245,${m.life})`); g.addColorStop(1, 'rgba(231,236,245,0)');
      ctx.strokeStyle = g; ctx.lineWidth = 1.6;
      ctx.beginPath(); ctx.moveTo(m.x, m.y); ctx.lineTo(m.x - m.vx * 9, m.y - m.vy * 9); ctx.stroke();
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
})();

/* Cards glow where the cursor is */
document.addEventListener('mousemove', (e) => {
  const card = e.target.closest && e.target.closest('.card');
  if (!card) return;
  const r = card.getBoundingClientRect();
  card.style.setProperty('--mx', (e.clientX - r.left) + 'px');
  card.style.setProperty('--my', (e.clientY - r.top) + 'px');
}, { passive: true });

/* Mission clock: time since login */
let missionStart = 0, missionTimer = null;
function tickMission(){
  const s = Math.floor((Date.now() - missionStart) / 1000);
  const p = (n) => String(n).padStart(2, '0');
  $('missionClock').textContent = `T+ ${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}`;
}
function startMissionClock(){
  if (missionTimer) return;
  missionStart = Date.now(); tickMission();
  missionTimer = setInterval(tickMission, 1000);
}
function stopMissionClock(){ clearInterval(missionTimer); missionTimer = null; $('missionClock').textContent = 'T+ 00:00:00'; }

/* Compare your gravity load with other worlds */
function renderRefNote(){
  const note = $('gRefNote');
  if (!refWorld) { note.textContent = 'Tap a world to compare your load with its gravity.'; return; }
  if (typeof lastG === 'number') {
    const ratio = lastG / refWorld.g;
    note.innerHTML = `Current load is <b>${ratio.toFixed(1)}×</b> the gravity of ${refWorld.name} (${refWorld.g} g).`;
  } else {
    note.innerHTML = `Surface gravity of ${refWorld.name}: <b>${refWorld.g} g</b>.`;
  }
}
$('gRefs').addEventListener('click', (e) => {
  const b = e.target.closest('.chip');
  if (!b) return;
  const same = refWorld && refWorld.name === b.dataset.name;
  refWorld = same ? null : { g: parseFloat(b.dataset.g), name: b.dataset.name };
  $('gRefs').querySelectorAll('.chip').forEach(c => c.setAttribute('aria-pressed', String(!same && c === b)));
  const mark = $('refMark');
  mark.hidden = !refWorld;
  if (refWorld) {
    const a = Math.PI * (1 - clamp(refWorld.g, 0, G_MAX) / G_MAX);
    const l = $('refLine');
    l.setAttribute('x1', (100 + 68 * Math.cos(a)).toFixed(1)); l.setAttribute('y1', (100 - 68 * Math.sin(a)).toFixed(1));
    l.setAttribute('x2', (100 + 92 * Math.cos(a)).toFixed(1)); l.setAttribute('y2', (100 - 92 * Math.sin(a)).toFixed(1));
  }
  renderRefNote();
});


/* =========================================================================
   Charts, pulse trace, gauge
   ========================================================================= */
function makeChart(canvasId, label, data, color, yOpts){
  if (typeof Chart === 'undefined') {
    $(canvasId).parentElement.innerHTML = '<div class="empty">Chart unavailable (the chart library could not load). Live numbers still work.</div>';
    return { update(){} };
  }
  return new Chart($(canvasId).getContext('2d'), {
    type: 'line',
    data: { labels: chartLabels, datasets: [{ label, data, borderColor: color, backgroundColor: color + '14', fill: true, tension: 0.3, pointRadius: 0, borderWidth: 2 }] },
    options: {
      responsive: true, maintainAspectRatio: false, animation: false,
      interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: false } },
      scales: {
        x: { ticks: { color: '#8892A8', maxTicksLimit: 5, font: { family: 'IBM Plex Mono', size: 10 } }, grid: { color: 'rgba(255,255,255,0.05)' } },
        y: Object.assign({ ticks: { color, font: { size: 10 } }, grid: { color: 'rgba(255,255,255,0.05)' } }, yOpts),
      },
    },
  });
}
function initCharts(){
  if (charts.hr) return;
  charts.hr   = makeChart('hrChart',   'Heart rate (BPM)', chartHR,   '#4FD8C4', { suggestedMin: 40, suggestedMax: 140 });
  charts.spo2 = makeChart('spo2Chart', 'SpO2 (%)',         chartSpO2, '#F2B84B', { suggestedMin: 82, suggestedMax: 100 });
  charts.g    = makeChart('gChart',    'Gravity (g)',      chartG,    '#7AA2F7', { min: 0, suggestedMax: G_MAX });
}
const updateCharts = () => Object.values(charts).forEach((c) => c.update('none'));

const tracePolyline = $('tracePolyline');
let traceOffset = 0, lastFrame = performance.now();
function animateTrace(now){
  const dt = now - lastFrame; lastFrame = now;
  if (!$('app').hidden && !$('dash').hidden) {
    const bpm = latestHR && latestHR > 0 ? latestHR : 60;
    const beat = 800 / 3;
    traceOffset -= ((bpm / 60) * beat * dt) / 1000;
    if (traceOffset <= -beat) traceOffset += beat;
    const y = 60, pts = [];
    const shape = [[0, y], [beat * .30, y], [beat * .36, y - 8], [beat * .40, y + 30], [beat * .44, y - 40], [beat * .48, y + 6], [beat * .52, y], [beat, y]];
    for (let rep = -1; rep <= 3; rep++) shape.forEach(([x, yy]) => pts.push(`${(x + rep * beat + traceOffset).toFixed(1)},${yy}`));
    tracePolyline.setAttribute('points', pts.join(' '));
  }
  requestAnimationFrame(animateTrace);
}
requestAnimationFrame(animateTrace);

(function buildTicks(){
  const g = $('gTicks');
  for (let k = 0; k <= G_MAX; k++) {
    const a = Math.PI * (1 - k / G_MAX);
    const t = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    t.setAttribute('x', (100 + 62 * Math.cos(a)).toFixed(1));
    t.setAttribute('y', (100 - 62 * Math.sin(a) + 3).toFixed(1));
    t.textContent = k;
    g.appendChild(t);
  }
})();

function classifyG(g){
  const t = config.thresholds;
  if (g >= t.gCrit) return { sev: 'critical', label: 'Extreme load' };
  if (g >= t.gWarn) return { sev: 'warning',  label: 'High load' };
  if (g >= 1.5)     return { sev: 'normal',   label: 'Elevated load' };
  if (g >= 0.5)     return { sev: 'normal',   label: 'Normal (about 1 g)' };
  return { sev: 'micro', label: 'Microgravity' };
}
function setBadge(el, sev, text){ el.className = 'badge ' + sev; el.textContent = text; }

/* =========================================================================
   Rendering readings
   ========================================================================= */
function renderStats(prefix, s, d = 0){
  if (!s.n) return;
  $(prefix + 'Min').textContent = fmt(s.min, d);
  $(prefix + 'Avg').textContent = fmt(s.sum / s.n, d);
  $(prefix + 'Max').textContent = fmt(s.max, d);
}

function renderVitals(r){
  const t = config.thresholds;
  latestHR = r.heartRate;
  lastReadingAt = r.ts;
  const timeStr = new Date(r.ts).toLocaleTimeString();
  const st = r.status;

  const hrWord = r.heartRate < t.hrWarnLow ? 'low' : 'high';
  $('hrValue').innerHTML = `${r.heartRate} <span class="vital-unit">BPM</span>`;
  $('hrValue').classList.toggle('alert', st.hr !== 'normal');
  $('hrSub').textContent = st.hr === 'normal' ? `Updated ${timeStr}` : `Out of normal range at ${timeStr}`;
  setBadge($('hrBadge'), st.hr, st.hr === 'normal' ? 'Normal' : st.hr === 'critical' ? `Critical ${hrWord}` : `Heart rate ${hrWord}`);

  $('spo2Value').innerHTML = `${r.spo2} <span class="vital-unit">%</span>`;
  $('spo2Value').classList.toggle('alert', st.spo2 !== 'normal');
  $('spo2Sub').textContent = st.spo2 === 'normal' ? `Updated ${timeStr}` : `Below ${st.spo2 === 'critical' ? t.spo2Crit : t.spo2Warn}% at ${timeStr}`;
  setBadge($('spo2Badge'), st.spo2, st.spo2 === 'normal' ? 'Normal' : st.spo2 === 'critical' ? 'Very low' : 'Low');
  $('spo2Marker').style.left = clamp((r.spo2 - 80) / 20 * 100, 0, 100) + '%';

  if (typeof r.gravity === 'number') {
    const c = classifyG(r.gravity);
    lastG = r.gravity;
    $('gValue').innerHTML = `${r.gravity.toFixed(2)} <span class="vital-unit">g</span>`;
    $('gValue').className = 'g-value ' + (c.sev === 'normal' ? '' : c.sev);
    $('gSub').textContent = `Updated ${timeStr}`;
    $('gState').textContent = c.label;
    setBadge($('gBadge'), c.sev, c.label);
    $('needle').style.transform = `rotate(${(clamp(r.gravity, 0, G_MAX) / G_MAX) * 180 - 90}deg)`;
    renderRefNote();
  }
}

function pushPoint(r){
  chartLabels.push(new Date(r.ts).toLocaleTimeString());
  chartHR.push(r.heartRate); chartSpO2.push(r.spo2);
  chartG.push(typeof r.gravity === 'number' ? +r.gravity.toFixed(2) : null);
  if (chartLabels.length > MAX_POINTS) { chartLabels.shift(); chartHR.shift(); chartSpO2.shift(); chartG.shift(); }
}

function onLiveReading(r){
  renderVitals(r);
  pushPoint(r);
  addStat(hrStats, r.heartRate); renderStats('hr', hrStats);
  addStat(spo2Stats, r.spo2);    renderStats('spo2', spo2Stats);
  if (typeof r.gravity === 'number') {
    addStat(gStats, r.gravity);
    $('gPeak').textContent = gStats.max.toFixed(2) + ' g';
    $('gAvg').textContent = (gStats.sum / gStats.n).toFixed(2) + ' g';
  }
  updateCharts();
  refreshStatus();
}

function resetView(){
  chartLabels.length = chartHR.length = chartSpO2.length = chartG.length = 0;
  hrStats = makeStats(); spo2Stats = makeStats(); gStats = makeStats();
  latestHR = null; lastG = null; lastReadingAt = 0;
  activeAlerts = []; alertEvents = [];
  ['hrMin','hrAvg','hrMax','spo2Min','spo2Avg','spo2Max','gPeak','gAvg','gState'].forEach((id) => { $(id).textContent = '—'; });
  $('hrValue').innerHTML = '— <span class="vital-unit">BPM</span>';
  $('spo2Value').innerHTML = '— <span class="vital-unit">%</span>';
  $('gValue').innerHTML = '— <span class="vital-unit">g</span>';
  $('gValue').className = 'g-value';
  $('hrValue').classList.remove('alert'); $('spo2Value').classList.remove('alert');
  $('hrSub').textContent = $('spo2Sub').textContent = 'Waiting for first reading…';
  $('gSub').textContent = 'Waiting for gravity data…';
  setBadge($('hrBadge'), '', 'Waiting'); setBadge($('spo2Badge'), '', 'Waiting'); setBadge($('gBadge'), '', 'No data');
  $('needle').style.transform = 'rotate(-90deg)';
  $('spo2Marker').style.left = '100%';
  renderRefNote(); renderAlerts(); renderHistory(); updateCharts();
}

/* =========================================================================
   Alerts (the server decides; this just shows them)
   ========================================================================= */
function beep(){
  if (!soundOn) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'square'; o.frequency.value = 880; g.gain.value = 0.06;
    o.connect(g); g.connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + 0.25);
  } catch (e) { /* audio not available */ }
}

function renderAlerts(){
  const list = $('alertList');
  const items = activeAlerts.slice().sort((a, b) => (b.severity === 'critical') - (a.severity === 'critical'));
  $('alertCount').textContent = items.length;
  $('alertCount').classList.toggle('on', items.length > 0);
  list.innerHTML = '';
  if (!items.length) { list.innerHTML = '<li class="empty">All clear. No active alerts.</li>'; return; }
  items.forEach((a) => {
    const li = document.createElement('li');
    li.className = `alert-item ${a.severity}${a.acked ? ' acked' : ''}`;
    const dot = document.createElement('span'); dot.className = 'sev-dot';
    const body = document.createElement('div');
    const msg = document.createElement('div'); msg.className = 'alert-msg'; msg.textContent = a.message;
    const since = document.createElement('div'); since.className = 'alert-since';
    since.textContent = `${a.severity === 'critical' ? 'Critical' : 'Warning'} since ${new Date(a.since).toLocaleTimeString()}${a.acked ? ' (acknowledged)' : ''}`;
    body.append(msg, since);
    li.append(dot, body);
    if (!a.acked) {
      const b = document.createElement('button');
      b.className = 'btn small'; b.textContent = 'Acknowledge';
      b.addEventListener('click', async () => {
        try { activeAlerts = (await api('POST', `/devices/${currentId}/alerts/${a.key}/ack`)).active; renderAlerts(); }
        catch (e) { toast(e.message); }
      });
      li.append(b);
    }
    list.appendChild(li);
  });
}

function renderHistory(){
  const list = $('logList');
  list.innerHTML = '';
  if (!alertEvents.length) { list.innerHTML = '<li class="empty">No alerts yet.</li>'; return; }
  alertEvents.slice(0, 60).forEach((h) => {
    const li = document.createElement('li'); li.className = 'log-item';
    const t = document.createElement('span'); t.className = 'log-time'; t.textContent = new Date(h.ts).toLocaleTimeString();
    const m = document.createElement('span');
    m.className = 'log-msg ' + (h.event === 'resolved' ? 'ok' : h.severity);
    m.textContent = `${h.message} (${h.event})`;
    li.append(t, m); list.appendChild(li);
  });
}

$('soundToggle').addEventListener('click', (e) => {
  soundOn = !soundOn;
  e.target.textContent = soundOn ? 'Sound on' : 'Sound off';
  e.target.setAttribute('aria-pressed', soundOn);
  e.target.classList.toggle('active', soundOn);
  if (soundOn) beep();
});

/* Low-vital popup: shown only for NEW server-side low HR / SpO2 events,
   never for historic readings or high-HR alarms. Avoid alerting every sample. */
let lowVitalPreviousFocus = null;
function dismissLowVital(){
  $('lowVitalOverlay').hidden = true;
  if (lowVitalPreviousFocus && lowVitalPreviousFocus.isConnected) lowVitalPreviousFocus.focus();
  lowVitalPreviousFocus = null;
}
$('lowVitalDismiss').addEventListener('click', dismissLowVital);
$('lowVitalOverlay').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); dismissLowVital(); }
  // Keep keyboard focus inside the active modal.
  if (e.key === 'Tab') { e.preventDefault(); $('lowVitalDismiss').focus(); }
});
function showNewLowVitalAlerts(events){
  const relevant = events.filter((e) =>
    (e.event === 'raised' || e.event === 'escalated') &&
    ((e.key === 'spo2') || (e.key === 'hr' && /\blow\b/i.test(e.message || '')))
  );
  if (!relevant.length) return;
  const messages = relevant.map((e) => e.key === 'spo2'
    ? `Low blood oxygen: ${e.message}`
    : `Low heart rate: ${e.message}`);
  $('lowVitalTitle').textContent = relevant.length > 1 ? 'Multiple low vital signs detected' :
    relevant[0].key === 'spo2' ? 'Low oxygen level detected' : 'Low heart rate detected';
  $('lowVitalMessage').textContent = messages.join('\n');
  if ($('lowVitalOverlay').hidden) lowVitalPreviousFocus = document.activeElement;
  $('lowVitalOverlay').hidden = false;
  $('lowVitalDismiss').focus();
  beep(); // respects the existing Sound on/off toggle
}

/* =========================================================================
   Status line and device banner
   ========================================================================= */
function refreshStatus(){
  const d = currentDevice();
  let state = '', text = 'No suit';
  if (d) {
    if (!sseUp) { state = 'offline'; text = 'Reconnecting…'; }
    else if (d.demo) { state = 'live'; text = 'Live (demo)'; }
    else if (!lastReadingAt) { state = ''; text = 'Waiting for suit'; }
    else if (Date.now() - lastReadingAt > config.staleSeconds * 1000) { state = 'offline'; text = 'Suit offline'; }
    else { state = 'live'; text = d.thingspeak ? 'Live (ThingSpeak)' : 'Live'; }
  }
  $('statusDot').className = 'dot ' + state;
  $('statusText').textContent = text;

  const banner = $('deviceBanner');
  let msg = '';
  if (d && !d.demo && d.thingspeak && d.thingspeak.status && d.thingspeak.status !== 'OK') msg = `ThingSpeak: ${d.thingspeak.status}`;
  else if (d && !d.demo && !lastReadingAt && !chartLabels.length) msg = 'No readings yet. Open Suits to find this suit\'s key and connect your ESP32.';
  banner.textContent = msg;
  banner.style.display = msg ? 'block' : 'none';
}
setInterval(() => { if (!$('app').hidden) refreshStatus(); }, 2000);

/* =========================================================================
   Live stream
   ========================================================================= */
function closeStream(){
  if (!$('lowVitalOverlay').hidden) dismissLowVital();
  if (es) { es.close(); es = null; }
  sseUp = false; wasDown = false;
}
function openStream(id){
  closeStream();
  es = new EventSource(`/api/devices/${id}/stream`);
  es.onopen = () => {
    sseUp = true;
    if (wasDown) { wasDown = false; loadOverview(); }
    refreshStatus();
  };
  es.addEventListener('reading', (e) => { if (id === currentId) onLiveReading(JSON.parse(e.data)); });
  es.addEventListener('alerts', (e) => {
    if (id !== currentId) return;
    const d = JSON.parse(e.data);
    activeAlerts = d.active;
    if (d.events.length) {
      alertEvents = d.events.slice().reverse().concat(alertEvents).slice(0, 100);
      if (d.events.some((x) => x.severity === 'critical' && (x.event === 'raised' || x.event === 'escalated'))) beep();
      showNewLowVitalAlerts(d.events);
    }
    renderAlerts(); renderHistory();
  });
  es.onerror = () => {
    sseUp = false; wasDown = true; refreshStatus();
    if (es && es.readyState === EventSource.CLOSED) verifySession();
  };
}

async function loadOverview(){
  const id = currentId;
  let ov;
  try { ov = await api('GET', `/devices/${id}/overview?limit=${MAX_POINTS}`); }
  catch (e) { if (e.status === 401) return showAuth(); toast(e.message); return; }
  if (id !== currentId) return;

  resetView();
  const i = devices.findIndex((d) => d.id === id);
  if (i >= 0) devices[i] = ov.device;

  const s = ov.summary;
  if (s.hr)   hrStats   = { min: s.hr.min,   max: s.hr.max,   sum: s.hr.avg * s.count,   n: s.count };
  if (s.spo2) spo2Stats = { min: s.spo2.min, max: s.spo2.max, sum: s.spo2.avg * s.count, n: s.count };
  if (s.gravity) gStats = { min: 0, max: s.gravity.peak, sum: s.gravity.avg * s.gravity.count, n: s.gravity.count };
  renderStats('hr', hrStats); renderStats('spo2', spo2Stats);
  if (gStats.n) { $('gPeak').textContent = gStats.max.toFixed(2) + ' g'; $('gAvg').textContent = (gStats.sum / gStats.n).toFixed(2) + ' g'; }

  ov.readings.forEach(pushPoint);
  if (ov.readings.length) renderVitals(ov.readings[ov.readings.length - 1]);
  activeAlerts = ov.alerts.active;
  alertEvents = ov.alerts.events;
  renderAlerts(); renderHistory(); updateCharts(); refreshStatus(); renderDeviceSelect();
}

/* =========================================================================
   Devices
   ========================================================================= */
function renderDeviceSelect(){
  const sel = $('deviceSelect');
  sel.innerHTML = '';
  devices.forEach((d) => {
    const o = document.createElement('option');
    o.value = d.id; o.textContent = d.demo ? `${d.name} (demo)` : d.name;
    sel.appendChild(o);
  });
  if (currentId) sel.value = currentId;
  sel.hidden = devices.length === 0;
  $('downloadBtn').hidden = devices.length === 0;
}

async function loadDevices(){
  devices = (await api('GET', '/devices')).devices;
  renderDeviceSelect();
  renderSuitList();
}

function selectDevice(id){
  currentId = id;
  try { localStorage.setItem('ap_device', String(id)); } catch (e) { /* storage unavailable */ }
  $('deviceSelect').value = id;
  $('emptyState').hidden = true;
  $('dash').hidden = false;
  closeStream();
  resetView();
  refreshStatus();
  loadOverview().then(() => { if (id === currentId) openStream(id); });
}

function showEmptyOrSelect(preferred){
  if (!devices.length) {
    currentId = null; closeStream();
    $('dash').hidden = true; $('emptyState').hidden = false;
    refreshStatus();
    return;
  }
  const saved = Number(preferred ?? (() => { try { return localStorage.getItem('ap_device'); } catch (e) { return null; } })());
  const target = devices.find((d) => d.id === saved) || devices[0];
  selectDevice(target.id);
}

$('deviceSelect').addEventListener('change', (e) => selectDevice(Number(e.target.value)));

/* ---- Suits dialog ---- */
let openSuitId = null;
const suitsDialog = $('suitsDialog');

function seenText(d){
  if (d.demo) return 'Simulated mission';
  if (!d.lastSeen) return 'No readings yet';
  const s = Math.max(0, Math.round((Date.now() - d.lastSeen) / 1000));
  return s < 60 ? `Last reading ${s}s ago` : s < 3600 ? `Last reading ${Math.round(s / 60)} min ago` : `Last reading ${new Date(d.lastSeen).toLocaleString()}`;
}

function showKey(name, key){
  const box = $('keyCallout');
  box.innerHTML = '';
  const h = document.createElement('h3'); h.textContent = `Key for ${name} (shown once, copy it now)`;
  const code = document.createElement('code'); code.textContent = key;
  const copy = document.createElement('button'); copy.className = 'btn small'; copy.type = 'button'; copy.textContent = 'Copy key';
  copy.addEventListener('click', () => { navigator.clipboard?.writeText(key).then(() => toast('Key copied.'), () => toast('Select the key and copy it manually.')); });
  const how = document.createElement('div'); how.style.marginTop = '10px'; how.textContent = 'Send a reading to test it:';
  const curl = document.createElement('code');
  curl.textContent = `curl -X POST ${location.origin}/api/ingest \\\n  -H "X-Device-Key: ${key}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"heartRate":72,"spo2":98,"gravity":1.0}'`;
  box.append(h, code, copy, how, curl);
  box.hidden = false;
}

function field(labelText, input){
  const l = document.createElement('label'); l.className = 'field';
  const s = document.createElement('span'); s.textContent = labelText;
  l.append(s, input); return l;
}
function selectEl(opts, value){
  const s = document.createElement('select');
  opts.forEach(([v, t]) => { const o = document.createElement('option'); o.value = v; o.textContent = t; s.appendChild(o); });
  s.value = value; return s;
}
function inputEl(value, attrs = {}){
  const i = document.createElement('input'); i.type = 'text'; i.value = value ?? '';
  Object.entries(attrs).forEach(([k, v]) => i.setAttribute(k, v)); return i;
}

function suitDetails(d){
  const wrap = document.createElement('form'); wrap.className = 'suit-details'; wrap.noValidate = true;
  const name = inputEl(d.name, { maxlength: 60, 'aria-label': 'Suit name' });
  wrap.appendChild(field('Suit name', name));

  let ch, key, pulse, spo2, grav;
  if (!d.demo) {
    const h = document.createElement('h4'); h.textContent = 'ThingSpeak bridge (optional). Leave the channel empty if your ESP32 sends directly to this site.';
    wrap.appendChild(h);
    const ts = d.thingspeak;
    ch = inputEl(ts ? ts.channelId : '', { inputmode: 'numeric', placeholder: 'Channel ID', autocomplete: 'off' });
    key = inputEl('', { placeholder: ts && ts.hasReadKey ? 'Read key saved (type to replace)' : 'Read API key (private channels only)', autocomplete: 'off', spellcheck: 'false' });
    const fs = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, `Field ${n}`]);
    pulse = selectEl(fs, ts ? ts.pulseField : 1);
    spo2 = selectEl(fs, ts ? ts.spo2Field : 2);
    grav = selectEl([[0, 'None']].concat(fs), ts ? ts.gravityField : 3);
    const row = document.createElement('div'); row.className = 'field-row';
    row.append(field('Pulse field', pulse), field('SpO2 field', spo2), field('Gravity field', grav));
    wrap.append(field('Channel ID', ch), field('Read API key', key), row);
    if (ts && ts.status) { const st = document.createElement('div'); st.className = 'auth-note'; st.style.margin = '0 0 10px'; st.textContent = `Status: ${ts.status}`; wrap.appendChild(st); }
  }

  const err = document.createElement('div'); err.className = 'form-error'; err.setAttribute('role', 'alert');
  const actions = document.createElement('div'); actions.className = 'row-actions';
  const save = document.createElement('button'); save.className = 'btn primary'; save.type = 'submit'; save.textContent = 'Save changes';
  actions.appendChild(save);
  if (!d.demo) {
    const rot = document.createElement('button'); rot.className = 'btn'; rot.type = 'button'; rot.textContent = 'Create a new key';
    rot.addEventListener('click', async () => {
      if (!confirm('Create a new key? The old key stops working immediately.')) return;
      try { const r = await api('POST', `/devices/${d.id}/rotate-key`); showKey(d.name, r.apiKey); await loadDevices(); }
      catch (e) { err.textContent = e.message; }
    });
    actions.appendChild(rot);
  }
  const del = document.createElement('button'); del.className = 'btn danger'; del.type = 'button'; del.textContent = 'Delete suit';
  del.addEventListener('click', async () => {
    if (!confirm(`Delete "${d.name}" and all of its readings and alerts? This cannot be undone.`)) return;
    try { await api('DELETE', `/devices/${d.id}`); openSuitId = null; await loadDevices(); if (d.id === currentId) showEmptyOrSelect(); }
    catch (e) { err.textContent = e.message; }
  });
  actions.appendChild(del);
  wrap.append(err, actions);

  wrap.addEventListener('submit', async (e) => {
    e.preventDefault(); err.textContent = '';
    const body = { name: name.value };
    if (!d.demo) {
      const channel = ch.value.trim();
      if (channel) {
        body.thingspeak = { channelId: channel, pulseField: +pulse.value, spo2Field: +spo2.value, gravityField: +grav.value };
        if (key.value.trim()) body.thingspeak.readKey = key.value.trim();
      } else if (d.thingspeak) body.thingspeak = null;
    }
    try { await api('PATCH', `/devices/${d.id}`, body); await loadDevices(); toast('Saved.'); if (d.id === currentId) loadOverview(); }
    catch (ex) { err.textContent = ex.message; }
  });
  return wrap;
}

function renderSuitList(){
  const ul = $('suitList');
  ul.innerHTML = '';
  if (!devices.length) { ul.innerHTML = '<li class="empty">No suits yet. Add one below.</li>'; return; }
  devices.forEach((d) => {
    const li = document.createElement('li'); li.className = 'suit' + (d.id === currentId ? ' current' : '');
    const top = document.createElement('div'); top.className = 'suit-top';
    const info = document.createElement('div');
    const nm = document.createElement('div'); nm.className = 'suit-name'; nm.textContent = d.name;
    const meta = document.createElement('div'); meta.className = 'suit-meta';
    meta.textContent = d.demo ? 'Demo suit · simulated mission' : `Key ${d.keyPrefix}… · ${seenText(d)}${d.thingspeak ? ' · ThingSpeak' : ''}`;
    info.append(nm, meta);
    const acts = document.createElement('div'); acts.className = 'suit-actions';
    const open = document.createElement('button'); open.className = 'btn small'; open.type = 'button'; open.textContent = d.id === currentId ? 'Viewing' : 'View';
    open.disabled = d.id === currentId;
    open.addEventListener('click', () => { suitsDialog.close(); selectDevice(d.id); });
    const det = document.createElement('button'); det.className = 'btn small'; det.type = 'button'; det.textContent = 'Details';
    det.addEventListener('click', () => { openSuitId = openSuitId === d.id ? null : d.id; renderSuitList(); });
    acts.append(open, det);
    top.append(info, acts);
    li.appendChild(top);
    if (openSuitId === d.id) li.appendChild(suitDetails(d));
    ul.appendChild(li);
  });
}

function openSuits(){
  $('suitsError').textContent = '';
  renderSuitList();
  if (!suitsDialog.open) suitsDialog.showModal();
}
$('suitsBtn').addEventListener('click', openSuits);
$('suitsClose').addEventListener('click', () => suitsDialog.close());
$('emptyAdd').addEventListener('click', () => { openSuits(); $('newSuitName').focus(); });

async function addSuit(demo){
  const err = $('suitsError'); err.textContent = '';
  const name = demo ? 'Demo suit' : $('newSuitName').value.trim();
  if (!name) { err.textContent = 'Give the suit a name.'; return; }
  try {
    const r = await api('POST', '/devices', { name, demo });
    $('newSuitName').value = '';
    $('keyCallout').hidden = true;
    await loadDevices();
    if (r.apiKey) showKey(r.device.name, r.apiKey);
    if (demo || devices.length === 1) selectDevice(r.device.id);
    if (demo) suitsDialog.close();
  } catch (e) { err.textContent = e.message; }
}
$('addSuitForm').addEventListener('submit', (e) => { e.preventDefault(); addSuit(false); });
$('addDemoSuit').addEventListener('click', () => addSuit(true));
$('emptyDemo').addEventListener('click', () => addSuit(true));

/* =========================================================================
   Downloads
   ========================================================================= */
function download(url){
  const a = document.createElement('a');
  a.href = url; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
}
$('downloadBtn').addEventListener('click', () => { if (currentId) $('exportDialog').showModal(); });
$('exportCancel').addEventListener('click', () => $('exportDialog').close());
$('exportReadings').addEventListener('click', () => {
  download(`/api/devices/${currentId}/export.csv?hours=${encodeURIComponent($('exportRange').value)}`);
  $('exportDialog').close();
});
$('exportAlerts').addEventListener('click', () => { download(`/api/devices/${currentId}/alerts.csv`); $('exportDialog').close(); });
$('exportAlertsBtn').addEventListener('click', () => { if (currentId) download(`/api/devices/${currentId}/alerts.csv`); });

/* =========================================================================
   Account
   ========================================================================= */
$('accountBtn').addEventListener('click', () => {
  $('accountInfo').textContent = user ? `${user.name} · ${user.email}` : '';
  ['pwError', 'pwOk', 'delError'].forEach((id) => { $(id).textContent = ''; });
  $('accountDialog').showModal();
});
$('accountClose').addEventListener('click', () => $('accountDialog').close());

$('passwordForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('pwError').textContent = ''; $('pwOk').textContent = '';
  try {
    await api('POST', '/auth/password', { currentPassword: $('pwCurrent').value, newPassword: $('pwNew').value });
    e.target.reset(); $('pwOk').textContent = 'Password updated. Other devices were logged out.';
  } catch (ex) { $('pwError').textContent = ex.message; }
});
$('deleteForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('delError').textContent = '';
  if (!confirm('Delete your account and all data permanently?')) return;
  try {
    await api('DELETE', '/auth/account', { password: $('delPassword').value });
    e.target.reset(); $('accountDialog').close(); showAuth(); toast('Your account was deleted.');
  } catch (ex) { $('delError').textContent = ex.message; }
});

/* =========================================================================
   Login / sign up / session
   ========================================================================= */
function showTab(which){
  const login = which === 'login';
  $('tabLogin').setAttribute('aria-selected', login);
  $('tabSignup').setAttribute('aria-selected', !login);
  $('loginForm').hidden = !login;
  $('signupForm').hidden = login;
  $('loginError').textContent = ''; $('signupError').textContent = '';
  (login ? $('loginEmail') : $('signupName')).focus();
}
$('tabLogin').addEventListener('click', () => showTab('login'));
$('tabSignup').addEventListener('click', () => showTab('signup'));

async function submitAuth(form, path, body, errEl){
  const btn = form.querySelector('button[type=submit]');
  errEl.textContent = ''; btn.disabled = true;
  try { user = (await api('POST', path, body)).user; form.reset(); await enterApp(); }
  catch (e) { errEl.textContent = e.message; }
  finally { btn.disabled = false; }
}

$('loginForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const email = $('loginEmail').value.trim(), password = $('loginPassword').value;
  if (!email || !password) { $('loginError').textContent = 'Enter your email and password.'; return; }
  submitAuth(e.target, '/auth/login', { email, password }, $('loginError'));
});

$('signupForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const err = $('signupError');
  const name = $('signupName').value.trim(), email = $('signupEmail').value.trim();
  const password = $('signupPassword').value, confirmPw = $('signupConfirm').value;
  if (!name) { err.textContent = 'Enter your full name.'; return; }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { err.textContent = 'Enter a valid email address.'; return; }
  if (password.length < 8) { err.textContent = 'Password must be at least 8 characters.'; return; }
  if (password !== confirmPw) { err.textContent = 'Passwords do not match.'; return; }
  submitAuth(e.target, '/auth/signup', { name, email, password }, err);
});

$('logoutBtn').addEventListener('click', async () => {
  try { await api('POST', '/auth/logout'); } catch (e) { /* already logged out */ }
  showAuth();
});

function showAuth(){
  closeStream();
  stopMissionClock();
  user = null; devices = []; currentId = null;
  ['suitsDialog', 'exportDialog', 'accountDialog'].forEach((id) => { if ($(id).open) $(id).close(); });
  $('app').hidden = true;
  $('authScreen').hidden = false;
  $('signupForm').hidden = true; $('loginForm').hidden = false;
  $('tabLogin').setAttribute('aria-selected', 'true'); $('tabSignup').setAttribute('aria-selected', 'false');
  $('tabSignup').hidden = !(config && config.allowSignup);
  $('loginEmail').focus();
}

async function verifySession(){
  try { await api('GET', '/auth/me'); } catch (e) { if (e.status === 401) showAuth(); }
}

async function enterApp(){
  $('userName').textContent = user.name;
  $('authScreen').hidden = true;
  $('app').hidden = false;
  startMissionClock();
  initCharts();
  try {
    await loadDevices();
    showEmptyOrSelect();
  } catch (e) {
    if (e.status === 401) return showAuth();
    toast(e.message);
  }
}

/* =========================================================================
   Start up
   ========================================================================= */
(async function boot(){
  try { config = await api('GET', '/config'); }
  catch (e) { config = { thresholds: { spo2Warn: 94, spo2Crit: 90, hrWarnLow: 50, hrWarnHigh: 120, hrCritLow: 40, hrCritHigh: 140, gWarn: 3, gCrit: 5, gMax: 6 }, staleSeconds: 60, allowSignup: true }; }
  try {
    user = (await api('GET', '/auth/me')).user;
    await enterApp();
  } catch (e) {
    showAuth();
  }
})();
