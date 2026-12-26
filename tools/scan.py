"""Print what is on a connected SEQTRAK, without Live (Windows only).

    python tools/scan.py [--notes] [--json FILE]

Close Live and the SEQTRAK app first. Changes no notes or sounds.
"""

import argparse
import dataclasses
import json
import signal
import sys
import time
from pathlib import Path

sys.path[:0] = [str(Path(__file__).resolve().parents[1]), str(Path(__file__).resolve().parent)]

import winmidi  # noqa: E402
from SeqtrakImporter import protocol, reader  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--notes", action="store_true", help="list every note")
    parser.add_argument("--json", type=Path, help="also save the scan to a file")
    args = parser.parse_args()

    # Ctrl+C stops between patterns, so that the unit is always put back.
    interrupted = []
    signal.signal(signal.SIGINT, lambda *_: interrupted.append(True))

    def progress(_text, _fraction):
        if interrupted:
            raise reader.SeqtrakError("Cancelled.")

    port = winmidi.Port()
    started = time.monotonic()
    try:
        project = winmidi.run(reader.read_project(progress), port)
    except reader.SeqtrakError as error:
        sys.exit(str(error))
    finally:
        port.close()

    print("Project %d %r  %d BPM  swing %+d  (read in %.1f s)" % (
        project.number + 1, project.name, project.tempo, project.swing,
        time.monotonic() - started))
    for track in project.tracks:
        print("%-8s %-8s %-22s vol %3d%s  selected %d" % (
            track.name, protocol.TYPE_NAMES.get(track.type, track.type), track.sound,
            track.volume, " MUTED" if track.muted else "", track.selected + 1))
        for pattern in track.patterns:
            if not (pattern.has_notes or pattern.other_events):
                continue
            print("    pattern %d: %3d steps, %3d notes, %d other events, %d retriggers, %d conditions" % (
                pattern.index + 1, pattern.steps, len(pattern.notes), pattern.other_events,
                pattern.retriggers, pattern.conditions))
            if args.notes:
                for note in pattern.notes:
                    print("        tick %5d  pitch %3d  velocity %3d  gate %d" % (
                        note.tick, note.pitch, note.velocity, note.gate))
    for scene in project.scenes:
        print("scene %d: patterns %s mutes %s" % (
            scene.index + 1, [n + 1 for n in scene.patterns], list(scene.mutes)))
    for warning in project.warnings:
        print("! " + warning)
    if args.json:
        args.json.write_text(json.dumps(dataclasses.asdict(project), indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
