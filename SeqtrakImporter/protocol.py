"""SEQTRAK SysEx framing and value parsing. No I/O and no Live imports.

Protocol facts come from https://github.com/jaeggerr/seqtrak-docs (MIT).
An address is a 3-tuple (high, mid, low). Tracks and patterns are 0-based here.
"""

TRACK_NAMES = (
    "KICK", "SNARE", "CLAP", "HAT 1", "HAT 2", "PERC 1", "PERC 2",
    "SYNTH 1", "SYNTH 2", "DX", "SAMPLER",
)
TRACK_COUNT = len(TRACK_NAMES)
DRUM_TRACK_COUNT = 7
PATTERN_COUNT = 6
SCENE_COUNT = 16

# Track types, as read from track_type(). Drum tracks can be re-typed on the unit.
TYPE_DRUM, TYPE_SYNTH, TYPE_DRUMKIT, TYPE_DX, TYPE_SAMPLER = 1, 2, 3, 4, 5
TYPE_NAMES = {1: "Drum", 2: "Synth", 3: "DrumKit", 4: "DX", 5: "Sampler"}

TICKS_PER_STEP = 120
TICKS_PER_BEAT = 480
CENTRED_MICRO_TIMING = 60

START = (0xFA,)
STOP = (0xFC,)

_HEADER = (0x7F, 0x1C, 0x0C)

PROJECT_NUMBER = (0x01, 0x10, 0x15)
PROJECT_NAME = (0x01, 0x10, 0x16)
GENERAL_MODE = (0x01, 0x10, 0x17)  # 0 normally, 2 in Song mode
SEQUENCER_STATUS = (0x01, 0x10, 0x20)  # 1 while playing
TEMPO = (0x30, 0x40, 0x76)
PATTERN_SELECT_MODE = (0x30, 0x40, 0x79)  # 1 unlocks patterns 4-6
SWING = (0x30, 0x40, 0x7C)  # centred on 128


def track_type(track):
    return (0x01, 0x10 | track, 0x3C)


def sound_name(track):
    return (0x01, 0x10 | track, 0x35)


def track_volume(track):
    return (0x30, 0x50 | track, 0x00)


def selected_pattern(track):
    return (0x30, 0x50 | track, 0x0F)


def pattern_steps(track, pattern):
    return (0x30, 0x50 | track, 0x16 + 2 * pattern)


def track_mute(track):
    return (0x30, 0x50 | track, 0x29)


def step_note(track, step):
    """A step of the selected pattern. Only Drum-type tracks answer."""
    return (0x70, 0x40 | track, step)


def step_condition(track, step):
    return (0x70, 0x60 | track, step)


def event(track, index):
    """An event of the selected pattern, for every track type except Drum."""
    if track < DRUM_TRACK_COUNT:
        return (0x25, (track << 4) | (index >> 7), index & 0x7F)
    # The melodic block counts its own four tracks from zero.
    return (0x75, ((track - DRUM_TRACK_COUNT) << 4) | (index >> 7), index & 0x7F)


def scene(index):
    return (0x71, 0x40, index)


def request(address):
    return (0xF0, 0x43, 0x30) + _HEADER + tuple(address) + (0xF7,)


def change(address, *data):
    return (0xF0, 0x43, 0x10) + _HEADER + tuple(address) + tuple(data) + (0xF7,)


def mute_message(track, muted):
    """CC 23 on the track's channel, the mute control Yamaha documents."""
    return (0xB0 | track, 23, 127 if muted else 0)


def parse_reply(message):
    """(address, data) for a parameter message from the unit, else None."""
    message = tuple(message)
    if (
        len(message) < 10
        or message[0] != 0xF0
        or message[1] != 0x43
        or message[2] & 0xF0 != 0x10
        or message[3:6] != _HEADER
        or message[-1] != 0xF7
    ):
        return None
    return message[6:9], message[9:-1]


def int7(data):
    value = 0
    for byte in data:
        value = (value << 7) | byte
    return value


def packed_text(data):
    """Text sent as groups of 8: a byte of high bits, then up to 7 characters."""
    out = bytearray()
    for start in range(0, len(data), 8):
        high_bits, *group = data[start:start + 8]
        for offset, low in enumerate(group):
            out.append(low | (((high_bits >> (6 - offset)) & 1) << 7))
    return bytes(out).split(b"\0")[0].decode("utf-8", "replace").strip()
