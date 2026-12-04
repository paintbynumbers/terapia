// Desktop page: UI hooks for the wasm demo, plus the phone link (QR pairing over the room
// relay, then WebRTC data channels straight to the phone).
import { config } from './config.js';
import { Signaling } from './signaling.js';
import { PeerLink, describeRoute } from './rtc.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const canvas = $('canvas');
let api = null;

window.demoReady.then(() => {
  api = {
    reset: Module.cwrap('demo_reset', null, ['number']),
    select: Module.cwrap('demo_select', null, ['number', 'number']),
    orientation: Module.cwrap('phone_orientation', null, ['number', 'number', 'number']),
    move: Module.cwrap('phone_move', null, ['number', 'number', 'number']),
    calibrate: Module.cwrap('phone_calibrate', null, []),
    disconnected: Module.cwrap('phone_disconnected', null, []),
    qrEncode: Module.cwrap('qr_encode', 'number', ['string']),
    qrModule: Module.cwrap('qr_module', 'number', ['number', 'number']),
  };
});

// ---- Demo UI ----
window.onDemoStats = (fps, physicsMs, count, awake) => {
  $('fps').textContent = fps.toFixed(0);
  $('phys').textContent = `${physicsMs.toFixed(1)} ms`;
  $('awake').textContent = `${awake} / ${count + 2}`;
};
window.onDemoError = (message) => {
  $('error').textContent = message;
  $('error').hidden = false;
};
window.onDemoReset = (count) => {
  const select = $('count');
  if ([...select.options].some((o) => Number(o.value) === count)) select.value = String(count);
};
window.onDemoInfo = (text) => {
  $('info').textContent = text;
  $('info').hidden = false;
};

// ---- Demo menu ----
const demos = window.DEMOS;
let current = window.initialDemo;
for (const [i, d] of demos.entries()) $('demo').add(new Option(d.title, String(i)));

function showDemo(index) {
  current = index;
  const d = demos[index];
  $('demo').value = String(index);
  document.title = d.title;
  $('count-label').textContent = d.optionLabel;
  const count = $('count');
  // An option is a number (piece count) or { value, label } (a building).
  count.replaceChildren(...d.options.map((o) => (typeof o === 'object' ? new Option(o.label, String(o.value)) : new Option(String(o), String(o)))));
  count.value = String(d.option);
  $('help-list').innerHTML = d.help.map((line) => `<li>${line}</li>`).join('');
  $('info').hidden = true;
  $('phone').hidden = !d.phone;
}
showDemo(current);

// Called from C once the demo has switched.
window.onDemoChanged = (index) => { if (index !== current) showDemo(index); };

$('demo').addEventListener('change', () => {
  const index = Number($('demo').value);
  showDemo(index);
  $('help').open = true;
  const url = new URL(location.href);
  url.searchParams.set('demo', demos[index].id);
  history.replaceState(null, '', url);
  window.demoReady.then(() => api.select(index, demos[index].option));
  canvas.focus();
});

function reset() {
  demos[current].option = Number($('count').value);
  window.demoReady.then(() => api.reset(Number($('count').value)));
  canvas.focus();
}
$('reset').addEventListener('click', reset);
$('count').addEventListener('change', reset);
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('mousedown', () => canvas.focus());

// ---- Phone link ----
const sig = new Signaling(config.relayUrl, 'host');
const link = new PeerLink(sig, 'host');
let connected = false;
let lastSeq = -1;
let routeText = '';
let phoneStreaming = false;

function showConnected() {
  const route = routeText ? `, ${routeText}` : '';
  setStatus(phoneStreaming ? `Phone connected${route}` : 'Phone connected, tap Start on the phone', 'on');
}

function setStatus(text, state = '') {
  $('phone-status').textContent = text;
  $('phone-dot').className = `dot ${state}`;
}

async function showQr(url) {
  await window.demoReady;
  const size = api.qrEncode(url);
  const qr = $('qr');
  if (!size) { qr.classList.add('hidden'); return; }
  const quiet = 2;
  const cells = size + 2 * quiet;
  const px = Math.max(2, Math.floor((168 * Math.min(devicePixelRatio || 1, 3)) / cells));
  qr.width = qr.height = cells * px;
  const ctx = qr.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, qr.width, qr.height);
  ctx.fillStyle = '#111';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (api.qrModule(x, y)) ctx.fillRect((x + quiet) * px, (y + quiet) * px, px, px);
    }
  }
  qr.classList.remove('hidden');
}

sig.addEventListener('room', (e) => {
  const q = new URLSearchParams({ room: e.detail.code });
  if (params.get('relay')) q.set('relay', params.get('relay'));
  const url = new URL(`controller.html?${q}`, location.href).href;
  showQr(url);
  const a = $('phone-link');
  a.href = url;
  a.textContent = url;
  if (!connected) setStatus('Scan to use your phone');
});

const relayErrors = {
  rooms: 'Too many open demo tabs on this network. Close others, retrying…',
  rate: 'Too many new rooms, retrying shortly…',
};
sig.addEventListener('error', (e) => {
  if (!connected) setStatus(relayErrors[e.detail.reason] || `Relay error: ${e.detail.reason}`, 'bad');
});
sig.addEventListener('close', () => {
  if (!connected) { $('qr').classList.add('hidden'); setStatus('Reaching the relay…'); }
});

link.addEventListener('open', async () => {
  connected = true;
  lastSeq = -1;
  routeText = '';
  showConnected();
  $('calibrate').hidden = false;
  $('qr').classList.add('hidden');
  routeText = describeRoute(await link.routeType());
  if (connected) showConnected();
});

function phoneGone(text) {
  connected = false;
  phoneStreaming = false;
  $('calibrate').hidden = true;
  $('qr').classList.remove('hidden');
  setStatus(text, 'bad');
  api?.disconnected();
}
// "disconnected" is often a short network hiccup that WebRTC recovers from by itself, so wait
// before giving up on the phone. "failed" makes the link retry with a fresh connection.
let unstableTimer = null;
link.addEventListener('state', (e) => {
  const state = e.detail;
  if (state === 'connected') {
    clearTimeout(unstableTimer);
    unstableTimer = null;
    if (connected) showConnected();
  } else if (state === 'disconnected' && connected) {
    setStatus('Phone connection unstable, waiting…', 'bad');
    clearTimeout(unstableTimer);
    unstableTimer = setTimeout(() => { if (connected) phoneGone('Phone disconnected. Scan again to reconnect.'); }, 10000);
  } else if ((state === 'failed' || state === 'closed') && connected) {
    clearTimeout(unstableTimer);
    phoneGone(state === 'failed' ? 'Phone link failed, retrying…' : 'Phone disconnected. Scan again to reconnect.');
  }
});
link.addEventListener('peer-left', () => phoneGone('Phone left. Scan again to reconnect.'));

link.addEventListener('pose', (e) => {
  if (!api) return;
  const a = new Float64Array(e.detail);
  // Unordered channel: ignore samples older than the newest one used.
  if (a[0] <= lastSeq) return;
  lastSeq = a[0];
  if (Number.isFinite(a[1]) && Number.isFinite(a[2]) && Number.isFinite(a[3])) api.orientation(a[1], a[2], a[3]);
  if (Number.isFinite(a[4]) && Number.isFinite(a[5]) && Number.isFinite(a[6])) api.move(a[4], a[5], a[6]);
});

link.addEventListener('control', (e) => {
  let msg;
  try { msg = JSON.parse(e.detail); } catch { return; }
  if (msg.type === 'calibrate') api?.calibrate();
  else if (msg.type === 'reset' && demos[current].phone) reset();
  else if (msg.type === 'hello') { phoneStreaming = !!msg.streaming; showConnected(); }
  else if (msg.type === 'ping') link.send('control', JSON.stringify({ type: 'pong', t: msg.t }));
});

$('calibrate').addEventListener('click', () => { api?.calibrate(); canvas.focus(); });

// Short haptic pulse on the phone when the spoon hits something.
window.onSpoonHit = (speed) => {
  if (connected) link.send('control', JSON.stringify({ type: 'buzz', ms: Math.round(Math.min(40, 8 + speed * 5)) }));
};

// Free the relay room right away when the page goes away.
addEventListener('pagehide', () => { sig.close(); link.pc?.close(); });
