// Estimates how far the phone has moved (right, up, forward) since calibration, from the
// motion sensors. Runs on the phone at the sensor rate.
//
// A phone measures acceleration, not position, so position comes from integrating twice:
//   - Acceleration (gravity already removed by the OS) is turned into world coordinates with
//     the phone's orientation, so "up" and "forward" mean the same thing however it is held.
//   - Velocity is integrated without any leak during a movement. A leak makes the braking at
//     the end of a move outweigh the start, so the estimate swings back past where it began.
//   - Instead, velocity is reset to zero whenever the phone is held still for a moment (low
//     acceleration and low rotation rate). This "zero velocity update" stops drift between moves.
//   - The result is clamped to a working range, like the edge of a mouse pad: pushing past the
//     edge and coming back recenters it.
//
// Coordinates: earth frame x east, y north, z up (W3C DeviceOrientation). The output axes are
// the phone's right and top directions at calibration, flattened to horizontal, plus world up.

export const MOVE = {
  stillAccel: 0.35,   // m/s², below this ...
  stillRotation: 35,  // deg/s, ... and below this the phone counts as still
  stillTime: 0.06,    // s of stillness before velocity is zeroed
  maxSpeed: 2.5,      // m/s, cap on the estimated speed
  longMove: 1.2,      // s; a movement longer than this starts leaking velocity (drift guard)
  range: { right: [-0.35, 0.35], up: [-0.35, 0.3], forward: [-0.35, 0.35] }, // m
};

const D = Math.PI / 180;

function qmul(a, b) {
  return [
    a[3] * b[0] + b[3] * a[0] + a[1] * b[2] - a[2] * b[1],
    a[3] * b[1] + b[3] * a[1] + a[2] * b[0] - a[0] * b[2],
    a[3] * b[2] + b[3] * a[2] + a[0] * b[1] - a[1] * b[0],
    a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
  ];
}
const qaxis = (x, y, z, angle) => { const s = Math.sin(angle / 2); return [x * s, y * s, z * s, Math.cos(angle / 2)]; };

// Device -> earth rotation from W3C orientation angles (degrees, intrinsic Z-X'-Y'').
export function quatFromOrientation(alpha, beta, gamma) {
  return qmul(qmul(qaxis(0, 0, 1, alpha * D), qaxis(1, 0, 0, beta * D)), qaxis(0, 1, 0, gamma * D));
}

export function rotate(q, v) {
  // v + 2 * cross(q.xyz, cross(q.xyz, v) + w * v)
  const [x, y, z, w] = q;
  const cx = y * v[2] - z * v[1] + w * v[0];
  const cy = z * v[0] - x * v[2] + w * v[1];
  const cz = x * v[1] - y * v[0] + w * v[2];
  return [v[0] + 2 * (y * cz - z * cy), v[1] + 2 * (z * cx - x * cz), v[2] + 2 * (x * cy - y * cx)];
}

const clamp = (v, [lo, hi]) => Math.min(hi, Math.max(lo, v));
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a) => Math.hypot(a[0], a[1], a[2]);

function horizontal(v, fallback) {
  const n = Math.hypot(v[0], v[1]);
  return n > 0.2 ? [v[0] / n, v[1] / n, 0] : fallback;
}

export class MotionTracker {
  constructor() {
    this.q = null;
    this.axes = null;
    this.sign = 1;         // -1 if the platform reports acceleration with flipped signs
    this.signVotes = 0;
    this.calibrate();
  }

  setOrientation(alpha, beta, gamma) {
    this.q = quatFromOrientation(alpha, beta, gamma);
    if (!this.axes) this.setAxes();
  }

  // Zero the position and take the current pose as "right" and "forward".
  calibrate() {
    this.move = [0, 0, 0]; // right, up, forward
    this.vel = [0, 0, 0];  // earth frame
    this.stillFor = 0;
    this.movingFor = 0;
    this.axes = null;
    if (this.q) this.setAxes();
  }

  setAxes() {
    const right = horizontal(rotate(this.q, [1, 0, 0]), [1, 0, 0]);
    // forward = phone top, flattened; if the phone is upright use up x right instead
    const forward = horizontal(rotate(this.q, [0, 1, 0]), [-right[1], right[0], 0]);
    this.axes = { right, forward };
  }

  // acc: acceleration without gravity, accG: with gravity (both device frame, m/s²),
  // rotationRate: deg/s, dt: s. Returns [right, up, forward] in meters.
  update(acc, accG, rotationRate, dt) {
    if (!this.q || !acc || dt <= 0) return this.move;

    // Learn the sign convention from gravity: with the right signs, the gravity part of the
    // reading points up in the earth frame.
    if (accG) {
      const g = [accG[0] - acc[0], accG[1] - acc[1], accG[2] - acc[2]];
      if (len(g) > 5) {
        this.signVotes = Math.max(-50, Math.min(50, this.signVotes + (rotate(this.q, g)[2] >= 0 ? 1 : -1)));
        this.sign = this.signVotes >= 0 ? 1 : -1;
      }
    }

    const a = rotate(this.q, acc).map((c) => c * this.sign);
    const rot = rotationRate ? Math.hypot(rotationRate[0] || 0, rotationRate[1] || 0, rotationRate[2] || 0) : 0;
    const still = len(a) < MOVE.stillAccel && rot < MOVE.stillRotation;
    if (still) { this.stillFor += dt; this.movingFor = 0; } else { this.stillFor = 0; this.movingFor += dt; }

    if (this.stillFor >= MOVE.stillTime) {
      this.vel = [0, 0, 0];
    } else {
      for (let i = 0; i < 3; i++) this.vel[i] += a[i] * dt;
      if (this.movingFor > MOVE.longMove) {
        const k = Math.exp(-2 * dt);
        this.vel = this.vel.map((c) => c * k);
      }
      const speed = len(this.vel);
      if (speed > MOVE.maxSpeed) this.vel = this.vel.map((c) => (c * MOVE.maxSpeed) / speed);
    }

    const step = this.vel.map((c) => c * dt);
    this.move[0] = clamp(this.move[0] + dot(step, this.axes.right), MOVE.range.right);
    this.move[1] = clamp(this.move[1] + step[2], MOVE.range.up);
    this.move[2] = clamp(this.move[2] + dot(step, this.axes.forward), MOVE.range.forward);
    return this.move;
  }
}
