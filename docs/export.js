// Turns a scanned project and its recordings into the files to save.
import { noteName } from "./notes.js";
import { arrange, keyOf, keyZones, manifestOf, midiNotes, padName, separateKeys, takes, beatsOf, MANIFEST } from "./planner.js";
import { liveSet } from "./liveset.js";
import { gzip, midiFile, wav } from "./files.js";

// Positions in Live's colour palette, one per SEQTRAK track.
const LIVE_COLORS = [14, 15, 1, 17, 18, 19, 20, 21, 9, 12, 39];

export const safeName = (text) => text.replace(/[<>:"/\\|?*\x00-\x1f]/g, " ").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "") || "SEQTRAK";

/**
 * audio: Map of take key to {channels, rate}. sampled: Map of track to
 * [{pitch, velocity, channels, rate}]. earlier: the manifest of the export this adds to.
 * midi: false leaves out the notes, and with them every pattern without audio.
 * Returns [{path, data}], where a path ending in "/" is an empty folder.
 */
export async function exportFiles(project, audio, { name, excluded, layout, view, allTracks, sampled = new Map(), earlier = null, timing = [], midi: withMidi = true }) {
  const chosen = takes(project, excluded).filter((take) => withMidi || audio.has(take.key)), used = new Set(chosen.map((take) => take.track));
  if (withMidi) for (const track of sampled.keys()) used.add(track); // an instrument is worth having without clips
  const folder = `${safeName(name)} Project/`;
  // Live treats a folder holding this one as a project, and looks for samples in it.
  const files = [{ path: `${folder}Ableton Project Info/`, data: new Uint8Array() }];
  const rows = [...new Set(chosen.map((take) => take.pattern))].sort((a, b) => a - b);
  if (!rows.length) rows.push(0); // a Set needs a scene
  const { sections, placements } = arrange(project, chosen, layout);

  const tracks = [];
  for (const track of project.tracks) {
    if (!allTracks && !used.has(track.index)) continue;
    const title = `${track.index + 1} ${track.name}`, color = LIVE_COLORS[track.index];
    const mine = chosen.filter((take) => take.track === track.index).map((take) => {
      const pattern = track.patterns[take.pattern];
      const clip = { pattern: take.pattern, name: `${track.sound || track.name} P${take.pattern + 1}`, row: rows.indexOf(take.pattern), beats: beatsOf(pattern) };
      const file = `${String(track.index + 1).padStart(2, "0")} ${track.name} P${take.pattern + 1}`;
      const notes = midiNotes(pattern), sound = audio.get(keyOf(take.track, take.pattern));
      if (withMidi) files.push({ path: `${folder}MIDI/${file}.mid`, data: midiFile({ name: clip.name, notes, beats: clip.beats, tempo: project.tempo, channel: track.index }) });
      let recorded = null;
      if (sound) {
        const data = wav(sound.channels, sound.rate), path = `Samples/Recorded/${file}.wav`;
        files.push({ path: folder + path, data });
        recorded = { ...clip, file: path, fileSize: data.length, frames: sound.channels[0].length, rate: sound.rate };
      }
      return { midi: { ...clip, notes }, audio: recorded };
    });
    const recorded = mine.map((clip) => clip.audio).filter(Boolean);
    if (!withMidi) {
      tracks.push({ kind: "audio", index: track.index, name: title, color, muted: track.muted, clips: recorded });
      continue;
    }
    const midi = { kind: "midi", index: track.index, name: `${title} MIDI`, color, channel: track.index, clips: mine.map((clip) => clip.midi) };
    const samples = sampled.get(track.index);
    if (samples?.length) {
      const zones = keyZones(track, samples.map((sample) => sample.pitch));
      midi.instrument = {
        name: track.sound || track.name, kit: separateKeys(track), oneShot: track.oneShot, velocity: samples[0].velocity,
        parts: samples.map((sample, n) => {
          const part = `${String(track.index + 1).padStart(2, "0")} ${track.name} ${noteName(sample.pitch)}`;
          const data = wav(sample.channels, sample.rate), path = `Samples/Instruments/${part}.wav`;
          files.push({ path: folder + path, data });
          return { name: part, title: padName(sample.pitch), pitch: sample.pitch, low: zones[n][0], high: zones[n][1], file: path, fileSize: data.length, frames: sample.channels[0].length, rate: sample.rate };
        }),
      };
    }
    const onlyInstrument = midi.instrument && !mine.length;
    if (audio.size && (recorded.length || (allTracks && !onlyInstrument))) {
      const group = tracks.length;
      tracks.push({ kind: "group", index: track.index, name: title, color, muted: track.muted, clips: [] });
      tracks.push({ kind: "audio", index: track.index, name: `${title} Audio`, color, group, muted: false, clips: recorded });
      // Both would play the same part twice, so the audio plays and the MIDI waits.
      tracks.push({ ...midi, group, muted: recorded.length > 0 });
    } else tracks.push({ ...midi, muted: track.muted });
  }
  const placed = tracks.flatMap((track, t) => placements.filter((p) => p.track === track.index).flatMap((p) => {
    const clip = track.clips.findIndex((c) => c.pattern === p.pattern);
    return clip < 0 ? [] : [{ track: t, clip, start: p.start, beats: p.beats }];
  }));
  const xml = liveSet({ tempo: project.tempo, scale: project.scale, tracks, rows: rows.map((n) => `Pattern ${n + 1}`), placements: placed, sections, view });
  files.push({ path: `${folder}${safeName(name)}.als`, data: await gzip(xml) });
  files.push({ path: folder + MANIFEST, data: new TextEncoder().encode(manifestOf(project, chosen, earlier, timing)) });
  return files;
}
