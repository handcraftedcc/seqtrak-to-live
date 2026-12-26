# SEQTRAK to Live

A web page that copies the project loaded on a Yamaha SEQTRAK into an Ableton Live Set. It reads every
pattern over USB, records each one as a clean loop, and exports a Set with audio and MIDI clips for
all 11 tracks, in Session View and in the Arrangement. WAV and MIDI files are included, so other
programs can use them too.

**Open it: <https://handcraftedcc.github.io/seqtrak-to-live/>**

There is nothing to install, and nothing leaves your computer: the page tells the browser to block
every connection except its own files.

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
played notes to go, how many semitones lie between samples, and how long to hold each note. Effects
are part of the samples, held notes do not loop, and there is one velocity layer. A track with its
arpeggiator on cannot be sampled.

A track without patterns can be sampled as well: over the full range for a synth, or its one sound for a
drum. It arrives as a MIDI track with the instrument and no clips.

A DrumKit or the SAMPLER track becomes a Drum Rack instead: all seven sounds, played or not, each on its
own pad with a Drum Sampler. Each is held until it has faded, for up to 30 seconds, so long samples are
kept whole. Empty slots are left out. DrumKit pads play to the end; SAMPLER pads stop with the note, as
they do on the SEQTRAK. Drum Sampler needs Live 12.1 or later.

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
- The project's key and scale are set in Live too, for the Set and its MIDI clips. They never change notes.
  Live has no custom scales, so if a project's scale was edited into one it does not know, scales stay off.
- Patterns 4 to 6 are read only if the project is in 6-pattern mode.
- The page lists the scenes under the patterns, and marks each pattern with the scenes that play it.
  Click a scene to see its patterns. Session View has one row per pattern number, not per scene.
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
- Checked on a real SEQTRAK: the protocol, muting, starting, and note timing.
- Checked with a real DrumKit and SAMPLER track: their keys are notes 60 to 66,
  and the fading rule kept all 14 sounds whole. In Live, a Drum Rack export of test tones played the right
  pitches and lengths, within 0.1 dB of the samples. A kit was also sampled from the page.
- The key and scale were read from a real SEQTRAK, and Live shows the ones a Set was given.
- Recordings are 44.1 kHz, 24-bit stereo, as the SEQTRAK sends them. Real recordings use all 24 bits.
- Sampling a track without patterns is tested with a simulated SEQTRAK, and its Set opens in Live.
- Not tried on a real unit: macOS, drum tracks switched to Synth, patterns 4 to 6, sampler
  patterns, and dragging additions into a Set.

## Development

- `node --test tests/web/web.test.mjs` tests the web app. One test also uses Python.
- `docs/seqtrak.js` and `notes.js` read the unit, `recorder.js` and `align.js` record, `planner.js` arranges,
  `export.js`, `liveset.js` and `files.js` write the files, and `app.js` is the page.
- `docs/template.js` holds the parts of a Live Set. `tools/build_template.py` rebuilds it for a newer
  Live format, which Ableton does not document.

The protocol comes from [jaeggerr/seqtrak-docs](https://github.com/jaeggerr/seqtrak-docs) (MIT).

## License

[MIT with the Commons Clause](LICENSE). You can use, change and share this freely, but not sell it or a
product that is mostly this. The music you make with it is yours, to sell too.

This project is not affiliated with Yamaha or Ableton.
