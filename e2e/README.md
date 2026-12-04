# Editor end-to-end tests: the vocal synth

These tests open the real editor in a headless browser, press play, and listen: they record what the
synth mix plays and check that the voice sings the vocal track at the playhead, in time and at pitch.
They need no backend and no network.

## Run

```bash
pnpm install
pnpm exec playwright install chromium   # once: Playwright's own headless chromium
pnpm test:e2e                           # vite build, then the suite (about 1.5 minutes)
```

- `pnpm exec playwright test` runs the suite against the existing `dist/` without rebuilding.
- `pnpm exec playwright test -g loop` runs one test.
- `E2E_CHANNEL=chrome pnpm test:e2e` uses the installed Google Chrome instead of Playwright's chromium.
- `E2E_PORT=5199 pnpm test:e2e` serves the build on another port (default 4173).

The browser is always headless and always launched with `--mute-audio`: the tests never open a window
and never make a sound. Each test prints what it measured.

`pnpm test` (vitest) does not run these; CI runs them as the `test-e2e` job in
`.github/workflows/ci.yml`.

## What is stubbed

`playwright.config.ts` serves the built app with `vite preview` on 127.0.0.1. Every request the page or
its workers make goes through `support/stubs.ts`:

| Request | Answer |
| --- | --- |
| `GET session/me` | a logged-in user who has agreed to the waiver (the app then sets its `userID` cookie) |
| `POST getOneTranscription` | the piece: `src/ts/tests/fixtures/serialization_test.json` (Vocal M, Sarangi, Sitar; 60 s; eight sung notes in the first 12.3 s), owned by that user and attached to the recording below |
| `GET getAudioRecording` | the recording's metadata (60 s) |
| `GET audio/opus/<id>.opus` | `fixtures/recording-60s.ogg`: 60 s of very quiet pink noise, Opus, 40 KB |
| `GET spec_data/<id>/spec_data.gz`, `spec_shape.json` | a 64 x 600 spectrogram of zeros, generated in the stub |
| `GET melographs/<id>/melograph.json` | an empty melograph |
| `GET getRaagRule` | Yaman's rule set |
| `GET getEditableCollections`, `getSavedSettings`, `getIpaVowels`, `getConsonants` | `[]` |
| `GET getDefaultSettings` | `null` |
| `POST updateTranscriptionViewed` | acknowledged |
| `https://unpkg.com/vexflow-fonts@1.2.0/bravura.css` (from `index.html`) | an empty stylesheet |
| any other host | blocked and recorded: the test fails |
| any other same-origin path that is not a built file | 404 and recorded: the test fails |

As a second guard the browser is launched with a resolver rule under which only this machine resolves,
so a request the stubs somehow missed still cannot reach a real server.

One test opens the same piece with no recording attached (the editor's `noAudio` path).

When the editor starts asking for something new, the failing test names the request; add a handler to
the `api` table in `support/stubs.ts`.

## How the measurement works

`support/harness.ts` runs in the page:

- It wraps `AudioWorkletNode` before the app loads, so the `idtap-klatt-voice` node and every message
  posted to it (`rows-begin`, `rows-chunk`, `play`, `stop`, `rate`) are logged with the audio-context time.
- It finds the `EditorAudioPlayer` and `EditorComponent` instances in the Vue tree and drives them with
  the methods the UI calls: `updateCurrentTime` (seek), `togglePlay`, `loop`/`loopStart`/`loopEnd`,
  `transposition`, `handleUpdateGainNode` (the Volume sliders, which all start at 0).
- It taps the synth mix node (and the voice node, and any other node a test names) with a small
  AudioWorklet that posts each render quantum with its context time. The tap goes to the destination
  through a gain of 0, so it changes nothing.
- It samples the playhead every 20 ms as a pair (context time, `getCurTime()`).
- It computes the expected f0 and gain every 10 ms from the piece in the page (`allTrajectories`,
  `trajStartTimes`, `traj.compute`), the way `src/ts/klatt/vocalTrack.ts` does. After an edit it is
  computed again from the edited piece.
- Waits are on the audio clock (until the playhead reaches a time), so a slow machine stretches a test
  rather than moving where things happen in the piece.

`support/analysis.ts` then compares, in Node:

- **On pitch.** The recording is cut into 40 ms windows. For each one the playhead says where in the piece
  it was. Where the track is voiced through the whole window, the pitch heard (normalised
  autocorrelation) must be within 60 cents of what the track does during that window. The tests require
  more than 85% of such windows; a healthy run gives 95-100%.
- **In time, by pitch.** The same comparison against f0 at the window's centre, repeated with the playhead
  shifted from -150 to +150 ms; the shift that fits best is the voice's offset. The notes glide, so
  this is sharp. The tests require it within 40 ms; a healthy run gives -10 to 0 ms.
- **In time, by note edges.** The level heard (10 ms hops) is correlated with the track's gain at the
  playhead over the same range of shifts. Same limit; a healthy run gives 0 to 10 ms.
- **Silence.** Where the track rests, at most 3 windows may hold sound.
- Levels, clicks (largest sample-to-sample step at a pause or a loop seam against the same measure while
  singing), and the messages the voice node received.

Everything is measured in audio-context time from the rendered samples, not from wall-clock time, so
CPU load delays a test but does not change what it measures.

## The tests

| Test | Fails when |
| --- | --- |
| play | the voice is silent, at the wrong pitch, or off the playhead |
| pause mid-note, resume | sound continues after pause, the voice node keeps running, there is a click, or play resumes from the wrong place |
| seek while playing, twice | the voice does not restart at the seek target |
| loop | a pass is silent, differs from the first, is off pitch, or clicks at the seam |
| transpose +300 cents while playing | the voice ignores a transposition change |
| play with a transposition already set | the voice starts untransposed |
| edit a trajectory, then play | the voice sings the piece as it was before the edit |
| cold start | the first play after load is late or silent |
| volume slider at 0 | the voice reaches the mix with its Volume at 0, or does not come back at 1 |
| two plays from the same place | their levels differ by 1 dB or more |
| voice, sarangi and sitar together | one of the three is silent, or the voice loses its place |
| a piece with no recording | the voice does not follow the playhead on the `noAudio` path |

Every test also fails on a request to another host, a same-origin request without a stub, a console
error, an uncaught page error, or a dialog. `ALLOWED_ERRORS` in `support/harness.ts` is the allow-list
for console errors; it is empty.
