"""What Live talks to: MIDI in and out, a regular tick, and the web page."""

import json
import os
import traceback

import Live

from . import planner
from . import protocol as p
from .importer import ARRANGEMENT, SESSION, Importer, Options, Result
from .reader import SeqtrakError
from .tasks import Runner
from .webserver import WebServer

PORT = 8128
_PAGE = os.path.join(os.path.dirname(__file__), "page.html")


class SeqtrakImporter:
    def __init__(self, c_instance):
        self._c_instance = c_instance
        self._runner = None
        self._importer = None
        self._status = {"state": "idle", "text": "", "fraction": 0.0}
        self._project = None
        try:
            self._server = WebServer(PORT, self._handle)
            self._tell("SEQTRAK Importer: open http://127.0.0.1:%d" % PORT)
        except OSError as error:
            self._server = None
            self._tell("SEQTRAK Importer could not use port %d: %s" % (PORT, error))

    def _log(self, text):
        self._c_instance.log_message("[SEQTRAK] " + text)

    def _tell(self, text):
        self._log(text)
        self._c_instance.show_message(text)

    # --- Jobs ---------------------------------------------------------------

    @property
    def _busy(self):
        return self._runner is not None

    def _start(self, state, make_job):
        app = Live.Application.get_application()
        self._importer = Importer(
            self._c_instance.song(), _make_note, "SEQTRAK",
            show_arrangement=lambda: app.view.show_view("Arranger"),
            progress=self._on_progress, log=self._log,
        )
        self._status = {"state": state, "text": "Starting", "fraction": 0.0}
        self._runner = Runner(make_job(self._importer), self._c_instance.send_midi)
        self._runner.start()

    def _on_progress(self, text, fraction):
        self._status.update(text=text, fraction=fraction)

    def _finish(self):
        runner, self._runner = self._runner, None
        if runner.error is not None:
            error = runner.error
            if isinstance(error, SeqtrakError):
                text = str(error)
            else:
                text = "Something went wrong: %s. Details are in Live's Log.txt." % error
                self._log("".join(traceback.format_exception(error)))
            self._status = {"state": "error", "text": text, "fraction": 0.0}
        elif isinstance(runner.result, Result):
            self._status = {
                "state": "done", "text": runner.result.summary, "fraction": 1.0,
                "warnings": runner.result.warnings,
            }
        else:
            self._project = _describe(runner.result)
            self._status = {"state": "scanned", "text": "", "fraction": 1.0}
        self._tell("SEQTRAK Importer: " + (self._status["text"] or "scan finished"))

    # --- The web page -------------------------------------------------------

    def _handle(self, method, path, body):
        if (method, path) == ("GET", "/"):
            with open(_PAGE, "rb") as file:
                return 200, "text/html", file.read()
        if (method, path) == ("GET", "/status"):
            return _json(200, dict(self._status, busy=self._busy, project=self._project))
        if (method, path) == ("POST", "/cancel"):
            if self._busy:
                self._importer.cancel()
            return _json(200, {})
        if method == "POST" and path in ("/scan", "/import"):
            if self._busy:
                return _json(409, {"error": "Already working"})
            if path == "/scan":
                self._start("scanning", lambda importer: importer.scan())
                return _json(200, {})
            try:
                options = _options(body)
            except (KeyError, TypeError, ValueError):
                return _json(400, {"error": "Bad options"})
            self._start("importing", lambda importer: importer.run(options))
            return _json(200, {})
        return _json(404, {"error": "Not found"})

    # --- Called by Live -----------------------------------------------------

    def update_display(self):
        if self._server is not None:
            self._server.poll()
        if self._runner is not None:
            self._runner.tick()
            if self._runner.done:
                self._finish()

    def receive_midi(self, midi_bytes):
        if self._runner is not None:
            self._runner.receive(midi_bytes)

    def receive_midi_chunk(self, midi_chunk):
        for midi_bytes in midi_chunk:
            self.receive_midi(midi_bytes)

    def disconnect(self):
        if self._server is not None:
            self._server.close()
        if self._busy:
            # There is no time to wait for replies, so put the unit back blind.
            for message in self._importer.restore_messages():
                try:
                    self._c_instance.send_midi(message)
                except Exception as error:
                    self._log("could not send %s: %s" % (message, error))
            self._runner = None

    def suggest_input_port(self):
        return "SEQTRAK"

    def suggest_output_port(self):
        return "SEQTRAK"

    def build_midi_map(self, midi_map_handle):
        pass

    def refresh_state(self):
        pass

    def connect_script_instances(self, instances):
        pass

    def handle_sysex(self, midi_bytes):
        pass

    def can_lock_to_devices(self):
        return False

    def lock_to_device(self, device):
        pass

    def unlock_from_device(self, device):
        pass

    def toggle_lock(self):
        pass

    def set_appointed_device(self, device):
        pass

    def is_extension(self):
        return False

    def suggest_map_mode(self, cc_no, channel):
        return Live.MidiMap.MapMode.absolute

    def supports_pad_translation(self):
        return False


def _make_note(pitch, start, duration, velocity):
    return Live.Clip.MidiNoteSpecification(
        pitch=pitch, start_time=start, duration=duration, velocity=velocity
    )


def _json(status, data):
    return status, "application/json", json.dumps(data).encode("utf-8")


def _options(body):
    target, layout = body["target"], body["layout"]
    if target not in (SESSION, ARRANGEMENT) or layout not in (planner.SCENES, planner.PATTERNS):
        raise ValueError
    return Options(
        target=target, layout=layout, record_audio=bool(body["audio"]),
        all_tracks=bool(body["allTracks"]),
        excluded=frozenset((int(t), int(n)) for t, n in body["excluded"]),
    )


def _describe(project):
    return {
        "number": project.number + 1,
        "name": project.name,
        "tempo": project.tempo,
        "warnings": project.warnings,
        "scenes": len(project.scenes),
        "tracks": [
            {
                "index": track.index,
                "name": track.name,
                "type": p.TYPE_NAMES.get(track.type, ""),
                "sound": track.sound,
                "patterns": [
                    {"index": n.index, "steps": n.steps, "notes": len(n.notes)}
                    for n in track.patterns
                ],
            }
            for track in project.tracks
        ],
    }
