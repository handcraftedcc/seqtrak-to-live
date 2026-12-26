"""Just enough WAV and AIFF reading to check a take and time its first hit."""

import array
import struct
import sys


def _read(path, start, seconds):
    """(interleaved samples, channels, sample rate, scale to -1..1)

    Raises ValueError for a file that is not finished or not understood.
    """
    try:
        return _parse(path, start, seconds)
    except (struct.error, KeyError, ZeroDivisionError) as error:
        raise ValueError("unreadable audio file: %r" % error) from error


def _parse(path, start, seconds):
    with open(path, "rb") as file:
        kind, _, form = struct.unpack("4s4s4s", file.read(12))
        big = kind == b"FORM"
        if not big and (kind not in (b"RIFF", b"RF64") or form != b"WAVE"):
            raise ValueError("not a WAV or AIFF file")
        layout = data_at = size = None
        while data_at is None or layout is None:
            header = file.read(8)
            if len(header) < 8:
                raise ValueError("no audio data")
            name, length = struct.unpack(">4sI" if big else "<4sI", header)
            body = file.tell()
            if name == b"fmt ":
                tag, channels, rate, _, _, bits = struct.unpack("<HHIIHH", file.read(16))
                if tag == 0xFFFE:
                    tag = struct.unpack("<H", file.read(10)[8:10])[0]
                layout = channels, rate, bits, tag == 3, False
            elif name == b"COMM":
                channels, _, bits = struct.unpack(">hIh", file.read(8))
                exponent, mantissa = struct.unpack(">HQ", file.read(10))
                rate = int(mantissa * 2.0 ** (exponent - 16383 - 63))
                compression = file.read(4) if form == b"AIFC" else b"NONE"
                layout = channels, rate, bits, compression.lower() == b"fl32", compression != b"sowt"
            elif name in (b"data", b"SSND"):
                data_at, size = body, length
                if name == b"SSND":
                    data_at, size = body + 8, length - 8
            file.seek(body + length + (length & 1))

        channels, rate, bits, is_float, big_endian = layout
        width = bits // 8
        frame = width * channels
        file.seek(data_at + int(start * rate) * frame)
        available = max(0, size - int(start * rate) * frame)
        wanted = available if seconds is None else min(available, int(seconds * rate) * frame)
        raw = file.read(wanted)
    raw = raw[: len(raw) // frame * frame]

    if width == 3:
        # Widen to 32 bits by adding a low zero byte to each sample.
        wide = bytearray(len(raw) // 3 * 4)
        for n in range(3):
            wide[n + (0 if big_endian else 1)::4] = raw[n::3]
        raw, width = bytes(wide), 4
    values = array.array({2: "h", 4: "f" if is_float else "i"}[width])
    values.frombytes(raw)
    if big_endian != (sys.byteorder == "big"):
        values.byteswap()
    scale = 1.0 if is_float else 1.0 / (1 << (8 * width - 1))
    return values, channels, rate, scale


def read_mono(path, start, seconds):
    """(samples in -1..1, sample rate) for part of a file, the louder channel at each point."""
    values, channels, rate, scale = _read(path, max(0.0, start), seconds)
    samples = [
        max(values[n:n + channels], key=abs) * scale for n in range(0, len(values), channels)
    ]
    return samples, rate


def file_peak(path):
    """The loudest sample of a whole file. Fast enough for Live's main thread."""
    values, _, _, scale = _read(path, 0.0, None)
    return max(max(values), -min(values)) * scale if values else 0.0


def _peak(samples):
    return max(map(abs, samples), default=0.0)


def onset(samples, rate, quiet_seconds):
    """Seconds to the first hit after a quiet lead-in, or None if there is no clear one."""
    lead = int(quiet_seconds * rate)
    loudest = _peak(samples[lead:])
    if loudest < 0.01 or _peak(samples[:lead]) > loudest * 0.1:
        return None
    threshold = loudest * 0.2
    for index in range(lead, len(samples)):
        if abs(samples[index]) >= threshold:
            return index / rate
    return None
