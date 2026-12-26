// Writers for WAV, MIDI and zip files. No browser or device access.

const ascii = (text) => new TextEncoder().encode(text);

export function join(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

/** 24-bit WAV from an array of equally long channels (samples in -1..1). */
export function wav(channels, rate) {
  const frames = channels[0].length, block = channels.length * 3;
  const size = frames * block;
  const out = new Uint8Array(44 + size + (size & 1)), view = new DataView(out.buffer);
  out.set(ascii("RIFF"), 0); view.setUint32(4, out.length - 8, true);
  out.set(ascii("WAVEfmt "), 8); view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); view.setUint16(22, channels.length, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * block, true);
  view.setUint16(32, block, true); view.setUint16(34, 24, true);
  out.set(ascii("data"), 36); view.setUint32(40, size, true);
  let at = 44;
  for (let n = 0; n < frames; n++) {
    for (const channel of channels) {
      const value = Math.max(-8388608, Math.min(8388607, Math.round(channel[n] * 8388608)));
      out[at++] = value; out[at++] = value >> 8; out[at++] = value >> 16;
    }
  }
  return out;
}

const varint = (value) => {
  const bytes = [value & 127];
  while ((value >>= 7)) bytes.unshift((value & 127) | 128);
  return bytes;
};

/** Standard MIDI file with one track. Notes are {pitch, start, duration, velocity} in beats. */
export function midiFile({ name, notes, beats, tempo, channel }) {
  const PPQ = 480, events = [];
  for (const note of notes) {
    const on = Math.round(note.start * PPQ);
    const off = Math.max(on + 1, Math.round((note.start + note.duration) * PPQ));
    events.push([on, 1, [0x90 | channel, note.pitch, note.velocity]]);
    events.push([off, 0, [0x80 | channel, note.pitch, 64]]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const title = ascii(name), perBeat = Math.round(60e6 / tempo);
  const track = [
    0, 0xff, 3, ...varint(title.length), ...title,
    0, 0xff, 0x51, 3, perBeat >> 16, (perBeat >> 8) & 255, perBeat & 255,
  ];
  let last = 0;
  for (const [tick, , data] of events) { track.push(...varint(tick - last), ...data); last = tick; }
  track.push(...varint(Math.max(0, Math.round(beats * PPQ) - last)), 0xff, 0x2f, 0);
  const length = track.length;
  return new Uint8Array([
    ...ascii("MThd"), 0, 0, 0, 6, 0, 0, 0, 1, PPQ >> 8, PPQ & 255,
    ...ascii("MTrk"), length >>> 24, (length >> 16) & 255, (length >> 8) & 255, length & 255, ...track,
  ]);
}

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});

function crc32(data) {
  let value = ~0;
  for (let n = 0; n < data.length; n++) value = CRC[(value ^ data[n]) & 255] ^ (value >>> 8);
  return ~value >>> 0;
}

/** Uncompressed zip of [{path, data}]. Audio barely shrinks, so compressing only costs time. */
export function zip(files) {
  const body = [], directory = [];
  let offset = 0;
  for (const { path, data } of files) {
    const name = ascii(path), crc = crc32(data);
    const common = new DataView(new ArrayBuffer(26));
    common.setUint16(0, 20, true); common.setUint16(2, 0x0800, true); // UTF-8 names
    common.setUint16(8, 0x21, true); // 1 January 1980: a fixed date keeps exports identical
    common.setUint32(10, crc, true); common.setUint32(14, data.length, true);
    common.setUint32(18, data.length, true); common.setUint16(22, name.length, true);
    const fields = new Uint8Array(common.buffer);
    body.push(ascii("PK\x03\x04"), fields, name, data);
    const tail = new DataView(new ArrayBuffer(14));
    tail.setUint32(10, offset, true);
    directory.push(ascii("PK\x01\x02"), new Uint8Array([20, 0]), fields, new Uint8Array(tail.buffer).slice(0), name);
    offset += 30 + name.length + data.length;
  }
  const index = join(directory), end = new DataView(new ArrayBuffer(18));
  end.setUint16(4, files.length, true); end.setUint16(6, files.length, true);
  end.setUint32(8, index.length, true); end.setUint32(12, offset, true);
  return join([...body, index, ascii("PK\x05\x06"), new Uint8Array(end.buffer)]);
}

export async function gzip(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
