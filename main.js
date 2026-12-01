// Stable Audio Generator: DOM wiring. Connects to LUNA, follows the focused session, and
// runs what logic.js and region.js compute: generate audio from a prompt (and, in the audio
// modes, an input clip with a region drawn on its waveform), preview it, place it.
// Every listener returned by onChange is kept so it can be released when the session changes.

const $ = (id) => document.getElementById(id);
const R = AddOnRegion;
const ADD_ON_ID = 'com.maxhulker.stable_audio_generator'; // the manifest's id; namespaces web storage
const PROMPTS_STORE = `${ADD_ON_ID}.prompts`;
const SECONDS_STORE = `${ADD_ON_ID}.seconds`;
const MODE_STORE = `${ADD_ON_ID}.mode`;
const CAPTURE_STORE = `${ADD_ON_ID}.capturePath`; // where LUNA writes a bounced selection
const CLIP_SAMPLE_RATE = 44100; // a fixed rate: the default follows the output device
const WAVE_BARS = 240;
const KEY_STEP_SECONDS = 1;

const STARTERS = [
  { label: 'Lo-fi beat', prompt: AddOnLogic.EXAMPLES.text },
  { label: 'Synth pad', prompt: 'TrackType: Instrument, slow evolving analog synth pad, warm and wide, gentle filter movement, C minor, 90 BPM' },
  { label: 'Drum loop', prompt: 'TrackType: Instrument, tight funk drum loop, dry close-miked kit, crisp hi-hats and ghost notes on the snare, 100 BPM' },
  { label: 'Door slam', prompt: 'TrackType: SFX, a heavy wooden door slamming shut in a stone hallway. A blunt low-mid thud with a fast decay and a short, dark reverb tail' },
];
const MODE_NOTES = {
  text: 'Generate music or sound from a text prompt.',
  a2a: 'Transform a clip, guided by a prompt. The clip supplies the notes; the prompt says what it should sound like.',
  inpaint: 'Regenerate one section of a clip, or extend its beginning or end.',
};
const INPAINT_MODES = [
  { id: 'modify', label: 'Replace audio' },
  { id: 'extend', label: 'Extend audio' },
];

let luna;
let session;
let releases = [];
const keep = (u) => releases.push(u);
const release = () => {
  for (const u of releases) u();
  releases = [];
};

let apiKey = null; // held in memory only; stored in luna.secrets
let working = null; // AbortController while a generation runs
let result = null; // { bytes, name, seconds, url } of the last generation
let mode = 'text'; // text | a2a | inpaint
let inpaintMode = 'modify'; // modify | extend
let clip = null; // the input clip: { blob, name, seconds, channels, sampleRate, peaks, url }
let plan = null; // the inpaint region drawn on the clip (region.js)
let drag = null; // what a drag in progress is moving
let canCapture = false; // inside LUNA with its UI, so a selection can be bounced and read back
let capturing = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const remember = (name, value) => {
  try {
    localStorage.setItem(name, value);
  } catch {
    /* storage can be unavailable; the page works without it */
  }
};
const recall = (name) => {
  try {
    return localStorage.getItem(name);
  } catch {
    return null;
  }
};

// Each way of generating keeps its own prompt, so trying one leaves the others be.
const prompts = { ...AddOnLogic.EXAMPLES };
try {
  Object.assign(prompts, JSON.parse(recall(PROMPTS_STORE) ?? '{}'));
} catch {
  /* a damaged store just means the examples */
}
const promptKey = () => (mode === 'inpaint' ? inpaintMode : mode);

const PLAY_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.500 3.640A1 1 0 0 0 7 4.500z"/></svg>';
const PAUSE_ICON = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';

function setStatus(text, live = false) {
  $('status-text').textContent = text;
  $('status').classList.toggle('live', live);
}
function say(text, isError = false) {
  $('message').textContent = text;
  $('message').classList.toggle('error', isError);
}
function progress(fraction) {
  $('bar').classList.toggle('on', fraction != null);
  $('bar').firstElementChild.style.transform = `scaleX(${fraction ?? 0})`;
}
let busyTimer = null;
function setBusy(busy) {
  clearInterval(busyTimer);
  $('generate').classList.toggle('busy', busy);
  $('generate-label').textContent = busy ? 'Generating' : 'Generate';
  if (busy) {
    const started = Date.now();
    busyTimer = setInterval(() => ($('generate-label').textContent = `Generating ${Math.floor((Date.now() - started) / 1000)}s`), 1000);
  }
  $('generate').disabled = busy;
  $('cancel').hidden = !busy;
  $('add').disabled = busy || !session;
}

// ---------- API key ----------
function showKeyState() {
  $('key-box').hidden = !!apiKey;
  $('key-saved').hidden = !apiKey;
  $('key-note').textContent =
    luna?.secrets.storage === 'keychain'
      ? 'Kept in this computer’s credential store by LUNA. It is sent only to api.stability.ai.'
      : 'Outside LUNA the key is kept only until this page reloads. It is sent only to api.stability.ai.';
  $('key-note').classList.toggle('warn', luna?.secrets.storage !== 'keychain');
}
async function loadKey() {
  try {
    apiKey = await luna.secrets.get(AddOnLogic.SECRET);
  } catch (e) {
    apiKey = null;
  }
  showKeyState();
}
async function saveKey() {
  const value = $('key').value.trim();
  if (!value) return;
  try {
    await luna.secrets.set(AddOnLogic.SECRET, value);
    apiKey = value;
    $('key').value = '';
    say('');
  } catch (e) {
    say(`Could not save the key (${e.code ?? e.message}).`, true);
  }
  showKeyState();
}
async function forgetKey() {
  try {
    await luna.secrets.delete(AddOnLogic.SECRET);
  } catch (e) {
    /* nothing stored */
  }
  apiKey = null;
  showKeyState();
}

// ---------- Modes ----------
function segmented(root, options, current, onPick) {
  root.innerHTML = '';
  for (const option of options) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = option.label;
    button.setAttribute('aria-pressed', String(option.id === current));
    button.onclick = () => onPick(option.id);
    root.appendChild(button);
  }
}

function showMode() {
  segmented($('modes'), Object.values(AddOnLogic.MODES), mode, setMode);
  segmented($('inpaint-modes'), INPAINT_MODES, inpaintMode, setInpaintMode);
  const needsAudio = AddOnLogic.MODES[mode].needsAudio;
  $('mode-note').textContent = MODE_NOTES[mode];
  $('input-box').hidden = !needsAudio;
  $('drop').hidden = !!clip;
  $('clip').hidden = !clip;
  $('use-result').hidden = !result;
  $('from-luna').hidden = !canCapture;
  $('drop-label').textContent = canCapture ? 'Drop an audio file here, or take it from LUNA' : 'Drop an audio file here';
  paintLunaNote();
  $('inpaint-modes').hidden = mode !== 'inpaint';
  $('chips').hidden = mode !== 'text';
  $('seconds-box').hidden = mode !== 'text';
  $('strength-box').hidden = mode !== 'a2a';
  const hint = mode === 'a2a' ? 'Describe the sound to arrive at, not an instruction.' : mode === 'inpaint' ? 'Describe what the new audio should hold.' : '';
  $('prompt-note').textContent = hint;
  $('prompt-note').hidden = !hint;
  $('prompt').value = prompts[promptKey()] ?? '';
  if (!needsAudio) $('clip-player').pause();
  paintTrack();
}
function setMode(next) {
  mode = next;
  remember(MODE_STORE, mode);
  showMode();
}
function setInpaintMode(next) {
  inpaintMode = next;
  if (clip) plan = R.defaultRegion(inpaintMode, clip.seconds);
  showMode();
}

// ---------- Input clip ----------
async function setClip(blob, name) {
  say('Reading the clip...');
  let buffer;
  const context = new AudioContext({ sampleRate: CLIP_SAMPLE_RATE });
  try {
    buffer = await context.decodeAudioData(await blob.arrayBuffer());
  } catch (e) {
    say('Could not read that file. Use a WAV or an MP3.', true);
    return;
  } finally {
    context.close();
  }
  const channels = Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c));
  if (clip) URL.revokeObjectURL(clip.url);
  clip = {
    blob,
    name,
    seconds: buffer.duration,
    channels,
    sampleRate: buffer.sampleRate,
    peaks: R.waveformPeaks(channels, WAVE_BARS),
    url: URL.createObjectURL(blob),
  };
  plan = R.defaultRegion(inpaintMode, clip.seconds);
  $('clip-player').src = clip.url;
  const size = blob.size < 1048576 ? `${Math.max(1, Math.round(blob.size / 1024))} KB` : `${(blob.size / 1048576).toFixed(1)} MB`;
  $('clip-name').textContent = name;
  $('clip-meta').textContent = `${size} · ${R.formatTime(clip.seconds)}`;
  const [problem] = AddOnLogic.problems({ mode: 'a2a', key: 'k', prompt: 'p', clip: clipFacts() });
  say(problem ?? '', !!problem);
  showMode();
}
function removeClip() {
  if (clip) URL.revokeObjectURL(clip.url);
  $('clip-player').pause();
  $('clip-player').removeAttribute('src');
  clip = null;
  plan = null;
  showMode();
}
const clipFacts = () => (clip ? { bytes: clip.blob.size, seconds: clip.seconds } : null);

function takeFile(file) {
  if (!file) return;
  if (!/\.(wav|mp3)$/i.test(file.name) && !/^audio\/(mpeg|mp3|wav|wave|x-wav)$/.test(file.type)) {
    say('Use a WAV or an MP3.', true);
    return;
  }
  setClip(file, file.name);
}

// ---------- The input clip, taken from the LUNA session ----------
/** Say under the button what it would take: the selected range on the selected track. */
function paintLunaNote() {
  const show = canCapture && !!session && !clip && AddOnLogic.MODES[mode].needsAudio;
  $('luna-note').hidden = !show;
  if (!show) return;
  const target = AddOnLogic.captureTarget(session);
  $('luna-note').textContent = target.problem ?? `Selected in LUNA: ${R.formatTime(target.seconds)} of ${target.trackName}`;
  $('from-luna').disabled = capturing || !!target.problem;
}

/** The bytes behind a URL LUNA serves. XMLHttpRequest, not fetch: on Windows the URL is
 *  file:///, which fetch() refuses. */
function readUrl(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => (xhr.response?.byteLength ? resolve(xhr.response) : reject(new Error('Could not read the file LUNA wrote.')));
    xhr.onerror = () => reject(new Error('Could not read the file LUNA wrote.'));
    xhr.send();
  });
}

/** Bounce the LUNA selection to a file and load it as the input clip. The page cannot write
 *  files, so LUNA asks once where the bounce goes; the same file is reused after that. */
async function captureFromLuna() {
  if (capturing || !session) return;
  const target = AddOnLogic.captureTarget(session);
  if (target.problem) return say(target.problem, true);
  let path = recall(CAPTURE_STORE);
  capturing = true;
  paintLunaNote();
  try {
    if (!path) {
      say('Choose where LUNA should write the bounced audio. It is asked once and reused.');
      path = await luna.gui.chooseSavePath({ defaultPath: 'Stable Audio input.wav', extensions: ['wav'] });
      if (!path) return say('');
      remember(CAPTURE_STORE, path);
    }
    say(`Bouncing ${R.formatTime(target.seconds)} of ${target.trackName} in LUNA...`);
    progress(0);
    const taken = await AddOnLogic.capture(session, luna.gui, { target, path, addOnId: ADD_ON_ID, readUrl, onProgress: progress });
    progress(null);
    await setClip(new Blob([taken.bytes], { type: 'audio/wav' }), taken.name);
    // LUNA bounces 32-bit WAVE_FORMAT_EXTENSIBLE. Send the API the plain 16-bit WAV it is
    // known to take, written from the samples just decoded.
    if (clip?.name === taken.name) clip.blob = new Blob([R.encodeWav(clip.channels, clip.sampleRate)], { type: 'audio/wav' });
  } catch (e) {
    // A place that stopped working (moved, or no longer writable) is asked for again next time.
    try {
      localStorage.removeItem(CAPTURE_STORE);
    } catch {
      /* nothing stored */
    }
    say(e.message, true);
  } finally {
    progress(null);
    capturing = false;
    paintLunaNote();
  }
}

/** The clip as the request sends it: itself, or re-encoded with silence in front for a lead. */
function clipToSend() {
  if (mode !== 'inpaint' || !(plan.lead > 0)) return { blob: clip.blob, name: clip.name };
  const bytes = R.encodeWav(clip.channels, clip.sampleRate, plan.lead);
  return { blob: new Blob([bytes], { type: 'audio/wav' }), name: `${clip.name.replace(/\.[^.]+$/, '')}-padded.wav` };
}

// ---------- The clip's waveform and the region drawn on it ----------
const regionMode = () => (mode === 'inpaint' ? inpaintMode : 'modify');
const layout = () => {
  const total = R.timelineSeconds(regionMode(), clip.seconds);
  const offset = R.clipOffset(regionMode(), clip.seconds);
  return { total, offset, clipEnd: offset + Math.min(clip.seconds, R.MAX_SECONDS) };
};
const percent = (seconds, total) => `${(Math.min(Math.max(seconds, 0), total) / total) * 100}%`;

function drawWave() {
  const canvas = $('wave').firstElementChild;
  const box = canvas.getBoundingClientRect();
  if (!clip || box.width === 0) return;
  const scale = window.devicePixelRatio || 1;
  canvas.width = Math.round(box.width * scale);
  canvas.height = Math.round(box.height * scale);
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = 'rgba(136, 136, 136, 0.6)';
  const bars = Math.max(1, Math.min(clip.peaks.length, Math.floor(box.width / 3)));
  const step = canvas.width / bars;
  for (let bar = 0; bar < bars; bar++) {
    const from = Math.floor((bar * clip.peaks.length) / bars);
    const to = Math.max(from + 1, Math.floor(((bar + 1) * clip.peaks.length) / bars));
    let peak = 0;
    for (let i = from; i < to; i++) peak = Math.max(peak, clip.peaks[i] ?? 0);
    const height = Math.max(scale, peak * canvas.height * 0.9);
    const width = Math.max(scale, step * 0.6);
    g.beginPath();
    g.roundRect(bar * step + step * 0.2, (canvas.height - height) / 2, width, height, width / 2);
    g.fill();
  }
}

function setHandle(el, edge, at, total, label, valueText) {
  el.hidden = edge == null;
  if (edge == null) return;
  el.dataset.edge = edge;
  el.style.left = percent(at, total);
  el.setAttribute('aria-label', label);
  el.setAttribute('aria-valuemin', '0');
  el.setAttribute('aria-valuemax', String(Math.round(total)));
  el.setAttribute('aria-valuenow', String(Math.round(at)));
  el.setAttribute('aria-valuetext', valueText);
}

function paintTrack() {
  if (!clip || !AddOnLogic.MODES[mode].needsAudio) return;
  const { total, offset, clipEnd } = layout();
  const extending = mode === 'inpaint' && inpaintMode === 'extend';
  $('track').classList.toggle('seek', mode === 'a2a');
  $('room-l').hidden = $('room-r').hidden = !(extending && offset > 0);
  $('room-l').style.width = percent(offset, total);
  $('room-r').style.left = percent(clipEnd, total);
  $('wave').style.left = percent(offset, total);
  $('wave').style.width = `${((clipEnd - offset) / total) * 100}%`;

  const shade = mode === 'inpaint' ? R.shade(inpaintMode, clip.seconds, plan) : null;
  $('shade').hidden = !shade;
  if (shade) {
    $('shade').style.left = percent(shade.start, total);
    $('shade').style.width = `${((shade.end - shade.start) / total) * 100}%`;
  }
  const time = R.formatTime;
  if (!shade) {
    setHandle($('handle-a'), null);
    setHandle($('handle-b'), null);
    $('region-note').textContent = 'The whole clip is transformed.';
  } else if (shade.side === 'modify') {
    setHandle($('handle-a'), 'start', plan.mask_start, total, 'Start of the section to regenerate', time(plan.mask_start));
    setHandle($('handle-b'), 'end', plan.mask_end, total, 'End of the section to regenerate', time(plan.mask_end));
    $('region-note').innerHTML = `Regenerating <b>${time(plan.mask_start)}</b> to <b>${time(plan.mask_end)}</b> of ${time(clip.seconds)}. Drag across the waveform to choose another section.`;
  } else {
    const before = shade.side === 'before';
    setHandle($('handle-a'), null);
    setHandle($('handle-b'), shade.side, before ? shade.start : shade.end, total, `Audio added ${shade.side} the clip`, `${time(shade.added)} added ${shade.side}`);
    $('region-note').innerHTML = `Adding <b>${time(shade.added)}</b> ${shade.side} the clip, for ${time(plan.duration)} in all. Drag out from either end of the clip to add audio before or after it.`;
  }
  drawWave();
  paintPlayhead();
}

function paintPlayhead() {
  if (!clip) return;
  const { total, offset } = layout();
  const x = ((offset + $('clip-player').currentTime) / total) * $('track').clientWidth;
  $('playhead').style.transform = `translateX(${x}px)`;
}
function followPlayback() {
  paintPlayhead();
  if (!$('clip-player').paused) requestAnimationFrame(followPlayback);
}
function seekTo(seconds) {
  $('clip-player').currentTime = Math.min(Math.max(seconds, 0), clip.seconds);
  paintPlayhead();
}

function secondsAt(event) {
  const box = $('track').getBoundingClientRect();
  if (box.width === 0) return 0;
  return Math.min(Math.max((event.clientX - box.left) / box.width, 0), 1) * layout().total;
}
function setPlan(next) {
  plan = next;
  paintTrack();
}
function dragTo(at) {
  if (!drag) return;
  const { offset, clipEnd } = layout();
  if (drag.kind === 'modify') setPlan(R.modifyBetween(clip.seconds, drag.anchor, at));
  else if (drag.kind === 'before') setPlan(R.extendBefore(clip.seconds, offset - at));
  else setPlan(R.extendAfter(clip.seconds, at - clipEnd));
}
function beginDrag(event) {
  if (event.button !== 0 || !clip) return;
  const edge = event.target.dataset.edge;
  const at = secondsAt(event);
  const { offset, clipEnd } = layout();
  if (mode === 'a2a') return seekTo(at);
  if (inpaintMode === 'extend' && edge === undefined && at >= offset && at <= clipEnd) return seekTo(at - offset);
  if (inpaintMode === 'modify') {
    drag = { kind: 'modify', anchor: edge === 'start' ? plan.mask_end : edge === 'end' ? plan.mask_start : at };
  } else if (edge === 'before' || edge === 'after') {
    drag = { kind: edge };
  } else {
    drag = { kind: at < offset ? 'before' : 'after' };
  }
  // A press on an edge only picks it up; a press on the track starts a new region there.
  if (edge === undefined) dragTo(at);
  $('track').setPointerCapture(event.pointerId);
}
function nudge(event) {
  const step = event.key === 'ArrowLeft' ? -KEY_STEP_SECONDS : event.key === 'ArrowRight' ? KEY_STEP_SECONDS : 0;
  if (step === 0 || !clip || !plan) return;
  event.preventDefault();
  const edge = event.currentTarget.dataset.edge;
  if (edge === 'start') setPlan(R.modifyBetween(clip.seconds, plan.mask_start + step, plan.mask_end));
  else if (edge === 'end') setPlan(R.modifyBetween(clip.seconds, plan.mask_start, plan.mask_end + step));
  // Left reaches further back in time, so it lengthens what is added before the clip.
  else if (edge === 'before') setPlan(R.extendBefore(clip.seconds, plan.lead - step));
  else setPlan(R.extendAfter(clip.seconds, R.shade('extend', clip.seconds, plan).added + step));
}

// ---------- Generate ----------
async function generate() {
  if (working) return;
  const prompt = $('prompt').value;
  const seconds = AddOnLogic.clampSeconds($('seconds').value);
  $('seconds').value = seconds;
  const [problem] = AddOnLogic.problems({ mode, key: apiKey, prompt, clip: clipFacts(), plan });
  if (problem) {
    say(problem, true);
    if (!apiKey) $('key').focus();
    return;
  }
  const needsAudio = AddOnLogic.MODES[mode].needsAudio;
  const audio = needsAudio ? clipToSend() : undefined;
  if (audio && audio.blob.size > AddOnLogic.REQUEST_MAX_BYTES) {
    say('With the audio added in front, the upload is over the 100 MB request limit. Add less, or use a shorter clip.', true);
    return;
  }
  const sentMode = mode;
  working = new AbortController();
  setBusy(true);
  try {
    const bytes = await AddOnLogic.generate({
      mode,
      key: apiKey,
      prompt,
      seconds,
      strength: $('strength').value,
      clipSeconds: clip?.seconds,
      plan,
      audio,
      fetch: (url, init) => fetch(url, init),
      sleep,
      onStatus: (text) => say(`${text}...`),
      signal: working.signal,
    });
    if (result) URL.revokeObjectURL(result.url);
    const name = AddOnLogic.fileName(prompt);
    result = { bytes, name, seconds, url: URL.createObjectURL(new Blob([bytes], { type: 'audio/wav' })) };
    $('player').src = result.url;
    $('result-name').textContent = `${name} · ${AddOnLogic.MODES[sentMode].label}`;
    $('result').hidden = false;
    $('use-result').hidden = false;
    say('Done. Listen, then add it to the session.');
  } catch (e) {
    say(e.message, e.message !== 'Cancelled.');
  } finally {
    working = null;
    setBusy(false);
  }
}

// ---------- Place ----------
async function addToSession() {
  if (!result || !session) return;
  $('add').disabled = true;
  try {
    say('Sending the audio to LUNA...');
    progress(0);
    const startTick = $('where').value === 'playhead' ? session.transport.tick : 0;
    await AddOnLogic.place(session, {
      bytes: result.bytes,
      name: result.name,
      seconds: result.seconds,
      trackId: $('track-select').value,
      startTick,
      onProgress: (sent, total) => progress(total ? sent / total : 0),
    });
    say('Added to the session. Undo removes it.');
  } catch (e) {
    say(`Could not add it: ${e.message}`, true);
  } finally {
    progress(null);
    $('add').disabled = !session;
  }
}

function saveWav() {
  if (!result) return;
  const a = document.createElement('a');
  a.href = result.url;
  a.download = result.name;
  a.click();
}

/** Carry a result on as the next input: transform it again, or redo or extend part of it. */
function useResult() {
  if (!result) return;
  if (!AddOnLogic.MODES[mode].needsAudio) {
    mode = 'inpaint';
    remember(MODE_STORE, mode);
  }
  setClip(new Blob([result.bytes], { type: 'audio/wav' }), result.name);
}

// ---------- Session ----------
function renderTracks() {
  const select = $('track-select');
  const chosen = select.value;
  select.innerHTML = '';
  for (const row of AddOnLogic.destinations(session)) {
    const option = document.createElement('option');
    option.value = row.id;
    option.textContent = row.name;
    select.appendChild(option);
  }
  if ([...select.options].some((o) => o.value === chosen)) select.value = chosen;
}

async function bindSession() {
  release();
  session = luna.sessions.current();
  if (!session) {
    setStatus('no session open');
    $('track-select').innerHTML = '';
    $('add').disabled = true;
    return;
  }
  await session.ready();
  setStatus(session.name.value ?? session.uid, true);
  keep(session.name.onChange(() => setStatus(session.name.value ?? session.uid, true)));
  renderTracks();
  keep(session.tracks.onChange(renderTracks));
  for (const track of session.visibleTracks) keep(track.name.onChange(renderTracks));
  $('add').disabled = !!working;
  // What "Use the LUNA selection" would take follows the selection and the tempo map.
  await session.musical.ready().catch(() => {});
  const context = session.context;
  for (const prop of [context.selectionStart, context.selectionStop, context.selectionTracks, session.focusedTrack]) {
    keep(prop.onChange(paintLunaNote));
  }
  keep(session.musical.timeline.onChange(paintLunaNote));
  paintLunaNote();
}

async function connect() {
  for (;;) {
    try {
      // Inside LUNA the page URL carries ?port=; in a browser this falls back to LUNA on
      // localhost.
      luna = await Luna.connect();
      break;
    } catch (e) {
      setStatus(e instanceof Luna.NotRunning ? 'waiting for LUNA...' : e.message);
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  // LUNA's undo, redo and record keys. Space stays with the page: it types in the prompt
  // and plays the preview.
  Luna.bindShortcuts(luna, { bindings: { togglePlayback: [] } });
  await loadKey();
  // Taking audio from the session needs LUNA's UI (to bounce to a file) and LUNA's own
  // window (to read the file back), so it is offered only there.
  canCapture = Luna.isEmbeddedInLuna() && (await luna.gui.available().catch(() => false));
  showMode();
  await luna.sessions.ready();
  luna.sessions.focused.onChange(bindSession);
  luna.sessions.items.onChange(bindSession);
  luna.status.onChange(() => {
    if (luna.status.value === 'disconnected') setStatus('reconnecting...');
  });
  await bindSession();
}

// ---------- Page ----------
if (AddOnLogic.MODES[recall(MODE_STORE)]) mode = recall(MODE_STORE);
$('seconds').value = AddOnLogic.clampSeconds(recall(SECONDS_STORE) ?? 30);
$('prompt').oninput = () => {
  prompts[promptKey()] = $('prompt').value;
  remember(PROMPTS_STORE, JSON.stringify(prompts));
};
$('seconds').onchange = () => {
  $('seconds').value = AddOnLogic.clampSeconds($('seconds').value);
  remember(SECONDS_STORE, $('seconds').value);
};
const showStrength = () => ($('strength-value').textContent = AddOnLogic.clampStrength($('strength').value).toFixed(2));
$('strength').oninput = showStrength;
showStrength();
for (const starter of STARTERS) {
  const chip = document.createElement('button');
  chip.textContent = starter.label;
  chip.onclick = () => {
    $('prompt').value = starter.prompt;
    $('prompt').oninput();
  };
  $('chips').appendChild(chip);
}

// The input clip: a picker and a drop zone. In LUNA 3.1.0.4589 and earlier a file picker
// opens nothing and cancels at once, so say to drop the file instead.
let pickedAt = 0;
$('pick').onclick = () => {
  pickedAt = Date.now();
  $('file').click();
};
$('file').onchange = () => {
  takeFile($('file').files[0]);
  $('file').value = '';
};
$('file').addEventListener('cancel', () => {
  if (Date.now() - pickedAt < 300) say('This LUNA cannot open a file picker. Drop the file onto the box instead.', true);
});
const dropBox = $('input-box');
dropBox.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropBox.classList.add('hot');
});
dropBox.addEventListener('dragleave', () => dropBox.classList.remove('hot'));
dropBox.addEventListener('drop', (e) => {
  e.preventDefault();
  dropBox.classList.remove('hot');
  takeFile(e.dataTransfer.files[0]);
});
$('clip-remove').onclick = removeClip;
$('from-luna').onclick = captureFromLuna;
$('use-result').onclick = useResult;
$('reuse').onclick = useResult;

const player = $('clip-player');
$('clip-play').onclick = () => (player.paused ? player.play() : player.pause());
player.onplay = () => {
  $('clip-play').innerHTML = PAUSE_ICON;
  $('clip-play').setAttribute('aria-label', 'Pause the input clip');
  followPlayback();
};
player.onpause = player.onended = () => {
  $('clip-play').innerHTML = PLAY_ICON;
  $('clip-play').setAttribute('aria-label', 'Play the input clip');
  paintPlayhead();
};
$('track').addEventListener('pointerdown', beginDrag);
$('track').addEventListener('pointermove', (e) => {
  if (e.buttons === 1) dragTo(secondsAt(e));
});
$('track').addEventListener('pointerup', () => (drag = null));
$('track').addEventListener('pointercancel', () => (drag = null));
$('handle-a').onkeydown = nudge;
$('handle-b').onkeydown = nudge;
new ResizeObserver(() => paintTrack()).observe($('track'));

$('key-save').onclick = saveKey;
$('key').onkeydown = (e) => {
  if (e.key === 'Enter') saveKey();
};
$('key-forget').onclick = forgetKey;
$('generate').onclick = generate;
$('cancel').onclick = () => working?.abort();
$('add').onclick = addToSession;
$('save').onclick = saveWav;
$('clip-play').innerHTML = PLAY_ICON;
showKeyState();
showMode();
setBusy(false);

connect();
