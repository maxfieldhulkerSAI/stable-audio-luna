// Runs against Luna.MockEngine: no LUNA and no network needed. `npm test`.
import { readFileSync } from 'node:fs';
import { runInThisContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

// The SDK as the page loads it: the vendored script-tag bundle, which sets globalThis.Luna.
// It is a classic script, so it runs as one: its top-level `Luna` becomes the global.
runInThisContext(readFileSync(new URL('../vendor/luna.global.js', import.meta.url), 'utf8'));
const Luna = globalThis.Luna;
await import('../region.js');
await import('../logic.js');
const logic = globalThis.AddOnLogic;
const region = globalThis.AddOnRegion;

async function connected() {
  const engine = new Luna.MockEngine();
  engine.addSession('abc', { name: 'Demo', tracks: ['Vocal', 'Bass'] });
  engine.addTrack('abc', 'Keys', { name: 'Keys', trackType: 'instrument' });
  await engine.settled();
  const luna = await Luna.connect({ port_: engine.port() });
  const session = await luna.session();
  return { engine, luna, session };
}

/** A silent 16-bit stereo WAV of `seconds` at 44.1 kHz. */
function wav(seconds) {
  const rate = 44100;
  const data = Math.round(seconds * rate) * 4;
  const buf = new ArrayBuffer(44 + data);
  const v = new DataView(buf);
  const text = (at, s) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); v.setUint32(4, 36 + data, true); text(8, 'WAVE'); text(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true);
  text(36, 'data'); v.setUint32(40, data, true);
  return buf;
}

/** A stand-in for fetch that answers from a list and records what it was asked. */
function fakeFetch(answers) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const a = answers.shift();
    if (!a) throw new Error('unexpected fetch');
    return { status: a.status, json: async () => a.json ?? {}, arrayBuffer: async () => a.bytes };
  };
  return { fetch, calls };
}
const noSleep = async () => {};

describe('the request', () => {
  it('asks Stable Audio 3 for a WAV of a whole number of seconds', () => {
    const f = logic.requestFields({ prompt: '  warm pads  ', seconds: 12.4, seed: 7 });
    expect(f).toEqual({ model: 'stable-audio-3', prompt: 'warm pads', duration: '12', steps: '8', seed: '7', output_format: 'wav' });
  });

  it('keeps the length inside the API limits', () => {
    expect(logic.clampSeconds(0)).toBe(1);
    expect(logic.clampSeconds(9999)).toBe(380);
    expect(logic.clampSeconds('abc')).toBe(30);
  });

  it('names the file after the prompt', () => {
    expect(logic.fileName('TrackType: Music, Lo-fi hip hop beat, 85 BPM')).toBe('stable-audio-lo-fi-hip-hop-beat-85-bpm.wav');
    expect(logic.fileName('')).toBe('stable-audio-clip.wav');
  });
});

describe('generate', () => {
  it('posts the form, polls until the audio is ready and returns its bytes', async () => {
    const bytes = wav(1);
    const { fetch, calls } = fakeFetch([{ status: 202, json: { id: 'gen1' } }, { status: 202 }, { status: 200, bytes }]);
    const seen = [];
    const out = await logic.generate({ key: 'k', prompt: 'rain', seconds: 5, seed: 1, fetch, sleep: noSleep, onStatus: (s) => seen.push(s) });
    expect(out).toBe(bytes);
    expect(calls.map((c) => c.url)).toEqual([logic.API, logic.RESULTS + 'gen1', logic.RESULTS + 'gen1']);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers).toEqual({ Authorization: 'Bearer k', Accept: 'audio/*' });
    expect(calls[0].init.body.get('duration')).toBe('5');
    expect(calls[0].init.body.get('output_format')).toBe('wav');
    expect(seen).toEqual(['Sending the prompt to Stable Audio', 'Rendering audio']);
  });

  it('tries again when rate limited', async () => {
    const { fetch, calls } = fakeFetch([{ status: 429 }, { status: 202, json: { id: 'g' } }, { status: 200, bytes: wav(1) }]);
    await logic.generate({ key: 'k', prompt: 'rain', seconds: 5, fetch, sleep: noSleep });
    expect(calls).toHaveLength(3);
  });

  it('refuses without a key or a prompt, before any request', async () => {
    const { fetch, calls } = fakeFetch([]);
    await expect(logic.generate({ key: '', prompt: 'rain', fetch, sleep: noSleep })).rejects.toThrow(/API key/);
    await expect(logic.generate({ key: 'k', prompt: '  ', fetch, sleep: noSleep })).rejects.toThrow(/prompt/);
    expect(calls).toHaveLength(0);
  });

  it('reports what the API said', async () => {
    const bad = fakeFetch([{ status: 400, json: { errors: ['duration too long'] } }]);
    await expect(logic.generate({ key: 'k', prompt: 'x', fetch: bad.fetch, sleep: noSleep })).rejects.toThrow('Stable Audio error 400: duration too long');
    const key = fakeFetch([{ status: 401 }]);
    await expect(logic.generate({ key: 'k', prompt: 'x', fetch: key.fetch, sleep: noSleep })).rejects.toThrow(/key was refused/);
    const late = fakeFetch([{ status: 202, json: { id: 'g' } }, { status: 500, json: { message: 'boom' } }]);
    await expect(logic.generate({ key: 'k', prompt: 'x', fetch: late.fetch, sleep: noSleep })).rejects.toThrow('Stable Audio error 500: boom');
  });

  it('gives up after the time limit', async () => {
    const { fetch } = fakeFetch([{ status: 202, json: { id: 'g' } }, { status: 202 }, { status: 202 }]);
    let t = 0;
    await expect(logic.generate({ key: 'k', prompt: 'x', fetch, sleep: noSleep, now: () => (t += 400), timeoutMs: 1000 })).rejects.toThrow(/Timed out/);
  });

  it('stops when cancelled', async () => {
    const { fetch } = fakeFetch([{ status: 202, json: { id: 'g' } }]);
    const signal = { aborted: false };
    const sleep = async () => { signal.aborted = true; };
    await expect(logic.generate({ key: 'k', prompt: 'x', fetch, sleep, signal })).rejects.toThrow('Cancelled.');
  });
});

describe('placing the audio', () => {
  it('offers a new track and the audio tracks, not instrument tracks', async () => {
    const { session } = await connected();
    expect(logic.destinations(session).map((r) => r.name)).toEqual(['New stereo track', 'Vocal', 'Bass']);
  });

  it('uploads the audio and puts a clip of its length on the chosen track', async () => {
    const { engine, luna, session } = await connected();
    const start = 4 * Luna.TICKS_PER_BEAT;
    const placed = await logic.place(session, { bytes: wav(2), name: 'stable-audio-rain.wav', seconds: 2, trackId: 'Bass', startTick: start });
    await engine.settled();
    await luna.settled();
    expect(session.sources.byId(placed.source.id)).toBe(placed.source);
    expect(placed.trackUid).toBe('Bass');
    const timeline = session.musical.timeline;
    expect(timeline.seconds(placed.stopTick) - timeline.seconds(start)).toBeCloseTo(2, 3);
    const lane = session.playlistFor(session.tracks.byId('Bass'));
    await lane.clips.load();
    expect(lane.clips.items.map((c) => [c.start.value, c.stop.value])).toEqual([[start, placed.stopTick]]);
    expect(engine.transactions).toEqual(['begin', 'commit']);
  });

  it('makes a stereo track when none is chosen, in the same undo step', async () => {
    const { engine, luna, session } = await connected();
    const before = session.visibleTracks.length;
    const placed = await logic.place(session, { bytes: wav(1), name: 'stable-audio-clip.wav', seconds: 1 });
    await engine.settled();
    await luna.settled();
    expect(session.visibleTracks.length).toBe(before + 1);
    const track = session.tracks.byId(placed.trackUid);
    expect(track.name.value).toBe('Stable Audio');
    expect(track.stemFormat.value).toBe('stereo');
    expect(engine.transactions).toEqual(['begin', 'commit']);
  });
});

describe('the input clip region', () => {
  it('starts on the middle third to replace, and half a minute after to extend', () => {
    expect(region.defaultRegion('modify', 30)).toEqual({ mask_start: 10, mask_end: 20, duration: 30, lead: 0 });
    expect(region.defaultRegion('extend', 30)).toEqual({ mask_start: 30, mask_end: 60, duration: 60, lead: 0 });
  });

  it('keeps a replaced section inside the clip, at least a second wide, in either drag direction', () => {
    expect(region.modifyBetween(30, 25, 5)).toMatchObject({ mask_start: 5, mask_end: 25, duration: 30 });
    expect(region.modifyBetween(30, -4, 99)).toMatchObject({ mask_start: 0, mask_end: 30 });
    expect(region.modifyBetween(30, 12, 12.2)).toMatchObject({ mask_start: 12, mask_end: 13 });
    expect(region.modifyBetween(30, 30, 30)).toMatchObject({ mask_start: 29, mask_end: 30 });
  });

  it('extends after the clip by masking from its end to the new total', () => {
    expect(region.extendAfter(20.04, 15)).toEqual({ mask_start: 20, mask_end: 35, duration: 35, lead: 0 });
    // Room is the clip's own length, a minute at least, and never past 380 s in all.
    expect(region.extendAfter(20, 500).duration).toBe(80);
    expect(region.extendAfter(200, 500).duration).toBe(380);
    expect(region.extendAfter(20, 0).mask_end).toBe(21);
  });

  it('extends before the clip with a lead of masked silence', () => {
    expect(region.extendBefore(20, 12)).toEqual({ mask_start: 0, mask_end: 12, duration: 32, lead: 12 });
  });

  it('lays an extend out with room on both sides of the clip', () => {
    expect(region.clipOffset('modify', 30)).toBe(0);
    expect(region.timelineSeconds('modify', 30)).toBe(30);
    expect(region.clipOffset('extend', 30)).toBe(60);
    expect(region.timelineSeconds('extend', 30)).toBe(150);
    expect(region.shade('extend', 30, region.extendAfter(30, 10))).toEqual({ start: 90, end: 100, side: 'after', added: 10 });
    expect(region.shade('extend', 30, region.extendBefore(30, 10))).toEqual({ start: 50, end: 60, side: 'before', added: 10 });
    expect(region.shade('modify', 30, region.modifyBetween(30, 4, 9))).toMatchObject({ start: 4, end: 9, side: 'modify' });
  });

  it('writes a WAV with silence in front that reads back at the padded length', () => {
    const tone = Float32Array.from({ length: 44100 }, () => 0.5);
    const bytes = region.encodeWav([tone, tone], 44100, 2);
    expect(logic.wavSeconds(bytes)).toBeCloseTo(3, 5);
    const v = new DataView(bytes);
    expect(v.getInt16(44, true)).toBe(0); // the lead
    expect(v.getInt16(44 + 2 * 44100 * 4, true)).toBe(Math.trunc(0.5 * 0x7fff)); // the clip
  });

  it('reduces a clip to peaks scaled to its loudest', () => {
    expect(region.waveformPeaks([Float32Array.from([0, 0.25, -0.5, 0.1])], 2)).toEqual([0.5, 1]);
    expect(region.waveformPeaks([new Float32Array(4)], 2)).toEqual([0, 0]);
  });

  it('formats times', () => {
    expect(region.formatTime(75)).toBe('1:15');
    expect(region.formatTime(9.5)).toBe('0:09.5');
  });
});

describe('the audio modes', () => {
  const clip = { bytes: 1000, seconds: 20 };

  it('sends audio to audio a strength and the clip length', () => {
    const f = logic.requestFields({ mode: 'a2a', prompt: 'pads', seed: 3, strength: '0.6', clipSeconds: 20.04 });
    expect(f).toEqual({ model: 'stable-audio-3', prompt: 'pads', strength: '0.6', duration: '20', steps: '8', seed: '3', output_format: 'wav' });
    expect(logic.clampStrength(7)).toBe(1);
    expect(logic.clampStrength('x')).toBe(0.75);
  });

  it('sends inpaint the drawn mask and length, never the lead', () => {
    const f = logic.requestFields({ mode: 'inpaint', prompt: 'snare', seed: 3, plan: region.extendBefore(20, 12) });
    expect(f).toEqual({ model: 'stable-audio-3', prompt: 'snare', mask_start: '0', mask_end: '12', duration: '32', steps: '8', seed: '3', output_format: 'wav' });
  });

  it('stops a request that has no clip, or one the API will not take', () => {
    const ask = (over) => logic.problems({ mode: 'inpaint', key: 'k', prompt: 'p', clip, plan: region.defaultRegion('modify', 20), ...over });
    expect(ask({})).toEqual([]);
    expect(ask({ clip: null })).toEqual(['Add an input clip first.']);
    expect(ask({ clip: { bytes: 1000, seconds: 3 } })).toEqual(['The clip must be between 6 and 380 seconds long.']);
    expect(ask({ clip: { bytes: 200 * 1024 * 1024, seconds: 20 } })).toEqual(['The clip is over the 100 MB request limit.']);
    expect(ask({ key: '', prompt: ' ' })).toEqual(['Add a Stability API key first.', 'Write a prompt first.']);
    expect(logic.problems({ mode: 'text', key: 'k', prompt: 'p', clip: null })).toEqual([]);
  });

  it('posts the clip to the endpoint of its mode', async () => {
    const audio = { blob: new Blob([wav(1)], { type: 'audio/wav' }), name: 'in.wav' };
    for (const [mode, path] of [['a2a', 'audio-to-audio'], ['inpaint', 'inpaint']]) {
      const { fetch, calls } = fakeFetch([{ status: 202, json: { id: 'g' } }, { status: 200, bytes: wav(1) }]);
      await logic.generate({ mode, key: 'k', prompt: 'x', strength: 0.5, clipSeconds: 20, plan: region.defaultRegion('modify', 20), audio, fetch, sleep: noSleep });
      expect(calls[0].url).toBe('https://api.stability.ai/v2beta/audio/stable-audio/' + path);
      const sent = calls[0].init.body.get('audio');
      expect(sent.name).toBe('in.wav');
      expect(sent.size).toBe(audio.blob.size);
      expect(calls[0].init.body.get('strength')).toBe(mode === 'a2a' ? '0.5' : null);
      expect(calls[0].init.body.get('mask_end')).toBe(mode === 'inpaint' ? '13.3' : null);
    }
  });

  it('refuses an audio mode without a clip, before any request', async () => {
    const { fetch, calls } = fakeFetch([]);
    await expect(logic.generate({ mode: 'a2a', key: 'k', prompt: 'x', clipSeconds: 20, fetch, sleep: noSleep })).rejects.toThrow(/input clip/);
    expect(calls).toHaveLength(0);
  });
});

describe('taking audio from the session', () => {
  const ID = 'com.example.test';

  async function selected() {
    const made = await connected();
    await made.session.musical.ready();
    await made.session.context.select({ startTick: 0, stopTick: 32 * Luna.TICKS_PER_BEAT, trackUids: ['Bass'] });
    await made.engine.settled();
    await made.luna.settled();
    return made;
  }
  /** Finish the bounce the way LUNA would, once the mock has been asked to start it. */
  async function finishBounce(engine, state = 'completed') {
    const read = () => engine.requests.find((r) => r.verb === 'get' && r.path.startsWith('/renders/'));
    await Luna.settle(() => engine.requests.some((r) => r.path === '/renders/start') && !!read(), 'the bounce to start');
    const uid = read().path.split('/')[2].split('?')[0];
    engine.finishRender(uid, { state });
  }

  it('says what is missing until a long enough range is selected', async () => {
    const { engine, luna, session } = await connected();
    await session.musical.ready();
    expect(logic.captureTarget(session).problem).toBe('Select a range or a clip on the LUNA timeline.');
    await session.context.select({ startTick: 0, stopTick: 4 * Luna.TICKS_PER_BEAT, trackUids: ['Bass'] });
    await engine.settled();
    await luna.settled();
    expect(logic.captureTarget(session).problem).toBe('The selection is 0:02 long. Select between 6 and 380 seconds.');
  });

  it('reads the selected range on the selected track', async () => {
    const { session } = await selected();
    expect(logic.captureTarget(session)).toEqual({ trackId: 'Bass', trackName: 'Bass', startTick: 0, stopTick: 32 * Luna.TICKS_PER_BEAT, seconds: 16, problem: undefined });
  });

  it('bounces that range to a file, reads it back, and leaves the session as it was', async () => {
    const { engine, luna, session } = await selected();
    engine.addNode('/gui/add_ons/' + ID, { properties: {} });
    engine.mediaFiles['C:/Bounces/in.wav'] = true;
    const sources = session.sources.items.length;
    const urls = [];
    const readUrl = async (url) => (urls.push(url), wav(1));
    const run = logic.capture(session, luna.gui, { target: logic.captureTarget(session), path: 'C:/Bounces/in.wav', addOnId: ID, readUrl });
    await finishBounce(engine);
    const got = await run;
    expect(got.name).toBe('Bass-selection.wav');
    expect(logic.wavSeconds(got.bytes)).toBeCloseTo(1, 5);
    expect(urls).toHaveLength(1);
    expect(engine.mediaServed).toEqual([{ addOnId: ID, path: 'C:/Bounces/in.wav' }]);
    await engine.settled();
    await luna.settled();
    expect(session.sources.items.length).toBe(sources);
    expect([session.context.selectionStart.value, session.context.selectionStop.value]).toEqual([0, 32 * Luna.TICKS_PER_BEAT]);
  });

  it('notices a bounce that finished before it started waiting', async () => {
    const { engine, luna, session } = await selected();
    const { render } = await session.bounce({ channelUids: ['Bass'], outputPaths: ['C:/Bounces/in.wav'] });
    engine.finishRender(render.id, { state: 'completed' });
    await engine.settled();
    await luna.settled();
    expect(render.state.value).toBe('running'); // nothing was listening, so nothing was heard
    await logic.renderSettled(render, { pollMs: 10 });
  });

  it('reports a bounce that was aborted before it started waiting', async () => {
    const { engine, luna, session } = await selected();
    const { render } = await session.bounce({ channelUids: ['Bass'], outputPaths: ['C:/Bounces/in.wav'] });
    engine.finishRender(render.id, { state: 'aborted' });
    await engine.settled();
    await luna.settled();
    await expect(logic.renderSettled(render, { pollMs: 10 })).rejects.toMatchObject({ code: 'aborted' });
  });

  it('stops when LUNA aborts the bounce', async () => {
    const { engine, luna, session } = await selected();
    const run = logic.capture(session, luna.gui, { target: logic.captureTarget(session), path: 'C:/Bounces/in.wav', addOnId: ID, readUrl: async () => wav(1) });
    const failed = expect(run).rejects.toThrow(/could not bounce the selection/);
    await finishBounce(engine, 'aborted');
    await failed;
  });
});
