// Finds where a recorded pattern starts and cuts a clean loop. Pure functions.

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
export { median };

/**
 * Time of beat 0 (ms) from the notes the unit reported while playing.
 * events: [{pitch, time}]; guess: roughly when it started, within ~40 ms.
 * Returns {start, spread}, or null without enough to go on.
 */
export function fitStart(pattern, events, tempo, guess, swing = 0) {
  const tickMs = 60000 / tempo / 480, loop = pattern.steps * 120 * tickMs;
  let notes = pattern.notes;
  if (swing) { // swing delays every second step, so time only the others
    const straight = notes.filter((note) => Math.round(note.tick / 120) % 2 === 0);
    if (straight.length) notes = straight;
  }
  // Go by pitch, unless the unit reports other pitches than it stores.
  const samePitch = events.some((event) => notes.some((note) => note.pitch === event.pitch));
  const offs = [];
  for (const event of events) {
    const phase = event.time - guess;
    if (phase < loop - 60) continue; // the first beat after starting is uneven
    let best = Infinity;
    for (const note of notes) {
      if (samePitch && note.pitch !== event.pitch) continue;
      let off = (phase - note.tick * tickMs) % loop;
      if (off > loop / 2) off -= loop;
      if (off < -loop / 2) off += loop;
      if (Math.abs(off) < Math.abs(best)) best = off;
    }
    // Further off than this it is another note, such as a retrigger.
    if (Math.abs(best) < Math.max(45, 60 * tickMs)) offs.push(best);
  }
  if (!offs.length) return null;
  const middle = median(offs);
  return { start: guess + middle, spread: median(offs.map((off) => Math.abs(off - middle))) };
}

/** Largest absolute sample over all channels in [from, to). */
export function peak(channels, from = 0, to = Infinity) {
  let most = 0;
  for (const channel of channels) {
    for (let n = Math.max(0, from), end = Math.min(to, channel.length); n < end; n++) {
      const value = Math.abs(channel[n]);
      if (value > most) most = value;
    }
  }
  return most;
}

/** Frame of the first hit after a quiet lead-in, or null if there is no clear one. */
export function firstOnset(channels, rate, from) {
  const window = Math.round(rate * 0.05), length = channels[0].length;
  const loud = (n) => Math.max(...channels.map((channel) => Math.abs(channel[n])));
  let first = from;
  while (first < length && loud(first) < 0.003) first++;
  if (first >= length) return null;
  const top = peak(channels, first, first + window);
  if (peak(channels, from - Math.round(rate * 0.1), from) > top * 0.05) return null;
  let at = first;
  while (at < length && loud(at) < top * 0.1) at++;
  let half = at;
  while (half < length && loud(half) < top * 0.5) half++;
  if (half - first > rate * 0.01) return null; // fades in: no attack to measure
  // Step back to where the attack leaves silence.
  for (const floor = Math.max(from, at - Math.round(rate * 0.003)); at > floor && loud(at - 1) > top * 0.01;) at--;
  return at;
}

/** Whether a sound faded away after `from` and then something loud followed, such as a notification from the computer. */
export function comesBack(channels, rate, from) {
  const window = Math.round(rate * 0.02), top = peak(channels, 0, from);
  let faded = false;
  for (let at = from; at < channels[0].length; at += window) {
    const level = peak(channels, at, at + window);
    if (level < top * 0.1) faded = true;
    else if (faded && level > top * 0.5) return true;
  }
  return false;
}

/**
 * Whether the sound was cut dead and came back at full strength, as when the
 * browser drops audio. A sound that ends abruptly on its own is fine.
 */
export function hasDropout(channels, rate) {
  const shortest = Math.round(rate * 0.0025), longest = Math.round(rate * 0.15);
  let zeros = 0, before = 0;
  for (let n = 0; n < channels[0].length; n++) {
    const level = Math.max(...channels.map((channel) => Math.abs(channel[n])));
    if (level === 0) { zeros++; continue; }
    if (zeros >= shortest && zeros <= longest && before > 0.01 && level > 0.01) return true;
    zeros = 0;
    before = level;
  }
  return false;
}

/**
 * Exactly one pass, `frames` long from `start`. The last few milliseconds
 * blend into what came just before the start, so the loop point is seamless.
 */
export function cutLoop(channels, start, frames, rate) {
  const fade = Math.min(Math.round(rate * 0.005), start, frames >> 1);
  return channels.map((channel) => {
    const out = channel.slice(start, start + frames);
    for (let n = 0; n < fade; n++) {
      const mix = (n + 1) / (fade + 1), at = frames - fade + n;
      out[at] = out[at] * (1 - mix) + channel[start - fade + n] * mix;
    }
    return out;
  });
}
