// Runtime configuration. Pass ?relay=wss://... in the page URL to use another relay.
const params = new URLSearchParams(location.search);

export const config = {
  // Room relay for signaling (only SDP and ICE candidates pass through it). This is the
  // Cloudflare relay shared with the hockey and tennis games (paintbynumbers/ilmakiekko
  // tools/relay/worker.js).
  relayUrl: params.get('relay') || 'wss://ilmakiekko-relay.paintbynumbers.workers.dev',
  // STUN first. TURN servers added here are only used when a direct route fails.
  iceServers: [
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
    // { urls: 'turn:your.turn.server:3478', username: '...', credential: '...' },
  ],
};
