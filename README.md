# SEQTRAK to Live

A web page that copies the project loaded on a Yamaha SEQTRAK into an Ableton Live Set. It reads every
pattern over USB, records each one as a clean loop, and exports a Set with audio and MIDI clips for
all 11 tracks, in Session View and in the Arrangement. WAV and MIDI files are included, so other
programs can use them too.

**Open it: <https://handcraftedcc.github.io/seqtrak-to-live/>**

There is nothing to install, and nothing leaves your computer.

Needs Chrome or Edge on a computer, a SEQTRAK with OS 2.00, and Live 12.4 or later to open the Set.
See [Status](#status) for what has been tested.

## Use it

1. Close the SEQTRAK app. Load your project on the SEQTRAK, stop it, and leave Song mode.
2. Open the page and press **Connect**. Allow MIDI access when the browser asks.
3. Click any pattern you want to leave out.
4. Press **Record audio** and allow the microphone: that is how browsers ask for any audio input. You
   will hear each pattern play. Do not touch the SEQTRAK meanwhile.
5. Press **Save to folder** and open the `.als` file in the new folder. If you use **Download zip**,
   extract all of it first.

### Keep computer sounds out

If your computer plays its sounds through the SEQTRAK, they are recorded too. Before recording, choose
other speakers in your sound settings. The page asks first if it notices.

### Choose what to record

- **Audio loops and MIDI** records every pattern and adds its notes as MIDI clips.
- **Audio loops only** leaves out the MIDI tracks and files.
- **MIDI with sampled instruments** skips the loops. It switches **Sampler** on for every track, so the
  MIDI clips play in Live by themselves. Tracks with their arpeggiator on, or with Sampler off, are
  exported as plain MIDI.

The **About** button on the page has this and troubleshooting tips.

### Sample instruments

Switch on **Sampler** for a track, and **Record audio** also records its sound note by note. The
track's MIDI then plays a Simpler with those samples instead of the SEQTRAK. Choose how far around the
played notes to go, how many semitones lie between samples, and how long to hold each note. Every key
of a DrumKit or the SAMPLER track is its own sound, so there only the played keys are sampled. Effects
are part of the samples, held notes do not loop, and there is one velocity layer. A track with its
arpeggiator on cannot be sampled.

### Add to an earlier export

Each export contains `SEQTRAK to Live.json`. Scan the SEQTRAK later, choose that file, and patterns are
marked New, Changed or In Set. Only new and changed ones are recorded, into a second Set. Drag its
tracks into yours from Live's browser, then use **Collect All and Save**. Your own Set is never
written to. Switching on Sampler for a track that is already in the Set records its patterns again too.
The comparison covers notes, tempo and sound names, not knob or effect changes: click
those patterns to include them. Next time, choose the file of the latest export: it lists them all.

### In Live

Each instrument is a folded group with an audio and a MIDI track. To play the SEQTRAK from the exported MIDI tracks, switch on **Track** for its output in Live's
**Link, Tempo & MIDI** settings, and unmute them. They start muted because the audio tracks already
contain them. Without any audio, there are only MIDI tracks and no groups.

## Good to know

- The SEQTRAK sends one stereo mix over USB, so patterns are recorded one at a time with the other
  tracks muted. Each plays twice and the second pass is kept, so loops include their own echoes.
- The page never changes notes or sounds. It changes pattern selections and mutes while it works, and
  puts them back, also after an error or a cancel.
- If Live is open, stop it first. With Sync on for the SEQTRAK, Live can start it or change its tempo.
- Audio includes the SEQTRAK's effects, arpeggiator and swing. MIDI clips hold the notes as stored,
  without step retriggers, step conditions or recorded knob movements. You are told if that matters.
- Patterns 4 to 6 are read only if the project is in 6-pattern mode.
- In the Arrangement, each scene plays once and lasts as long as its longest pattern. Scene lengths
  and repeats set on the SEQTRAK are not read.
- Tracks muted on the SEQTRAK are recorded too, and arrive muted in Live.

## Put it on GitHub Pages

The page is the `docs` folder, as it is, with no build step. In the repository's **Settings > Pages**,
choose **Deploy from a branch**, then your branch and `/docs`.

To run it locally: `python -m http.server 8130`, then open <http://localhost:8130/docs/>. Opening the
file directly does not work, because browsers only allow MIDI and audio on web addresses.

## Status

- Checked with real 15-pattern recordings through the page: loops have exact lengths and no gaps, and
  all clips of the latest one are in time, within about 2 ms. In earlier ones some clips were 9 ms off,
  because the audio's arrival in the browser slipped. The page now goes by the time the audio was
  captured. No slip happened in the latest recording, so that case is tested only with simulated audio.
- Recording only audio, or only instruments, is tested with a simulated SEQTRAK.
- Sampling was tried on a real SEQTRAK with three instruments. A few samples lost their first
  milliseconds, and one caught a computer sound. Both are fixed, but only tested with simulated audio.
- Checked in Live 12.4.17 on Windows: groups, and sampled instruments, which played the right pitches
  from test tones. Their level is calculated from a measurement, not measured again.
- Checked on a real SEQTRAK: notes sent to it sound like its own patterns on a drum, a synth and DX.
- Checked in Live 12.4.17 on Windows: a real 15-pattern project exported with test tones as its audio.
  It opens with its samples, Arrangement and scene markers, and Live re-saves it without dropping
  anything. In a smaller test Set, loops sat on the grid and MIDI tracks were routed to the SEQTRAK.
- Checked on a real SEQTRAK: the protocol, muting, starting, and note timing, using the Python tools.
- Not tried on a real unit: macOS, drum tracks switched to Synth or DrumKit, patterns 4 to 6, sampler
  patterns, and dragging additions into a Set.

## Development

- `node --test tests/web/web.test.mjs` tests the web app. One test also uses Python.
- `docs/seqtrak.js` reads the unit, `recorder.js` and `align.js` record, `planner.js` arranges,
  `export.js`, `liveset.js` and `files.js` write the files, and `app.js` is the page.
- `docs/template.js` holds the parts of a Live Set. `tools/build_template.py` rebuilds it for a newer
  Live format, which Ableton does not document.
- `python tools/scan.py --notes` prints a connected SEQTRAK's project (Windows).

### The earlier Remote Script

`SeqtrakImporter/`, `install.ps1` and `SEQTRAK Importer.url` are a first version that runs inside Live
and adds to the open Set. It needs several Live settings, its audio recording was never tried in real
Live, and the web page replaces it. Its tests run with `python -m unittest discover -s tests`.

The protocol comes from [jaeggerr/seqtrak-docs](https://github.com/jaeggerr/seqtrak-docs) (MIT).
