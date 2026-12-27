// Records patterns one at a time from the SEQTRAK's USB audio.
import { NOT_RESTORED, SeqtrakError, START, STOP, TRACK_NAMES, TYPE_DRUM, TYPE_DRUMKIT, sleep, stopIfCancelled } from "./seqtrak.js";
import { noteName } from "./notes.js";
import { comesBack, cutLoop, firstOnset, fitStart, hasDropout, median, peak } from "./align.js";

const SILENCE = 0.0005; // about -66 dB
const LEAD = 0.25; // seconds of quiet before starting
const SPARE = 0.4; // seconds kept around the pass we use, more than any latency
const PRE_ROLL = 0.001; // the unit wavers by under a millisecond; never cut into a first hit
const START_DELAY = 25; // ms from sending Start to beat 0, give or take 10

/**
 * Audio straight from the input, as {end, channels, stamp} blocks. The Web Audio
 * path below follows the clock of the speakers instead of the SEQTRAK's. To keep
 * up it now and then adds or drops a buffer, which moved whole takes by 10 ms.
 */
class DirectInput {
  static available = () => "MediaStreamTrackProcessor" in globalThis;

  constructor(track) {
    this.reader = new MediaStreamTrackProcessor({ track, maxBufferSize: 200 }).readable.getReader();
    this.end = 0;
    this.expected = null; // the next timestamp, in microseconds
  }

  async next() {
    const { value, done } = await this.reader.read();
    if (done) return null;
    const { numberOfFrames: frames, numberOfChannels: count, sampleRate: rate, timestamp } = value;
    const channels = [0, Math.min(1, count - 1)].map((planeIndex) => {
      const out = new Float32Array(frames);
      value.copyTo(out, { planeIndex, format: "f32-planar" });
      return out;
    });
    value.close();
    // Lost audio shows as a jump in the timestamps. Count it, so that it is noticed.
    const late = this.expected === null ? 0 : timestamp - this.expected;
    if (late > 5000) this.end += Math.round((late / 1e6) * rate);
    this.expected = timestamp + (frames / rate) * 1e6;
    this.end += frames;
    return { end: this.end, channels, rate, stamp: timestamp / 1000 };
  }

  stop() { return this.reader.cancel().catch(() => {}); }
}

/** A running stereo input. Blocks arrive with the frame count at their end. */
export class AudioIn {
  static async open() {
    if (!navigator.mediaDevices?.getUserMedia) throw new SeqtrakError("This browser cannot record audio. Use Chrome or Edge.");
    const plain = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    const find = async () => (await navigator.mediaDevices.enumerateDevices())
      .find((d) => d.kind === "audioinput" && /seqtrak/i.test(d.label) && !["default", "communications"].includes(d.deviceId));
    let stream;
    try {
      let device = await find();
      if (!device) { // names stay hidden until the user allows an input
        (await navigator.mediaDevices.getUserMedia({ audio: plain })).getTracks().forEach((track) => track.stop());
        device = await find();
      }
      if (!device) throw new SeqtrakError("The SEQTRAK's audio input was not found. Connect it by USB and check that Windows or macOS lists it as an input.");
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...plain, deviceId: { exact: device.deviceId }, channelCount: { ideal: 2 }, sampleRate: { ideal: 44100 } },
      });
    } catch (error) {
      if (error.name === "NotAllowedError") throw new SeqtrakError("The browser was not allowed to record. Allow the microphone for this page, then try again.");
      if (error.name === "NotReadableError") throw new SeqtrakError("Another program is using the SEQTRAK's audio. Close it and try again.");
      throw error;
    }
    if (DirectInput.available()) {
      const direct = new DirectInput(stream.getAudioTracks()[0]);
      const first = await Promise.race([direct.next().catch(() => null), sleep(2000)]);
      if (first) return new AudioIn({ rate: first.rate, direct }, stream);
      stream.getTracks().forEach((track) => track.stop());
      throw new SeqtrakError("The SEQTRAK's audio did not start. Unplug it, plug it in again, and reload the page.");
    }
    const context = new AudioContext({ sampleRate: 44100, latencyHint: "playback" });
    try {
      await context.audioWorklet.addModule(new URL("./capture-worklet.js", import.meta.url));
      await context.resume();
      return new AudioIn({ rate: context.sampleRate, context }, stream);
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop());
      context.close();
      throw error;
    }
  }

  /** Whether the computer plays its own sounds through the SEQTRAK, which records them too. */
  static async hearsComputer() {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.some((d) => d.kind === "audiooutput" && d.deviceId === "default" && /seqtrak/i.test(d.label));
  }

  constructor({ rate, context, direct }, stream) {
    this.context = context;
    this.direct = direct;
    this.stream = stream;
    this.rate = rate;
    this.settings = { ...stream.getAudioTracks()[0].getSettings(), direct: Boolean(direct) };
    this.onBlock = null;
    if (direct) { this.#pump(); return; }
    this.source = context.createMediaStreamSource(stream);
    this.node = new AudioWorkletNode(context, "capture", { outputChannelCount: [2], channelCount: 2, channelCountMode: "explicit" });
    this.node.port.onmessage = ({ data }) => this.onBlock?.({ ...data, time: performance.now() });
    this.source.connect(this.node).connect(context.destination); // silent: it only keeps the node running
  }

  async #pump() {
    for (let block; (block = await this.direct.next().catch(() => null));) this.onBlock?.({ ...block, time: performance.now() });
  }

  /** Collects blocks until `done(seconds, block)` is true. Counts audio, not timers, so it works in a background tab. */
  collect(done, signal) {
    return new Promise((resolve, reject) => {
      const blocks = [];
      let seconds = 0, last = performance.now();
      const finish = (settle, value) => { clearInterval(watch); this.onBlock = null; settle(value); };
      const watch = setInterval(() => {
        if (signal?.aborted) finish(reject, new SeqtrakError("Cancelled."));
        else if (performance.now() - last > 3000) finish(reject, new SeqtrakError("The SEQTRAK's audio stopped arriving. Check the USB cable."));
      }, 100);
      this.onBlock = (block) => {
        last = block.time;
        blocks.push(block);
        seconds += block.channels[0].length / this.rate;
        if (signal?.aborted) finish(reject, new SeqtrakError("Cancelled."));
        else if (done(seconds, block)) finish(resolve, blocks);
      };
    });
  }

  close() {
    const stopped = this.direct ? this.direct.stop() : this.context.close();
    this.stream.getTracks().forEach((track) => track.stop());
    return stopped;
  }
}

function joinBlocks(blocks, rate) {
  const channels = [0, 1].map((c) => {
    const out = new Float32Array(blocks.reduce((sum, block) => sum + block.channels[c].length, 0));
    let at = 0;
    for (const block of blocks) { out.set(block.channels[c], at); at += block.channels[c].length; }
    return out;
  });
  const first = blocks[0].end - blocks[0].channels[0].length;
  // Blocks arrive late by a varying amount; the least late ones tie frames to the clock.
  const arrival = Math.min(...blocks.map((block) => block.time - ((block.end - first) / rate) * 1000));
  const gap = blocks.some((block, n) => n && block.end !== blocks[n - 1].end + block.channels[0].length);
  // Better: the time each block was captured. On a real SEQTRAK the arrival moved by 9 ms
  // in 2 of 15 takes, and this did not. Ignored if it follows some other clock.
  const captured = blocks[0].stamp === undefined ? null : median(blocks.map((block) => block.stamp - ((block.end - block.channels[0].length - first) / rate) * 1000));
  const stamped = captured !== null && Math.abs(captured - arrival) < 200;
  return { channels, zero: stamped ? captured : arrival, gap, arrival, stamped };
}

/** Lets the last sound fade, so the start of the next one is clear. */
async function ringOut(input, signal) {
  let quiet = 0;
  await input.collect((seconds, block) => {
    quiet = peak(block.channels) < 0.002 ? quiet + block.channels[0].length / input.rate : 0;
    return quiet > 0.15 || seconds > 4;
  }, signal);
}

/** One attempt at one pattern: two passes, of which the second is used. */
async function recordOnce(link, input, project, take, signal) {
  const { rate } = input, pattern = project.tracks[take.track].patterns[take.pattern];
  const pass = (take.beats * 60) / project.tempo;
  const notes = [];
  await ringOut(input, signal);

  link.onNote = (note) => { if (note.channel === take.track) notes.push(note); };
  let started = 0, blocks;
  try {
    blocks = await input.collect((seconds) => {
      if (!started && seconds >= LEAD) { started = performance.now(); link.send(START); }
      return started && performance.now() - started > (2 * pass + SPARE) * 1000 + START_DELAY && seconds > LEAD + 2 * pass + SPARE;
    }, signal);
  } finally {
    link.onNote = null;
    link.send(STOP);
  }

  const { channels, zero, gap, arrival, stamped } = joinBlocks(blocks, rate);
  const frameAt = (time) => Math.round(((time - zero) / 1000) * rate);
  const fit = fitStart(pattern, notes, project.tempo, started + START_DELAY, project.swing);
  const onset = firstOnset(channels, rate, frameAt(started));
  const start = fit ? fit.start : started + START_DELAY;
  const result = {
    ...take, rate, at: Math.round(started), fitted: Boolean(fit), spread: fit?.spread ?? 0, peak: peak(channels),
    // How long after the unit reports a note its sound turns up in the recording.
    latency: onset !== null && notes.length ? (onset - frameAt(notes[0].time)) / rate : null,
    latencies: onset === null ? [] : possibleLatencies(notes.map((note) => frameAt(note.time) / rate), onset / rate),
    notes: notes.length, zero, arrival, stamped,
  };
  // Keep only the second pass, with room to move it by the latency.
  const margin = Math.round(SPARE * rate), from = frameAt(start + pass * 1000);
  result.margin = Math.min(margin, from);
  result.raw = channels.map((channel) => channel.slice(from - result.margin, from + Math.round(pass * rate) + margin));
  result.dropped = gap || hasDropout(result.raw, rate);
  return result;
}

const plausible = (latency) => latency !== null && latency > -0.02 && latency < SPARE - 0.05;

/**
 * The delays a take may have, in seconds: from its first note to its first sound,
 * then from each later note, as the first ones may have been too quiet to hear.
 */
export function possibleLatencies(times, onset) {
  const found = [];
  let last = -Infinity;
  for (const time of times) {
    if (time - last < 0.02) continue; // the same chord
    last = time;
    if (plausible(onset - time)) found.push(onset - time);
  }
  return found;
}

const LATER = 0.005; // seconds a later note must fit better by to be preferred

/** How well a take fits a delay, and which of its possible delays fits best. */
function bestFit({ latency, latencies = [latency] }, seconds) {
  let best = null;
  for (const value of latencies.filter(plausible)) {
    const cost = Math.abs(value - seconds) + (value === latency ? 0 : LATER);
    if (!best || cost < best.cost) best = { value, cost };
  }
  return best;
}

const USUAL = 0.02; // seconds of delay to assume without a measurement to trust
const MOST = 0.1; // the longest delay to correct, measured with drums
const MOST_UNSURE = 0.03; // and without, as a slow attack can look like a delay

/**
 * One small correction, shared by all takes: the delay is the connection's, not the
 * sound's. Anything longer is left alone, for the user to check. `late`: it was longer.
 */
export function sessionLatency(recordings) {
  const known = recordings.filter((r) => plausible(r.latency));
  const drums = known.filter((r) => [TYPE_DRUM, TYPE_DRUMKIT].includes(r.type)).map((r) => r.latency);
  if (drums.length) {
    const short = drums.filter((latency) => latency <= MOST);
    return short.length ? { seconds: median(short), sure: true, late: false } : { seconds: USUAL, sure: true, late: true };
  }
  // Without drums, the sharpest attack is the best evidence.
  const sharpest = Math.min(...known.map((r) => r.latency));
  return { seconds: sharpest <= MOST_UNSURE ? sharpest : USUAL, sure: false, late: false };
}

/**
 * Milliseconds by which the delay differs between the takes of each track, as a Map.
 * It should not. This is only for a warning, and never moves a clip.
 */
export function latencySpreads(recordings) {
  const { seconds } = sessionLatency(recordings), byTrack = new Map();
  for (const recording of recordings) {
    if (recording.latency === null) continue;
    const value = bestFit(recording, seconds)?.value ?? recording.latency;
    byTrack.set(recording.track, [...(byTrack.get(recording.track) ?? []), value]);
  }
  return new Map([...byTrack].map(([track, all]) => [track, (Math.max(...all) - Math.min(...all)) * 1000]));
}

/** What the user should check about the timing of these takes. */
export function timingWarnings(recordings) {
  if (!recordings.length) return [];
  const { sure, late } = sessionLatency(recordings), warnings = [];
  if (late) warnings.push(`The audio arrived more than ${MOST * 1000} ms late, which is more than this page corrects. All clips may be late by the same amount. Check them in Live, and record again or move them together if needed.`);
  if (!sure) warnings.push("There was no drum pattern to measure the audio delay with, so clips may sit slightly early or late. Check them in Live, and move them together if needed.");
  for (const [track, spread] of latencySpreads(recordings)) {
    if (spread >= 10) warnings.push(`${TRACK_NAMES[track]} may be off the beat in some clips. Check it in Live, and record it again or nudge the clip if needed.`);
  }
  return warnings;
}

export function finish(recording, latency, tempo) {
  const { rate, raw, margin, beats } = recording;
  const frames = Math.round((beats * 60 * rate) / tempo);
  const start = margin + Math.round((latency - PRE_ROLL) * rate);
  return cutLoop(raw.map((channel) => {
    if (channel.length >= start + frames) return channel;
    const padded = new Float32Array(start + frames);
    padded.set(channel);
    return padded;
  }), start, frames, rate);
}

/**
 * Records every take solo, then puts the unit back as it was. It fills the
 * caller's `recordings` and `warnings`, so what is done survives an error.
 * onSetup gets the setup to restore, in case the page closes midway.
 */
export async function recordAll(link, input, project, chosen, { progress = () => {}, signal, onSetup = () => {}, recordings = [], warnings = [] } = {}) {
  const setup = await begin(link, project, onSetup);
  const total = chosen.reduce((sum, take) => sum + take.beats + 2, 0);
  let done = 0;
  try {
    for (const take of chosen) {
      const label = `${TRACK_NAMES[take.track]} pattern ${take.pattern + 1}`;
      progress(`Recording ${label}`, done / total, take);
      if (!(await link.select(take.track, take.pattern))) throw new SeqtrakError(`Could not select ${label}.`);
      TRACK_NAMES.forEach((_, t) => link.mute(t, t !== take.track));
      let recording;
      for (let n = 0; n < 3; n++) {
        stopIfCancelled(signal);
        await sleep(50);
        recording = await recordOnce(link, input, project, take, signal);
        if (!recording.dropped && recording.spread < 5) break;
      }
      if (recording.spread >= 5) {
        throw new SeqtrakError(`${label} did not play at ${project.tempo} BPM. Something else may be driving the SEQTRAK: in Live's MIDI settings, switch Sync off for its output, then scan and try again.`);
      }
      if (recording.dropped) warnings.push(`${label} may have a gap in its audio. Close other programs and record it again.`);
      if (recording.peak < SILENCE) warnings.push(`${label} recorded as silence.`);
      if (recording.peak > 0.999) warnings.push(`${label} is distorted. Lower the USB output level on the SEQTRAK.`);
      if (!recording.fitted) warnings.push(`${label}: the SEQTRAK reported no notes, so its timing is approximate.`);
      recordings.push(recording);
      done += take.beats + 2;
    }
  } finally {
    await end(link, setup, onSetup, warnings, progress);
  }
  return { recordings, warnings };
}

async function begin(link, project, onSetup) {
  await link.checkReady();
  if (!(await link.stillHolds(project))) throw new SeqtrakError("The project on the SEQTRAK has changed. Scan again, then record.");
  const setup = await link.readSetup();
  onSetup(setup);
  return setup;
}

async function end(link, setup, onSetup, warnings, progress) {
  progress("Restoring the SEQTRAK", 1);
  if (!(await link.restore(setup))) warnings.push(NOT_RESTORED);
  onSetup(null);
}

const TAIL = 6; // most seconds kept after a note is released
const LONGEST = 30; // most seconds to wait for a held sound to fade; one that loops never does

/** Plays one note and records it until it has faded. Without a `hold` in seconds, it is held until then too. */
async function sampleOnce(link, input, track, pitch, velocity, hold, signal) {
  const { rate } = input;
  if (hold !== null && !(hold > 0)) throw new Error("A sampled note needs a length");
  await ringOut(input, signal);
  let on = 0, off = 0, quiet = 0, sentAt = 0, endless = false, blocks;
  try {
    // Timed by the audio itself, which keeps running in a background tab.
    blocks = await input.collect((seconds, block) => {
      if (!on) { if (seconds >= 0.15) { on = seconds; sentAt = performance.now(); link.noteOn(track, pitch, velocity); } return false; }
      quiet = peak(block.channels) < SILENCE ? quiet + block.channels[0].length / rate : 0;
      if (!off) {
        endless = hold === null && seconds > on + LONGEST;
        // A second of silence, as a sound may have short pauses in it.
        if (hold === null ? endless || quiet > 1 : seconds >= on + hold) { off = seconds; quiet = 0; link.noteOff(); }
        return false;
      }
      return seconds > off + 0.15 && (quiet > 0.25 || seconds > off + TAIL);
    }, signal);
  } finally { link.noteOff(); }
  const { channels, zero, gap } = joinBlocks(blocks, rate);
  // Look from a little before, as the clocks may differ by some milliseconds. It is quiet there.
  const sent = Math.round(((sentAt - zero) / 1000 - 0.01) * rate), onset = firstOnset(channels, rate, sent);
  return {
    pitch, velocity, rate, sent, raw: channels, endless, peak: peak(channels, sent), dropped: gap || hasDropout(channels, rate),
    latency: onset === null ? null : (onset - sent) / rate,
    stray: comesBack(channels, rate, Math.round(off * rate)),
  };
}

/** Cuts samples to start with the sound and end when it has faded. */
export function trimSamples(samples) {
  // The delay wavers by a few ms from note to note, so each goes by its own start.
  // A slow attack has no clear one: it gets the shortest delay, or less if it is heard sooner.
  const known = samples.map((sample) => sample.latency).filter((value) => value !== null && value > 0 && value < SPARE);
  const latency = known.length ? Math.min(...known) : 0.02;
  return samples.map(({ pitch, velocity, rate, sent, raw, latency: own }) => {
    let onset = sent + Math.round((known.includes(own) ? own : latency) * rate);
    const floor = Math.max(peak(raw, sent) * 0.02, peak(raw, sent - Math.round(rate * 0.05), sent) * 2);
    for (let n = sent; n < onset; n++) if (raw.some((channel) => Math.abs(channel[n]) > floor)) onset = n;
    const start = Math.max(0, onset - Math.round(PRE_ROLL * rate)), fade = Math.round(rate * 0.01);
    let stop = raw[0].length;
    while (stop > start + 2 * fade && raw.every((channel) => Math.abs(channel[stop - 1]) < SILENCE / 2)) stop--;
    const channels = raw.map((channel) => {
      const out = channel.slice(start, stop);
      for (let n = 0; n < fade && n < out.length; n++) out[out.length - 1 - n] *= n / fade;
      return out;
    });
    return { pitch, velocity, rate, channels };
  });
}

/** Samples the instruments in `plans` note by note. Fills `sampled`, a Map of track to samples. */
export async function sampleAll(link, input, project, plans, { progress = () => {}, signal, onSetup = () => {}, sampled = new Map(), warnings = [] } = {}) {
  const setup = await begin(link, project, onSetup);
  const total = plans.reduce((sum, plan) => sum + plan.pitches.length, 0);
  let done = 0;
  try {
    for (const plan of plans) {
      const name = TRACK_NAMES[plan.track], samples = [];
      TRACK_NAMES.forEach((_, t) => link.mute(t, t !== plan.track));
      await sleep(50);
      for (const pitch of plan.pitches) {
        progress(`Sampling ${name} ${noteName(pitch)}`, done++ / total);
        let sample;
        for (let n = 0; n < 3; n++) {
          stopIfCancelled(signal);
          sample = await sampleOnce(link, input, plan.track, pitch, plan.velocity, plan.hold, signal);
          if (!sample.dropped && !(sample.stray && n < 1)) break; // a stray sound that repeats belongs to the instrument
        }
        if (sample.endless) warnings.push(`${name} ${noteName(pitch)} was still sounding after ${LONGEST} seconds, so its sample ends there. It may be set to loop.`);
        if (sample.stray) warnings.push(`${name} ${noteName(pitch)} has a second sound after it fades. If that is not part of the instrument, mute your computer's sounds and record again.`);
        if (sample.dropped) warnings.push(`${name} ${noteName(pitch)} may have a gap in its sample.`);
        if (sample.peak > 0.999) warnings.push(`${name} ${noteName(pitch)} is distorted. Lower the USB output level on the SEQTRAK.`);
        if (sample.peak >= SILENCE) samples.push(sample);
      }
      if (samples.length) sampled.set(plan.track, trimSamples(samples));
      else warnings.push(`${name} made no sound when sampled.`);
    }
  } finally {
    await end(link, setup, onSetup, warnings, progress);
  }
  return { sampled, warnings };
}
