// WebRTC link between the desktop page (host) and the phone (controller).
// The host creates the offer and two data channels:
//   "pose"     unordered, no retransmits: the latest sample wins, a lost one is skipped.
//   "control"  reliable and ordered: hello, ping, calibrate, reset, haptics.
import { config } from './config.js';

export class PeerLink extends EventTarget {
  constructor(signaling, role) {
    super();
    this.sig = signaling;
    this.role = role;
    this.pc = null;
    this.channels = {};
    this.pendingIce = [];
    this.failures = 0;

    signaling.addEventListener('peer-joined', () => { if (role === 'host') this.start(); });
    signaling.addEventListener('peer-left', () => this.emit('peer-left'));
    signaling.addEventListener('signal', (e) => this.onSignal(e.detail.data));
  }

  newPc() {
    if (this.pc) this.pc.close();
    this.channels = {};
    this.pendingIce = [];
    const pc = new RTCPeerConnection({ iceServers: config.iceServers });
    this.pc = pc;
    pc.onicecandidate = (e) => { if (e.candidate) this.sig.send({ ice: e.candidate }); };
    pc.onconnectionstatechange = () => {
      if (pc !== this.pc) return;
      this.emit('state', pc.connectionState);
      if (pc.connectionState === 'connected') this.failures = 0;
      if (pc.connectionState === 'failed') {
        this.failures += 1;
        // Retry with fresh ICE gathering a couple of times, then give up.
        if (this.role === 'host' && this.failures < 3) setTimeout(() => this.start(), 500);
      }
    };
    pc.ondatachannel = (e) => this.setupChannel(e.channel);
    return pc;
  }

  async start() {
    const pc = this.newPc();
    this.setupChannel(pc.createDataChannel('pose', { ordered: false, maxRetransmits: 0 }));
    this.setupChannel(pc.createDataChannel('control', { ordered: true }));
    await pc.setLocalDescription(await pc.createOffer());
    this.sig.send({ sdp: pc.localDescription });
  }

  async onSignal(data) {
    if (data.sdp) {
      if (data.sdp.type === 'offer') {
        const pc = this.newPc();
        await pc.setRemoteDescription(data.sdp);
        await pc.setLocalDescription(await pc.createAnswer());
        this.sig.send({ sdp: pc.localDescription });
      } else if (this.pc) {
        await this.pc.setRemoteDescription(data.sdp);
      }
      for (const c of this.pendingIce.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
    } else if (data.ice) {
      if (this.pc && this.pc.remoteDescription) await this.pc.addIceCandidate(data.ice).catch(() => {});
      else this.pendingIce.push(data.ice);
    }
  }

  setupChannel(ch) {
    ch.binaryType = 'arraybuffer';
    this.channels[ch.label] = ch;
    ch.onopen = () => {
      if (this.channels.pose?.readyState === 'open' && this.channels.control?.readyState === 'open') this.emit('open');
    };
    ch.onclose = () => this.emit('channel-close', ch.label);
    ch.onmessage = (e) => this.emit(ch.label, e.data);
  }

  send(label, data) {
    const ch = this.channels[label];
    if (!ch || ch.readyState !== 'open') return false;
    // Never let pose samples queue up: drop this one if the buffer is filling.
    if (label === 'pose' && ch.bufferedAmount > 4096) return false;
    ch.send(data);
    return true;
  }

  // Which network path ICE picked: "host" (same network), "srflx" (via STUN), "relay" (TURN).
  async routeType() {
    if (!this.pc) return null;
    const stats = await this.pc.getStats();
    let pair = null;
    stats.forEach((s) => { if (s.type === 'transport' && s.selectedCandidatePairId) pair = stats.get(s.selectedCandidatePairId); });
    if (!pair) stats.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
    if (!pair) return null;
    return { local: stats.get(pair.localCandidateId)?.candidateType, remote: stats.get(pair.remoteCandidateId)?.candidateType };
  }

  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}

export function describeRoute(r) {
  if (!r) return 'connected';
  if (r.local === 'relay' || r.remote === 'relay') return 'via TURN relay';
  if ([r.local, r.remote].some((c) => c === 'srflx' || c === 'prflx')) return 'direct (via STUN)';
  return 'direct (local network)';
}

// Pose sample, phone -> desktop: 7 float64 values.
//   0 seq, 1-3 orientation alpha/beta/gamma (deg, NaN until the sensor reports),
//   4-6 estimated movement of the phone since calibration, meters: right, up, forward
export const POSE_FIELDS = 7;
