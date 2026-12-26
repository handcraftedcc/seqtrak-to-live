// Builds an Ableton Live 12.4 Set as XML text. No browser or device access.
import template from "./template.js";

const escape = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const number = (value) => String(+value.toFixed(9));

/** Values are escaped; names in `raw` are XML made here. */
function render(text, values, raw = {}) {
  return text.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    if (name in raw) return raw[name];
    if (!(name in values)) throw new Error(`Nothing to put in ${name}`);
    return escape(values[name]);
  });
}

/** The Seqtrak's MIDI input as Live names it on Windows. {} is Yamaha's USB id. */
const midiOut = (channel) => ({
  OUT_TARGET: `MidiOut/External.Dev:SEQTRAK-1{0499-1754-0-out-0}/${channel}`,
  OUT_NAME: "SEQTRAK-1",
  OUT_CHANNEL: `Ch. ${channel + 1}`,
});

function clipValues(clip, name, color, id, placement) {
  const start = placement ? placement.start : 0;
  return {
    ID: id, NAME: name, COLOR: color, TAKE: placement ? id + 1 : -1,
    START: number(start), END: number(start + (placement ? placement.beats : clip.beats)),
    LOOP: number(clip.beats),
  };
}

function midiClip(clip, ...rest) {
  const keys = new Map();
  let id = 0;
  for (const note of [...clip.notes].sort((a, b) => a.start - b.start)) {
    if (!keys.has(note.pitch)) keys.set(note.pitch, []);
    keys.get(note.pitch).push(
      `<MidiNoteEvent Time="${number(note.start)}" Duration="${number(note.duration)}" ` +
      `Velocity="${note.velocity}" OffVelocity="64" NoteId="${++id}" />`);
  }
  const tracks = [...keys].sort((a, b) => a[0] - b[0]).map(([pitch, notes], n) =>
    `<KeyTrack Id="${n}"><Notes>${notes.join("")}</Notes><MidiKey Value="${pitch}" /></KeyTrack>`);
  return render(template.midiClip, { ...clipValues(clip, ...rest), NEXT_NOTE: id + 1 }, { KEYS: tracks.join("") });
}

function audioClip(clip, ...rest) {
  // Two markers fix the tempo: the file holds exactly one pass of the pattern.
  const seconds = clip.frames / clip.rate;
  const warp = [[0, 0], [seconds, clip.beats]].map(([time, beat], n) =>
    `<WarpMarker Id="${n}" SecTime="${time}" BeatTime="${number(beat)}" />`).join("");
  return render(template.audioClip, {
    ...clipValues(clip, ...rest),
    FILE: clip.file, FILE_SIZE: clip.fileSize, FRAMES: clip.frames, RATE: clip.rate,
  }, { WARP: warp });
}

// Measured in Live: at 0 dB, Simpler and Drum Sampler add 7.9 dB at velocity 127 and take
// off 0.9 dB at 64. This volume plays the samples as loud as they were recorded.
const levelAt = (velocity) => -(7.9 - ((127 - velocity) * 8.8) / 63);

/** A Simpler that maps the samples over the keyboard. Every edition of Live has it. */
function simpler({ name, oneShot, velocity, parts }) {
  const seconds = Math.max(...parts.map((part) => part.frames / part.rate));
  return render(template.simpler, {
    NAME: name, VOLUME: number(levelAt(velocity)), TRIGGER: oneShot ? 4 : 0, DECAY: oneShot ? number(Math.min(60000, seconds * 1000)) : 600,
  }, {
    PARTS: parts.map((part, n) => render(template.samplePart, {
      ID: n, NAME: part.name, ROOT: part.pitch, LOW: part.low, HIGH: part.high,
      FILE: part.file, FILE_SIZE: part.fileSize, FRAMES: part.frames, LAST: part.frames - 1, RATE: part.rate,
    })).join(""),
  });
}

/** A Drum Rack with one pad per sample, each with its own Drum Sampler. */
function drumRack({ name, oneShot, velocity, parts }) {
  const volume = levelAt(velocity) + (oneShot ? 1.6 : 0); // its Trigger mode is that much quieter, also measured
  const lowest = Math.min(...parts.map((part) => part.pitch));
  return render(template.drumRack, { NAME: name, SCROLL: Math.max(0, Math.min(28, 28 - (lowest >> 2))) }, {
    PADS: parts.map((part, n) => render(template.drumPad, { ID: n, NAME: part.title, SELECTED: n === 0, NOTE: 128 - part.pitch }, {
      DEVICE: render(template.drumCell, {
        // One-shots play to the end. Others stop with the note, as quickly as on the SEQTRAK.
        NAME: part.title, VOLUME: number(volume), GATE: oneShot ? 0 : 1, DECAY: 0.05,
        FILE: part.file, FILE_SIZE: part.fileSize, FRAMES: part.frames, RATE: part.rate,
      }),
    })).join(""),
  });
}

/**
 * tracks: [{kind: "group"|"midi"|"audio", name, color, channel?, muted, group?, instrument?, clips: [{key, name, beats, ...}]}]
 *   `group` is the index of the group track it is in, which must come right before its tracks.
 *   A MIDI track with an `instrument` {name, kit, oneShot, velocity, parts} plays that instead of
 *   the SEQTRAK: a Drum Rack for a kit, or else a Simpler.
 *   a clip has `row` for its Session scene, plus `notes`, or `file`, `fileSize`, `frames`, `rate`.
 * scale: {root, live}, shown for the Set and its MIDI clips, or null to keep Live's own.
 * placements: [{track, clip, start, beats}] by index; sections: [{name, start}].
 */
export function liveSet({ tempo, scale, tracks, rows, placements, sections, view }) {
  // Automation targets need ids unique across the Set; the main track keeps its own.
  let id = 1 + Math.max(...[...template.set.matchAll(/ Id="(\d+)"/g)].map((m) => +m[1]));
  const fresh = (xml) => xml.replace(/<(Pointee|[\w.]*Target(?:s?\.\d+)?) Id="\d+"/g, (_, tag) => `<${tag} Id="${id++}"`);

  const slot = (n, clip = "") =>
    `<ClipSlot Id="${n}"><LomId Value="0" /><ClipSlot>${clip ? `<Value>${clip}</Value>` : "<Value />"}</ClipSlot><HasStop Value="true" /></ClipSlot>`;
  const all = rows.map((_, n) => n);

  const trackXml = tracks.map((track, index) => {
    const common = { ID: index + 10, NAME: track.name, COLOR: track.color, ON: !track.muted };
    if (track.kind === "group") {
      return fresh(render(template.groupTrack, common, {
        GROUP_SLOTS: all.map((n) => `<GroupTrackSlot Id="${n}"><LomId Value="0" /></GroupTrackSlot>`).join(""),
        FREEZE_SLOTS: all.map((n) => slot(n)).join(""),
      }));
    }
    const grouped = track.group !== undefined;
    const make = track.kind === "midi" ? midiClip : audioClip;
    const slots = all.map((row) => {
      const clip = track.clips.find((c) => c.row === row);
      return slot(row, clip && make(clip, clip.name, track.color, 0));
    });
    const arranged = placements.filter((p) => p.track === index).map((p, n) => {
      const clip = track.clips[p.clip];
      return make(clip, clip.name, track.color, n, p);
    });
    return fresh(render(template[`${track.kind}Track`], {
      ...common,
      GROUP: grouped ? track.group + 10 : -1,
      AUDIO_TARGET: grouped ? "AudioOut/GroupTrack" : "AudioOut/Main", AUDIO_NAME: grouped ? "Group" : "Master",
      ...(track.kind !== "midi" ? {} : track.instrument ? { OUT_TARGET: "MidiOut/None", OUT_NAME: "None", OUT_CHANNEL: "" } : midiOut(track.channel)),
    }, {
      DEVICES: !track.instrument ? "" : track.instrument.kit ? drumRack(track.instrument) : simpler(track.instrument),
      SLOTS: slots.join(""), FREEZE_SLOTS: all.map((n) => slot(n)).join(""), ARRANGEMENT: arranged.join(""),
    }));
  });

  const xml = render(template.set, { TEMPO: tempo, NEXT_ID: id, VIEW: view === "arrangement" ? 0 : 1 }, {
    TRACKS: trackXml.join(""),
    MAIN_SLOTS: all.map((n) => slot(n)).join(""),
    SCENES: rows.map((name, n) => render(template.scene, { ID: n, NAME: name, TEMPO: tempo })).join(""),
    LOCATORS: sections.map(({ name, start }, n) =>
      `<Locator Id="${n}"><LomId Value="0" /><Time Value="${number(start)}" /><Name Value="${escape(name)}" />` +
      `<Annotation Value="" /><IsSongStart Value="false" /></Locator>`).join(""),
  });
  if (!scale) return xml;
  const on = scale.live !== null; // Live has no custom scales, so it shows none for those
  return xml.replace(/<ScaleInformation>\s*<Root Value="\d+" \/>\s*<Name Value="\d+" \/>/g, `<ScaleInformation><Root Value="${scale.root}" /><Name Value="${scale.live ?? 0}" />`)
    .replace(/<(IsInKey|InKey) Value="\w+" \/>/g, `<$1 Value="${on}" />`);
}
