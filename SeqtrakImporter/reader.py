"""Reads the project loaded on the SEQTRAK into plain data. No Live imports.

Reading an unselected pattern means selecting it first, so the scan moves each
track's pattern selection and puts it back. It never changes notes or sounds.
"""

from dataclasses import dataclass, field

from . import protocol as p
from .tasks import Ask, Send, Sleep


class SeqtrakError(Exception):
    """A problem worth showing to the user as is."""


@dataclass
class Note:
    tick: int  # from the start of the pattern; can be slightly negative
    pitch: int
    velocity: int
    gate: int  # ticks


@dataclass
class Pattern:
    index: int
    steps: int
    notes: list = field(default_factory=list)
    other_events: int = 0  # recorded knob movements and the like
    retriggers: int = 0
    conditions: int = 0
    unread: int = 0

    @property
    def beats(self):
        return self.steps / 4.0

    @property
    def has_notes(self):
        return bool(self.notes)


@dataclass
class Track:
    index: int
    type: int
    sound: str
    volume: int
    muted: bool
    selected: int
    patterns: list = field(default_factory=list)

    @property
    def name(self):
        return p.TRACK_NAMES[self.index]


@dataclass
class Scene:
    index: int
    patterns: tuple
    mutes: tuple


@dataclass
class Project:
    number: int
    name: str
    tempo: int
    swing: int
    tracks: list
    scenes: list
    warnings: list


def require(replies, address, what):
    data = replies.get(address)
    if not data:
        raise SeqtrakError("The SEQTRAK did not report %s. Try again." % what)
    return data


def check_ready():
    """Fail early, with a useful message, unless the unit answers and is stopped."""
    replies = yield Ask([p.SEQUENCER_STATUS, p.GENERAL_MODE])
    if all(data is None for data in replies.values()):
        raise SeqtrakError(
            "The SEQTRAK is not answering. Check that it is on and connected, that the "
            "SEQTRAK app is closed, and that its MIDI ports are chosen for this script."
        )
    if require(replies, p.SEQUENCER_STATUS, "whether it is playing")[0]:
        raise SeqtrakError("The SEQTRAK is playing. Stop it and try again.")
    if require(replies, p.GENERAL_MODE, "its mode")[0]:
        raise SeqtrakError(
            "The SEQTRAK is in Song or Scene mode. Leave it "
            "(hold ALL and press PROJECT) and try again."
        )


def select_pattern(track, pattern):
    """Select a pattern and confirm it: the unit clamps bad selections silently."""
    address = p.selected_pattern(track)
    for _ in range(3):
        yield Send(p.change(address, pattern))
        yield Sleep(0.02)
        replies = yield Ask([address])
        if replies[address] and replies[address][0] == pattern:
            return True
    return False


def read_project(progress=lambda text, fraction: None, tracks=None):
    """Job: returns a Project.

    `tracks`, if given, is the list to fill, so that a caller who has to stop
    abruptly knows how the unit was set up.
    """
    progress("Connecting to the SEQTRAK", 0.0)
    yield from check_ready()

    numbers = range(p.TRACK_COUNT)
    basics = [p.PROJECT_NUMBER, p.PROJECT_NAME, p.TEMPO, p.PATTERN_SELECT_MODE, p.SWING]
    for t in numbers:
        basics += [
            p.track_type(t), p.sound_name(t), p.track_volume(t),
            p.track_mute(t), p.selected_pattern(t),
        ]
        basics += [p.pattern_steps(t, n) for n in range(p.PATTERN_COUNT)]
    basics += [p.scene(n) for n in range(p.SCENE_COUNT)]
    progress("Reading track settings", 0.05)
    replies = yield Ask(basics)

    project = Project(
        number=require(replies, p.PROJECT_NUMBER, "the project number")[0],
        name=p.packed_text(replies[p.PROJECT_NAME] or ()),
        tempo=p.int7(require(replies, p.TEMPO, "the tempo")),
        swing=p.int7(replies[p.SWING]) - 128 if replies[p.SWING] else 0,
        tracks=[] if tracks is None else tracks,
        scenes=[],
        warnings=[],
    )
    all_six = require(replies, p.PATTERN_SELECT_MODE, "the pattern mode")[0] == 1
    reachable = p.PATTERN_COUNT if all_six else 3

    for n in range(p.SCENE_COUNT):
        data = replies[p.scene(n)]
        if data is None:
            project.warnings.append("Scene %d did not answer and was skipped." % (n + 1))
        elif len(data) >= 25:
            project.scenes.append(Scene(n, tuple(data[2:13]), tuple(data[14:25])))

    lengths = {}
    for t in numbers:
        name = p.TRACK_NAMES[t]
        track = Track(
            index=t,
            type=require(replies, p.track_type(t), "the type of %s" % name)[0],
            sound=p.packed_text(replies[p.sound_name(t)] or ()),
            volume=require(replies, p.track_volume(t), "the volume of %s" % name)[0],
            muted=require(replies, p.track_mute(t), "the mute of %s" % name)[0] != 0,
            selected=require(replies, p.selected_pattern(t), "the pattern of %s" % name)[0],
        )
        project.tracks.append(track)
        for n in range(reachable):
            data = require(
                replies, p.pattern_steps(t, n), "the length of %s pattern %d" % (name, n + 1)
            )
            lengths[t, n] = min(128, max(1, p.int7(data)))

    moved = []
    try:
        for t in numbers:
            track = project.tracks[t]
            # The selected pattern first: a track with one pattern is never touched.
            order = sorted(range(reachable), key=lambda n: (n != track.selected, n))
            for done, n in enumerate(order):
                progress(
                    "Reading %s pattern %d" % (track.name, n + 1),
                    0.1 + 0.9 * (t * reachable + done) / (p.TRACK_COUNT * reachable),
                )
                if n != track.selected:
                    if track not in moved:
                        moved.append(track)
                    if not (yield from select_pattern(t, n)):
                        raise SeqtrakError(
                            "Could not select %s pattern %d." % (track.name, n + 1)
                        )
                pattern = Pattern(n, lengths[t, n])
                if t < p.DRUM_TRACK_COUNT and track.type == p.TYPE_DRUM:
                    yield from _read_steps(t, pattern)
                else:
                    yield from _read_events(t, pattern)
                # Notes past the end stay stored when a pattern is shortened, but never play.
                end = pattern.steps * p.TICKS_PER_STEP
                pattern.notes = [note for note in pattern.notes if note.tick < end]
                if pattern.unread:
                    project.warnings.append(
                        "%s pattern %d: %d positions did not answer, so notes may be missing."
                        % (track.name, n + 1, pattern.unread)
                    )
                track.patterns.append(pattern)
            track.patterns.sort(key=lambda pattern: pattern.index)
    finally:
        for track in moved:
            if not (yield from select_pattern(track.index, track.selected)):
                project.warnings.append(
                    "%s could not be put back on pattern %d."
                    % (track.name, track.selected + 1)
                )
    _add_warnings(project, reachable)
    return project


def _read_steps(track, pattern):
    addresses = [p.step_note(track, step) for step in range(pattern.steps)]
    replies = yield Ask(addresses)
    used = []
    for step, address in enumerate(addresses):
        data = replies[address]
        if data is None:
            pattern.unread += 1
        elif len(data) >= 6:
            pitch, velocity, retrigger, micro = data[:4]
            tick = step * p.TICKS_PER_STEP + micro - p.CENTRED_MICRO_TIMING
            pattern.notes.append(Note(tick, pitch, velocity, max(1, p.int7(data[4:6]))))
            pattern.retriggers += retrigger != 0
            used.append(p.step_condition(track, step))
    conditions = yield Ask(used)
    pattern.conditions = sum(1 for data in conditions.values() if data and data[0])


# A list that long is not a real pattern; stop rather than read forever.
_MAX_EVENTS = 2048
_BATCH = 16


def _read_events(track, pattern):
    # Melodic lists are dense, so a whole empty batch is the end.
    for start in range(0, _MAX_EVENTS, _BATCH):
        addresses = [p.event(track, start + n) for n in range(_BATCH)]
        replies = yield Ask(addresses)
        found = False
        for address in addresses:
            data = replies[address]
            if data is None:
                pattern.unread += 1
            elif len(data) >= 8:
                found = True
                if data[2] != 0:
                    pattern.other_events += 1
                    continue
                pattern.notes.append(
                    Note(p.int7(data[:2]), data[3], data[4], max(1, p.int7(data[6:8])))
                )
        if not found:
            break
    pattern.notes.sort(key=lambda note: (note.tick, note.pitch))


def _add_warnings(project, reachable):
    if reachable < p.PATTERN_COUNT:
        if any(n >= reachable for scene in project.scenes for n in scene.patterns):
            project.warnings.append(
                "Some scenes use patterns 4-6, but the project is in 3-pattern mode, so those "
                "patterns were not read. Switch the unit to 6 patterns and scan again."
            )
    for track in project.tracks:
        if track.volume == 0 and any(pattern.has_notes for pattern in track.patterns):
            project.warnings.append("%s has its volume at 0, so its audio will be silent." % track.name)
