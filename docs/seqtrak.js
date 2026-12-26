// Talks to a SEQTRAK over Web MIDI and reads the project loaded on it.
// Protocol facts come from https://github.com/jaeggerr/seqtrak-docs (MIT).
// An address is [high, mid, low]. Tracks and patterns are 0-based here.

import { scaleOf } from "./notes.js";

export const TRACK_NAMES = [
  "KICK", "SNARE", "CLAP", "HAT 1", "HAT 2", "PERC 1", "PERC 2",
  "SYNTH 1", "SYNTH 2", "DX", "SAMPLER",
];
export const TYPE_NAMES = { 1: "Drum", 2: "Synth", 3: "DrumKit", 4: "DX", 5: "Sampler" };
const DRUM_TRACKS = 7; // where events are read from depends on the track, not on its type
/** Drum tracks can also hold these, since OS 2.00. Always go by the type, not the track. */
export const TYPE_DRUM = 1, TYPE_DRUMKIT = 3, TYPE_SAMPLER = 5;
const PATTERNS = 6, SCENES = 16, TICKS_PER_STEP = 120, CENTRED_MICRO_TIMING = 60;

export const START = [0xfa], STOP = [0xfc];
const HEADER = [0x7f, 0x1c, 0x0c];

const PROJECT_NUMBER = [0x01, 0x10, 0x15], PROJECT_NAME = [0x01, 0x10, 0x16];
const GENERAL_MODE = [0x01, 0x10, 0x17]; // 0 normally, 2 in Song mode
const SEQUENCER_STATUS = [0x01, 0x10, 0x20]; // 1 while playing
const TEMPO = [0x30, 0x40, 0x76], SWING = [0x30, 0x40, 0x7c]; // swing is centred on 128
const SCALE = [0x30, 0x40, 0x7e], KEY = [0x30, 0x40, 0x7f]; // one of eight scales; the key is C at 64
const scaleNote = (scale, pad) => [0x30, 0x4d, (scale << 4) | pad];
const PATTERN_SELECT_MODE = [0x30, 0x40, 0x79]; // 1 unlocks patterns 4-6

const trackType = (t) => [0x01, 0x10 | t, 0x3c];
const soundName = (t) => [0x01, 0x10 | t, 0x35];
const trackVolume = (t) => [0x30, 0x50 | t, 0x00];
const selectedPattern = (t) => [0x30, 0x50 | t, 0x0f];
const patternSteps = (t, n) => [0x30, 0x50 | t, 0x16 + 2 * n];
const arpeggiator = (t) => [0x31, 0x50 | t, 0x01]; // SYNTH 1, SYNTH 2 and DX only
const triggerMode = (t) => [0x31, 0x10 | t, 0x0d]; // 0 plays to the end, ignoring note length
const trackMute = (t) => [0x30, 0x50 | t, 0x29];
const scene = (n) => [0x71, 0x40, n];
// These two answer for the selected pattern: steps for Drum tracks, events for the rest.
const stepNote = (t, step) => [0x70, 0x40 | t, step];
const stepCondition = (t, step) => [0x70, 0x60 | t, step];
const eventAt = (t, n) => (t < DRUM_TRACKS ? [0x25, (t << 4) | (n >> 7), n & 127]
  : [0x75, ((t - DRUM_TRACKS) << 4) | (n >> 7), n & 127]);

const request = (address) => [0xf0, 0x43, 0x30, ...HEADER, ...address, 0xf7];
const change = (address, ...data) => [0xf0, 0x43, 0x10, ...HEADER, ...address, ...data, 0xf7];
/** CC 23 on the track's channel, the mute control Yamaha documents. */
const muteMessage = (t, muted) => [0xb0 | t, 23, muted ? 127 : 0];

const int7 = (data) => data.reduce((value, byte) => (value << 7) | byte, 0);

/** Text sent as groups of 8: a byte of high bits, then up to 7 characters. */
function packedText(data) {
  const out = [];
  for (let at = 0; at < data.length; at += 8) {
    for (let n = 1; n < 8 && at + n < data.length; n++) {
      out.push(data[at + n] | (((data[at] >> (7 - n)) & 1) << 7));
    }
  }
  const end = out.indexOf(0);
  return new TextDecoder().decode(new Uint8Array(end < 0 ? out : out.slice(0, end)))
    .replace(/[\x00-\x1f\x7f]/g, "").trim(); // a Live Set cannot hold control characters
}

/** A problem worth showing to the user as is. */
export class SeqtrakError extends Error {}

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export function stopIfCancelled(signal) {
  if (signal?.aborted) throw new SeqtrakError("Cancelled.");
}

/** Request and reply over one MIDI input and output. */
export class Link {
  // The unit occasionally drops a request, so silence is retried.
  static WINDOW = 8;
  static TIMEOUT = 300;
  static TRIES = 5;

  constructor(input, output) {
    this.output = output;
    this.waiting = new Map(); // address key -> resolve
    this.held = null; // the note this page is playing
    this.onNote = null; // ({channel, pitch, time}) for each note the unit plays
    input.onmidimessage = ({ data, timeStamp }) => {
      if (data[0] === 0xf0) this.#receive(data);
      else if ((data[0] & 0xf0) === 0x90 && data[2]) {
        this.onNote?.({ channel: data[0] & 15, pitch: data[1], time: timeStamp });
      }
    };
  }

  send(message) { this.output.send(message); }

  #receive(data) {
    if (data.length < 10 || data[1] !== 0x43 || (data[2] & 0xf0) !== 0x10) return;
    if (HEADER.some((byte, n) => data[3 + n] !== byte)) return;
    this.waiting.get(data.slice(6, 9).join())?.([...data.slice(9, -1)]);
  }

  async #one(address) {
    const key = address.join();
    try {
      for (let n = 0; n < Link.TRIES; n++) {
        let timer;
        const reply = await new Promise((resolve) => {
          this.waiting.set(key, resolve);
          timer = setTimeout(resolve, Link.TIMEOUT, null);
          this.send(request(address));
        });
        clearTimeout(timer);
        if (reply) return reply;
      }
      return null;
    } finally { this.waiting.delete(key); }
  }

  /** Data for each address, in order; null where the unit did not answer. */
  async ask(addresses) {
    const replies = new Array(addresses.length);
    let next = 0;
    await Promise.all(Array.from({ length: Link.WINDOW }, async () => {
      while (next < addresses.length) { const n = next++; replies[n] = await this.#one(addresses[n]); }
    }));
    return replies;
  }

  async need(address, what) {
    const [data] = await this.ask([address]);
    if (!data?.length) throw new SeqtrakError(`The SEQTRAK did not report ${what}. Try again.`);
    return data;
  }

  /** Fail early, with a useful message, unless the unit answers and is stopped. */
  async checkReady() {
    const [status, mode] = await this.ask([SEQUENCER_STATUS, GENERAL_MODE]);
    if (!status && !mode) {
      throw new SeqtrakError("The SEQTRAK is not answering. Check that it is on, and close the SEQTRAK app.");
    }
    if (status?.[0]) throw new SeqtrakError("The SEQTRAK is playing. Stop it and try again.");
    if (mode?.[0]) {
      throw new SeqtrakError("The SEQTRAK is in Song or Scene mode. Leave it (hold ALL and press PROJECT) and try again.");
    }
  }

  /** The unit clamps a bad selection silently, so confirm it. */
  async select(track, pattern) {
    for (let n = 0; n < 3; n++) {
      this.send(change(selectedPattern(track), pattern));
      await sleep(20);
      const [now] = await this.ask([selectedPattern(track)]);
      if (now?.[0] === pattern) return true;
    }
    return false;
  }

  noteOn(track, pitch, velocity) {
    this.held = [0x80 | track, pitch, 64];
    this.send([0x90 | track, pitch, velocity]);
  }

  noteOff() {
    if (this.held) this.send(this.held);
    this.held = null;
  }

  mute(track, muted) { this.send(muteMessage(track, muted)); }

  /** What recording changes: every track's mute and selected pattern. */
  async readSetup() {
    const tracks = TRACK_NAMES.map((_, t) => t);
    const replies = await this.ask([...tracks.map(trackMute), ...tracks.map(selectedPattern)]);
    if (replies.some((data) => !data?.length)) {
      throw new SeqtrakError("The SEQTRAK did not report its mutes and patterns. Try again.");
    }
    return tracks.map((t) => ({ muted: replies[t][0] !== 0, selected: replies[tracks.length + t][0] }));
  }

  /** Send-only, so that it also works while the page is closing. */
  restoreNow(setup) {
    this.noteOff();
    this.send(STOP);
    setup.forEach(({ muted, selected }, t) => {
      this.send(change(selectedPattern(t), selected));
      this.mute(t, muted);
    });
  }

  /** Put the setup back and check it. Returns whether that worked. */
  async restore(setup) {
    for (let n = 0; n < 3; n++) {
      try {
        this.restoreNow(setup);
        await sleep(50);
        const now = await this.readSetup();
        if (now.every((state, t) => state.muted === setup[t].muted && state.selected === setup[t].selected)) return true;
      } catch { /* unplugged or silent: the caller reports it */ }
    }
    return false;
  }

  /** Whether the unit still holds the scanned project, as far as a quick look can tell. */
  async stillHolds(project) {
    const [number, tempo] = await this.ask([PROJECT_NUMBER, TEMPO]);
    return number?.[0] === project.number && Boolean(tempo) && int7(tempo) === project.tempo;
  }
}

export const NOT_RESTORED = "The SEQTRAK's mutes or selected patterns could not be put back. Check them on the unit.";

/**
 * Reads the loaded project. Reading an unselected pattern means selecting it
 * first, so this moves each track's selection and puts it back. It never
 * changes notes or sounds.
 */
export async function readProject(link, progress = () => {}, signal) {
  progress("Connecting to the SEQTRAK", 0);
  await link.checkReady();
  progress("Reading track settings", 0.05);

  const tracks = TRACK_NAMES.map((_, t) => t);
  const number = await link.need(PROJECT_NUMBER, "the project number");
  const tempo = await link.need(TEMPO, "the tempo");
  const mode = await link.need(PATTERN_SELECT_MODE, "the pattern mode");
  const [name, swing, scale, key] = await link.ask([PROJECT_NAME, SWING, SCALE, KEY]);
  const pads = scale ? await link.ask(Array.from({ length: 7 }, (_, pad) => scaleNote(scale[0], pad))) : [null];
  const reachable = mode[0] === 1 ? PATTERNS : 3;
  const project = {
    number: number[0], name: packedText(name ?? []), tempo: int7(tempo),
    swing: swing ? int7(swing) - 128 : 0, scale: key && pads.every(Boolean) ? scaleOf(key[0] - 64, pads.map(([note]) => note)) : null,
    tracks: [], scenes: [], warnings: [],
  };

  (await link.ask(Array.from({ length: SCENES }, (_, n) => scene(n)))).forEach((data, n) => {
    if (!data) project.warnings.push(`Scene ${n + 1} did not answer and was skipped.`);
    else if (data.length >= 25) project.scenes.push({ index: n, patterns: data.slice(2, 13), mutes: data.slice(14, 25) });
  });

  const setup = await link.readSetup();
  for (const t of tracks) {
    const [type, sound, volume, trigger, ...steps] = await link.ask([
      trackType(t), soundName(t), trackVolume(t), triggerMode(t), ...Array.from({ length: reachable }, (_, n) => patternSteps(t, n)),
    ]);
    if (!type?.length || !volume?.length || steps.some((data) => !data?.length)) {
      throw new SeqtrakError(`The SEQTRAK did not report the settings of ${TRACK_NAMES[t]}. Try again.`);
    }
    project.tracks.push({
      index: t, name: TRACK_NAMES[t], type: type[0], sound: packedText(sound ?? []), volume: volume[0], ...setup[t],
      // A kit does not say so here, but on a real unit its sounds ignored the note length.
      oneShot: type[0] === TYPE_DRUMKIT || (trigger ? trigger[0] === 0 : type[0] === TYPE_DRUM), arpeggiator: false,
      patterns: steps.map((data, n) => ({
        index: n, steps: Math.min(128, Math.max(1, int7(data))), notes: [],
        otherEvents: 0, retriggers: 0, conditions: 0, unread: 0,
      })),
    });
  }

  const melodic = [7, 8, 9];
  (await link.ask(melodic.map(arpeggiator))).forEach((data, n) => { project.tracks[melodic[n]].arpeggiator = data?.[0] === 1; });

  let moved = false, failure = null;
  try {
    for (const track of project.tracks) {
      // The selected pattern first: a track with one pattern is never touched.
      const order = [...track.patterns].sort((a, b) => (b.index === track.selected) - (a.index === track.selected) || a.index - b.index);
      for (const [done, pattern] of order.entries()) {
        stopIfCancelled(signal);
        progress(`Reading ${track.name} pattern ${pattern.index + 1}`, 0.1 + (0.9 * (track.index + done / reachable)) / tracks.length);
        if (pattern.index !== track.selected) {
          moved = true;
          if (!(await link.select(track.index, pattern.index))) {
            throw new SeqtrakError(`Could not select ${track.name} pattern ${pattern.index + 1}.`);
          }
        }
        if (track.type === TYPE_DRUM && track.index < DRUM_TRACKS) await readSteps(link, track.index, pattern);
        else await readEvents(link, track.index, pattern);
        // Notes past the end stay stored when a pattern is shortened, but never play.
        pattern.notes = pattern.notes.filter((note) => note.tick < pattern.steps * TICKS_PER_STEP);
        if (pattern.unread) {
          project.warnings.push(`${track.name} pattern ${pattern.index + 1}: ${pattern.unread} positions did not answer, so notes may be missing.`);
        }
      }
    }
  } catch (error) {
    failure = error;
  }
  if (moved && !(await link.restore(setup))) {
    if (failure) failure = new SeqtrakError(`${failure.message} ${NOT_RESTORED}`);
    else project.warnings.push(NOT_RESTORED);
  }
  if (failure) throw failure;

  if (reachable < PATTERNS && project.scenes.some((s) => s.patterns.some((n) => n >= reachable))) {
    project.warnings.push("Some scenes use patterns 4-6, but the project is in 3-pattern mode, so those were not read. Switch the unit to 6 patterns and scan again.");
  }
  for (const track of project.tracks) {
    if (!track.volume && track.patterns.some((p) => p.notes.length)) {
      project.warnings.push(`${track.name} has its volume at 0, so its audio will be silent.`);
    }
  }
  return project;
}

async function readSteps(link, track, pattern) {
  const replies = await link.ask(Array.from({ length: pattern.steps }, (_, step) => stepNote(track, step)));
  const used = [];
  replies.forEach((data, step) => {
    if (!data) pattern.unread++;
    else if (data.length >= 6) {
      const [pitch, velocity, retrigger, micro] = data;
      const tick = step * TICKS_PER_STEP + micro - CENTRED_MICRO_TIMING;
      pattern.notes.push({ tick, pitch, velocity, gate: Math.max(1, int7(data.slice(4, 6))) });
      if (retrigger) pattern.retriggers++;
      used.push(stepCondition(track, step));
    }
  });
  pattern.conditions = (await link.ask(used)).filter((data) => data?.[0]).length;
}

async function readEvents(link, track, pattern) {
  const BATCH = 16, MOST = 2048; // a longer list is not a real pattern
  for (let at = 0; at < MOST; at += BATCH) {
    const replies = await link.ask(Array.from({ length: BATCH }, (_, n) => eventAt(track, at + n)));
    let found = false;
    for (const data of replies) {
      if (!data) pattern.unread++;
      else if (data.length >= 8) {
        found = true;
        if (data[2]) pattern.otherEvents++;
        else pattern.notes.push({ tick: int7(data.slice(0, 2)), pitch: data[3], velocity: data[4], gate: Math.max(1, int7(data.slice(6, 8))) });
      }
    }
    if (!found) break; // the list is dense, so a whole empty batch is the end
  }
  pattern.notes.sort((a, b) => a.tick - b.tick || a.pitch - b.pitch);
}
