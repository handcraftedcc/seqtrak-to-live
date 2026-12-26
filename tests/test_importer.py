import json
import socket
import struct
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parent)]

from fakes import Clock, FakeSeqtrak, FakeSong, run  # noqa: E402
from SeqtrakImporter import planner, protocol as p, reader  # noqa: E402
from SeqtrakImporter.importer import Importer, Options  # noqa: E402
from SeqtrakImporter.webserver import WebServer  # noqa: E402

KICK = [(0, 60, 100, 120), (480, 60, 90, 120), (960, 60, 100, 120), (1440, 60, 100, 120)]


def example_unit(**settings):
    unit = FakeSeqtrak(**settings)
    unit.notes = {
        (0, 0): KICK,
        (0, 1): [(-10, 60, 100, 120), (250, 60, 100, 60)],
        (1, 0): [(480, 60, 100, 120)],
        (7, 0): [(t * 240, 40 + t, 127, 200) for t in range(32)],
    }
    unit.steps[7][0] = 64
    unit.steps[1][0] = 12
    unit.scenes = {0: ([0] * 11, [0] * 11), 1: ([1] * 11, [0] * 11), 2: ([2] * 11, [0] * 11)}
    unit.selected[0] = 1
    unit.muted[7] = True
    return unit


class ReaderTest(unittest.TestCase):
    def read(self, unit):
        return run(reader.read_project(), unit, Clock())

    def test_reads_every_pattern_despite_lost_messages(self):
        unit = example_unit()
        project = self.read(unit)
        got = {
            (t.index, n.index): [(x.tick, x.pitch, x.velocity, x.gate) for x in n.notes]
            for t in project.tracks for n in t.patterns if n.has_notes
        }
        self.assertEqual(got, unit.notes)
        self.assertEqual(project.name, "Demo")
        self.assertEqual(project.tracks[7].patterns[0].steps, 64)
        self.assertEqual(len(project.scenes), 3)
        self.assertEqual(project.warnings, [])

    def test_puts_selections_back_and_writes_nothing_else(self):
        unit = example_unit()
        self.read(unit)
        self.assertEqual(unit.selected, [1] + [0] * 10)
        self.assertLessEqual(unit.written, {p.selected_pattern(t) for t in range(11)})

    def test_retyped_drum_track_uses_event_list(self):
        unit = example_unit()
        unit.types[6] = 2
        unit.notes[6, 0] = [(0, 60, 100, 240), (0, 64, 100, 240), (130, 67, 100, 240)]
        project = self.read(unit)
        self.assertEqual([n.pitch for n in project.tracks[6].patterns[0].notes], [60, 64, 67])

    def test_patterns_four_to_six(self):
        unit = example_unit(all_six=True)
        unit.notes[2, 5] = KICK
        self.assertEqual(len(self.read(unit).tracks[2].patterns[5].notes), 4)
        limited = example_unit()
        limited.scenes[0] = ([4] * 11, [0] * 11)
        self.assertIn("patterns 4-6", " ".join(self.read(limited).warnings))

    def test_ignores_notes_past_a_shortened_pattern(self):
        unit = example_unit()
        unit.steps[7][0] = 16
        self.assertEqual(len(self.read(unit).tracks[7].patterns[0].notes), 8)

    def test_refuses_when_not_ready(self):
        for change, text in ((("dead", True), "not answering"), (("playing", True), "is playing"),
                             (("mode", 2), "Song or Scene")):
            unit = example_unit()
            setattr(unit, *change)
            with self.assertRaisesRegex(reader.SeqtrakError, text):
                self.read(unit)
            self.assertEqual(unit.written, set())


class PlannerTest(unittest.TestCase):
    def setUp(self):
        self.project = run(reader.read_project(), example_unit(), Clock())
        self.takes = planner.takes(self.project)

    def test_takes_skip_empty_and_excluded(self):
        self.assertEqual([(t.track, t.pattern) for t in self.takes], [(0, 0), (0, 1), (1, 0), (7, 0)])
        self.assertEqual(len(planner.takes(self.project, {(0, 1)})), 3)

    def test_scenes_repeat_short_patterns_and_cut_the_last(self):
        sections, places = planner.arrange(self.project, self.takes, planner.SCENES)
        self.assertEqual([(s.name, s.start, s.beats) for s in sections],
                         [("Scene 1", 0, 16), ("Scene 2", 16, 4)])
        kick = [x.start for x in places if x.track == 0]
        self.assertEqual(kick, [0, 4, 8, 12, 16])
        snare = [(x.start, x.beats) for x in places if x.track == 1]
        self.assertEqual(snare, [(0, 3), (3, 3), (6, 3), (9, 3), (12, 3), (15, 1)])

    def test_scene_mutes(self):
        scene = self.project.scenes[0]
        scene.mutes = (1,) + scene.mutes[1:]
        _, places = planner.arrange(self.project, self.takes, planner.SCENES)
        self.assertNotIn((0, 0), {(x.track, x.pattern) for x in places})

    def test_falls_back_to_patterns_without_scenes(self):
        self.project.scenes = []
        sections, _ = planner.arrange(self.project, self.takes, planner.SCENES)
        self.assertEqual([s.name for s in sections], ["Pattern 1", "Pattern 2"])

    def test_early_note_wraps_to_the_end_of_the_loop(self):
        starts = [n[1] for n in planner.midi_notes(self.project.tracks[0].patterns[1])]
        self.assertAlmostEqual(starts[0], 4 - 10 / 480)


class ImportTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.clock, self.unit = Clock(), example_unit()
        self.song = FakeSong(self.clock, self.unit, Path(folder.name))
        self.importer = Importer(self.song, lambda *note: note, "SEQTRAK")

    def run_import(self, on_tick=lambda: None, **options):
        return run(self.importer.run(Options(**options)), self.unit, self.clock, self.song, on_tick)

    def assert_put_back(self):
        self.assertEqual(self.unit.selected, [1] + [0] * 10)
        self.assertEqual(self.unit.muted, [t == 7 for t in range(11)])
        self.assertFalse(self.unit.playing or self.song.is_playing)
        self.assertTrue(self.song.metronome and self.song.loop)
        self.assertEqual(self.song.clip_trigger_quantization, 4)
        self.assertFalse(any(t.arm or t.solo for t in self.song.tracks))

    def test_session(self):
        result = self.run_import()
        self.assertEqual(result.warnings, [])
        self.assertEqual(self.song.takes, [(0, 0), (0, 1), (1, 0), (7, 0)])
        self.assertEqual(self.song.tempo, 120)
        self.assertEqual(len(self.song.tracks), 22)
        audio, midi = self.song.tracks[:11], self.song.tracks[11:]
        self.assertEqual((audio[7].name, midi[7].name), ("8 SYNTH 1", "8 SYNTH 1 MIDI"))
        self.assertEqual(midi[7].output_routing_channel.display_name, "Ch. 8")
        self.assertEqual(audio[0].input_routing_channel.display_name, "1/2")
        self.assertEqual(len(midi[7].clip_slots[0].clip.notes), 32)
        self.assertTrue(audio[7].mute and not audio[0].mute and midi[0].mute)
        self.assert_put_back()

    def test_loops_are_the_second_pass_shifted_by_the_measured_latency(self):
        self.run_import()
        late = FakeSong.LATENCY * 2  # beats at 120 BPM
        for track, beats in ((0, 4), (1, 3), (7, 16)):
            clip = self.song.tracks[track].clip_slots[0].clip
            self.assertAlmostEqual(clip.loop_start, beats + late, delta=0.005)
            self.assertAlmostEqual(clip.loop_end - clip.loop_start, beats)

    def test_existing_clips_are_left_alone(self):
        self.song.create_midi_track(-1)
        self.song.tracks[0].clip_slots[7].create_clip(4)
        self.run_import()
        self.assertTrue(self.song.tracks[0].clip_slots[7].has_clip)
        self.assertEqual(len(self.song.scenes), 10)
        self.assertTrue(self.song.tracks[1].clip_slots[8].has_clip)

    def test_arrangement(self):
        self.run_import(target="arrangement")
        for track in (self.song.tracks[0], self.song.tracks[11]):
            self.assertEqual([c.start_time for c in track.arrangement_clips], [0, 4, 8, 12, 16])
        self.assertEqual(self.song.tracks[1].arrangement_clips[-1].end_time, 16)
        self.assertFalse(any(s.has_clip for t in self.song.tracks for s in t.clip_slots))
        self.assertEqual([c.name for c in self.song.cue_points],
                         ["SEQTRAK Scene 1", "SEQTRAK Scene 2"])
        self.assert_put_back()

    def test_missing_midi_output_gives_one_warning(self):
        self.song.port = "Other"
        self.assertRegex(" ".join(self.run_import().warnings), "^11 MIDI tracks could not")

    def test_every_track_is_routed_to_its_own_channel(self):
        self.run_import()
        channels = [t.output_routing_channel.display_name for t in self.song.tracks[11:]]
        self.assertEqual(channels, ["Ch. %d" % n for n in range(1, 12)])

    def test_midi_only(self):
        result = self.run_import(record_audio=False, all_tracks=False)
        self.assertEqual([t.name for t in self.song.tracks],
                         ["1 KICK MIDI", "2 SNARE MIDI", "8 SYNTH 1 MIDI"])
        self.assertIn("MIDI only", result.summary)
        self.assertEqual(self.song.takes, [])

    def test_failures_put_everything_back(self):
        for name, text in (("sync", "switch on Sync"), ("audible", "recordings are silent")):
            with self.subTest(name):
                self.setUp()
                setattr(self.song, name, False)
                with self.assertRaisesRegex(reader.SeqtrakError, text):
                    self.run_import()
                self.assert_put_back()

    def test_live_errors_never_leave_the_unit_changed(self):
        broken = {
            "SeqtrakImporter.importer._set_loop": RuntimeError("loop"),
            "SeqtrakImporter.audiofile._parse": struct.error("half written"),
            "fakes.FakeSlot.fire": RuntimeError("fire"),
        }
        for name, error in broken.items():
            with self.subTest(name):
                self.setUp()
                with mock.patch(name, side_effect=error):
                    if "fire" in name:
                        with self.assertRaisesRegex(RuntimeError, "fire"):
                            self.run_import()
                    else:
                        self.assertTrue(self.run_import().warnings)
                self.assert_put_back()

    def test_failed_send_ends_the_job_after_cleaning_up(self):
        send, calls = self.unit.send, []

        def flaky(message):
            calls.append(message)
            if len(self.song.takes) == 1 and self.song.is_playing:
                raise OSError("port")
            send(message)

        self.unit.send = flaky
        self.song.sync = False
        with self.assertRaisesRegex(OSError, "port"):
            self.run_import()
        self.assert_put_back()

    def test_missing_stereo_input(self):
        with mock.patch("fakes.FakeTrack.available_input_routing_channels", []):
            with self.assertRaisesRegex(reader.SeqtrakError, "no stereo input"):
                self.run_import()
        self.assert_put_back()

    def test_cancel_keeps_finished_takes_and_puts_everything_back(self):
        def cancel_in_third_take():
            if len(self.song.takes) == 3:
                self.importer.cancel()

        with self.assertRaisesRegex(reader.SeqtrakError, "Cancelled"):
            self.run_import(cancel_in_third_take)
        self.assertEqual(len(self.song.takes), 3)
        self.assertGreater(self.song.tracks[0].clip_slots[0].clip.loop_start, 4)
        self.assertFalse(self.song.tracks[1].clip_slots[0].has_clip)
        self.assert_put_back()


class WebServerTest(unittest.TestCase):
    def setUp(self):
        self.calls = []

        def handle(method, path, body):
            self.calls.append((method, path, body))
            return 200, "application/json", b"x" * 300000

        self.server = WebServer(0, handle)
        self.addCleanup(self.server.close)

    def ask(self, text):
        client = socket.create_connection(("127.0.0.1", self.server.port))
        client.settimeout(0.01)
        client.sendall(text.replace("HOST", "127.0.0.1:%d" % self.server.port).encode())
        reply, deadline = b"", time.monotonic() + 5
        with client:
            while time.monotonic() < deadline:
                self.server.poll()
                try:
                    chunk = client.recv(65536)
                except TimeoutError:
                    continue
                if not chunk:
                    break
                reply += chunk
        return reply

    def test_get_and_post(self):
        reply = self.ask("GET /status HTTP/1.1\r\nHost: HOST\r\n\r\n")
        self.assertTrue(reply.startswith(b"HTTP/1.1 200") and reply.endswith(b"x" * 300000))
        body = json.dumps({"a": 1})
        self.ask("POST /scan HTTP/1.1\r\nHost: HOST\r\nOrigin: http://HOST\r\n"
                 "Content-Type: application/json\r\nContent-Length: %d\r\n\r\n%s" % (len(body), body))
        self.assertEqual(self.calls, [("GET", "/status", {}), ("POST", "/scan", {"a": 1})])

    def test_refuses_other_sites(self):
        for headers in ("Host: evil.example", "Host: HOST\r\nOrigin: https://evil.example"):
            self.assertIn(b"403", self.ask("POST /import HTTP/1.1\r\n%s\r\n\r\n" % headers)[:20])
        self.assertIn(b"415", self.ask("POST /import HTTP/1.1\r\nHost: HOST\r\n\r\n")[:20])
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()
