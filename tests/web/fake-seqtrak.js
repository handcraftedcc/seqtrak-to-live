// A simulated SEQTRAK that also runs in the browser, for trying the page without one.
// It answers like the real unit: silent clamping, sparse drums, lost messages.

const split14 = (value) => [value >> 7, value & 127];
const text = (value) => [0, ...value.slice(0, 7)].map((c) => (c ? c.charCodeAt(0) : 0));

export class FakeSeqtrak {
  constructor({ tempo = 120, loss = 0.05, startDelay = 25, playsAt = tempo } = {}) {
    Object.assign(this, { tempo, loss, startDelay, playsAt });
    this.types = [1, 1, 1, 1, 1, 1, 1, 2, 2, 4, 5];
    this.steps = this.types.map(() => [16, 16, 16]);
    this.notes = {}; // "track,pattern" -> [[tick, pitch, velocity, gate]]
    this.scenes = {}; // index -> [patterns, mutes]
    this.selected = this.types.map(() => 0);
    this.muted = this.types.map(() => false);
    this.key = 64; // C
    this.pads = [60, 62, 63, 65, 67, 68, 70]; // the notes of the Synth keys
    this.playing = null; // start time while running
    this.hits = []; // {time, track} of every sound made
    this.timers = [];
    this.random = 1;
    this.input = { name: "SEQTRAK-1", state: "connected", open: async () => {}, onmidimessage: null };
    this.output = { name: "SEQTRAK-1", state: "connected", open: async () => {}, send: (message) => this.receive(message) };
  }

  chance() { this.random = (this.random * 16807) % 2147483647; return this.random / 2147483647; }

  emit(data, timeStamp = performance.now()) { this.input.onmidimessage?.({ data: new Uint8Array(data), timeStamp }); }

  receive(message) {
    const [first] = message;
    const kind = first & 0xf0;
    if (first === 0xfa) this.start();
    else if (kind === 0x90 || kind === 0x80) {
      const track = first & 15, sounding = this.hits.findLast((hit) => hit.track === track && hit.held);
      if (sounding) { sounding.held = false; sounding.off = performance.now(); }
      if (kind === 0x90 && !this.muted[track]) {
        this.hits.push({ time: performance.now(), track, pitch: message[1], velocity: message[2], held: true });
        this.emit(message);
      }
    }
    else if (first === 0xfc) { this.playing = null; this.timers.forEach(clearTimeout); this.timers = []; }
    else if ((first & 0xf0) === 0xb0) {
      if (message[1] !== 23) throw new Error("unexpected control change");
      this.muted[first & 15] = message[2] >= 64;
    } else if (message[2] === 0x30) {
      if (this.chance() < this.loss) return;
      const address = message.slice(6, 9), data = this.answer(address);
      if (data) setTimeout(() => this.emit([0xf0, 0x43, 0x10, 0x7f, 0x1c, 0x0c, ...address, ...data, 0xf7]), 1);
    } else if (message[2] === 0x10) {
      const [high, mid, low] = message.slice(6, 9);
      if (high !== 0x30 || low !== 0x0f || mid >> 4 !== 5) throw new Error("unexpected write");
      this.selected[mid & 15] = Math.min(message[9], 2);
    }
  }

  current(track) { return this.notes[`${track},${this.selected[track]}`] ?? []; }

  start() {
    // Starting takes a varying time, and the first beat is early by a few ms.
    const zero = performance.now() + this.startDelay + (this.chance() - 0.5) * 14, tick = 60000 / this.playsAt / 480;
    this.playing = zero;
    for (let t = 0; t < 11; t++) {
      if (this.muted[t]) continue;
      const loop = this.steps[t][this.selected[t]] * 120;
      for (let pass = 0; pass < 4; pass++) {
        for (const [at, pitch, velocity] of this.current(t)) {
          const time = zero + (at + pass * loop) * tick - (at + pass * loop < 240 ? 3 : 0);
          this.timers.push(setTimeout(() => {
            this.hits.push({ time, track: t });
            this.emit([0x90 | t, pitch, velocity], time);
          }, Math.max(0, time - performance.now())));
        }
      }
    }
  }

  answer([high, mid, low]) {
    const t = mid & 15;
    if (high === 0x01 && mid === 0x10 && low < 0x30) {
      return { 0x20: [this.playing ? 1 : 0], 0x17: [0], 0x15: [0], 0x16: text("Demo") }[low];
    }
    if (high === 0x01) return { 0x3c: [this.types[t]], 0x35: text(`Sound ${t + 1}`) }[low];
    if (high === 0x31) return low === 0x0d ? [this.types[t] === 1 ? 0 : 2] : [this.arpeggiator === t ? 1 : 0];
    if (high === 0x30 && mid === 0x40) return { 0x76: split14(this.tempo), 0x79: [0], 0x7c: split14(128), 0x7e: [this.scale], 0x7f: [this.key] }[low];
    if (high === 0x30 && mid === 0x4d) return [this.pads[low & 15]]; // the same in all eight scales here
    if (high === 0x30) {
      if (low === 0) return [100];
      if (low === 0x0f) return [this.selected[t]];
      if (low === 0x29) return [this.muted[t] ? 125 : 0];
      return split14(this.steps[t][(low - 0x16) / 2]);
    }
    if (high === 0x71) {
      const scene = this.scenes[low];
      return scene ? [0, 0, ...scene[0], 0, ...scene[1], ...new Array(8).fill(0)] : [];
    }
    if (high === 0x70) {
      if (this.types[t] !== 1) return null;
      if (mid >> 4 === 6) return [0];
      const note = this.current(t).find(([tick]) => (tick + 60) / 120 >> 0 === low);
      return note ? [note[1], note[2], 0, note[0] - low * 120 + 60, ...split14(note[3])] : [];
    }
    const track = (mid >> 4) + (high === 0x75 ? 7 : 0);
    if (track < 7 && this.types[track] === 1) return null; // step tracks have no event list here
    const note = [...this.current(track)].sort((a, b) => a[0] - b[0])[((mid & 7) << 7) | low];
    return note ? [...split14(note[0]), 0, note[1], note[2], 0, ...split14(note[3])] : [];
  }
}

/** Four bars of something to look at. */
export function demoProject(unit) {
  const every = (step, count, pitch = 60, velocity = 100) => Array.from({ length: count }, (_, n) => [n * step, pitch, velocity, 120]);
  Object.assign(unit.notes, {
    "0,0": every(480, 4), "0,1": every(240, 8), "1,0": [[480, 60, 110, 120], [1440, 60, 110, 120]],
    "3,0": every(120, 16, 60, 70), "3,1": every(240, 8, 60, 80),
    "7,0": every(480, 4, 48), "7,1": [[0, 50, 90, 960], [960, 53, 90, 960]], "9,0": [[0, 60, 80, 1900], [0, 64, 80, 1900]],
  });
  unit.scenes = { 0: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0]], 1: [[1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], new Array(11).fill(0)] };
  return unit;
}
