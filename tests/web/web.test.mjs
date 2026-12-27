import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import { FakeSeqtrak, demoProject } from "./fake-seqtrak.js";
import { Link, readProject } from "../../docs/seqtrak.js";
import { scaleOf } from "../../docs/notes.js";
import { MANIFEST, arrange, compare, keyZones, midiNotes, ranges, readManifest, samplePlan, takes } from "../../docs/planner.js";
import { AudioIn, finish, latencySpreads, possibleLatencies, recordAll, sampleAll, sessionLatency, timingWarnings, trimSamples } from "../../docs/recorder.js";
import { comesBack, cutLoop, firstOnset, fitStart, hasDropout } from "../../docs/align.js";
import { exportFiles, safeName } from "../../docs/export.js";
import { midiFile, wav, zip } from "../../docs/files.js";

const RATE = 44100;
const latencySpread = (recordings) => Math.max(0, ...latencySpreads(recordings).values());
Link.TIMEOUT = 40; // the simulated unit answers at once

/** Audio of the simulated unit: late by `latency`, delivered in uneven blocks. */
class FakeAudio extends AudioIn {
  static make(unit, { latency = 0.043, drop = false, slip = false } = {}) {
    const input = Object.create(FakeAudio.prototype);
    Object.assign(input, { rate: RATE, onBlock: null, settings: {}, zero: performance.now(), frame: 0 });
    input.timer = setInterval(() => {
      const ready = ((performance.now() - input.zero) / 1000) * RATE;
      while (input.frame + 1024 < ready) {
        const block = new Float32Array(1024);
        for (const hit of unit.hits.slice(-40)) {
          const at = ((hit.time - input.zero) / 1000 + latency) * RATE - input.frame;
          for (let n = Math.max(0, Math.ceil(at)); n < 1024 && n - at < 3000; n++) block[n] += 0.5 * Math.exp(-(n - at) / 500) * Math.cos((n - at) / 9);
        }
        if (drop && unit.playing) block.fill(0, 300, 700);
        const stamp = input.zero + (input.frame / RATE) * 1000;
        input.frame += 1024;
        // As seen on a real unit: in some takes the audio seems to arrive 9 ms sooner.
        const timing = slip ? { stamp, time: stamp + (unit.selected[0] ? 31 : 40) } : { time: performance.now() };
        input.onBlock?.({ end: input.frame, channels: [block, block.slice()], ...timing });
      }
    }, 7);
    return input;
  }
  close() { clearInterval(this.timer); }
}

const connected = (options) => {
  const unit = demoProject(new FakeSeqtrak(options));
  return { unit, link: new Link(unit.input, unit.output) };
};

describe("web app", { concurrency: true }, () => {
it("scans every pattern despite lost messages, and restores selections", async () => {
  const { unit, link } = connected({ loss: 0.1 });
  unit.selected[3] = 1;
  const project = await readProject(link);
  assert.equal(project.name, "Demo");
  assert.equal(project.tempo, 120);
  assert.deepEqual(takes(project).map((take) => take.key), ["0,0", "0,1", "1,0", "3,0", "3,1", "7,0", "7,1", "9,0"]);
  assert.deepEqual(project.tracks[9].patterns[0].notes.map((n) => [n.tick, n.pitch, n.gate]), [[0, 60, 1900], [0, 64, 1900]]);
  assert.equal(unit.selected[3], 1);
  assert.deepEqual(project.warnings, []);
});

it("records loops that start exactly on the beat, and restores the unit", async () => {
  const { unit, link } = connected({ tempo: 240 });
  unit.muted[1] = true;
  unit.selected[7] = 1;
  const project = await readProject(link), input = FakeAudio.make(unit);
  try {
    const wanted = takes(project).filter((take) => ["0,1", "7,0"].includes(take.key));
    const { recordings, warnings } = await recordAll(link, input, project, wanted);
    assert.deepEqual(warnings, []);
    const latency = sessionLatency(recordings);
    assert.ok(latency.sure);
    for (const recording of recordings) {
      const [left] = finish(recording, latency.seconds, project.tempo);
      assert.equal(left.length, RATE);
      const gap = recording.key === "0,1" ? RATE / 8 : RATE / 4;
      for (let beat = 1; beat * gap < RATE; beat++) {
        const from = beat * gap - 500, at = left.subarray(from, from + 1000).findIndex((v) => Math.abs(v) > 0.2);
        assert.ok(Math.abs(at - 500) < 90, `${recording.key} hit ${beat} is off by ${at - 500} samples`);
      }
      assert.ok(Math.max(...left.subarray(0, 90)) > 0.3, "the first hit is there");
    }
  } finally { input.close(); }
  assert.equal(unit.playing, null);
  assert.deepEqual(unit.muted.map(Number), [0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(unit.selected[7], 1);
});

it("cancelling stops playback and restores the unit", async () => {
  const { unit, link } = connected({ tempo: 240 });
  const project = await readProject(link), input = FakeAudio.make(unit), stop = new AbortController();
  const recordings = [];
  const progress = () => { if (recordings.length) stop.abort(); };
  await assert.rejects(recordAll(link, input, project, takes(project), { signal: stop.signal, progress, recordings }), /Cancelled/);
  input.close();
  assert.deepEqual(recordings.map((r) => r.key), ["0,0"], "finished takes are kept");
  assert.equal(unit.playing, null);
  assert.ok(unit.muted.every((muted) => !muted));
});

it("refuses another project, and says when the unit cannot be put back", async () => {
  const { unit, link } = connected();
  const project = await readProject(link);
  unit.tempo = 99;
  await assert.rejects(recordAll(link, null, project, takes(project)), /has changed/);
  const progress = (text) => { if (text.startsWith("Reading SNARE pattern 3")) unit.output.send = () => {}; };
  await assert.rejects(readProject(link, progress), /could not be put back/);
});

it("refuses takes that play at another tempo", async () => {
  const { unit, link } = connected({ tempo: 240, playsAt: 211 });
  const project = await readProject(link), input = FakeAudio.make(unit);
  await assert.rejects(recordAll(link, input, project, takes(project).filter((t) => t.key === "3,0")), /did not play at 240 BPM/);
  input.close();
  assert.ok(unit.muted.every((muted) => !muted));
});

it("notices missing audio", async () => {
  const { unit, link } = connected({ tempo: 240 });
  const project = await readProject(link), input = FakeAudio.make(unit, { drop: true });
  const { warnings } = await recordAll(link, input, project, takes(project).slice(1, 2));
  input.close();
  assert.match(warnings.join(), /KICK pattern 2 may have a gap/);
});

it("reads the input directly, whatever its block size, and counts lost audio", async () => {
  const sizes = [441, 480, 441, 441];
  let at = 5e6;
  const data = sizes.map((frames, n) => {
    if (n === 3) at += 20000; // 20 ms went missing
    const timestamp = at;
    at += (frames / RATE) * 1e6;
    return { numberOfFrames: frames, numberOfChannels: 1, sampleRate: RATE, timestamp, close() {}, copyTo: (out) => out.fill(n + 1) };
  });
  const reader = { read: async () => (data.length ? { value: data.shift() } : new Promise(() => {})), cancel: async () => {} };
  globalThis.MediaStreamTrackProcessor = class { readable = { getReader: () => reader }; };
  const track = { stop() {}, getSettings: () => ({}) };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const device = { kind: "audioinput", label: "Line (SEQTRAK)", deviceId: "x" };
  Object.defineProperty(globalThis.navigator, "mediaDevices", { configurable: true, value: { enumerateDevices: async () => [device], getUserMedia: async () => stream } });
  const input = await AudioIn.open(), blocks = [];
  await new Promise((done) => { input.onBlock = (block) => { blocks.push(block); if (blocks.length === 3) done(); }; });
  await input.close();
  assert.equal(input.rate, RATE);
  assert.deepEqual(blocks.map((b) => [b.channels[0].length, b.channels[1][0]]), [[480, 2], [441, 3], [441, 4]]);
  assert.equal(blocks[1].end - blocks[0].end, 441);
  assert.equal(blocks[2].end - blocks[1].end, 441 + 882, "the gap is counted");
  const take = (track, latency) => ({ track, type: 1, latency });
  assert.equal(Math.round(latencySpread([take(3, 0.05), take(3, 0.041), take(2, 0.02)])), 9);
});

describe("limits of the delay correction", () => {
  const take = (type, latency, track = 0) => ({ track, type, latency });
  const drum = (...all) => sessionLatency(all.map((latency) => take(1, latency))), pad = (...all) => sessionLatency(all.map((latency) => take(2, latency)));

  it("corrects a steady delay up to 100 ms with drums", () => {
    assert.deepEqual(drum(0.011, 0.012, 0.013), { seconds: 0.012, sure: true, late: false });
    assert.equal(drum(0.09, 0.09).seconds, 0.09);
    assert.deepEqual(drum(0.15, 0.151), { seconds: 0.02, sure: true, late: true });
    assert.equal(drum(0.012, 0.137).seconds, 0.012); // one that is too long does not count
  });
  it("trusts up to 30 ms without drums", () => {
    assert.equal(pad(0.012, 0.071).seconds, 0.012);
    assert.deepEqual(pad(0.071), { seconds: 0.02, sure: false, late: false }); // a quiet, slow pad
    assert.equal(pad(null).seconds, 0.02);
    assert.equal(sessionLatency([]).seconds, 0.02);
  });
  it("warns about what it does not correct, by track", () => {
    assert.deepEqual(timingWarnings([]), []);
    assert.deepEqual(timingWarnings([take(1, 0.012), take(1, 0.021)]), []);
    const [uneven, ...none] = timingWarnings([take(1, 0.012), take(2, 0.012, 7), take(2, 0.024, 7)]);
    assert.match(uneven, /^SYNTH 1 may be off the beat/);
    assert.equal(none.length, 0);
    assert.match(timingWarnings([take(1, 0.15)]).join(), /more than 100 ms late/);
    assert.match(timingWarnings([take(2, 0.012)]).join(), /no drum pattern/);
  });
});

describe("delay of takes whose first notes are silent", () => {
  /** A take that reports notes at `times` and is first heard at `heard`, `delay` late. */
  const take = (times, heard, delay = 0.012, track = 0) => {
    const onset = heard + delay;
    return { track, type: 1, latency: onset - times[0], latencies: possibleLatencies(times, onset) };
  };
  const spread = (...recordings) => Math.round(latencySpread(recordings));
  const beat = 60 / 117, eighths = [0, 0.125, 0.25, 0.375];

  it("does not take the gap to a later note for a change", () => {
    assert.equal(spread(take([0, 2 * beat], 0), take([0, 2 * beat], 0), take([0, 2 * beat], 2 * beat)), 0);
    assert.equal(spread(take(eighths, 0), take(eighths, 0), take(eighths, 0.125)), 0);
  });
  it("still reports a real change", () => {
    assert.equal(spread(take(eighths, 0), take(eighths, 0), take(eighths, 0, 0.022)), 10);
    assert.equal(spread(take([0, 2], 0), take([0, 2], 0), take([0, 2], 0, 0.5)), 488);
  });
  it("leaves the correction to the first notes", () => {
    assert.equal(Math.round(sessionLatency([take(eighths, 0, 0.09), take(eighths, 0, 0.09)]).seconds * 1000), 90);
  });
  it("counts a chord as one note", () => {
    assert.equal(possibleLatencies([0, 0.001, 0.003, 0.2], 0.21).length, 2);
  });
});

it("a take whose audio arrives sooner still starts on the beat", async () => {
  const { unit, link } = connected({ tempo: 240 });
  const project = await readProject(link), input = FakeAudio.make(unit, { slip: true });
  const { recordings } = await recordAll(link, input, project, takes(project).filter((take) => take.track === 0));
  input.close();
  assert.equal(recordings.length, 2);
  assert.ok(recordings.every((r) => r.stamped));
  assert.ok(Math.abs(recordings[0].arrival - recordings[0].zero - recordings[1].arrival + recordings[1].zero) > 8, "the slip was there");
  assert.ok(latencySpread(recordings) < 2, `${latencySpread(recordings)} ms apart`);
});

it("alignment helpers", () => {
  const pattern = { steps: 16, notes: [0, 480, 960, 1440].map((tick) => ({ tick, pitch: 60 })) };
  const events = [2012, 2512, 3012, 3512].map((time) => ({ pitch: 60, time: 1000 + time }));
  assert.equal(Math.round(fitStart(pattern, events, 120, 1000).start), 1012);
  assert.equal(fitStart(pattern, [], 120, 1000), null);
  const ramp = Float32Array.from({ length: 9000 }, (_, n) => (n > 1000 ? (n - 1000) / 8000 : 0));
  assert.equal(firstOnset([ramp], RATE, 500), null, "a slow fade is not a hit");
  const tone = Float32Array.from({ length: 4000 }, (_, n) => (n < 2000 || n > 2300 ? 0.5 : 0));
  assert.ok(hasDropout([tone], RATE));
  const ends = tone.map((v, n) => (n < 2000 ? v : 0));
  assert.ok(!hasDropout([ends], RATE), "a sound may end abruptly");
  const [loop] = cutLoop([Float32Array.from({ length: 3000 }, (_, n) => n % 1000)], 1000, 1000, RATE);
  assert.equal(loop.length, 1000);
  assert.equal(loop[0], 0);
});

it("notes never overlap on a key or run past the loop", () => {
  const note = (tick, gate, velocity = 100) => ({ tick, gate, pitch: 60, velocity });
  const notes = midiNotes({ steps: 16, notes: [note(-60, 120), note(0, 960), note(480, 120), note(480, 60, 50), note(1800, 960)] });
  assert.deepEqual(notes.map((n) => [n.start, n.duration]), [[0, 1], [1, 0.25], [3.75, 0.125], [3.875, 0.125]]);
  assert.equal(notes[1].velocity, 100);
});

it("exports a consistent Live Set, WAV and MIDI", async () => {
  const { link } = connected();
  const project = await readProject(link);
  project.tracks[0].sound = 'Kick & <"Boom">';
  const audio = new Map([["0,0", { rate: RATE, channels: [new Float32Array(88200), new Float32Array(88200)] }]]);
  const files = await exportFiles(project, audio, { name: "My: Set?", excluded: new Set(["9,0"]), layout: "scenes", view: "session", allTracks: true });
  const at = (path) => files.find((file) => file.path === `My Set Project/${path}`);
  assert.ok(at("Ableton Project Info/") && at("Samples/Recorded/01 KICK P1.wav") && at("MIDI/08 SYNTH 1 P2.mid"));
  const xml = gunzipSync(at("My Set.als").data).toString();
  assert.ok(!xml.includes("{{") && !xml.includes("undefined") && !xml.includes("NaN"));
  const count = (pattern) => [...xml.matchAll(pattern)].length;
  assert.equal(count(/<AudioTrack /g), 11);
  assert.equal(count(/<MidiTrack /g), 11);
  assert.equal(count(/<Scene /g), 2);
  assert.equal(count(/<GroupTrack /g), 11);
  assert.equal(count(/<ClipSlot Id/g), 22 * 2 * 2 + 11 * 2 + 2 * count(/<MainTrack /g));
  // Every track sits right behind its own group and plays into it.
  let group = null;
  for (const [, tag, id, inside] of xml.matchAll(/<(GroupTrack|AudioTrack|MidiTrack) Id="(\d+)".*?<TrackGroupId Value="(-?\d+)"/g)) {
    if (tag === "GroupTrack") group = id; else assert.equal(inside, group);
  }
  assert.equal(count(/"AudioOut\/GroupTrack"/g), 22);
  assert.equal(count(/<Locator /g), 2);
  assert.ok(xml.includes("Kick &amp; &lt;&quot;Boom&quot;&gt; P1"));
  const ids = [...xml.matchAll(/<(?:Pointee|[\w.]*Target(?:s?\.\d+)?) Id="(\d+)"/g)].map((m) => +m[1]);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(Math.max(...ids) < +xml.match(/NextPointeeId Value="(\d+)"/)[1]);
  // SYNTH 1 is muted in scene 1, so it first appears in the Arrangement at beat 4.
  assert.equal(count(/<MidiClip Id="\d+" Time="4">/g), 4);
  const open = [];
  for (const [, close, tag, , self] of xml.matchAll(/<(\/?)([\w.]+)((?:\s[\w.]+="[^"]*")*)\s*(\/?)>/g)) {
    if (close) assert.equal(open.pop(), tag); else if (!self) open.push(tag);
  }
  assert.equal(open.length, 0);
});

it("goes by a track's type: drum tracks can hold synths and kits", async () => {
  const { unit, link } = connected({ tempo: 240 });
  unit.types[1] = 2; // SNARE is a synth, CLAP a kit
  unit.types[2] = 3;
  Object.assign(unit.notes, { "1,0": [[0, 48, 90, 240], [0, 52, 90, 240]], "2,0": [[0, 60, 90, 120], [240, 62, 90, 120]] });
  const project = await readProject(link), [, synth, kit] = project.tracks;
  assert.deepEqual(synth.patterns[0].notes.map((n) => n.pitch), [48, 52], "chords are read");
  assert.equal(takes(project).find((take) => take.key === "1,0").type, 2);
  const known = (type, latency) => ({ type, latency });
  assert.equal(sessionLatency([known(1, 0.03), known(2, 0.01)]).seconds, 0.03);
  const options = { range: "1", every: "3", hold: "auto" };
  assert.equal(samplePlan(synth, 240, options).pitches.length, 11); // 36 to 64, plus 52
  assert.deepEqual(samplePlan(kit, 240, options).pitches, [60, 61, 62, 63, 64, 65, 66], "the full kit");
  assert.deepEqual(keyZones(kit, [60, 62]), [[60, 60], [62, 62]]);
  assert.deepEqual(keyZones(synth, [48, 51, 60]), [[0, 49], [50, 55], [56, 127]]);
});

it("samples an instrument and puts the unit back", async () => {
  const { unit, link } = connected({ tempo: 240 });
  const project = await readProject(link), input = FakeAudio.make(unit);
  const plan = samplePlan(project.tracks[7], 240, { range: "played", every: "3", hold: "1" });
  assert.deepEqual([plan.pitches, plan.velocity, plan.hold], [[48, 50, 53], 100, 1]);
  const before = unit.hits.length;
  const { sampled, warnings } = await sampleAll(link, input, project, [plan]);
  input.close();
  assert.deepEqual(warnings, []);
  assert.deepEqual(unit.hits.slice(before).map((hit) => [hit.track, hit.pitch, hit.held]), [[7, 48, false], [7, 50, false], [7, 53, false]]);
  for (const hit of unit.hits.slice(before)) assert.ok(Math.abs(hit.off - hit.time - 1000) < 80);
  for (const { channels } of sampled.get(7)) {
    const at = channels[0].findIndex((v) => Math.abs(v) > 0.2);
    assert.ok(at >= 0 && at < 300, `starts with the sound, not at ${at}`);
  }
  assert.ok(unit.muted.every((muted) => !muted));
});

it("holds the keys of a kit until each sound has faded", async () => {
  const { unit, link } = connected({ tempo: 240 });
  unit.types[10] = 5;
  unit.notes["10,0"] = [[0, 62, 90, 120]];
  const project = await readProject(link), input = FakeAudio.make(unit);
  const plan = samplePlan(project.tracks[10], 240, { range: "played", every: "3", hold: "1" });
  assert.deepEqual([plan.pitches.length, plan.hold], [7, null]);
  const before = unit.hits.length;
  const { sampled, warnings } = await sampleAll(link, input, project, [{ ...plan, pitches: [60, 61] }]);
  input.close();
  assert.deepEqual(warnings, []);
  assert.equal(sampled.get(10).length, 2);
  for (const hit of unit.hits.slice(before)) assert.ok(!hit.held && hit.off - hit.time > 1000 && hit.off - hit.time < 1600, `${hit.off - hit.time} ms`);
});

it("cancelling while sampling lets go of the note", async () => {
  const { unit, link } = connected({ tempo: 240 });
  const project = await readProject(link), input = FakeAudio.make(unit), stop = new AbortController();
  const plan = samplePlan(project.tracks[7], 240, { range: "played", every: "3", hold: "8" });
  setTimeout(() => stop.abort(), 900);
  await assert.rejects(sampleAll(link, input, project, [plan], { signal: stop.signal }), /Cancelled/);
  input.close();
  assert.ok(unit.hits.length && unit.hits.every((hit) => !hit.held));
  assert.ok(unit.muted.every((muted) => !muted));
});

it("a slow attack keeps its start when samples are trimmed", () => {
  const raw = [new Float32Array(20000).fill(0.5, 1500, 12000)];
  const [first, slow] = trimSamples([{ pitch: 60, rate: RATE, sent: 1000, raw, latency: 500 / RATE }, { pitch: 61, rate: RATE, sent: 1000, raw, latency: null }]);
  assert.equal(first.channels[0].length, slow.channels[0].length);
  assert.ok(first.channels[0].length > 10500 && first.channels[0].length < 10600);
});

it("each sample starts with its own sound, however late it came", () => {
  const sample = (at, latency) => ({ pitch: 60, rate: RATE, sent: 1000, latency, raw: [new Float32Array(20000).map((_, n) => (n < at || n > 15000 ? 0 : 0.03 * Math.min(1, (n - at + 5) / 900)))] });
  const cut = trimSamples([sample(1600, 600 / RATE), sample(1720, 720 / RATE), sample(1450, null)]);
  for (const { channels: [channel] } of cut) {
    const first = channel.findIndex((v) => v > 0.0006);
    assert.ok(first >= 40 && first <= 70, `starts at ${first}`);
  }
});

it("notices a computer sound after a sample has faded", () => {
  const make = (...parts) => [new Float32Array(RATE * 2).map((_, n) => parts.find(([from, to]) => n >= from * RATE && n < to * RATE)?.[2] ?? 0)];
  assert.ok(comesBack(make([0, 0.6, 0.04], [1.4, 1.8, 0.1]), RATE, RATE / 2));
  assert.ok(!comesBack(make([0, 0.6, 0.04]), RATE, RATE / 2));
  assert.ok(!comesBack(make([0, 0.6, 0.04], [0.9, 1, 0.012]), RATE, RATE / 2), "echoes are fine");
});

it("shortens lists of scenes", () => {
  assert.deepEqual([[], [4], [1, 2], [1, 2, 3, 5], [2, 4, 5, 6, 16]].map(ranges), ["", "4", "1, 2", "1–3, 5", "2, 4–6, 16"]);
});

it("carries the key and scale over", async () => {
  // The eight scales of a new project, read from a real unit.
  const names = [[0, 2, 3, 5, 7, 8, 10], [0, 2, 4, 5, 7, 9, 11], [0, 3, 5, 7, 10, 12, 15], [0, 2, 4, 7, 9, 12, 14],
    [0, 2, 4, 6, 7, 9, 11], [0, 2, 3, 5, 7, 9, 10], [0, 2, 4, 5, 7, 9, 10], [0, 1, 3, 5, 7, 8, 10]].map((pads) => scaleOf(0, pads.map((n) => n + 60)).name);
  assert.deepEqual(names, ["C Minor", "C Major", "C Minor Pentatonic", "C Major Pentatonic", "C Lydian", "C Dorian", "C Mixolydian", "C Phrygian"]);
  assert.deepEqual(scaleOf(3, [69, 71, 72, 74, 76, 77, 79]), { root: 0, live: 1, name: "C Minor" }, "the first key and the shift both count");

  const { unit, link } = connected();
  unit.notes["7,0"] = [[0, 60, 90, 120]];
  unit.key = 66;
  const set = async () => {
    const project = await readProject(link);
    const files = await exportFiles(project, new Map(), { name: "K", excluded: new Set(), layout: "patterns", view: "session", allTracks: false });
    const xml = gunzipSync(files.find((file) => file.path.endsWith(".als")).data).toString();
    const found = (pattern) => [...new Set([...xml.matchAll(pattern)].map((m) => m.slice(1).join()))];
    return { name: project.scale.name, pitch: +xml.match(/<MidiKey Value="(\d+)"/)[1], scales: found(/<ScaleInformation>\s*<Root Value="(\d+)" \/>\s*<Name Value="(\d+)"/g), on: found(/<(?:Is)?InKey Value="(\w+)"/g) };
  };
  assert.deepEqual(await set(), { name: "D Minor", pitch: 60, scales: ["2,1"], on: ["true"] }, "the notes stay as recorded");
  unit.pads = [60, 61, 62, 63, 64, 65, 66];
  assert.deepEqual(await set(), { name: "D custom scale", pitch: 60, scales: ["2,0"], on: ["false"] });
});

it("samples tracks that have no patterns", async () => {
  const { unit, link } = connected();
  unit.notes = {};
  unit.types[5] = 3;
  const project = await readProject(link), options = { range: "played", every: "12", hold: "auto" };
  const plan = (t) => { const { pitches, hold } = samplePlan(project.tracks[t], 120, options); return [pitches, hold]; };
  assert.deepEqual(plan(7), [[24, 36, 48, 60, 72, 84, 96, 108], 2], "a synth over its full range");
  assert.deepEqual(plan(0), [[60], 0.1], "a drum has one sound");
  assert.deepEqual([plan(5), plan(10)], [[[60, 61, 62, 63, 64, 65, 66], null], [[60, 61, 62, 63, 64, 65, 66], null]], "all of a kit");

  const channels = [new Float32Array(900), new Float32Array(900)], note = (pitch) => ({ pitch, velocity: 100, rate: RATE, channels });
  const sampled = new Map([[5, [note(60), note(61)]], [7, [note(48)]]]), settings = { name: "I", excluded: new Set(), layout: "scenes", view: "session", sampled };
  const set = async (audio, allTracks) => gunzipSync((await exportFiles(project, audio, { ...settings, allTracks })).find((file) => file.path.endsWith(".als")).data).toString();
  const count = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag} `, "g"))].length;
  const xml = await set(new Map(), false);
  assert.deepEqual(["MidiTrack", "AudioTrack", "GroupTrack", "MidiClip", "DrumCell", "OriginalSimpler", "Scene"].map((tag) => count(xml, tag)), [2, 0, 0, 1, 2, 1, 1], "the one clip is the groove that every Set has");
  const all = await set(new Map([["0,0", note(60)]]), true);
  assert.deepEqual(["MidiTrack", "AudioTrack", "GroupTrack"].map((tag) => count(all, tag)), [11, 9, 9], "no empty audio track beside them");
});

it("turns kits into Drum Racks", async () => {
  const { unit, link } = connected();
  unit.types[2] = 3;
  unit.notes["2,0"] = [[0, 60, 90, 120], [240, 64, 90, 120]];
  const project = await readProject(link), channels = [new Float32Array(900), new Float32Array(900)];
  assert.ok(project.tracks[2].oneShot);
  unit.types[2] = 3;
  const notes = (...pitches) => pitches.map((pitch) => ({ pitch, velocity: 100, rate: RATE, channels }));
  const settings = { name: "K", excluded: new Set(), layout: "patterns", view: "session", allTracks: false };
  const files = await exportFiles(project, new Map(), { ...settings, sampled: new Map([[2, notes(60, 62, 64)], [7, notes(48)]]) });
  const xml = gunzipSync(files.find((file) => file.path.endsWith(".als")).data).toString();
  assert.ok(!xml.includes("{{") && !xml.includes("undefined") && !xml.includes("NaN"));
  assert.equal([...xml.matchAll(/<DrumGroupDevice /g)].length, 1, "only the kit");
  assert.deepEqual([...xml.matchAll(/<ReceivingNote Value="(\d+)"/g)].map((m) => 128 - m[1]), [60, 62, 64]);
  assert.equal([...xml.matchAll(/<OriginalSimpler /g)].length, 1, "for the synth");
  assert.equal([...xml.matchAll(/<DrumCell /g)].length, 3, "one for each pad");
  assert.equal([...xml.matchAll(/<Voice_Envelope_Mode><LomId Value="0" \/><Manual Value="0"/g)].length, 3);
  assert.match(xml, /<UserName Value="Key 3"/);
  assert.deepEqual([...xml.matchAll(/<RootKey Value="(\d+)"/g)].map((m) => +m[1]), [48]);
  const ids = [...xml.matchAll(/<(?:Pointee|[\w.]*Target(?:s?\.\d+)?) Id="(\d+)"/g)].map((m) => +m[1]);
  assert.equal(new Set(ids).size, ids.length);
  const open = [];
  for (const [, close, tag, , self] of xml.matchAll(/<(\/?)([\w.]+)((?:\s[\w.]+="[^"]*")*)\s*(\/?)>/g)) {
    if (close) assert.equal(open.pop(), tag); else if (!self) open.push(tag);
  }
  assert.equal(open.length, 0);
});

it("exports audio without any MIDI", async () => {
  const { link } = connected();
  const project = await readProject(link), sound = { channels: [new Float32Array(88200), new Float32Array(88200)], rate: RATE };
  const settings = { name: "A", excluded: new Set(), layout: "patterns", view: "session", allTracks: false, midi: false };
  const files = await exportFiles(project, new Map([["0,0", sound], ["7,1", sound]]), settings);
  assert.ok(!files.some((file) => file.path.includes("/MIDI/")));
  assert.equal(files.filter((file) => file.path.endsWith(".wav")).length, 2);
  const xml = gunzipSync(files.find((file) => file.path.endsWith(".als")).data).toString();
  assert.equal([...xml.matchAll(/<AudioTrack /g)].length, 2);
  assert.ok(!/<(MidiTrack|GroupTrack) /.test(xml) && !xml.includes("{{") && !xml.includes("undefined"));
  const listed = readManifest(new TextDecoder().decode(files.find((file) => file.path.endsWith(MANIFEST)).data));
  assert.deepEqual(Object.keys(listed.patterns), ["0,0", "7,1"], "patterns without audio are not in the Set");
});

it("puts sampled instruments on the MIDI track, and tracks what was exported", async () => {
  const { unit, link } = connected();
  const project = await readProject(link), channels = [new Float32Array(9000), new Float32Array(9000)];
  const sampled = new Map([[7, [48, 60].map((pitch) => ({ pitch, velocity: 127, rate: RATE, channels }))], [0, [{ pitch: 60, velocity: 64, rate: RATE, channels }]]]);
  const settings = { name: "S", excluded: new Set(["7,1"]), layout: "patterns", view: "session", allTracks: false };
  const files = await exportFiles(project, new Map(), { ...settings, sampled });
  const at = (path) => files.find((file) => file.path === `S Project/${path}`);
  assert.ok(at("Samples/Instruments/08 SYNTH 1 C2.wav"));
  const xml = gunzipSync(at("S.als").data).toString();
  assert.ok(!xml.includes("{{") && !xml.includes("undefined") && !xml.includes("NaN"));
  assert.equal([...xml.matchAll(/<OriginalSimpler /g)].length, 2);
  assert.deepEqual([...xml.matchAll(/<RootKey Value="(\d+)"/g)].map((m) => +m[1]), [60, 48, 60]);
  const volumes = [...xml.matchAll(/<OriginalSimpler .*?<VolumeAndPan><Volume><LomId Value="0" \/><Manual Value="([^"]+)"/g)].map((m) => +m[1]);
  assert.deepEqual(volumes, [0.9, -7.9], "as loud as recorded, whatever the velocity");
  assert.equal([...xml.matchAll(/"MidiOut\/External/g)].length, 3, "tracks without samples still play the SEQTRAK");
  const ids = [...xml.matchAll(/<(?:Pointee|[\w.]*Target(?:s?\.\d+)?) Id="(\d+)"/g)].map((m) => +m[1]);
  assert.equal(new Set(ids).size, ids.length);

  const text = () => new TextDecoder().decode(at(MANIFEST).data);
  assert.equal(readManifest("[]"), null);
  const earlier = readManifest(text());
  assert.deepEqual([compare(project, earlier).get("7,0"), compare(project, earlier).get("7,1")], ["same", "new"]);
  unit.notes["0,0"].push([600, 60, 100, 120]);
  const next = await readProject(link), changes = compare(next, earlier);
  assert.deepEqual(["0,0", "0,1"].map((key) => changes.get(key)), ["changed", "same"]);
  const only = new Set([...changes].filter(([, change]) => change === "same").map(([key]) => key));
  const more = await exportFiles(next, new Map(), { ...settings, excluded: only, earlier });
  const merged = readManifest(new TextDecoder().decode(more.find((file) => file.path.endsWith(MANIFEST)).data));
  assert.ok([...compare(next, merged).values()].every((change) => change === "same"), "the next round knows both exports");
});

it("other programs can read the files", () => {
  const data = wav([Float32Array.of(0, 0.5, -1, 1), Float32Array.of(0, 0, 0, 0)], RATE);
  const midi = midiFile({ name: "Ünit", notes: [{ pitch: 60, start: 0, duration: 1, velocity: 100 }], beats: 4, tempo: 120, channel: 2 });
  const bytes = zip([{ path: "a/", data: new Uint8Array() }, { path: "a/ü.wav", data }, { path: "a/x.mid", data: midi }]);
  const check = spawnSync("python", ["-c", `
import io, sys, wave, zipfile
z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))
assert z.testzip() is None and z.namelist() == ["a/", "a/\\u00fc.wav", "a/x.mid"], z.namelist()
w = wave.open(z.open("a/\\u00fc.wav"))
assert w.getparams()[:4] == (2, 3, 44100, 4), w.getparams()
f = w.readframes(4); assert int.from_bytes(f[6:9], "little", signed=True) == 4194304 and f[12:15] == b"\\0\\0\\x80"
m = z.read("a/x.mid"); assert int.from_bytes(m[18:22], "big") == len(m) - 22
`], { input: bytes });
  assert.equal(check.status, 0, String(check.stderr));
  assert.equal(safeName('a/b: "c".'), "a b c");
});

it("arranging falls back to patterns when scenes hold nothing", async () => {
  const { unit, link } = connected();
  unit.scenes = {};
  const project = await readProject(link);
  const { sections, placements } = arrange(project, takes(project), "scenes");
  assert.deepEqual(sections.map((s) => [s.name, s.start]), [["Pattern 1", 0], ["Pattern 2", 4]]);
  assert.equal(placements.length, 8);
});
});
