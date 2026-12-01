// Stable Audio Generator: the maths behind the input clip, with no DOM and no LUNA.
//
// Ported from the API playground (platform `lib/playground/inpaint-region.ts`, `pad-audio.ts`,
// `waveform.ts`), so the Add On and the playground lay a clip out and shape an inpaint request
// the same way. All times are seconds.

const AddOnRegion = (() => {
  /** The API's own bounds for an input clip and for `duration`, in seconds. */
  const AUDIO_MIN_SECONDS = 6;
  const MAX_SECONDS = 380;
  const MIN_DURATION = 1;
  /** A drawn region is never narrower than this: the API has too little to work with below it. */
  const MIN_REGION_SECONDS = 1;

  // Tenths of a second: finer than a pointer can place, and short enough to read.
  const round = (seconds) => Math.round(seconds * 10) / 10;
  // The same tenths, to the side that keeps the whole clip: the slack absorbs float error.
  const roundDown = (seconds) => Math.floor(seconds * 10 + 1e-6) / 10;
  const roundUp = (seconds) => Math.ceil(seconds * 10 - 1e-6) / 10;
  const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
  const clipped = (clipSeconds) => Math.min(clipSeconds, MAX_SECONDS);

  /** The output length that matches a clip: its own, within what the API accepts. */
  function clipDuration(clipSeconds) {
    return round(clamp(clipSeconds, MIN_DURATION, MAX_SECONDS));
  }

  /** How much can be added on either side: the clip's own length, a minute at least, and never
   *  past the API's 380 seconds in all. */
  function extendRoom(clipSeconds) {
    const clip = clipped(clipSeconds);
    return Math.max(0, Math.min(MAX_SECONDS - clip, Math.ceil(Math.max(clip, 60))));
  }

  /** Where the clip starts on the timeline the region is drawn on: after the room in front. */
  function clipOffset(mode, clipSeconds) {
    return mode === 'extend' ? extendRoom(clipSeconds) : 0;
  }

  /** The length of that timeline: the clip alone to modify, with room on both sides to extend. */
  function timelineSeconds(mode, clipSeconds) {
    return clipped(clipSeconds) + 2 * clipOffset(mode, clipSeconds);
  }

  /** Regenerate between two points of the clip, in either order; the output keeps its length. */
  function modifyBetween(clipSeconds, from, to) {
    const clip = clipped(clipSeconds);
    const width = Math.min(MIN_REGION_SECONDS, clip);
    const start = clamp(Math.min(from, to), 0, clip - width);
    const end = clamp(Math.max(from, to), start + width, clip);
    return { mask_start: round(start), mask_end: round(end), duration: roundUp(clip), lead: 0 };
  }

  function added(clipSeconds, seconds) {
    const room = extendRoom(clipSeconds);
    return round(clamp(seconds, Math.min(MIN_REGION_SECONDS, room), room));
  }

  /** Add `seconds` of new audio after the clip. */
  function extendAfter(clipSeconds, seconds) {
    const clip = roundDown(clipped(clipSeconds));
    const total = round(clip + added(clipSeconds, seconds));
    return { mask_start: clip, mask_end: total, duration: total, lead: 0 };
  }

  /** Add `seconds` of new audio before the clip, which then starts that far into the output.
   *  The API cannot place a clip later in the output, so the lead is sent as that much silence
   *  in front of the clip, masked. */
  function extendBefore(clipSeconds, seconds) {
    const lead = added(clipSeconds, seconds);
    return { mask_start: 0, mask_end: lead, duration: roundUp(lead + clipped(clipSeconds)), lead };
  }

  /** Where the region starts for a clip: its middle third to modify, half a minute after to extend. */
  function defaultRegion(mode, clipSeconds) {
    const clip = clipped(clipSeconds);
    if (mode === 'extend') return extendAfter(clip, 30);
    return modifyBetween(clip, clip / 3, (clip * 2) / 3);
  }

  /** What the region covers on the drawn timeline, and how much an extend adds on which side. */
  function shade(mode, clipSeconds, plan) {
    const offset = clipOffset(mode, clipSeconds);
    const clipEnd = offset + clipped(clipSeconds);
    if (mode !== 'extend') return { start: plan.mask_start, end: plan.mask_end, side: 'modify', added: 0 };
    if (plan.lead > 0) return { start: offset - plan.lead, end: offset, side: 'before', added: plan.lead };
    const add = round(plan.mask_end - plan.mask_start);
    return { start: clipEnd, end: clipEnd + add, side: 'after', added: add };
  }

  /** The loudest sample in each of `bars` equal slices, scaled so the clip's own peak is 1. */
  function waveformPeaks(channels, bars) {
    const length = Math.max(0, ...channels.map((channel) => channel.length));
    if (length === 0 || bars <= 0) return [];
    const peaks = Array.from({ length: bars }, (_, bar) => {
      const start = Math.floor((bar * length) / bars);
      const end = Math.max(start + 1, Math.floor(((bar + 1) * length) / bars));
      let peak = 0;
      for (const channel of channels) {
        for (let index = start; index < end && index < channel.length; index++) {
          const level = Math.abs(channel[index] ?? 0);
          if (level > peak) peak = level;
        }
      }
      return peak;
    });
    const loudest = Math.max(...peaks);
    return loudest === 0 ? peaks : peaks.map((peak) => peak / loudest);
  }

  /** 16-bit PCM WAV bytes of `channels`, with `leadSeconds` of silence written before them. */
  function encodeWav(channels, sampleRate, leadSeconds = 0) {
    const channelCount = Math.max(1, channels.length);
    const lead = Math.max(0, Math.round(leadSeconds * sampleRate));
    const frames = lead + Math.max(0, ...channels.map((channel) => channel.length));
    const dataBytes = frames * channelCount * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const text = (offset, value) => {
      for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index));
    };
    text(0, 'RIFF');
    view.setUint32(4, 36 + dataBytes, true);
    text(8, 'WAVEfmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channelCount, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * channelCount * 2, true);
    view.setUint16(32, channelCount * 2, true);
    view.setUint16(34, 16, true);
    text(36, 'data');
    view.setUint32(40, dataBytes, true);
    // The buffer starts zeroed, which is the silence; only the clip's own samples are written.
    channels.forEach((channel, channelIndex) => {
      for (let frame = 0; frame < channel.length; frame++) {
        const sample = Math.min(Math.max(channel[frame] ?? 0, -1), 1);
        view.setInt16(44 + ((lead + frame) * channelCount + channelIndex) * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
      }
    });
    return buffer;
  }

  /** `m:ss`, or `m:ss.t` when the tenths matter. */
  function formatTime(seconds) {
    const tenths = Math.round(Math.max(0, seconds) * 10);
    const whole = Math.floor(tenths / 10);
    const text = `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
    return tenths % 10 === 0 ? text : `${text}.${tenths % 10}`;
  }

  return {
    AUDIO_MIN_SECONDS,
    MAX_SECONDS,
    MIN_REGION_SECONDS,
    clipDuration,
    extendRoom,
    clipOffset,
    timelineSeconds,
    modifyBetween,
    extendAfter,
    extendBefore,
    defaultRegion,
    shade,
    waveformPeaks,
    encodeWav,
    formatTime,
  };
})();

globalThis.AddOnRegion = AddOnRegion;
