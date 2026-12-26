"""Rebuilds docs/template.js, the parts of a Live Set the web app fills in.

Needed only to move to a newer Live format. Give it a Set saved by that Live
with at least one empty MIDI track, one empty audio track and one MIDI clip,
a Set with an audio clip, one with a group track, one with a multi-sample
Simpler, Live's default Simpler preset, a Set with a plain Drum Rack, such as
Live's own "APC20 Demo.als", Live's default Drum Sampler preset, and a rack
preset that uses Drum Sampler:

    python tools/build_template.py blank.als audio.als group.als multisample.als Simpler.adv drumrack.als \\
        "Drum Sampler.adv" kit.adg
"""

import gzip
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path


def load(path):
    return ET.fromstring(gzip.open(path).read())


def put(element, path, value):
    element.find(path).set("Value", value)


def fill(element, path, placeholder):
    target = element.find(path)
    for child in list(target):
        target.remove(child)
    target.text = placeholder


def text(element):
    element.tail = None
    # A one-line document: Live ignores the whitespace, and it would triple the size.
    return re.sub(r">\s+<", "><", ET.tostring(element, encoding="unicode")).strip()


def track_template(track):
    track.set("Id", "{{ID}}")
    put(track, "Name/EffectiveName", "{{NAME}}")
    put(track, "Name/UserName", "{{NAME}}")
    put(track, "Color", "{{COLOR}}")
    put(track, "ViewData", "{}")
    fill(track, "DeviceChain/Mixer/Sends", None)
    put(track, "DeviceChain/Mixer/Speaker/Manual", "{{ON}}")
    put(track, "DeviceChain/MainSequencer/Recorder/IsArmed", "false")
    fill(track, "DeviceChain/MainSequencer/ClipSlotList", "{{SLOTS}}")
    fill(track, "DeviceChain/FreezeSequencer/ClipSlotList", "{{FREEZE_SLOTS}}")
    put(track, "TrackGroupId", "{{GROUP}}")
    put(track, "DeviceChain/AudioOutputRouting/Target", "{{AUDIO_TARGET}}")
    put(track, "DeviceChain/AudioOutputRouting/UpperDisplayString", "{{AUDIO_NAME}}")
    is_midi = track.tag == "MidiTrack"
    fill(track, "DeviceChain/MainSequencer/%s/ArrangerAutomation/Events"
         % ("ClipTimeable" if is_midi else "Sample"), "{{ARRANGEMENT}}")
    if is_midi:
        fill(track, "DeviceChain/DeviceChain/Devices", "{{DEVICES}}")
        put(track, "DeviceChain/MidiOutputRouting/Target", "{{OUT_TARGET}}")
        put(track, "DeviceChain/MidiOutputRouting/UpperDisplayString", "{{OUT_NAME}}")
        put(track, "DeviceChain/MidiOutputRouting/LowerDisplayString", "{{OUT_CHANNEL}}")
    return text(track)


def group_template(track):
    track.set("Id", "{{ID}}")
    for path, value in {
        "Name/EffectiveName": "{{NAME}}", "Name/UserName": "{{NAME}}", "Color": "{{COLOR}}",
        "ViewData": "{}", "TrackGroupId": "-1", "TrackUnfolded": "false",
        "DeviceChain/Mixer/Speaker/Manual": "{{ON}}", "DeviceChain/Mixer/Volume/Manual": "1",
        "DeviceChain/AudioOutputRouting/Target": "AudioOut/Main",
    }.items():
        put(track, path, value)
    fill(track, "AutomationEnvelopes/Envelopes", None)
    fill(track, "DeviceChain/Mixer/Sends", None)
    fill(track, "DeviceChain/DeviceChain/Devices", None)
    lane = track.find("DeviceChain/AutomationLanes/AutomationLanes/AutomationLane")
    put(lane, "SelectedDevice", "0")
    put(lane, "SelectedEnvelope", "0")
    fill(track, "Slots", "{{GROUP_SLOTS}}")
    fill(track, "DeviceChain/FreezeSequencer/ClipSlotList", "{{FREEZE_SLOTS}}")
    return text(track)


def simpler_template(device):
    device.set("Id", "0")
    fill(device, "LastPresetRef/Value", None)
    fill(device, "SourceContext/Value", None)
    fill(device, "Player/MultiSampleMap/SampleParts", "{{PARTS}}")
    for path, value in {
        "UserName": "{{NAME}}", "ShouldShowPresetName": "true",
        "Player/LoopModulators/IsModulated": "false",
        "Player/LoopModulators/LoopOn/Manual": "false",
        "Filter/IsOn/Manual": "false",
        "VolumeAndPan/Volume/Manual": "{{VOLUME}}",
        # 4 is Trigger: drums play to the end however short the note is.
        "VolumeAndPan/Envelope/LoopMode/Manual": "{{TRIGGER}}",
        "VolumeAndPan/Envelope/DecayTime/Manual": "{{DECAY}}",
        "Globals/NumVoices": "11",  # 16 voices
    }.items():
        put(device, path, value)
    return text(device)


def part_template(part):
    part.set("Id", "{{ID}}")
    for path, value in {
        "Name": "{{NAME}}", "RootKey": "{{ROOT}}", "Detune": "0", "Volume": "1", "Panorama": "0",
        "SampleStart": "0", "SampleEnd": "{{LAST}}", "SampleRef/LastModDate": "0",
        "SampleRef/SampleUsageHint": "0", "SampleRef/SamplesToAutoWarp": "0",
        "SampleRef/DefaultDuration": "{{FRAMES}}", "SampleRef/DefaultSampleRate": "{{RATE}}",
    }.items():
        put(part, path, value)
    for name, low, high in (("KeyRange", "{{LOW}}", "{{HIGH}}"), ("VelocityRange", "1", "127"),
                            ("SelectorRange", "0", "127")):
        for path, value in {"Min": low, "CrossfadeMin": low, "Max": high, "CrossfadeMax": high}.items():
            put(part, "%s/%s" % (name, path), value)
    for name, mode in (("SustainLoop", "0"), ("ReleaseLoop", "3")):
        for path, value in {"Start": "0", "End": "{{LAST}}", "Mode": mode, "Crossfade": "0", "Detune": "0"}.items():
            put(part, "%s/%s" % (name, path), value)
    sample_file(part.find("SampleRef"))
    fill(part, "SampleWarpProperties/WarpMarkers", None)
    return text(part)


def sample_file(sample_ref):
    for path, value in {
        "RelativePathType": "3", "RelativePath": "{{FILE}}", "Path": "", "Type": "1",
        "LivePackName": "", "LivePackId": "", "OriginalFileSize": "{{FILE_SIZE}}",
        "OriginalCrc": "0", "SourceHint": "",
    }.items():
        put(sample_ref, "FileRef/" + path, value)
    fill(sample_ref, "SourceContext", None)


def drum_rack_templates(rack):
    pad = rack.find("Branches")[0]
    rack.set("Id", "0")
    for device in (rack, pad.find("MixerDevice")):
        fill(device, "LastPresetRef/Value", None)
        fill(device, "SourceContext/Value", None)
    fill(rack, "ReturnBranches", None)
    fill(rack, "MacroVariations/MacroSnapshots", None)
    for n in range(16):
        put(rack, "MacroControls.%d/LomId" % n, "0")
        put(rack, "MacroControls.%d/Manual" % n, "0")
        put(rack, "MacroDisplayNames.%d" % n, "Macro %d" % (n + 1))
        put(rack, "MacroDefaults.%d" % n, "-1")
        put(rack, "MacroAnnotations.%d" % n, "")
        put(rack, "MacroColor.%d" % n, "-1")
    for path, value in {
        "UserName": "{{NAME}}", "ShouldShowPresetName": "true", "Annotation": "",
        "IsReturnBranchesListVisible": "false", "PadScrollPosition": "{{SCROLL}}",
    }.items():
        put(rack, path, value)
    fill(rack, "Branches", "{{PADS}}")

    pad.set("Id", "{{ID}}")
    fill(pad, "SourceContext/Value", None)
    fill(pad, "MixerDevice/SendInfos", None)
    fill(pad, "DeviceChain/MidiToAudioDeviceChain/Devices", "{{DEVICE}}")
    for path, value in {
        "Name/EffectiveName": "{{NAME}}", "Name/UserName": "{{NAME}}", "Name/Annotation": "", "IsSelected": "{{SELECTED}}",
        "MixerDevice/Volume/Manual": "1", "MixerDevice/Panorama/Manual": "0", "MixerDevice/Speaker/Manual": "true",
        # Live counts these notes down from 128. Each pad plays its device at C3.
        "BranchInfo/ReceivingNote": "{{NOTE}}", "BranchInfo/SendingNote": "60", "BranchInfo/ChokeGroup": "0",
    }.items():
        put(pad, path, value)
    assert pad.find("MixerDevice/RoutingHelper/Routable/Target").get("Value") == "AudioOut/None"
    return text(rack), text(pad)


def drum_cell_template(device, sample):
    device.set("Id", "0")
    fill(device, "LastPresetRef/Value", None)
    fill(device, "SourceContext/Value", None)
    ref = sample.find("Value/SampleRef")
    ref.set("Id", "0")
    sample_file(ref)
    for path, value in {
        "LastModDate": "0", "SampleUsageHint": "0", "SamplesToAutoWarp": "0",
        "DefaultDuration": "{{FRAMES}}", "DefaultSampleRate": "{{RATE}}",
    }.items():
        put(ref, path, value)
    device.find("UserSample/Value").append(ref)
    for path, value in {
        "UserName": "{{NAME}}", "ShouldShowPresetName": "true", "Volume/Manual": "{{VOLUME}}",
        "Voice_Filter_On/Manual": "false", "Effect_On/Manual": "false",
        "Voice_Envelope_Mode/Manual": "{{GATE}}",  # 0 is Trigger, 1 is Gate
        "Voice_Envelope_Hold/Manual": "60", "Voice_Envelope_Decay/Manual": "{{DECAY}}",
    }.items():
        put(device, path, value)
    return text(device)


def clip_template(clip):
    clip.set("Id", "{{ID}}")
    clip.set("Time", "{{START}}")
    for path, value in {
        "LomId": "0", "CurrentStart": "{{START}}", "CurrentEnd": "{{END}}",
        "Loop/LoopStart": "0", "Loop/LoopEnd": "{{LOOP}}", "Loop/StartRelative": "0",
        "Loop/LoopOn": "true", "Loop/OutMarker": "{{LOOP}}",
        "Loop/HiddenLoopStart": "0", "Loop/HiddenLoopEnd": "{{LOOP}}",
        "Name": "{{NAME}}", "Annotation": "", "Color": "{{COLOR}}",
        "ScrollerTimePreserver/LeftTime": "0", "ScrollerTimePreserver/RightTime": "{{LOOP}}",
        "TimeSelection/AnchorTime": "0", "TimeSelection/OtherTime": "0",
        "TakeId": "{{TAKE}}", "GrooveSettings/GrooveId": "-1",
    }.items():
        put(clip, path, value)
    fill(clip, "Envelopes/Envelopes", None)
    if clip.tag == "MidiClip":
        fill(clip, "Notes/KeyTracks", "{{KEYS}}")
        put(clip, "Notes/NoteIdGenerator/NextId", "{{NEXT_NOTE}}")
        return text(clip)
    sample_file(clip.find("SampleRef"))
    fill(clip, "Onsets/UserOnsets", None)
    fill(clip, "WarpMarkers", "{{WARP}}")
    for path, value in {
        "SampleRef/LastModDate": "0", "SampleRef/SampleUsageHint": "0",
        "SampleRef/SamplesToAutoWarp": "0",
        "SampleRef/DefaultDuration": "{{FRAMES}}", "SampleRef/DefaultSampleRate": "{{RATE}}",
        "Onsets/HasUserOnsets": "false", "IsWarped": "true", "WarpMode": "0",
        "PitchCoarse": "0", "PitchFine": "0", "SampleVolume": "1", "MarkersGenerated": "false",
        # The app already makes the loop point clean; a fade would soften the first hit.
        "Fade": "false", "Fades/FadeInLength": "0", "Fades/FadeOutLength": "0",
        "Fades/IsDefaultFadeIn": "true", "Fades/IsDefaultFadeOut": "true",
        "IsSongTempoLeader": "false",
    }.items():
        put(clip, path, value)
    return text(clip)


def main(blank_path, audio_path, group_path, multisample_path, simpler_path, rack_path, cell_path, kit_path):
    root = load(blank_path)
    live = root[0]
    tracks = live.find("Tracks")

    def empty(track):
        return track.find("DeviceChain/DeviceChain/Devices") is not None and not len(
            track.find("DeviceChain/DeviceChain/Devices"))

    parts = {
        "midiClip": clip_template(next(live.iter("MidiClip"))),
        "audioClip": clip_template(next(load(audio_path).iter("AudioClip"))),
        "midiTrack": track_template(next(t for t in tracks.findall("MidiTrack") if empty(t))),
        "audioTrack": track_template(next(t for t in tracks.findall("AudioTrack") if empty(t))),
        "groupTrack": group_template(next(load(group_path).iter("GroupTrack"))),
        "simpler": simpler_template(next(load(simpler_path).iter("OriginalSimpler"))),
        "samplePart": part_template(next(load(multisample_path).iter("MultiSamplePart"))),
    }
    parts["drumRack"], parts["drumPad"] = drum_rack_templates(next(load(rack_path).iter("DrumGroupDevice")))
    parts["drumCell"] = drum_cell_template(
        next(load(cell_path).iter("DrumCell")), next(load(kit_path).iter("DrumCell")).find("UserSample"))
    scene = live.find("Scenes")[0]
    scene.set("Id", "{{ID}}")
    put(scene, "Name", "{{NAME}}")
    put(scene, "Tempo", "{{TEMPO}}")
    parts["scene"] = text(scene)

    # No return tracks, so tracks need no sends and nothing refers to a preset.
    fill(live, "Tracks", "{{TRACKS}}")
    fill(live, "SendsPre", None)
    fill(live, "Scenes", "{{SCENES}}")
    fill(live, "Locators/Locators", "{{LOCATORS}}")
    main_track = live.find("MainTrack")
    put(main_track, "DeviceChain/Mixer/Tempo/Manual", "{{TEMPO}}")
    for slots in main_track.iter("ClipSlotList"):
        slots.clear()
        slots.text = "{{MAIN_SLOTS}}"
    for event in main_track.iter("FloatEvent"):
        event.set("Value", "{{TEMPO}}")
    assert len(list(main_track.iter("FloatEvent"))) == 1, "the Set has master automation"
    for path, value in {
        "NextPointeeId": "{{NEXT_ID}}", "SelectedDocumentViewInMainWindow": "{{VIEW}}",
        "HighlightedTrackIndex": "0", "Transport/CurrentTime": "0", "Transport/LoopOn": "false",
    }.items():
        put(live, path, value)
    live.find("SessionScrollPos").set("X", "0")
    parts["set"] = '<?xml version="1.0" encoding="UTF-8"?>\n' + text(root)

    everything = json.dumps(parts)
    for private in ("Users", "BrowserContentPath", "/Volumes"):
        assert private not in everything, "the template contains %r" % private
    out = Path(__file__).parent.parent / "docs" / "template.js"
    body = ",\n".join("  %s: %s" % (k, json.dumps(v, ensure_ascii=False)) for k, v in parts.items())
    out.write_text("// Generated by tools/build_template.py from a Set saved by %s.\n"
                   "export default {\n%s,\n};\n" % (root.get("Creator"), body),
                   encoding="utf-8", newline="\n")
    print("Wrote %s, %d KB" % (out, out.stat().st_size // 1024))


if __name__ == "__main__":
    main(*sys.argv[1:])
