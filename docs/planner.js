// Decides what to record and where it goes. No device or browser access.
import { noteName } from "./notes.js";
import { TYPE_DRUM, TYPE_DRUMKIT, TYPE_SAMPLER } from "./seqtrak.js";

export const keyOf = (track, pattern) => `${track},${pattern}`;
export const beatsOf = (pattern) => pattern.steps / 4;

export const hasNotes = (track) => track.patterns.some((pattern) => pattern.notes.length);

/** Every pattern that has notes, except the excluded keys. */
export function takes(project, excluded = new Set()) {
  return project.tracks.flatMap((track) => track.patterns
    .filter((pattern) => pattern.notes.length && !excluded.has(keyOf(track.index, pattern.index)))
    .map((pattern) => ({ key: keyOf(track.index, pattern.index), track: track.index, type: track.type, pattern: pattern.index, beats: beatsOf(pattern) })));
}

/** On these every key is its own sound, so one sample cannot stand in for the next key. */
export const separateKeys = (track) => [TYPE_DRUMKIT, TYPE_SAMPLER].includes(track.type);

// Their seven sounds, on the seven keys of the unit. Read from a real one, which is silent beside them.
const KIT_KEYS = [60, 61, 62, 63, 64, 65, 66];
export const padName = (pitch) => (KIT_KEYS.includes(pitch) ? `Key ${pitch - 59}` : noteName(pitch));

/**
 * How to sample a track's instrument. Without any patterns to go by, that is everything it can play.
 * range: "played", "full", or the octaves to add around the played notes;
 * every: semitones between samples; hold: seconds to hold, or "auto".
 */
export function samplePlan(track, tempo, { range, every, hold }) {
  const notes = track.patterns.flatMap((pattern) => pattern.notes);
  if (!notes.length) {
    range = "full";
    if (track.type === TYPE_DRUM) notes.push({ pitch: 60, velocity: 100, gate: 0 }); // the one its steps play
  }
  const played = [...new Set(notes.map((note) => note.pitch))].sort((a, b) => a - b);
  const pitches = new Set(played); // always sampled, so the clips sound right
  const velocity = notes.length ? Math.max(...notes.map((note) => note.velocity)) : 100;
  if (separateKeys(track)) {
    KIT_KEYS.forEach((pitch) => pitches.add(pitch));
    // Their sounds can be long, so hold each until it has faded instead of for a set time.
    return { track: track.index, pitches: [...pitches].sort((a, b) => a - b), velocity, hold: null };
  }
  if (range !== "played" && (hasNotes(track) || track.type !== TYPE_DRUM)) {
    const around = 12 * range;
    const [low, high] = range === "full" ? [24, 108] : [played[0] - around, played.at(-1) + around];
    for (let pitch = Math.max(0, low); pitch <= Math.min(127, high); pitch += +every) pitches.add(pitch);
  }
  const longest = notes.length ? (Math.max(...notes.map((note) => note.gate)) / 480) * (60 / tempo) : 2;
  return {
    track: track.index, pitches: [...pitches].sort((a, b) => a - b),
    velocity,
    hold: track.oneShot ? 0.1 : hold === "auto" ? Math.min(8, Math.max(0.5, longest)) : +hold,
  };
}

/** The keys each sample plays on: up to halfway to its neighbours, with no gaps. */
export function keyZones(track, pitches) {
  if (separateKeys(track)) return pitches.map((pitch) => [pitch, pitch]);
  const split = (n) => (pitches[n - 1] + pitches[n]) >> 1; // last key of the lower one
  return pitches.map((_, n) => [n ? split(n) + 1 : 0, n + 1 < pitches.length ? split(n + 1) : 127]);
}

/**
 * Sections and placements for the Arrangement, starting at beat 0. Each
 * section lasts as long as its longest pattern; shorter clips loop to fill it.
 */
export function arrange(project, chosen, layout) {
  const beats = new Map(chosen.map((take) => [take.key, take.beats]));
  const used = (played) => played.filter(([t, n]) => beats.has(keyOf(t, n)));
  let columns = layout === "scenes" ? project.scenes.map((scene) => ({
    name: `Scene ${scene.index + 1}`,
    played: used(scene.patterns.map((n, t) => [t, n]).filter(([t]) => !scene.mutes[t])),
  })) : [];
  if (!columns.some(({ played }) => played.length)) {
    columns = [...new Set(chosen.map((take) => take.pattern))].sort((a, b) => a - b).map((n) => ({
      name: `Pattern ${n + 1}`, played: used(project.tracks.map((track) => [track.index, n])),
    }));
  }
  const sections = [], placements = [];
  let start = 0;
  for (const { name, played } of columns) {
    if (!played.length) continue;
    const length = Math.max(...played.map(([t, n]) => beats.get(keyOf(t, n))));
    sections.push({ name, start, beats: length });
    for (const [track, pattern] of played) placements.push({ track, pattern, start, beats: length });
    start += length;
  }
  return { sections, placements };
}

/** Numbers as short text: [1, 2, 3, 5] is "1–3, 5". */
export function ranges(numbers) {
  const runs = [];
  for (const n of numbers) {
    if (runs.length && n === runs.at(-1)[1] + 1) runs.at(-1)[1] = n; else runs.push([n, n]);
  }
  return runs.map(([a, b]) => (a === b ? `${a}` : `${a}${b > a + 1 ? "–" : ", "}${b}`)).join(", ");
}

/** Notes in beats, all inside the loop, with no overlaps on the same key. */
export function midiNotes(pattern) {
  const length = beatsOf(pattern), byPitch = new Map();
  const notes = pattern.notes.map((note) => ({
    pitch: note.pitch, velocity: Math.max(1, note.velocity), duration: note.gate / 480,
    start: (((note.tick / 480) % length) + length) % length,
  })).sort((a, b) => a.start - b.start || b.velocity - a.velocity);
  return notes.filter((note) => {
    note.duration = Math.min(note.duration, length - note.start);
    const before = byPitch.get(note.pitch);
    if (before?.start === note.start) return false;
    if (before) before.duration = Math.min(before.duration, note.start - before.start);
    byPitch.set(note.pitch, note);
    return true;
  });
}

/** What the unit plays that MIDI clips cannot hold. */
export function missingFromMidi(project) {
  const patterns = project.tracks.flatMap((track) => track.patterns);
  return [
    patterns.some((p) => p.retriggers) && "step retriggers",
    patterns.some((p) => p.conditions) && "step conditions",
    patterns.some((p) => p.otherEvents) && "recorded knob movements",
    project.swing && "swing",
  ].filter(Boolean);
}

export const MANIFEST = "SEQTRAK to Live.json"; // saved with each export, to add to it later

/** What a pattern's audio depends on, as far as a scan can tell. Effects and knobs are not in it. */
const fingerprint = (project, track, pattern) => JSON.stringify([
  project.tempo, project.swing, track.type, track.sound, pattern.steps,
  pattern.notes.map((note) => [note.tick, note.pitch, note.velocity, note.gate]),
]);

/** Lists the exported patterns, together with those of the earlier export this adds to. `timing` is only for finding faults. */
export function manifestOf(project, chosen, earlier, timing = []) {
  const patterns = { ...earlier?.patterns };
  for (const take of chosen) {
    const track = project.tracks[take.track];
    patterns[take.key] = fingerprint(project, track, track.patterns[take.pattern]);
  }
  return JSON.stringify({ format: 1, project: project.name, patterns, timing }, null, 1);
}

/** Reads a manifest, or returns null if the text is not one. */
export function readManifest(text) {
  try {
    const data = JSON.parse(text);
    return data?.format === 1 && data.patterns && typeof data.patterns === "object" ? data : null;
  } catch { return null; }
}

/** Map of take key to "new", "changed" or "same" since the earlier export. */
export function compare(project, earlier) {
  return new Map(takes(project).map(({ key, track, pattern }) => {
    const before = earlier.patterns[key], now = fingerprint(project, project.tracks[track], project.tracks[track].patterns[pattern]);
    return [key, !before ? "new" : before === now ? "same" : "changed"];
  }));
}
