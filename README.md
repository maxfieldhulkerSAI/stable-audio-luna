# Stable Audio Generator for LUNA

A LUNA Add On that generates audio with [Stable Audio 3.0](https://docs.stability.ai/api-reference/stable-audio/text-to-audio) from inside a session and puts the result on a track. Built with Universal Audio's [`luna-builder-sdk`](https://github.com/uaudio-labs/luna-builder-sdk).

![The Add On in inpaint mode, with a section of the input clip selected on its waveform](docs/screenshot.png)

## What it does

- **Text to audio.** Write a prompt, pick a length from 1 to 380 seconds, generate.
- **Audio to audio.** Drop in a WAV or MP3, or take the selected range of a track straight from the LUNA timeline, and transform it toward a prompt. A strength slider sets how far it moves from the clip.
- **Inpaint.** Drag across the clip's waveform to regenerate one section, or switch to Extend and drag out from either end to add audio before or after it.
- **Into the session.** Listen to the result, then add it at the playhead or the start of the session, on a new stereo track or an existing audio track. The new track and clip are one undo step.
- **Chain results.** "Use as input" carries a result into audio to audio or inpaint.

Every generation costs 8 Stability credits.

## Install

1. Download `Stable.Audio.Generator.lunaaddon` from the [latest release](../../releases/latest) and open it with LUNA 3.1.2 or later.
2. Open a session, then choose **Add Ons > Windows > Stable Audio Generator**.
3. Allow `api.stability.ai` when LUNA asks. It is the only server the Add On talks to.
4. Paste a [Stability API key](https://platform.stability.ai/dashboard/api-keys) and save it. LUNA keeps it in the operating system's credential store (the keychain on macOS, Credential Manager on Windows), never in the Add On's files.

## Status

An early build. The request code, the region maths and placing a clip are covered by tests against the SDK's mock engine, and the page has been run in a browser against LUNA. Generation against the live API from inside LUNA's own window has not been through wide testing yet, so expect rough edges and please open an issue when you find one.

Known limits:

- Taking the input from the LUNA timeline bounces the selected range of one track to a WAV file. LUNA asks once where to write it and reuses that file. It works only in the Add On’s window inside LUNA, not in a browser.
- Output is always WAV, at 8 sampling steps with a random seed.
- Input clips must be 6 to 380 seconds long and fit the API's 100 MB request limit.

## Develop

```sh
npm install
npm test        # Vitest against Luna.MockEngine; no LUNA and no network needed
```

Serving, installing and packaging use the SDK's `ua-builder` command. Get it by adding the SDK's plugin to Claude Code (`/plugin marketplace add uaudio-labs/luna-builder-sdk`) or from the SDK repo, then from this folder:

```sh
ua-builder serve      # http://localhost:8790/ against a running LUNA, or add ?engine=mock
ua-builder install    # link or copy this folder into LUNA's Add Ons folder
ua-builder pack       # Stable Audio Generator.lunaaddon
```

| File | Purpose |
|---|---|
| `manifest.json` | What LUNA reads: id, window size, categories, the one allowed server. |
| `index.html` | The page and its styles. |
| `region.js` | The input clip's maths with no DOM: inpaint regions, waveform peaks, WAV encoding. |
| `logic.js` | The Stable Audio requests for the three modes, and placing a result in the session. |
| `main.js` | DOM wiring: connect to LUNA, follow the session, draw the waveform and region. |
| `vendor/luna.global.js` | The SDK as a script-tag bundle. |
| `fonts/` | Inter and Archivo, each under the SIL Open Font License (texts alongside). |
| `tests/` | The test suite. |

## License

[MIT](LICENSE) for this project’s own code. Two things in the repo keep their own licences: `vendor/luna.global.js` is Universal Audio’s SDK bundle (Apache-2.0), and the fonts in `fonts/` are under the SIL Open Font License.

## Notes

This is an independent project. It is not an official Universal Audio or Stability AI product. Stable Audio is a product of Stability AI, and LUNA is a product of Universal Audio.
