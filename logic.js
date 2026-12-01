// Stable Audio Generator: logic that does not touch the DOM, so tests can exercise it against Luna.MockEngine.
//
// Reads AddOnRegion (region.js), loaded first. Two halves: talking to the Stable Audio API
// (generate) in its three modes, and putting the result into the
// LUNA session (place). main.js turns both into DOM. `fetch` and `sleep` are passed in so the
// tests never touch the network or wait.

const BASE = 'https://api.stability.ai/v2beta/audio/stable-audio/';
const API = BASE + 'text-to-audio';
const RESULTS = 'https://api.stability.ai/v2beta/audio/results/';

/** The three ways to generate, as the API playground lays them out. */
const MODES = {
  text: { id: 'text', label: 'Text to audio', url: API, needsAudio: false },
  a2a: { id: 'a2a', label: 'Audio to audio', url: BASE + 'audio-to-audio', needsAudio: true },
  inpaint: { id: 'inpaint', label: 'Inpaint', url: BASE + 'inpaint', needsAudio: true },
};

/** Example prompts, the playground's own. An inpaint prompt says what the new audio holds. */
const EXAMPLES = {
  text: 'A lo-fi hip hop beat with dusty drums, warm Rhodes chords and a round sub bass, mellow and laid-back, tape-saturated with vinyl crackle, 90 BPM',
  a2a: 'TrackType: Instrument, warm analog synth pads and a round synth bass, mellow and spacious, with gentle tape saturation',
  modify: 'A brushed snare and soft ride cymbal groove, relaxed and steady, live-recorded in a warm room',
  extend: 'The same groove carrying on and building gradually, with soft percussion joining and a pad rising underneath',
};

const AddOnLogic = {
  API,
  RESULTS,
  MODES,
  EXAMPLES,
  MODEL: 'stable-audio-3',
  /** Name of the API key in luna.secrets. */
  SECRET: 'stability.api_key',
  MIN_SECONDS: 1,
  MAX_SECONDS: 380,
  /** The API's limit for a whole request, which the input clip has to fit inside. */
  REQUEST_MAX_BYTES: 100 * 1024 * 1024,
  /** Where the strength control starts; the API's own default of 1 ignores the input clip. */
  STRENGTH: 0.75,
  /** Value of the destination menu that means "make a track for it". */
  NEW_TRACK: '',

  /** The length the API will be asked for: a whole number of seconds inside its limits. */
  clampSeconds(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return 30;
    return Math.min(AddOnLogic.MAX_SECONDS, Math.max(AddOnLogic.MIN_SECONDS, n));
  },

  /** Strength as the API takes it: 0 returns the input unchanged, 1 ignores it. */
  clampStrength(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return AddOnLogic.STRENGTH;
    return Math.round(Math.min(1, Math.max(0, n)) * 100) / 100;
  },

  /**
   * The text fields of one request, as strings, in the order they are sent.
   * - text: `seconds` long.
   * - a2a: `strength`, and as long as the input clip (`clipSeconds`).
   * - inpaint: the `plan`'s mask and length (see region.js).
   */
  requestFields({ mode = 'text', prompt, seconds, seed, strength, clipSeconds, plan }) {
    const shape =
      mode === 'a2a'
        ? { strength: String(AddOnLogic.clampStrength(strength)), duration: String(AddOnRegion.clipDuration(clipSeconds)) }
        : mode === 'inpaint'
          ? { mask_start: String(plan.mask_start), mask_end: String(plan.mask_end), duration: String(plan.duration) }
          : { duration: String(AddOnLogic.clampSeconds(seconds)) };
    return {
      model: AddOnLogic.MODEL,
      prompt: String(prompt ?? '').trim(),
      ...shape,
      steps: '8',
      seed: String(seed ?? Math.floor(Math.random() * 4294967294)),
      output_format: 'wav', // LUNA imports WAV; MP3 is untested as a source
    };
  },

  /** What stops a request before it is sent; empty when it can go. */
  problems({ mode = 'text', key, prompt, clip, plan }) {
    const out = [];
    if (!key) out.push('Add a Stability API key first.');
    if (!String(prompt ?? '').trim()) out.push('Write a prompt first.');
    if (MODES[mode].needsAudio) {
      const { AUDIO_MIN_SECONDS: min, MAX_SECONDS: max } = AddOnRegion;
      if (!clip) out.push('Add an input clip first.');
      else if (clip.bytes > AddOnLogic.REQUEST_MAX_BYTES) out.push('The clip is over the 100 MB request limit.');
      else if (!(clip.seconds >= min && clip.seconds <= max)) out.push(`The clip must be between ${min} and ${max} seconds long.`);
      else if (mode === 'inpaint' && !(plan && plan.mask_end > plan.mask_start)) out.push('Choose a section to regenerate.');
    }
    return out;
  },

  /** A file name for the source, from the start of the prompt. */
  fileName(prompt) {
    const slug = String(prompt ?? '')
      .toLowerCase()
      .replace(/tracktype:\s*\w+,?/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '');
    return `stable-audio-${slug || 'clip'}.wav`;
  },

  /** What the API said went wrong, in one line. */
  async errorText(res) {
    let detail = '';
    try {
      const body = await res.json();
      detail = (Array.isArray(body.errors) ? body.errors.join(' ') : '') || body.message || body.name || '';
    } catch {
      /* not JSON */
    }
    if (res.status === 401) return 'The API key was refused (401). Check the key.';
    if (res.status === 402) return 'Not enough credits (402).';
    return `Stable Audio error ${res.status}${detail ? `: ${detail}` : ''}`;
  },

  /**
   * Generate audio from a prompt, and in the audio modes an input clip. Resolves to the WAV
   * bytes (an ArrayBuffer). Cancelling stops the waiting, not the generation or its charge.
   * POST the form, get 202 { id }, then poll the results URL until it answers 200.
   */
  async generate({ mode = 'text', key, prompt, seconds, seed, strength, clipSeconds, plan, audio, fetch, sleep, onStatus = () => {}, signal, pollMs = 2000, timeoutMs = 300000, now = Date.now }) {
    const fields = AddOnLogic.requestFields({ mode, prompt, seconds, seed, strength, clipSeconds, plan });
    const url = MODES[mode].url;
    if (MODES[mode].needsAudio && !audio) throw new Error('Add an input clip first.');
    if (!key) throw new Error('Add a Stability API key first.');
    if (!fields.prompt) throw new Error('Write a prompt first.');
    const headers = { Authorization: `Bearer ${key}`, Accept: 'audio/*' };
    const aborted = () => {
      if (signal?.aborted) throw new Error('Cancelled.');
    };

    onStatus('Sending the prompt to Stable Audio');
    let res;
    for (let attempt = 0; ; attempt++) {
      const body = new FormData();
      for (const [name, value] of Object.entries(fields)) body.append(name, value);
      // `audio` is { blob, name }: the input clip, already padded when audio goes in front of it.
      if (MODES[mode].needsAudio) body.append('audio', audio.blob, audio.name);
      try {
        res = await fetch(url, { method: 'POST', headers, body, signal });
      } catch (e) {
        aborted();
        throw new Error('Could not reach api.stability.ai. In LUNA, allow the server in Settings > Add Ons > SERVERS.');
      }
      if (res.status !== 429 || attempt >= 3) break;
      onStatus('Rate limited, trying again');
      await sleep(3000 * (attempt + 1));
      aborted();
    }
    if (res.status !== 202) throw new Error(await AddOnLogic.errorText(res));
    const { id } = await res.json();

    onStatus('Rendering audio');
    const started = now();
    while (now() - started < timeoutMs) {
      await sleep(pollMs);
      aborted();
      let poll;
      try {
        poll = await fetch(RESULTS + id, { headers, signal });
      } catch (e) {
        aborted();
        throw new Error('Lost the connection to api.stability.ai while waiting for the audio.');
      }
      if (poll.status === 200) return await poll.arrayBuffer();
      if (poll.status !== 202) throw new Error(await AddOnLogic.errorText(poll));
    }
    throw new Error('Timed out waiting for the audio.');
  },

  /** Length in seconds of a PCM WAV, read from its header; undefined if it is not one. */
  wavSeconds(bytes) {
    const buf = bytes instanceof ArrayBuffer ? bytes : bytes?.buffer;
    if (!buf || buf.byteLength < 44) return undefined;
    const v = new DataView(buf, bytes.byteOffset ?? 0, bytes.byteLength);
    const tag = (at) => String.fromCharCode(v.getUint8(at), v.getUint8(at + 1), v.getUint8(at + 2), v.getUint8(at + 3));
    if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return undefined;
    let byteRate;
    for (let at = 12; at + 8 <= v.byteLength; ) {
      const size = v.getUint32(at + 4, true);
      if (tag(at) === 'fmt ') byteRate = v.getUint32(at + 16, true);
      // A streamed WAV can carry a placeholder size; never trust it past the end of the file.
      if (tag(at) === 'data') return byteRate ? Math.min(size, v.byteLength - at - 8) / byteRate : undefined;
      at += 8 + size + (size % 2);
    }
    return undefined;
  },

  /**
   * What "use the timeline selection" would take from the session: the selected range on the
   * first selected track (else the focused one). `problem` says why it cannot be taken.
   */
  captureTarget(session) {
    const context = session.context;
    const startTick = context.selectionStart.value;
    const stopTick = context.selectionStop.value;
    const trackId = context.selectionTracks.value?.[0] ?? session.focusedTrack.value?.id;
    const track = trackId ? session.tracks.byId(trackId) : undefined;
    if (!track) return { problem: 'Select a track in LUNA.' };
    const trackName = track.name.value ?? track.id;
    if (!(stopTick > startTick)) return { trackName, problem: 'Select a range or a clip on the LUNA timeline.' };
    const timeline = session.musical.timeline;
    if (!timeline.tempoLoaded) return { trackName, problem: 'Reading the session...' };
    const seconds = timeline.seconds(stopTick) - timeline.seconds(startTick);
    const { AUDIO_MIN_SECONDS: min, MAX_SECONDS: max } = AddOnRegion;
    const problem = seconds < min || seconds > max ? `The selection is ${AddOnRegion.formatTime(seconds)} long. Select between ${min} and ${max} seconds.` : undefined;
    return { trackId, trackName, startTick, stopTick, seconds, problem };
  },

  /**
   * Wait for a render to finish. `render.done()` hears of it by push, and a render that
   * finished before anything was listening pushes nothing more, so the node is also read
   * directly now and then. Rejects with the state as `code` when it was aborted or failed, and
   * with `removed` when LUNA has already dropped the node.
   */
  async renderSettled(render, { pollMs = 400, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    let over = false;
    const pushed = render.done().finally(() => (over = true));
    const polled = (async () => {
      for (;;) {
        await sleep(pollMs);
        if (over) return;
        const node = await render.client.raw.get(render.path, { flatvalue: true, commands: false, children: false }).catch(() => undefined);
        if (over || node === undefined) continue;
        const state = node.properties?.state;
        if (state === 'completed') return;
        if (state === undefined || state === 'aborted' || state === 'failed') {
          throw Object.assign(new Error(`render ${state ?? 'removed'}`), { code: state ?? 'removed' });
        }
      }
    })();
    try {
      await Promise.race([pushed, polled]);
    } finally {
      over = true;
      pushed.catch(() => {});
      polled.catch(() => {});
    }
  },

  /**
   * Take audio out of the session: LUNA bounces `target`'s range of its track to `path` (a
   * WAV the user chose a place for; the page cannot write files itself), then serves that file
   * to this Add On's page, which reads its bytes with `readUrl`. Nothing is added to the
   * session, and LUNA puts the user's selection back after the render.
   */
  async capture(session, gui, { target, path, addOnId, readUrl, onProgress = () => {} }) {
    const playhead = session.transport.tick;
    // LUNA leaves the selection and the playhead at the end of what it rendered (measured on
    // LUNA 3.1.2), so both are put back here once the render has settled.
    const selection = session.context.snapshot();
    const { render } = await session.bounce({
      channelUids: [target.trackId],
      name: 'Stable Audio input',
      outputPaths: [path],
      range: { startTick: target.startTick, stopTick: target.stopTick },
    });
    const stop = render.progress.onChange(() => onProgress(render.progress.value ?? 0));
    try {
      await AddOnLogic.renderSettled(render);
    } catch (e) {
      // A short offline render can finish and be dropped before it is seen to (the SDK's
      // fact 44): the file is written all the same, so only a real failure stops here.
      if (e.code !== 'removed') throw new Error(`LUNA could not bounce the selection (${e.code ?? e.message}).`);
    } finally {
      stop();
      await session.transport.seek(playhead).catch(() => {});
      await session.context.restore(selection).catch(() => {});
    }
    const url = await gui.serveMediaFile(addOnId, path);
    const bytes = await readUrl(url);
    if (!AddOnLogic.wavSeconds(bytes)) throw new Error('LUNA wrote the bounce, but it did not read back as a WAV.');
    return { bytes, name: `${String(target.trackName).replace(/[^\w .-]+/g, '').trim() || 'luna'}-selection.wav` };
  },

  /** Rows for the destination menu: "New track", then the session's audio tracks. */
  destinations(session) {
    const rows = [{ id: AddOnLogic.NEW_TRACK, name: 'New stereo track' }];
    for (const t of session.visibleTracks) {
      const type = t.trackType.value;
      if (type && type !== 'audio') continue;
      rows.push({ id: t.id, name: t.name.value ?? t.id });
    }
    return rows;
  },

  /** Where a clip of `seconds` starting at `startTick` ends, so it plays at its own speed. */
  stopTick(session, startTick, seconds) {
    const timeline = session.musical.timeline;
    return Math.round(timeline.tickAtSeconds(timeline.seconds(startTick) + seconds));
  },

  /**
   * Put generated audio into the session: upload the bytes as a source, then place a clip of
   * its full length at `startTick` on `trackId`, or on a new stereo track. The new track and
   * the clip are one undo step.
   */
  async place(session, { bytes, name, seconds, trackId = AddOnLogic.NEW_TRACK, startTick = 0, onProgress }) {
    const source = await session.uploadFile({ bytes, name, onProgress });
    await session.musical.ready();
    // LUNA's own figure once it has read the file, else the WAV header, else what was asked for.
    const length = [source.seconds, AddOnLogic.wavSeconds(bytes), seconds].find((s) => s > 0);
    if (!(length > 0)) throw new Error('LUNA did not report a length for the audio.');
    const stopTick = AddOnLogic.stopTick(session, startTick, length);
    let trackUid = trackId;
    let clip;
    await session.transaction('Add Stable Audio clip', async () => {
      if (!trackUid) {
        const [track] = await session.newTrack({ name: 'Stable Audio', stemFormat: 'stereo', makeNameUnique: true });
        trackUid = track.id;
      }
      clip = await session.insertClip({
        trackUid,
        sourceUid: source.id,
        startTick,
        stopTick,
        name: name.replace(/\.wav$/, ''),
        lengthFollows: 'time',
      });
    });
    return { source, clip, trackUid, startTick, stopTick };
  },
};

globalThis.AddOnLogic = AddOnLogic;
