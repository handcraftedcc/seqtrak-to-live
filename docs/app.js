// The page: connects the parts and draws the state.
import { Link, SeqtrakError, TYPE_DRUM, TYPE_NAMES, readProject } from "./seqtrak.js";
import { MANIFEST, arrange, compare, hasNotes, keyOf, missingFromMidi, ranges, readManifest, samplePlan, takes } from "./planner.js";
import { AudioIn, finish, latencySpread, recordAll, sampleAll, sessionLatency } from "./recorder.js";
import { exportFiles } from "./export.js";
import { zip } from "./files.js";

const COLORS = ["#ff3636", "#f66c03", "#ffa529", "#fff034", "#87ff67", "#3dc300", "#00bfaf", "#19e9ff", "#5480e4", "#e553a0", "#baa0ff"];
const $ = (id) => document.getElementById(id);

let link = null, project = null, fingerprint = "";
let audio = new Map(); // take key -> {channels, rate}
let samples = new Map(); // track -> {plan, notes: [{pitch, channels, rate}]}
const sampling = new Set(); // tracks to sample
let handPicked = null; // those chosen before "Instruments" switched them all on
let timing = []; // how each recording session was timed, saved with the export
let earlier = null, changes = new Map(); // the export to add to, and how each pattern compares
const excluded = new Set();
let missingNotes = ""; // a warning that only matters with MIDI
let scanWarnings = [], recordWarnings = [];
let shown = null; // name of the scene whose patterns are picked out
let busy = null; // AbortController while something runs
let current = null; // key of the take being recorded
const finished = new Set(); // keys recorded in this run, not cut into loops yet
let setupToRestore = null, unsaved = false;

const options = () => Object.fromEntries(new FormData($("options")));
const chosen = () => (project ? takes(project, excluded) : []);
/** "both", "audio" for loops without MIDI, or "instruments" for MIDI without loops. */
const what = () => $("recording").elements.what.value;
const loops = () => what() !== "instruments";
const missing = () => (loops() ? chosen() : []).filter((take) => !audio.has(take.key));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// Not FormData, which leaves out fields while they are disabled.
const sampleOptions = () => Object.fromEntries(["range", "every", "hold"].map((name) => [name, $("sampling").elements[name].value]));
/** Plans for the chosen instruments, unless all patterns of the track are left out. */
const plans = () => (project && what() !== "audio" ? [...sampling].sort((a, b) => a - b).filter((t) => !hasNotes(project.tracks[t]) || chosen().some((take) => take.track === t))
  .map((t) => samplePlan(project.tracks[t], project.tempo, sampleOptions())) : []);
const unsampled = () => plans().filter((plan) => !same(samples.get(plan.track)?.plan, plan));
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function element(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function status(text, bad = false) {
  $("status").textContent = text;
  $("status").className = bad ? "bad" : "";
}

function progress(text, fraction, take = null) {
  status(text);
  $("progress").value = fraction;
  if ((take?.key ?? null) !== current) {
    if (current) finished.add(current);
    current = take?.key ?? null;
    draw();
  }
}

/** Runs one job at a time, showing progress and errors. */
async function run(job) {
  if (busy) return;
  busy = new AbortController();
  draw();
  try {
    await job(busy.signal);
  } catch (error) {
    if (!(error instanceof SeqtrakError)) console.error(error);
    status(error instanceof SeqtrakError ? error.message : `Something went wrong: ${error.message}`, true);
  } finally {
    busy = null;
    current = null;
    finished.clear();
    draw();
  }
}

async function connect() {
  if (!navigator.requestMIDIAccess) throw new SeqtrakError("This browser has no MIDI access. Use Chrome or Edge.");
  let access;
  try {
    access = await navigator.requestMIDIAccess({ sysex: true });
  } catch {
    throw new SeqtrakError("MIDI access was not allowed. Allow MIDI for this page in the address bar, then press Connect.");
  }
  const find = (ports) => [...ports.values()].find((port) => port.state === "connected" && /seqtrak/i.test(port.name));
  const input = find(access.inputs), output = find(access.outputs);
  if (!input || !output) throw new SeqtrakError("No SEQTRAK found. Connect it by USB, switch it on and try again.");
  try {
    await input.open();
    await output.open();
  } catch {
    throw new SeqtrakError("Another program is using the SEQTRAK's MIDI. Close it and try again.");
  }
  access.onstatechange = ({ port }) => {
    if (port === output && port.state === "disconnected") { link = null; busy?.abort(); draw(); }
  };
  link = new Link(input, output);
  draw();
}

const scan = () => run(async (signal) => {
  status("Looking for the SEQTRAK");
  await connect();
  const next = await readProject(link, progress, signal);
  const print = JSON.stringify([next.number, next.name, next.tempo, next.swing, next.tracks.map((t) => [t.type, t.sound, t.oneShot, t.patterns])]);
  if (print !== fingerprint) { // a different project, or edited since
    if (unsaved && !confirm("The project on the SEQTRAK has changed. Discard the recordings you have not saved?")) {
      link = null; // recording now would mix two projects
      status("Kept your recordings and the earlier scan. Export them, then scan again.");
      return;
    }
    audio = new Map();
    samples = new Map();
    sampling.clear();
    handPicked = null;
    shown = null;
    excluded.clear();
    earlier = null;
    timing = [];
    changes = new Map();
    recordWarnings = [];
    unsaved = false;
    fingerprint = print;
    $("options").elements.name.value = next.name || `SEQTRAK Project ${next.number + 1}`;
  }
  project = next;
  for (const track of next.tracks) if (track.arpeggiator) sampling.delete(track.index);
  if (!loops() && !handPicked) sampleEverything();
  scanWarnings = [...next.warnings];
  const left = missingFromMidi(next);
  missingNotes = left.length ? `The MIDI clips leave out ${left.join(", ")}. Recorded audio loops have them.` : "";
  const count = takes(next).length;
  status(count ? `Found ${plural(count, "pattern")} with notes.` : "This project has no notes yet.");
});

const record = () => run(async (signal) => {
  const again = !missing().length && !unsampled().length;
  const wanted = !again ? missing() : loops() ? chosen() : [], toSample = again ? plans() : unsampled();
  status("Opening the SEQTRAK's audio");
  const input = await AudioIn.open();
  const recordings = [], warnings = [], sampled = new Map();
  let lock;
  try {
    if (await AudioIn.hearsComputer() && !confirm("Your computer plays its sounds through the SEQTRAK, so notifications and music would end up in the recording.\n\nChoose other speakers in your sound settings first, or continue if nothing else will play.")) {
      throw new SeqtrakError("Not recorded. Choose other speakers in your computer's sound settings, then record again.");
    }
    lock = await navigator.wakeLock?.request("screen").catch(() => null);
    const common = { progress, signal, warnings, onSetup: (setup) => { setupToRestore = setup; } };
    if (wanted.length) await recordAll(link, input, project, wanted, { ...common, recordings });
    if (toSample.length) await sampleAll(link, input, project, toSample, { ...common, sampled });
    const made = [recordings.length && plural(recordings.length, "pattern"), sampled.size && plural(sampled.size, "instrument")].filter(Boolean);
    status(`Recorded ${made.join(" and ") || "nothing"}. Now export.`);
  } finally { // keep what was finished before a cancel or an error
    const latency = sessionLatency(recordings);
    for (const recording of recordings) {
      audio.set(recording.key, { channels: finish(recording, latency.seconds, project.tempo), rate: recording.rate });
    }
    for (const [track, notes] of sampled) samples.set(track, { plan: toSample.find((plan) => plan.track === track), notes });
    recordWarnings = warnings;
    if (recordings.length && !latency.sure) recordWarnings.push("There was no drum pattern to measure the audio delay with, so clips may sit slightly early or late.");
    const spread = latencySpread(recordings);
    if (spread > 4) recordWarnings.push(`The browser's audio delay changed by ${Math.round(spread)} ms between recordings, so some clips may sit slightly off the beat. Close other programs and record again.`);
    unsaved ||= recordings.length > 0 || sampled.size > 0;
    const { sampleRate, latency: buffer, direct } = input.settings;
    window.lastRecording = { latency, input: { sampleRate, buffer, direct }, takes: recordings.map(({ raw, ...rest }) => rest) };
    if (recordings.length) timing.push(window.lastRecording);
    lock?.release();
    await input.close();
  }
});

const build = () => exportFiles(project, loops() ? audio : new Map(), {
  ...options(), allTracks: options().allTracks === "yes", excluded, earlier, timing, midi: what() !== "audio",
  sampled: new Map(plans().filter((plan) => same(samples.get(plan.track)?.plan, plan)).map((plan) => [plan.track, samples.get(plan.track).notes])),
});

/** Instruments need samples, so switch on every sampler that can work. */
function sampleEverything() {
  if (!project) return;
  handPicked = [...sampling];
  for (const track of project.tracks) if (!track.arpeggiator && hasNotes(track)) sampling.add(track.index);
}

function changeWhat() {
  if (!loops()) sampleEverything();
  else if (handPicked) {
    sampling.clear();
    for (const track of handPicked) sampling.add(track);
    handPicked = null;
  }
  draw();
}

function toggleSampler(track, on) {
  if (on) { sampling.delete(track.index); return; }
  sampling.add(track.index);
  // An instrument needs clips to play, so bring back a track that was left out.
  if (!chosen().some((take) => take.track === track.index)) {
    for (const pattern of track.patterns) excluded.delete(keyOf(track.index, pattern.index));
  }
}

/** Leaves out what the earlier export already has. */
async function addTo(file) {
  const read = readManifest(await file.text());
  if (!read) { status(`Choose the file called "${MANIFEST}" from the folder of an earlier export.`, true); return; }
  earlier = read;
  changes = compare(project, earlier);
  excluded.clear();
  for (const [key, change] of changes) if (change === "same") excluded.add(key);
  $("options").elements.allTracks.value = "no";
  const name = $("options").elements.name;
  if (!name.value.endsWith(" additions")) name.value = `${name.value.slice(0, 70)} additions`;
  const left = chosen().length;
  status(left ? `${plural(left, "pattern")} new or changed since that export.` : "Nothing is new or changed since that export.");
  draw();
}
const saved = (where) => { unsaved = false; status(where); };

const saveToFolder = () => run(async () => {
  let folder;
  try {
    folder = await showDirectoryPicker({ id: "seqtrak", mode: "readwrite", startIn: "music" });
  } catch (error) {
    if (error.name === "AbortError") return;
    throw error;
  }
  status("Saving");
  const files = await build(), top = files[0].path.split("/")[0];
  // Never write into a project that is already there.
  let name = top;
  for (let n = 2; await folder.getDirectoryHandle(name).then(() => true, (error) => error.name !== "NotFoundError"); n++) {
    name = top.replace(/ Project$/, ` ${n} Project`);
  }
  for (const [n, { path, data }] of files.entries()) {
    $("progress").value = n / files.length;
    const parts = path.split("/").slice(1), file = parts.pop();
    let at = await folder.getDirectoryHandle(name, { create: true });
    for (const part of parts) at = await at.getDirectoryHandle(part, { create: true });
    if (!file) continue;
    const writer = await (await at.getFileHandle(file, { create: true })).createWritable();
    await writer.write(data);
    await writer.close();
  }
  saved(`Saved "${name}". Open the .als file inside it in Live.`);
});

const downloadZip = () => run(async () => {
  status("Building the zip");
  const files = await build(), url = URL.createObjectURL(new Blob([zip(files)], { type: "application/zip" }));
  element("a", { href: url, download: `${files[0].path.split("/")[0]}.zip` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  saved("Downloaded. Extract the whole zip before opening the .als file, or Live will not find the audio.");
});

/** What the Arrangement will hold: each section with the keys of its patterns. */
function song() {
  const { sections, placements } = arrange(project, chosen(), options().layout);
  return sections.map((section) => ({ ...section, keys: placements.filter((p) => p.start === section.start).map((p) => keyOf(p.track, p.pattern)) }));
}

/** Picks out the patterns of one section, or of none. */
function pickOut(section) {
  for (const clip of document.querySelectorAll(".clip")) clip.classList.toggle("other", Boolean(section) && !section.keys.includes(clip.dataset.key));
}

function drawSong() {
  const sections = project ? song() : [], scenes = sections[0]?.name.startsWith("Scene");
  const current = () => sections.find((section) => section.name === shown);
  $("song").hidden = !sections.length;
  $("scenes").replaceChildren(...sections.map((section) => {
    const button = element("button", {
      type: "button", title: "Show its patterns", onmouseenter: () => pickOut(section), onmouseleave: () => pickOut(current()),
      onclick: () => { shown = shown === section.name ? null : section.name; draw(); },
    }, section.name, element("small", { textContent: plural(+(section.beats / 4).toFixed(2), "bar") }));
    button.dataset.key = `song${section.name}`;
    button.setAttribute("aria-pressed", shown === section.name);
    return button;
  }));
  const unused = scenes ? chosen().filter((take) => !sections.some((section) => section.keys.includes(take.key))).length : 0;
  $("songText").textContent = scenes
    ? `The scenes of your song, in order.${unused ? ` ${plural(unused, "pattern")} not in any scene will be in Session View only.` : ""}`
    : options().layout === "scenes" ? "No scene plays a pattern you chose, so the patterns are placed in order." : "The patterns, placed in order. Session View has them all as clips.";
  pickOut(current());
}

function drawGrid() {
  $("grid").hidden = !project;
  $("empty").hidden = Boolean(project);
  if (!project) return;
  const sections = song().filter((section) => section.name.startsWith("Scene"));
  const count = Math.max(...project.tracks.map((track) => track.patterns.length));
  $("grid").tHead.replaceChildren(element("tr", {}, element("th", { textContent: "Track" }),
    ...Array.from({ length: count }, (_, n) => element("th", { textContent: `Pattern ${n + 1}` })), element("th", { className: "sampler", textContent: "Sampler" })));
  $("grid").tBodies[0].replaceChildren(...project.tracks.map((track) => {
    const row = element("tr", {}, element("th", { scope: "row" }, `${track.index + 1} ${track.name}`,
      element("small", { textContent: [track.index < 7 && track.type !== TYPE_DRUM && TYPE_NAMES[track.type], track.sound].filter(Boolean).join(" · "), title: track.sound })));
    row.style.setProperty("--color", COLORS[track.index]);
    row.append(...track.patterns.map((pattern) => {
      if (!pattern.notes.length) return element("td", {}, element("span", { className: "none", title: "Empty" }));
      const key = keyOf(track.index, pattern.index), on = !excluded.has(key), has = loops() && (busy && finished.size ? finished.has(key) : audio.has(key));
      const button = element("button", {
        className: `clip${has ? " recorded" : ""}${key === current ? " recording" : ""}`,
        disabled: Boolean(busy) && key !== current,
        title: `${plural(pattern.notes.length, "note")}${has ? ", recorded" : ""}. Click to ${on ? "leave out" : "include"}.`,
        onclick: () => { if (busy) return; if (on) excluded.add(key); else excluded.delete(key); draw(); },
      });
      const change = changes.get(key);
      button.append(`${pattern.steps} steps`);
      const inScenes = ranges(sections.filter((section) => section.keys.includes(key)).map((section) => +section.name.slice(6)));
      if (inScenes) button.append(element("small", { textContent: `S ${inScenes}`, title: `In scene ${inScenes}` }));
      if (change) button.append(element("b", { textContent: { new: "New", changed: "Changed", same: "In Set" }[change] }));
      button.dataset.key = key;
      button.setAttribute("aria-label", `${track.name} pattern ${pattern.index + 1}, ${pattern.steps} steps${has ? ", recorded" : ""}${inScenes ? `, in scene ${inScenes}` : ""}${change ? `, ${change === "same" ? "already exported" : change}` : ""}`);
      button.setAttribute("aria-pressed", on);
      return element("td", {}, button);
    }));
    const cell = element("td", { className: "sampler" });
    const on = what() !== "audio" && sampling.has(track.index), done = on && !unsampled().some((plan) => plan.track === track.index) && samples.has(track.index);
    const button = element("button", {
      className: "sample", textContent: done ? "Sampled" : on ? "On" : "Off", disabled: Boolean(busy) || track.arpeggiator || what() === "audio",
      title: what() === "audio" ? "Instruments need the MIDI tracks. Choose them under What to record." : track.arpeggiator ? "Switch this track's arpeggiator off to sample it." : hasNotes(track) ? "Also record single notes, for an instrument on the MIDI track." : "Record this track's whole instrument. It gets a MIDI track without clips.",
      onclick: () => { toggleSampler(track, on); draw(); },
    });
    button.dataset.key = `sample${track.index}`;
    button.setAttribute("aria-label", `Sample ${track.name}`);
    button.setAttribute("aria-pressed", on);
    cell.append(button);
    row.append(cell);
    return row;
  }));
}

function draw() {
  const focused = document.activeElement?.dataset?.key;
  drawGrid();
  drawSong();
  if (focused) document.querySelector(`[data-key="${focused}"]`)?.focus();
  const all = chosen(), left = missing(), idle = !busy;
  $("tempo").textContent = project ? `${project.tempo} BPM` : "–";
  $("scale").hidden = !project?.scale;
  $("scale").textContent = project?.scale?.name ?? "";
  $("projectName").textContent = project ? project.name || `Project ${project.number + 1}` : "No project";
  $("lamp").textContent = link ? "SEQTRAK" : "Not connected";
  $("lamp").classList.toggle("live", Boolean(link));
  $("scan").textContent = project ? "Scan again" : "Connect";
  $("scan").classList.toggle("on", !project);
  $("scan").disabled = !idle;

  const allPlans = plans(), newPlans = unsampled(), again = !left.length && !newPlans.length;
  const wanted = !again ? left : loops() ? all : [], toSample = again ? allPlans : newPlans;
  // Two passes, plus ringing out and changing patterns.
  const seconds = wanted.reduce((sum, take) => sum + (take.beats * 120) / project.tempo + 1.6, 0)
    + toSample.reduce((sum, plan) => sum + plan.pitches.length * (plan.hold ?? 1.5) + plan.pitches.length * 1.2, 0); // ringing out varies by sound
  const time = seconds < 90 ? `${Math.ceil(seconds / 10) * 10} seconds` : `${Math.round(seconds / 60)} minutes`;
  const unplayable = loops() || !project ? [] : project.tracks.filter((track) => all.some((take) => take.track === track.index) && !sampling.has(track.index));
  const silent = unplayable.length ? ` ${unplayable.map((track) => track.name).join(", ")} will be MIDI only${unplayable.some((track) => track.arpeggiator) ? ", as an arpeggiator that is on cannot be sampled" : ""}.` : "";
  const nothing = !all.length && !allPlans.length, made = [loops() && all.length && plural(all.length, "pattern"), allPlans.length && plural(allPlans.length, "instrument")].filter(Boolean).join(" and ");
  $("recordText").textContent = nothing ? (loops() ? "Each pattern is recorded on its own, as a clean loop." : "Records single notes, for instruments that play the MIDI clips. No audio loops.")
    : !loops() && !allPlans.length ? "Switch on Sampler for at least one track."
    : !again ? `${[left.length && plural(left.length, "pattern"), newPlans.length && plural(newPlans.length, "instrument")].filter(Boolean).join(" and ")} to record, about ${time}. You will hear them play.${silent}`
      : `${loops() && all.length ? "All " : ""}${made} recorded.${silent}`;
  $("record").textContent = made && again ? "Record again" : "Record audio";
  $("record").disabled = !idle || !link || !made;
  $("recording").elements.what.disabled = !idle;

  const notes = allPlans.reduce((sum, plan) => sum + plan.pitches.length, 0);
  $("sampleOptions").hidden = !allPlans.length;
  $("sampling").hidden = what() === "audio";
  $("sampleText").textContent = allPlans.length ? `${plural(notes, "note")} from ${plural(allPlans.length, "instrument")}. Their MIDI tracks get a Simpler with the samples mapped.${allPlans.some((plan) => plan.hold === null) ? " Kits get a Drum Rack: all seven keys are held until they fade, whatever is set here." : ""}${allPlans.some((plan) => !hasNotes(project.tracks[plan.track])) ? " Tracks without patterns are sampled over their full range." : ""}`
    : "Switch on Sampler for a track to get its sound as a playable instrument on the MIDI track.";
  for (const field of $("sampling").elements) field.disabled = !idle;
  $("earlierText").textContent = !earlier ? `Records only what is new since then. The file is called "${MANIFEST}".`
    : "Exports a second Set with the patterns you leave on. Drag its tracks into your Set from Live's browser, then use Collect All and Save. A scan sees notes and sound names, not knob or effect changes, so click those patterns to include them.";
  $("earlier").disabled = !idle || !project;

  const done = all.length - left.length, ready = allPlans.length - newPlans.length;
  $("exportText").textContent = !all.length && ready ? `${plural(ready, "sampled instrument")}, on MIDI tracks without clips.`
    : !all.length ? "Makes a Set for Live 12.4 or later, plus WAV and MIDI files."
    : !loops() ? (ready ? `MIDI for every chosen pattern, with ${ready < allPlans.length ? `${ready} of ` : ""}${plural(allPlans.length, "sampled instrument")}. No audio loops.` : "Nothing recorded yet, so this exports MIDI only.")
    : what() === "audio" ? (!done ? "Record first: there is no audio to export yet." : left.length ? `${done} of ${plural(all.length, "pattern")} have audio. The rest are left out.` : "Audio for every chosen pattern. No MIDI.")
    : !done ? "Nothing recorded yet, so this exports MIDI only."
      : left.length ? `${done} of ${plural(all.length, "pattern")} have audio. The rest export as MIDI only.`
        : "Audio and MIDI for every chosen pattern.";
  $("save").hidden = !window.showDirectoryPicker;
  $("save").disabled = $("zip").disabled = !idle || (!all.length && !ready) || (what() === "audio" && !done);
  $("zip").classList.toggle("on", !window.showDirectoryPicker);

  const warnings = [...scanWarnings, ...(missingNotes && what() !== "audio" ? [missingNotes] : []), ...recordWarnings];
  $("warnings").hidden = !warnings.length;
  $("warnings").replaceChildren(...warnings.map((textContent) => element("li", { textContent })));
  $("progress").hidden = $("cancel").hidden = idle;
  if (idle) $("progress").value = 0;
}

$("scan").onclick = scan;
$("record").onclick = record;
$("save").onclick = saveToFolder;
$("zip").onclick = downloadZip;
$("cancel").onclick = () => busy?.abort();
$("aboutOpen").onclick = () => $("about").showModal();
$("about").onclick = ({ target }) => { if (target === $("about")) $("about").close(); }; // a click beside it
$("recording").onchange = changeWhat;
$("options").onsubmit = $("recording").onsubmit = $("sampling").onsubmit = (event) => event.preventDefault();
$("sampling").onchange = $("options").onchange = draw;
$("earlier").onclick = () => $("earlierFile").click();
$("earlierFile").onchange = ({ target }) => { if (target.files[0]) addTo(target.files[0]); target.value = ""; };
addEventListener("beforeunload", (event) => { if (unsaved || setupToRestore) event.preventDefault(); });
addEventListener("pagehide", () => { if (setupToRestore) link?.restoreNow(setupToRestore); });
draw();
