// Names of notes and scales.
const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export const noteName = (pitch) => `${NOTES[pitch % 12]}${Math.floor(pitch / 12) - 2}`;

// The start of Live's list of scales, in its order. A Set refers to them by number.
const SCALES = [
  ["Major", 0, 2, 4, 5, 7, 9, 11], ["Minor", 0, 2, 3, 5, 7, 8, 10], ["Dorian", 0, 2, 3, 5, 7, 9, 10],
  ["Mixolydian", 0, 2, 4, 5, 7, 9, 10], ["Lydian", 0, 2, 4, 6, 7, 9, 11], ["Phrygian", 0, 1, 3, 5, 7, 8, 10],
  ["Locrian", 0, 1, 3, 5, 6, 8, 10], ["Whole Tone", 0, 2, 4, 6, 8, 10], ["Half-whole Dim.", 0, 1, 3, 4, 6, 7, 9, 10],
  ["Whole-half Dim.", 0, 2, 3, 5, 6, 8, 9, 11], ["Minor Blues", 0, 3, 5, 6, 7, 10], ["Minor Pentatonic", 0, 3, 5, 7, 10],
  ["Major Pentatonic", 0, 2, 4, 7, 9], ["Harmonic Minor", 0, 2, 3, 5, 7, 8, 11], ["Harmonic Major", 0, 2, 4, 5, 7, 8, 11],
  ["Dorian #4", 0, 2, 3, 6, 7, 9, 10], ["Phrygian Dominant", 0, 1, 4, 5, 7, 8, 10], ["Melodic Minor", 0, 2, 3, 5, 7, 9, 11],
];

/** The scale of the seven Synth keys, which a project can change. `live` is its number in Live, or null if it has none. */
export function scaleOf(key, pads) {
  const steps = [...new Set(pads.map((note) => (((note - pads[0]) % 12) + 12) % 12))].sort((a, b) => a - b);
  const live = SCALES.findIndex(([, ...scale]) => scale.join() === steps.join());
  const root = (pads[0] + key) % 12;
  return { root, live: live < 0 ? null : live, name: `${NOTES[root]} ${live < 0 ? "custom scale" : SCALES[live][0]}` };
}
