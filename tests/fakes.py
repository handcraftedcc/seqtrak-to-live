"""A simulated SEQTRAK and a simulated Live, sharing one clock."""

import random
import struct
import wave
from types import SimpleNamespace

from SeqtrakImporter import protocol as p
from SeqtrakImporter.tasks import Runner


class Clock:
    now = 100.0

    def __call__(self):
        return self.now


def split14(value):
    return value >> 7, value & 0x7F


class FakeSeqtrak:
    """Answers like the real unit: silent clamping, sparse drums, lost messages."""

    def __init__(self, loss=0.1, all_six=False):
        self.random = random.Random(1)
        self.loss = loss
        self.reachable = 6 if all_six else 3
        self.outbox = []
        self.types = [1] * 7 + [2, 2, 4, 5]
        self.steps = [[16] * 6 for _ in range(11)]
        self.notes = {}  # (track, pattern) -> [(tick, pitch, velocity, gate)]
        self.selected = [0] * 11
        self.muted = [False] * 11
        self.scenes = {}  # index -> (patterns, mutes)
        self.playing = self.dead = False
        self.tempo = 120
        self.mode = 0
        self.written = set()

    def send(self, message):
        message = tuple(message)
        if self.dead:
            return
        if message == p.START or message == p.STOP:
            self.playing = message == p.START
        elif message[0] & 0xF0 == 0xB0:
            assert message[1] == 23
            self.muted[message[0] & 15] = message[2] >= 64
        elif message[2] == 0x30:
            if self.random.random() < self.loss:
                return
            data = self.answer(message[6:9])
            if data is not None:
                self.outbox.append(p.change(message[6:9], *data))
        elif message[2] == 0x10:
            address = message[6:9]
            self.written.add(address)
            track = address[1] & 15
            assert address == p.selected_pattern(track), "unexpected write"
            self.selected[track] = min(message[9], self.reachable - 1)

    def answer(self, address):
        high, middle, low = address
        track = middle & 15
        if address == p.SEQUENCER_STATUS:
            return (int(self.playing),)
        if address == p.GENERAL_MODE:
            return (self.mode,)
        if address == p.PROJECT_NUMBER:
            return (0,)
        if address == p.PROJECT_NAME:
            return (0, *b"Demo", 0)
        if address == p.TEMPO:
            return split14(self.tempo)
        if address == p.PATTERN_SELECT_MODE:
            return (int(self.reachable == 6),)
        if address == p.SWING:
            return split14(128)
        if high == 0x71:
            if low not in self.scenes:
                return ()
            patterns, mutes = self.scenes[low]
            return (0, 0, *patterns, 0, *mutes, *[0] * 8)
        if high == 0x01:
            return {0x3C: (self.types[track],), 0x35: (0, *b"Sound", 0)}.get(low)
        if high == 0x30:
            if low == 0:
                return (100,)
            if low == 0x0F:
                return (self.selected[track],)
            if low == 0x29:
                return (125 if self.muted[track] else 0,)
            return split14(self.steps[track][(low - 0x16) // 2])
        if high == 0x70:
            if self.types[track] != 1:
                return None
            if middle >> 4 == 6:
                return (0,)
            for tick, pitch, velocity, gate in self.current(track):
                if (tick + 60) // 120 == low:
                    return (pitch, velocity, 0, tick - low * 120 + 60, *split14(gate))
            return ()
        if high in (0x25, 0x75):
            track = (middle >> 4) + (7 if high == 0x75 else 0)
            index = ((middle & 7) << 7) | low
            notes = sorted(self.current(track))
            if index >= len(notes):
                return ()
            tick, pitch, velocity, gate = notes[index]
            return (*split14(tick), 0, pitch, velocity, 0, *split14(gate))
        return None

    def current(self, track):
        return self.notes.get((track, self.selected[track]), [])


def option(name):
    return SimpleNamespace(display_name=name)


class FakeClip:
    def __init__(self, beats, path=None):
        self.name = ""
        self.loop_start, self.loop_end = 0.0, beats
        self.start_marker, self.end_marker = 0.0, beats
        self.looping = self.warping = True
        self.is_recording = False
        self.file_path = path
        self.notes = []

        self.sample_rate = 8000
        self.tempo = 120

    def add_new_notes(self, notes):
        self.notes += notes

    def beat_to_sample_time(self, beat):
        return (beat * 60 / self.tempo + FakeSong.PRE_ROLL) * self.sample_rate


class FakeSlot:
    def __init__(self, track):
        self.track, self.clip = track, None

    @property
    def has_clip(self):
        return self.clip is not None

    def create_clip(self, beats):
        assert not self.has_clip
        self.clip = FakeClip(beats)

    def delete_clip(self):
        assert self.has_clip
        self.clip = None

    def fire(self, record_length):
        self.track.song.record(self, record_length)


class FakeTrack:
    def __init__(self, song, scenes, audio):
        self.song, self.audio = song, audio
        self.name, self.color = "", 0
        self.arm = self.solo = self.mute = False
        self.current_monitoring_state = 1
        self.clip_slots = [FakeSlot(self) for _ in range(scenes)]
        self.arrangement_clips = []
        self.created = song.clock()
        self.input_routing_type = self.input_routing_channel = None
        self.output_routing_type = self.output_routing_channel = None

    # Live fills these in some time after the track is created.
    def _late(self, names):
        ready = self.song.clock() > self.created + 0.1
        return [option(name) for name in names] if ready else [option("No Output")]

    @property
    def available_input_routing_types(self):
        return self._late(["No Input", "Ext. In"])

    @property
    def available_input_routing_channels(self):
        return self._late(["1", "1/2"]) if self.input_routing_type else []

    @property
    def available_output_routing_types(self):
        return self._late(["Main", self.song.port])

    @property
    def available_output_routing_channels(self):
        channels = ["Ch. %d" % n for n in range(16, 0, -1)]
        return self._late(channels) if self.output_routing_type else []

    def duplicate_clip_to_arrangement(self, clip, time):
        self.arrangement_clips.append(SimpleNamespace(
            name=clip.name, start_time=time, end_time=time + clip.loop_end - clip.loop_start))


class FakeSong:
    LATENCY = 0.045
    PRE_ROLL = 0.3  # the file may start before the clip's first beat

    def __init__(self, clock, unit, folder, scenes=8):
        self.clock, self.unit, self.folder = clock, unit, folder
        self.tempo = 97.0
        self.is_playing = False
        self.current_song_time = 0.0
        self.count_in_duration = 0
        self.metronome = self.loop = True
        self.record_mode = self.punch_in = self.punch_out = False
        self.clip_trigger_quantization = 4
        self.back_to_arranger = False
        self.scenes = [SimpleNamespace(name="") for _ in range(scenes)]
        self.tracks, self.return_tracks, self.cue_points = [], [], []
        self.sync = self.audible = True
        self.takes = []
        self.port = "SeqtrakImporter Output (SEQTRAK-1)"
        self._recording = None

    def create_audio_track(self, _index):
        self.tracks.append(FakeTrack(self, len(self.scenes), True))

    def create_midi_track(self, _index):
        self.tracks.append(FakeTrack(self, len(self.scenes), False))

    def create_scene(self, _index):
        self.scenes.append(SimpleNamespace(name=""))
        for track in self.tracks:
            track.clip_slots.append(FakeSlot(track))

    def delete_scene(self, index):
        del self.scenes[index]
        for track in self.tracks:
            del track.clip_slots[index]

    def set_or_delete_cue(self):
        self.cue_points.append(SimpleNamespace(time=self.current_song_time, name=""))

    def stop_all_clips(self):
        pass

    def stop_playing(self):
        if self.is_playing:
            self.is_playing = False
            self.unit.send(p.STOP)

    def record(self, slot, beats):
        assert slot.track.arm and slot.track.solo and not self.metronome and not self.loop
        assert self.current_song_time == 0 and not self.unit.playing
        heard = [t for t in range(11) if not self.unit.muted[t]]
        assert len(heard) == 1, "exactly one SEQTRAK track must be audible"
        self.takes.append((heard[0], self.unit.selected[heard[0]]))
        slot.clip = FakeClip(beats, str(self.folder / ("take%d.wav" % len(self.takes))))
        slot.clip.is_recording = True
        self.is_playing = True
        if self.sync:
            self.unit.send(p.START)
        self._recording = slot.clip, self.clock() + beats * 60 / self.tempo
        self._write(slot.clip.file_path, heard[0], beats)

    def _write(self, path, track, beats):
        rate = 8000
        frames = [0] * int((beats * 60 / self.tempo + self.PRE_ROLL) * rate)
        ticks = self.unit.steps[track][self.unit.selected[track]] * 120
        for cycle in range(int(beats * 480 // ticks) + 1):
            for tick, *_ in self.unit.current(track):
                at = int(((cycle * ticks + tick) / 480 * 60 / self.tempo + self.LATENCY + self.PRE_ROLL) * rate)
                for n in range(at, min(at + 400, len(frames))):
                    frames[n] = 20000 if self.audible else 0
        with wave.open(path, "wb") as file:
            file.setnchannels(2)
            file.setsampwidth(3)
            file.setframerate(rate)
            file.writeframes(b"".join(struct.pack("<i", f << 8)[:3] * 2 for f in frames))

    def tick(self):
        if self._recording and self.clock() >= self._recording[1]:
            self._recording[0].is_recording = False
            self._recording = None


def run(job, unit, clock, song=None, on_tick=lambda: None):
    """Run a job to its end in simulated time."""
    runner = Runner(job, unit.send, clock)
    runner.start()
    for _ in range(200000):
        if runner.done:
            break
        clock.now += 0.02
        if song:
            song.tick()
        pending, unit.outbox = unit.outbox, []
        for message in pending:
            runner.receive(message)
        on_tick()
        runner.tick()
    assert runner.done, "the job never finished"
    if runner.error:
        raise runner.error
    return runner.result
