"""Decides what to record and where it goes. No I/O and no Live imports."""

from dataclasses import dataclass

SCENES, PATTERNS = "scenes", "patterns"


@dataclass(frozen=True)
class Take:
    """One pattern of one track, recorded on its own."""

    track: int
    pattern: int
    beats: float


@dataclass(frozen=True)
class Placement:
    """A clip in the Arrangement. `beats` is less than the clip for a cut-off repeat."""

    track: int
    pattern: int
    start: float
    beats: float


@dataclass(frozen=True)
class Section:
    name: str
    start: float
    beats: float


def takes(project, excluded=()):
    """Every pattern that has notes, except the excluded (track, pattern) pairs."""
    return [
        Take(track.index, pattern.index, pattern.beats)
        for track in project.tracks
        for pattern in track.patterns
        if pattern.has_notes and (track.index, pattern.index) not in excluded
    ]


def arrange(project, chosen, layout):
    """(sections, placements) for the chosen takes, starting at beat 0.

    Each section lasts as long as its longest pattern; shorter ones repeat.
    """
    beats = {(take.track, take.pattern): take.beats for take in chosen}
    columns = []
    if layout == SCENES:
        for scene in project.scenes:
            played = {
                t: n for t, (n, mute) in enumerate(zip(scene.patterns, scene.mutes)) if not mute
            }
            columns.append(("Scene %d" % (scene.index + 1), played))
    if not any((t, n) in beats for _, played in columns for t, n in played.items()):
        columns = [
            ("Pattern %d" % (n + 1), {t: n for t in range(len(project.tracks))})
            for n in sorted({take.pattern for take in chosen})
        ]

    sections, placements, start = [], [], 0.0
    for name, played in columns:
        used = [(t, n) for t, n in played.items() if (t, n) in beats]
        if not used:
            continue
        length = max(beats[key] for key in used)
        sections.append(Section(name, start, length))
        for key in used:
            position = 0.0
            while position < length:
                size = min(beats[key], length - position)
                placements.append(Placement(key[0], key[1], start + position, size))
                position += size
        start += length
    return sections, placements


def midi_notes(pattern):
    """(pitch, start, duration, velocity) in beats, with all starts inside the loop."""
    length = pattern.beats
    return [
        (note.pitch, (note.tick / 480.0) % length, note.gate / 480.0, note.velocity)
        for note in pattern.notes
    ]
