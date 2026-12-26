"""The import job: reads the SEQTRAK, builds tracks and clips, records audio."""

from dataclasses import dataclass, field

from . import audiofile, planner
from . import protocol as p
from .reader import SeqtrakError, read_project, select_pattern
from .tasks import Ask, Send, Sleep, Until

SESSION, ARRANGEMENT = "session", "arrangement"

COLORS = (
    0xFF3636, 0xF66C03, 0xFFA529, 0xFFF034, 0x87FF67, 0x3DC300, 0x00BFAF,
    0x19E9FF, 0x5480E4, 0xE553A0, 0xBAA0FF,
)

# Recorded past the second pass, so the loop can start late by the latency.
_SPARE_BEATS = 1.0
_MONITOR_OFF = 2
_SILENCE = 0.0005  # about -66 dB


@dataclass
class Options:
    target: str = SESSION
    layout: str = planner.SCENES
    record_audio: bool = True
    all_tracks: bool = True
    excluded: frozenset = frozenset()


@dataclass
class Result:
    summary: str
    warnings: list


@dataclass
class _Tracks:
    midi: object
    audio: object = None


@dataclass
class _Recording:
    take: planner.Take
    clip: object
    slot: object


@dataclass
class _Saved:
    """Live settings that recording has to change."""

    values: dict = field(default_factory=dict)
    soloed: list = field(default_factory=list)


class Importer:
    def __init__(self, song, make_note, port_name, show_arrangement=lambda: None,
                 progress=lambda text, fraction: None, log=lambda text: None):
        self._song = song
        self._make_note = make_note
        self._port_name = port_name
        self._show_arrangement = show_arrangement
        self._show_progress = progress
        self._log = log
        self._cancelled = False
        self.unit_tracks = []  # as found on the unit, for an abrupt stop
        self._warnings = []

    def cancel(self):
        """Stop at the next safe point. Never interrupts putting things back."""
        self._cancelled = True

    def _progress(self, text, fraction):
        self._check_cancelled()
        self._show_progress(text, fraction)

    def _check_cancelled(self):
        if self._cancelled:
            raise SeqtrakError("Cancelled. Anything already imported was kept.")

    def restore_messages(self):
        """Puts the unit back without waiting for replies, for when Live is closing."""
        messages = []
        for track in self.unit_tracks:
            messages.append(p.change(p.selected_pattern(track.index), track.selected))
            messages.append(p.mute_message(track.index, track.muted))
        return messages + [p.STOP]

    def scan(self):
        return read_project(self._progress, self.unit_tracks)

    def run(self, options):
        """Job: returns a Result."""
        song = self._song
        if options.record_audio and song.count_in_duration:
            raise SeqtrakError("Set Live's metronome Count-In to None, then try again.")
        song.stop_playing()
        yield Until(lambda: not song.is_playing, 2)
        yield Sleep(0.3)  # let the unit follow, if Live was driving it

        project = yield from read_project(
            lambda text, fraction: self._progress(text, fraction * 0.1), self.unit_tracks
        )
        self._warnings = list(project.warnings)
        chosen = planner.takes(project, options.excluded)
        if not chosen:
            raise SeqtrakError("There are no patterns with notes to import.")
        if not 20 <= project.tempo <= 999:
            raise SeqtrakError("Live cannot run at the project's tempo of %d BPM." % project.tempo)
        self._warn_about_midi(project)

        song.tempo = float(project.tempo)
        tracks = yield from self._create_tracks(project, chosen, options)
        first_row, created_rows = self._find_rows(max(take.pattern for take in chosen) + 1)
        self._create_midi_clips(project, chosen, tracks, first_row)
        recorded = []
        if options.record_audio:
            recorded = yield from self._record_all(project, chosen, tracks, first_row)
        if options.target == ARRANGEMENT:
            self._progress("Building the arrangement", 0.98)
            yield from self._build_arrangement(project, chosen, tracks, first_row, options.layout)
            self._remove_session_copies(chosen, tracks, first_row, created_rows)
            song.back_to_arranger = False
            self._show_arrangement()
        kind = "%d pattern%s" % (len(chosen), "" if len(chosen) == 1 else "s")
        audio = " with audio" if recorded else " as MIDI only"
        view = "the Arrangement" if options.target == ARRANGEMENT else "Session View"
        return Result("Imported %s%s into %s." % (kind, audio, view), self._warnings)

    def _warn_about_midi(self, project):
        patterns = [n for track in project.tracks for n in track.patterns]
        missing = []
        if any(n.retriggers for n in patterns):
            missing.append("step retriggers")
        if any(n.conditions for n in patterns):
            missing.append("step conditions")
        if any(n.other_events for n in patterns):
            missing.append("recorded knob movements")
        if project.swing:
            missing.append("swing")
        if missing:
            self._warnings.append(
                "The MIDI clips leave out %s. The audio has them." % ", ".join(missing)
            )

    # --- Tracks and clips ---------------------------------------------------

    def _create_tracks(self, project, chosen, options):
        used = {take.track for take in chosen}
        wanted = [t for t in project.tracks if options.all_tracks or t.index in used]
        tracks = {}
        if options.record_audio:
            for source in wanted:
                self._song.create_audio_track(-1)
                track = self._song.tracks[-1]
                tracks[source.index] = _Tracks(None, track)
                self._label(track, source, "")
                if not (yield from self._route(track, "input", "Ext. In", "1/2")):
                    raise SeqtrakError(
                        "Live has no stereo input 1/2. In Live's Audio settings choose the Yamaha "
                        "Steinberg USB ASIO driver and switch on 1/2 in Input Config."
                    )
                track.current_monitoring_state = _MONITOR_OFF
                track.mute = source.muted
        unrouted = 0
        for source in wanted:
            self._song.create_midi_track(-1)
            track = self._song.tracks[-1]
            tracks.setdefault(source.index, _Tracks(None)).midi = track
            self._label(track, source, " MIDI")
            # Without the port there is no point in waiting for it on every track.
            if unrouted or not (yield from self._route(
                track, "output", self._port_name, "Ch. %d" % (source.index + 1)
            )):
                unrouted += 1
            # The notes and the recorded audio would otherwise sound together.
            track.mute = options.record_audio or source.muted
        if unrouted:
            self._warnings.append(
                "%d MIDI tracks could not be routed to the SEQTRAK. Switch on Track for its MIDI "
                "output in Live's settings to play the MIDI clips on it." % unrouted
            )
        return tracks

    @staticmethod
    def _label(track, source, suffix):
        track.name = "%d %s%s" % (source.index + 1, source.name, suffix)
        track.color = COLORS[source.index]

    def _route(self, track, direction, type_name, channel_name):
        """Job: returns whether it worked. Live offers a new track's choices a little late."""
        for kind, wanted in (("type", type_name), ("channel", channel_name)):
            options = "available_%s_routing_%ss" % (direction, kind)

            def find():
                names = [(o.display_name.lower(), o) for o in getattr(track, options)]
                exact = [o for name, o in names if name == wanted.lower()]
                return exact or [o for name, o in names if wanted.lower() in name]

            yield Until(find, 2)
            found = find()
            if not found:
                self._log("%s: no %s %s called %r among %s" % (
                    track.name, direction, kind, wanted,
                    [o.display_name for o in getattr(track, options)]))
                return False
            setattr(track, "%s_routing_%s" % (direction, kind), found[0])
            yield Sleep(0.05)
        return True

    def _find_rows(self, count):
        """The first row below all existing clips, adding scenes as needed."""
        song = self._song
        first = 0
        for track in song.tracks:
            for index, slot in enumerate(track.clip_slots):
                if slot.has_clip:
                    first = max(first, index + 1)
        created = 0
        while len(song.scenes) < first + count:
            song.create_scene(-1)
            created += 1
        for n in range(count):
            song.scenes[first + n].name = "SEQTRAK Pattern %d" % (n + 1)
        return first, created

    def _create_midi_clips(self, project, chosen, tracks, first_row):
        for take in chosen:
            pattern = _pattern(project, take)
            slot = tracks[take.track].midi.clip_slots[first_row + take.pattern]
            slot.create_clip(take.beats)
            slot.clip.name = _clip_name(project, take)
            slot.clip.add_new_notes(
                tuple(self._make_note(*note) for note in planner.midi_notes(pattern))
            )

    # --- Recording ----------------------------------------------------------

    def _record_all(self, project, chosen, tracks, first_row):
        song = self._song
        saved = _Saved()
        recorded, silent = [], []
        total = sum(2 * take.beats + _SPARE_BEATS for take in chosen)
        done = 0.0
        try:
            self._prepare_live(saved)
            for take in chosen:
                self._progress(
                    "Recording %s pattern %d" % (p.TRACK_NAMES[take.track], take.pattern + 1),
                    0.1 + 0.88 * done / total,
                )
                slot = tracks[take.track].audio.clip_slots[first_row + take.pattern]
                clip = yield from self._record(take, tracks[take.track].audio, slot)
                clip.name = _clip_name(project, take)
                recorded.append(_Recording(take, clip, slot))
                done += 2 * take.beats + _SPARE_BEATS
                if (yield from self._is_silent(clip)):
                    silent.append(take)
                    if len(silent) == len(recorded) >= min(2, len(chosen)):
                        raise SeqtrakError(
                            "The recordings are silent. In Live's Audio settings choose the "
                            "Yamaha Steinberg USB ASIO driver and switch on inputs 1/2."
                        )
        finally:
            # The unit comes first: nothing that fails in Live may leave it muted.
            try:
                self._attempt(song.stop_playing)
                yield Sleep(0.4)  # the unit stops with Live
                yield from self._restore_unit()
            finally:
                self._restore_live(saved)
                # Loop what was recorded even after a cancel or an error.
                self._attempt(self._set_loops, project, recorded)
        for take in silent:
            self._warnings.append(
                "%s pattern %d recorded as silence." % (p.TRACK_NAMES[take.track], take.pattern + 1)
            )
        return recorded

    def _record(self, take, track, slot):
        song = self._song
        yield from self._solo_on_unit(take.track)
        if not (yield from select_pattern(take.track, take.pattern)):
            raise SeqtrakError("Could not select a pattern on the SEQTRAK.")
        yield Sleep(0.5)  # let the last take's echoes fade

        song.stop_all_clips()
        song.current_song_time = 0.0
        track.arm = True
        track.solo = True
        complete = False
        try:
            yield Sleep(0.15)  # the position only takes effect once Live has run
            # The first pass lets the unit settle on Live's clock and fills in
            # echoes that wrap around the loop. The second is the one kept.
            beats = 2 * take.beats + _SPARE_BEATS
            slot.fire(record_length=beats)
            yield Sleep(0.4)
            replies = yield Ask([p.SEQUENCER_STATUS])
            if not song.is_playing or not slot.has_clip:
                raise SeqtrakError("Live did not start recording.")
            if replies[p.SEQUENCER_STATUS] == (0,):
                raise SeqtrakError(
                    "The SEQTRAK did not start with Live. In Live's MIDI settings switch on Sync "
                    "for the SEQTRAK output."
                )
            limit = beats * 60.0 / song.tempo + 5
            finished = yield Until(
                lambda: self._cancelled or not song.is_playing or not slot.has_clip
                or not slot.clip.is_recording,
                limit,
            )
            self._check_cancelled()
            if not finished or not song.is_playing or not slot.has_clip:
                raise SeqtrakError("Recording was interrupted.")
            complete = True
        finally:
            song.stop_playing()
            track.arm = False
            track.solo = False
            yield Sleep(0.2)  # the unit stops, and Live finishes the file
            if not complete and slot.has_clip:
                slot.delete_clip()
        yield Until(lambda: not song.is_playing, 2)
        return slot.clip

    def _solo_on_unit(self, wanted):
        for _ in range(3):
            yield Send(*(p.mute_message(t, t != wanted) for t in range(p.TRACK_COUNT)))
            yield Sleep(0.05)
            replies = yield Ask([p.track_mute(t) for t in range(p.TRACK_COUNT)])
            if all(
                replies[p.track_mute(t)] and bool(replies[p.track_mute(t)][0]) == (t != wanted)
                for t in range(p.TRACK_COUNT)
            ):
                return
        raise SeqtrakError("Could not mute the other SEQTRAK tracks.")

    def _restore_unit(self):
        for _ in range(3):
            yield Send(*(p.mute_message(t.index, t.muted) for t in self.unit_tracks))
            yield Sleep(0.05)
            replies = yield Ask([p.track_mute(t.index) for t in self.unit_tracks])
            if all(
                replies[p.track_mute(t.index)]
                and bool(replies[p.track_mute(t.index)][0]) == t.muted
                for t in self.unit_tracks
            ):
                break
        else:
            self._warnings.append("Check the mutes on the SEQTRAK: they could not be restored.")
        for track in self.unit_tracks:
            if not (yield from select_pattern(track.index, track.selected)):
                self._warnings.append(
                    "%s could not be put back on pattern %d." % (track.name, track.selected + 1)
                )

    def _attempt(self, function, *args):
        """For cleaning up, where one failure must not stop the rest."""
        try:
            function(*args)
        except Exception as error:
            self._log("while cleaning up: %r" % error)
            self._warnings.append("A step of tidying up failed: %s" % error)

    def _prepare_live(self, saved):
        song = self._song
        # Anything else playing would reach the SEQTRAK's USB input and the recording.
        wanted = {
            "metronome": False, "loop": False, "record_mode": False, "punch_in": False,
            "punch_out": False, "clip_trigger_quantization": 0,
        }
        for name, value in wanted.items():
            saved.values[name] = getattr(song, name)
            setattr(song, name, value)
        for track in list(song.tracks) + list(song.return_tracks):
            if track.solo:
                saved.soloed.append(track)
                track.solo = False

    def _restore_live(self, saved):
        for name, value in saved.values.items():
            self._attempt(setattr, self._song, name, value)
        for track in saved.soloed:
            self._attempt(setattr, track, "solo", True)

    def _is_silent(self, clip):
        for _ in range(10):
            try:
                return audiofile.file_peak(clip.file_path) < _SILENCE
            except (OSError, ValueError) as error:
                problem = error
            yield Sleep(0.1)  # Live may still be writing it
        self._log("could not check %s: %s" % (clip.file_path, problem))
        return False

    def _set_loops(self, project, recorded):
        latency = self._measure_latency(project, recorded)
        self._log("measured latency: %.1f ms" % (latency * 1000))
        beats_late = latency * self._song.tempo / 60.0
        for recording in recorded:
            start = recording.take.beats + beats_late
            _set_loop(recording.clip, start, recording.take.beats)

    def _measure_latency(self, project, recorded):
        """How late the audio is, from drum hits whose exact time is known."""
        seconds_per_beat = 60.0 / self._song.tempo
        found = []
        for recording in recorded:
            take = recording.take
            if take.track >= p.DRUM_TRACK_COUNT:
                continue
            ticks = sorted({note.tick for note in _pattern(project, take).notes})
            # The hit with the longest silence before it, on the second pass.
            length = int(take.beats * p.TICKS_PER_BEAT)
            gaps = [(tick - before) % length or length
                    for before, tick in zip([ticks[-1]] + ticks, ticks)]
            hit = ticks[gaps.index(max(gaps))]
            clip = recording.clip
            expected = clip.beat_to_sample_time(take.beats + hit / p.TICKS_PER_BEAT)
            expected /= clip.sample_rate
            lead = min(0.08, max(gaps) / p.TICKS_PER_BEAT * seconds_per_beat / 4)
            try:
                samples, rate = audiofile.read_mono(
                    clip.file_path, expected - lead, lead + 0.15
                )
            except (OSError, ValueError):
                continue
            at = audiofile.onset(samples, rate, lead / 4)
            if at is not None:
                found.append(at - lead)
        if not found:
            if recorded:
                self._warnings.append(
                    "No clear drum hit to measure the delay from, so the audio may sit "
                    "slightly late."
                )
            return 0.0
        # Slow attacks only ever read late, so lean towards the early ones.
        found.sort()
        return found[len(found) // 4]

    # --- Arrangement --------------------------------------------------------

    def _build_arrangement(self, project, chosen, tracks, first_row, layout):
        sections, placements = planner.arrange(project, chosen, layout)
        left_out = {(t.track, t.pattern) for t in chosen} - {
            (place.track, place.pattern) for place in placements
        }
        for track, pattern in sorted(left_out):
            self._warnings.append(
                "%s pattern %d is not in any scene, so it is not in the Arrangement."
                % (p.TRACK_NAMES[track], pattern + 1)
            )
        end = max(
            (clip.end_time for track in self._song.tracks for clip in track.arrangement_clips),
            default=0.0,
        )
        offset = -(-end // 4) * 4.0  # after existing clips, on a bar
        for place in placements:
            for track in (tracks[place.track].audio, tracks[place.track].midi):
                if track is None:
                    continue
                clip = track.clip_slots[first_row + place.pattern].clip
                start, full = clip.loop_start, clip.loop_end
                if place.beats < full - start:
                    clip.loop_end = start + place.beats
                track.duplicate_clip_to_arrangement(clip, offset + place.start)
                clip.loop_end = full
        yield from self._add_locators(sections, offset)

    def _add_locators(self, sections, offset):
        song = self._song
        taken = {cue.time for cue in song.cue_points}
        for section in sections:
            time = offset + section.start
            if time in taken:
                continue  # set_or_delete_cue would remove it
            song.current_song_time = time
            yield Sleep(0.15)  # the position only takes effect once Live has run
            song.set_or_delete_cue()
            yield Sleep(0.15)
            for cue in song.cue_points:
                if abs(cue.time - time) < 0.001:
                    cue.name = "SEQTRAK " + section.name
        song.current_song_time = offset

    def _remove_session_copies(self, chosen, tracks, first_row, created_rows):
        for take in chosen:
            for track in (tracks[take.track].audio, tracks[take.track].midi):
                if track is not None:
                    track.clip_slots[first_row + take.pattern].delete_clip()
        song = self._song
        rows = max(take.pattern for take in chosen) + 1
        for n in range(rows):
            song.scenes[first_row + n].name = ""
        for _ in range(created_rows):
            song.delete_scene(len(song.scenes) - 1)


def _pattern(project, take):
    return next(n for n in project.tracks[take.track].patterns if n.index == take.pattern)


def _clip_name(project, take):
    sound = project.tracks[take.track].sound or p.TRACK_NAMES[take.track]
    return "%s P%d" % (sound, take.pattern + 1)


def _set_loop(clip, start, beats):
    """Loop `beats` from `start`. Ends move first, as a loop may never be empty."""
    clip.warping = True
    clip.looping = True
    clip.end_marker = start + beats
    clip.loop_end = start + beats
    clip.loop_start = start
    clip.start_marker = start
