// Signaling client for the room relay (paintbynumbers/ilmakiekko tools/relay/worker.js),
// the same approach as paintbynumbers/tennis. Only SDP and ICE candidates pass through it;
// phone input goes peer to peer over WebRTC.
//
// Relay protocol (JSON text frames, one WebSocket per client):
//   host:  GET /ws             -> send {"t":"create","name","password","unlisted"}
//                                 <- {"t":"created","code":"ABCDEF"}
//   phone: GET /ws?code=ABCDEF -> send {"t":"join","password"}
//                                 <- {"t":"joined","name"} or {"t":"error","reason"}
//   both:  {"t":"signal","data":"<string, max 1024 chars>"} forwarded to the other side
//   relay -> host {"t":"peer","on":1} when the phone joins; {"t":"left"} when the other side closes.
//
// SDP can exceed the 1024 character limit, so payloads are split into "id|index|count|piece"
// chunks and reassembled on the other side.
//
// Events: 'room' {code} (host), 'peer-joined', 'peer-left', 'signal' {data}, 'error' {reason},
//         'open', 'close'.
const CHUNK = 900;

export class Signaling extends EventTarget {
  constructor(baseUrl, role, code = null) {
    super();
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.role = role;
    this.code = code;
    this.closed = false;
    this.ready = false;
    this.queue = [];
    this.partial = new Map();
    this.nextId = 1;
    this.retryMs = 1500;
    this.connect();
  }

  connect() {
    const url = this.role === 'host' ? `${this.baseUrl}/ws` : `${this.baseUrl}/ws?code=${encodeURIComponent(this.code)}`;
    this.ready = false;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      if (this.role === 'host') ws.send(JSON.stringify({ t: 'create', name: 'sugarbowl', password: '', unlisted: 1 }));
      else ws.send(JSON.stringify({ t: 'join', password: '' }));
      this.emit('open');
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.t === 'created') { this.code = m.code; this.markReady(); this.emit('room', { code: m.code }); }
      else if (m.t === 'joined') { this.markReady(); }
      else if (m.t === 'peer') { this.emit('peer-joined'); }
      else if (m.t === 'left') { this.emit('peer-left'); }
      else if (m.t === 'signal') { this.onChunk(m.data); }
      else if (m.t === 'error') { this.lastError = m.reason; this.emit('error', { reason: m.reason }); }
    };
    ws.onclose = () => {
      if (ws !== this.ws) return;
      this.ready = false;
      this.emit('close');
      if (this.closed) return;
      // "gone": the desktop page's room no longer exists; it shows a new QR code.
      if (this.lastError === 'gone') return;
      setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 15000);
    };
  }

  markReady() {
    this.ready = true;
    this.retryMs = 1500;
    this.lastError = null;
    for (const m of this.queue.splice(0)) this.ws.send(m);
  }

  send(data) {
    const text = JSON.stringify(data);
    const id = (this.nextId++).toString(36);
    const count = Math.ceil(text.length / CHUNK) || 1;
    for (let i = 0; i < count; i++) {
      const frame = JSON.stringify({ t: 'signal', data: `${id}|${i}|${count}|${text.slice(i * CHUNK, (i + 1) * CHUNK)}` });
      if (this.ready) this.ws.send(frame);
      else this.queue.push(frame);
    }
  }

  onChunk(raw) {
    const m = /^([0-9a-z]+)\|(\d+)\|(\d+)\|([\s\S]*)$/.exec(raw);
    if (!m) return;
    const [, id, i, count, piece] = m;
    let p = this.partial.get(id);
    if (!p) { p = { parts: [], got: 0 }; this.partial.set(id, p); }
    if (p.parts[+i] === undefined) { p.parts[+i] = piece; p.got++; }
    if (p.got < +count) return;
    this.partial.delete(id);
    let data;
    try { data = JSON.parse(p.parts.join('')); } catch { return; }
    this.emit('signal', { data });
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  close() { this.closed = true; this.ws.close(); }
}
