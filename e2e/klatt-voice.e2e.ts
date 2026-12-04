// The editor's vocal synth (IDTAP's Klatt voice in an AudioWorklet), heard through the real editor:
// each test opens the stubbed piece, drives the player as the UI does, records what the synth mix plays,
// and compares it with the vocal track at the playhead. See e2e/README.md for how the measurement works.
//
// The piece (src/ts/tests/fixtures/serialization_test.json) sings eight notes on track 0:
//   1.85-2.36  2.76-3.51  3.95-4.30  5.08-5.39  6.13-6.96  7.67-8.24  8.83-10.47  11.62-12.29 s
// (most of them glides, so pitch pins the playhead to a few ms), then rests to 60 s.
import { test, expect, openEditor, type Capture, type Spec } from './support/harness';
import { follow, bestLag, envelopeLag, rms, maxJump, pitch, cents, playheadAt, fmt, WIN } from './support/analysis';

// --- thresholds ---------------------------------------------------------------------------------------
// A healthy run puts 90-100% of the steadily voiced 40 ms windows within 60 cents of the track and finds
// the voice within 10 ms of the playhead. These leave room for a slow CI runner without letting through a
// silent voice (0%), a wrong start (about 10%), a missed transposition (0%) or a 60 ms offset.
const ON_PITCH = 0.85;         // fraction of voiced windows on pitch
const MAX_LAG_MS = 40;         // |offset of the voice against the playhead|, by pitch and by note edges
const VOICE_LEVEL = 0.03;      // rms of the mix over a stretch of mostly singing (measured: about 0.09)

const note = (msg: string) => {
  test.info().annotations.push({ type: 'measured', description: msg });
  console.log(`    ${msg}`);
};
const plays = (cap: Capture) => cap.log.filter(m => m.type === 'play');

/** The voice in `cap.mix` sings the track at the playhead, in time. */
function expectFollows(cap: Capture, spec: Spec, { minVoiced, ratio = 1, from, to, label = '' }:
  { minVoiced: number; ratio?: number; from?: number; to?: number; label?: string }) {
  const z = follow(cap.mix, cap, spec, { ratio, from, to });
  const b = bestLag(cap.mix, cap, spec, { ratio, from, to });
  const e = envelopeLag(cap.mix, cap, spec, { from, to });
  note(`${label}${fmt(z)}; leak ${z.leak}; offset by pitch ${b.lagMs} ms (${b.lo}..${b.hi}), by note edges ${e.lagMs} ms (r ${e.r.toFixed(2)})`);
  expect(z.voiced, 'voiced windows compared').toBeGreaterThanOrEqual(minVoiced);
  expect(z.frac, 'fraction of voiced windows on pitch').toBeGreaterThan(ON_PITCH);
  expect(Math.abs(b.lagMs), 'offset of the voice against the playhead, by pitch (ms)').toBeLessThanOrEqual(MAX_LAG_MS);
  expect(Math.abs(e.lagMs), 'offset of the voice against the playhead, by note edges (ms)').toBeLessThanOrEqual(MAX_LAG_MS);
  expect(z.leak, 'windows with sound where the track is silent').toBeLessThanOrEqual(3);
  return z;
}

test('play: the voice sings the track at the playhead', async ({ editor }) => {
  const spec = await editor.spec();
  const cap = await editor.capture(async () => {
    const K = (window as any).__k;
    await K.playFrom(1.5); await K.until(12.7); await K.pause();
  });
  expectFollows(cap, spec, { minVoiced: 100 });
  const level = rms(cap.mix.x);
  note(`mix level ${level.toFixed(4)}`);
  expect(level).toBeGreaterThan(VOICE_LEVEL);
  expect(plays(cap).length).toBe(1);
  expect(plays(cap)[0].from).toBeCloseTo(1.5, 2);
  expect(plays(cap)[0].ratio).toBe(1);
});

test('pause mid-note: silent at once, no click; play again resumes from there', async ({ editor }) => {
  const spec = await editor.spec();
  const cap = await editor.capture(async () => {
    const w = window as any, ap = w.__ap, K = w.__k;
    await K.playFrom(8.6); await K.until(9.7);          // inside the long note
    await ap.togglePlay(); const pausedAt = ap.getCurTime(); await K.wait(0.7);
    await ap.togglePlay(); await K.until(11.2); await K.pause();
    return { pausedAt };
  });
  const stop = cap.log.find(m => m.type === 'stop')!;
  const i = Math.round((stop.t - cap.mix.t0) * cap.sr), sr = cap.sr;
  const singing = rms(cap.mix.x, i - 0.3 * sr, i - 0.02 * sr);
  const tail = rms(cap.mix.x, i + 0.08 * sr, i + 0.5 * sr);
  const j = Math.round((stop.t - cap.voice.t0) * sr), voiceTail = rms(cap.voice.x, j + 0.08 * sr, j + 0.5 * sr);
  const before = maxJump(cap.mix.x, i - 0.3 * sr, i - 0.02 * sr), at = maxJump(cap.mix.x, i - 0.02 * sr, i + 0.08 * sr);
  note(`paused at ${cap.result.pausedAt.toFixed(2)} s; level before ${singing.toFixed(4)}, 80-500 ms after ${tail.toExponential(1)}; largest step at the stop ${at.toFixed(4)} vs ${before.toFixed(4)} while singing`);
  expect(cap.result.pausedAt).toBeGreaterThan(9.69);
  expect(cap.result.pausedAt).toBeLessThan(10.3);
  expect(singing, 'it was singing when paused').toBeGreaterThan(VOICE_LEVEL);
  expect(tail, 'silent after the pause').toBeLessThan(1e-4);
  expect(voiceTail, 'the voice node itself has stopped').toBeLessThan(1e-4);
  expect(at, 'no click at the pause').toBeLessThanOrEqual(before * 1.5);
  // resume: the second play starts where the first stopped
  const p = plays(cap);
  expect(p.length).toBe(2);
  note(`resumed from ${p[1].from!.toFixed(3)} s`);
  expect(Math.abs(p[1].from! - cap.result.pausedAt)).toBeLessThan(0.05);
  expectFollows(cap, spec, { minVoiced: 30 });
});

test('seek while playing, twice: the voice restarts at each target', async ({ editor }) => {
  const spec = await editor.spec();
  const cap = await editor.capture(async () => {
    const w = window as any, ed = w.__ed, K = w.__k;
    await K.playFrom(1.5);
    await K.until(3.9); await ed.updateCurrentTime(9.0);        // forward, into the middle of a note
    await K.until(10.4); await ed.updateCurrentTime(6.0);       // back, into a rest before a note
    await K.until(8.4); await K.pause();
  });
  const p = plays(cap);
  note(`play messages from ${p.map(m => m.from!.toFixed(2)).join(', ')}`);
  expect(p.map(m => +m.from!.toFixed(2))).toEqual([1.5, 9, 6]);
  expectFollows(cap, spec, { minVoiced: 60 });
  // after the seek into a note: how long until the voice is on that note's pitch
  const n = Math.round(WIN * cap.sr);
  let delay: number | null = null;
  for (let t = p[1].t; t < p[1].t + 1.0; t += 0.01) {
    const a = Math.round((t - cap.mix.t0) * cap.sr), m = playheadAt(cap.play, t + WIN / 2), k = Math.round(m * 100);
    if (m < 0 || !(spec.f0[k] > 0)) continue;
    const g = pitch(cap.mix.x, a, n, cap.sr);
    if (g && Math.abs(cents(g, spec.f0[k])) < 60) { delay = t - p[1].t; break; }
  }
  note(`on pitch ${delay === null ? 'never' : Math.round(delay * 1000) + ' ms'} after the seek to 9.0 s`);
  expect(delay, 'on pitch again after the seek').not.toBeNull();
  expect(delay!).toBeLessThan(0.25);
});

test('loop: every pass sings the region', async ({ editor }) => {
  const spec = await editor.spec();
  const L0 = 8.6, L1 = 10.2, START = 8.2, PASSES = 5;       // the region cuts the long note at both ends
  const cap = await editor.capture(async ([L0, L1, START, PASSES]) => {
    const w = window as any, ap = w.__ap, ed = w.__ed, K = w.__k;
    await ed.updateCurrentTime(START); ap.loop = true; ap.loopStart = L0; ap.loopEnd = L1;
    await ap.togglePlay();
    await K.wait(L0 - START + PASSES * (L1 - L0) + 0.3);
    await K.pause();
  }, [L0, L1, START, PASSES]);
  const play = plays(cap)[0], sr = cap.sr, x = cap.mix.x;
  // pass p covers context time [T + p*D, T + (p+1)*D), T = when playback reached L0
  const D = L1 - L0, T = play.when! + (L0 - START), n = Math.round(D * sr), i0 = Math.round((T - cap.mix.t0) * sr);
  const lv: number[] = [], cor: number[] = [], shifts: string[] = [];
  for (let p = 0; p < PASSES; p++) {
    const a = i0 + p * n; lv.push(rms(x, a, a + n));
    if (!p) continue;
    // the same 400 ms of each pass against the first, allowing 30 ms of slip
    let best = -2, bl = 0; const m = Math.round(0.03 * sr), q = Math.round(0.4 * sr), o = Math.round(0.5 * sr);
    for (let l = -m; l <= m; l++) {
      let s = 0, e1 = 0, e2 = 0;
      for (let i = o; i < o + q; i++) { const u = x[i0 + i], v = x[a + i + l]; s += u * v; e1 += u * u; e2 += v * v; }
      const c = s / Math.sqrt(e1 * e2 + 1e-20); if (c > best) { best = c; bl = l; }
    }
    cor.push(best); shifts.push((1000 * bl / sr).toFixed(1));
  }
  const seams = [1, 2, 3, 4].map(p => maxJump(x, i0 + p * n - 200, i0 + p * n + 200));
  const inside = maxJump(x, i0 + 2000, i0 + n - 2000);
  // pitch in each pass against the track at L0 + offset
  let ok = 0, tot = 0; const w = Math.round(WIN * sr);
  for (let p = 0; p < PASSES; p++) for (let o = 0.1; o < D - 0.1; o += WIN) {
    const k = Math.round((L0 + o) * 100);
    if (!(spec.f0[k] > 0) || !(spec.f0[k - 3] > 0) || !(spec.f0[k + 3] > 0)) continue;
    tot++;
    const g = pitch(x, i0 + p * n + Math.round(o * sr) - w / 2, w, sr);
    const f = [-2, -1, 0, 1, 2].map(d => spec.f0[k + d]);                     // the track glides: its range over the window
    if (g && cents(g, Math.min(...f)) > -60 && cents(g, Math.max(...f)) < 60) ok++;
  }
  note(`pass levels ${lv.map(v => v.toFixed(4)).join(' ')}; correlation of passes 2-${PASSES} with pass 1 ${cor.map(c => c.toFixed(3)).join(' ')} at shifts ${shifts.join(' ')} ms; on pitch ${ok}/${tot}; largest step at seams ${seams.map(s => s.toFixed(3)).join(' ')} vs ${inside.toFixed(3)} inside`);
  expect(lv[0], 'first pass level').toBeGreaterThan(VOICE_LEVEL);
  for (const v of lv) { expect(v).toBeGreaterThan(0.5 * lv[0]); expect(v).toBeLessThan(2 * lv[0]); }
  for (const c of cor) expect(c, 'each pass matches the first').toBeGreaterThan(0.9);
  expect(tot).toBeGreaterThan(100);
  expect(ok / tot, 'on pitch across the passes').toBeGreaterThan(ON_PITCH);
  for (const s of seams) expect(s, 'no click at a loop seam').toBeLessThan(4 * inside);
});

test('transpose +300 cents while playing: the voice follows', async ({ editor }) => {
  const spec = await editor.spec(), ratio = 2 ** (300 / 1200);
  // the Pitch Shift switch: creates the node the player's transposition watcher needs
  await editor.page.evaluate(async () => { const ap = (window as any).__ap; ap.shiftOn = true; await ap.toggleShift(); });
  const cap = await editor.capture(async () => {
    const w = window as any, ap = w.__ap, K = w.__k;
    await K.playFrom(5.9); await K.until(8.4);          // two notes sung; in a rest
    const at = ap.ac.currentTime; ap.transposition = 300;
    await K.until(12.5); await K.pause();
    return { at };
  });
  const tT = cap.result.at;
  const rate = cap.log.filter(m => m.type === 'rate');
  note(`rate messages: ${rate.map(m => m.ratio!.toFixed(4)).join(', ')}`);
  expect(rate.length).toBeGreaterThanOrEqual(1);
  expect(rate[rate.length - 1].ratio).toBeCloseTo(ratio, 4);
  expectFollows(cap, spec, { minVoiced: 20, to: tT - 0.05, label: 'before: ' });
  expectFollows(cap, spec, { minVoiced: 30, ratio, from: tT + 0.25, label: 'after, against f0 x 1.189: ' });
  const untransposed = follow(cap.mix, cap, spec, { from: tT + 0.25, strict: true });
  note(`after, against f0 as written: ${fmt(untransposed)}`);
  expect(untransposed.frac, 'after the change it is no longer at the written pitch').toBeLessThan(0.2);
});

test('play with a transposition already set starts transposed', async ({ editor }) => {
  const spec = await editor.spec(), ratio = 2 ** (-400 / 1200);
  await editor.page.evaluate(async () => { const ap = (window as any).__ap; ap.shiftOn = true; await ap.toggleShift(); ap.transposition = -400; });
  const cap = await editor.capture(async () => {
    const K = (window as any).__k;
    await K.playFrom(8.5); await K.until(10.8); await K.pause();
  });
  expect(plays(cap)[0].ratio).toBeCloseTo(ratio, 4);
  expectFollows(cap, spec, { minVoiced: 25, ratio });
  expect(follow(cap.mix, cap, spec, { strict: true }).frac, 'not at the written pitch').toBeLessThan(0.2);
});

test('edit a trajectory, then play: the edited pitch is sung', async ({ editor }) => {
  const before = await editor.spec();
  const cap = await editor.capture(async () => {
    const w = window as any, ap = w.__ap, piece = ap.piece;
    const trajs = piece.allTrajectories(0, 0), starts = piece.trajStartTimes(0, 0);
    const i = trajs.findIndex((t: any) => t.id !== 12 && t.durTot > 1.2);      // the long note
    const t = trajs[i], P = t.pitches[0].constructor;
    // an octave down: unmistakable
    t.pitches = t.pitches.map((p: any) => new P({ swara: p.swara, oct: p.oct - 1, raised: p.raised, fundamental: p.fundamental, ratios: p.ratios }));
    await w.__k.playFrom(starts[i] - 0.5); await w.__k.until(starts[i] + t.durTot + 0.5); await w.__k.pause();
    return { start: starts[i], dur: t.durTot };
  });
  const after = await editor.spec();
  const { start, dur } = cap.result, k = Math.round((start + dur / 2) * 100);
  const rows = cap.log.filter(m => m.type === 'rows-begin'), chunks = cap.log.filter(m => m.type === 'rows-chunk');
  // octave errors are not folded away here: an octave is the edit
  const zAfter = follow(cap.mix, cap, after, { fold: false }), zBefore = follow(cap.mix, cap, before, { fold: false });
  const b = bestLag(cap.mix, cap, after, { fold: false });
  note(`track f0 mid-note ${before.f0[k].toFixed(1)} -> ${after.f0[k].toFixed(1)} Hz; new rows sent ${rows.length}; against the edited track: ${fmt(zAfter)}, offset ${b.lagMs} ms; against the old track: ${fmt(zBefore)}`);
  expect(after.f0[k] / before.f0[k]).toBeCloseTo(0.5, 2);
  expect(rows.length, 'the edited piece is sent to the voice once').toBe(1);
  // the play is posted at once and names the rows that follow, which arrive whole, a chunk at a time
  expect(plays(cap)[0].id).toBe(rows[0].id);
  expect(chunks.every(m => m.id === rows[0].id)).toBe(true);
  expect(chunks.reduce((a, m) => a + m.rowsLen!, 0)).toBe(70 * rows[0].frames!);
  expect(chunks.map(m => m.last)).toEqual([...new Array(chunks.length - 1).fill(false), true]);
  expect(zAfter.voiced).toBeGreaterThanOrEqual(30);
  expect(zAfter.frac).toBeGreaterThan(ON_PITCH);
  expect(zBefore.frac).toBeLessThan(0.2);
  expect(Math.abs(b.lagMs)).toBeLessThanOrEqual(MAX_LAG_MS);
});

test('cold start: play the moment the editor is ready', async ({ page, baseURL }) => {
  // no settling time: open, set the volume, play
  const editor = await openEditor(page, baseURL!, { settle: 0 });
  const cap = await editor.capture(async () => {
    const K = (window as any).__k;
    await K.playFrom(1.5); await K.until(6.7); await K.pause();
  });
  const spec = await editor.spec();
  expectFollows(cap, spec, { minVoiced: 40 });
  // the first note (1.85 s) is there from its start
  const t = plays(cap)[0].when! + (1.85 - 1.5) + 0.1, a = Math.round((t - cap.mix.t0) * cap.sr);
  const g = pitch(cap.mix.x, a, Math.round(WIN * cap.sr), cap.sr);
  note(`100 ms into the first note: ${g.toFixed(1)} Hz (track ${spec.f0[195].toFixed(1)} Hz)`);
  expect(Math.abs(cents(g, spec.f0[195]))).toBeLessThan(60);
});

test('the voice volume slider at 0 is silent', async ({ page, baseURL }) => {
  const editor = await openEditor(page, baseURL!, { volumes: { 0: 0 } });
  const cap = await editor.capture(async () => {
    const K = (window as any).__k;
    await K.playFrom(8.5); await K.until(10.8); await K.pause();
  });
  note(`voice node level ${rms(cap.voice.x).toFixed(4)}, mix level ${rms(cap.mix.x).toExponential(1)}`);
  expect(plays(cap).length).toBe(1);
  expect(rms(cap.voice.x), 'the voice itself is running').toBeGreaterThan(0.1);
  expect(rms(cap.mix.x), 'nothing reaches the mix').toBeLessThan(1e-6);
  // and the slider brings it back
  const cap2 = await editor.capture(async () => {
    const K = (window as any).__k;
    K.setVolume(0, 1); await K.wait(0.2);
    await K.playFrom(8.5); await K.until(10.8); await K.pause();
  });
  note(`with the slider at 1: mix level ${rms(cap2.mix.x).toFixed(4)}`);
  expect(rms(cap2.mix.x)).toBeGreaterThan(VOICE_LEVEL);
});

test('two plays in a row from the same place sound the same', async ({ editor }) => {
  const spec = await editor.spec();
  const once = () => editor.capture(async () => {
    const K = (window as any).__k;
    await K.playFrom(8.5); await K.until(10.8); await K.pause();
  });
  // the level of the same two seconds of the piece (8.6-10.6 s), located by the play message
  const level = (cap: Capture) => {
    const a = Math.round((plays(cap)[0].when! + 0.1 - cap.mix.t0) * cap.sr);
    return rms(cap.mix.x, a, a + 2 * cap.sr);
  };
  const c1 = await once(), c2 = await once();
  const l1 = level(c1), l2 = level(c2), dB = 20 * Math.log10(l2 / l1);
  note(`levels ${l1.toFixed(4)} and ${l2.toFixed(4)} (${dB.toFixed(2)} dB)`);
  expect(l1).toBeGreaterThan(VOICE_LEVEL);
  expect(Math.abs(dB), 'level difference between the two plays (dB)').toBeLessThan(1);
  expectFollows(c1, spec, { minVoiced: 25, label: 'first: ' });
  expectFollows(c2, spec, { minVoiced: 25, label: 'second: ' });
});

test('voice, sarangi and sitar together: all three sound, and the voice still follows', async ({ page, baseURL }) => {
  const editor = await openEditor(page, baseURL!, {
    volumes: { 0: 1, 1: 1, 2: 1 },
    taps: { vocal: 'synths.synths[0].sonifyNode', sarangi: 'synths.synths[1].sonifyNode', sitar: 'synths.synths[2].sonifyNode' },
  });
  const spec = await editor.spec();
  const cap = await editor.capture(async () => {
    const K = (window as any).__k;
    await K.playFrom(1.5); await K.until(9.5); await K.pause();
  });
  const lv = Object.fromEntries(['vocal', 'sarangi', 'sitar', 'mix'].map(n => [n, rms(cap[n].x)]));
  note(`levels: ${Object.entries(lv).map(([n, v]) => `${n} ${v.toFixed(4)}`).join(', ')}`);
  expect(lv.vocal).toBeGreaterThan(VOICE_LEVEL);
  expect(lv.sarangi, 'the sarangi sounds').toBeGreaterThan(1e-3);
  expect(lv.sitar, 'the sitar sounds').toBeGreaterThan(1e-3);
  expect(lv.mix, 'the mix carries more than the voice alone').toBeGreaterThan(lv.vocal * 1.02);
  // the voice, on its own output, still sings its track in time
  const z = follow(cap.vocal, cap, spec), b = bestLag(cap.vocal, cap, spec);
  note(`voice alone: ${fmt(z)}; offset ${b.lagMs} ms`);
  expect(z.voiced).toBeGreaterThanOrEqual(60);
  expect(z.frac).toBeGreaterThan(ON_PITCH);
  expect(Math.abs(b.lagMs)).toBeLessThanOrEqual(MAX_LAG_MS);
});

test('a piece with no recording: the voice sings the track at the playhead', async ({ page, baseURL }) => {
  const editor = await openEditor(page, baseURL!, { withAudio: false });
  const spec = await editor.spec();
  const cap = await editor.capture(async () => {
    const K = (window as any).__k;
    await K.playFrom(5.9); await K.until(10.7); await K.pause();
  });
  expectFollows(cap, spec, { minVoiced: 50 });
  expect(editor.net.calls.some(c => c[0].startsWith('audio/')), 'no recording was asked for').toBe(false);
});

test('the voice cannot be loaded: the other synths still mount and play, the vocal track is silent', async ({ page, baseURL }) => {
  await page.route(/idtap_klatt[^/]*\.wasm/, route => route.abort());
  const editor = await openEditor(page, baseURL!, {
    voice: false,
    volumes: { 0: 1, 1: 1, 2: 1 },
    taps: { vocal: 'synths.synths[0].sonifyNode', sarangi: 'synths.synths[1].sonifyNode', sitar: 'synths.synths[2].sonifyNode' },
    allowErrors: [/Klatt voice not loaded/, /Failed to load resource/],
  });
  expect(editor.errors.some(e => /Klatt voice not loaded/.test(e)), 'the failure is logged').toBe(true);
  const cap = await editor.capture(async () => {
    const K = (window as any).__k;
    await K.playFrom(1.5); await K.until(6.5); await K.pause();
  });
  const lv = Object.fromEntries(['vocal', 'sarangi', 'sitar'].map(n => [n, rms(cap[n].x)]));
  note(`levels: ${Object.entries(lv).map(([n, v]) => `${n} ${v.toExponential(1)}`).join(', ')}`);
  expect(cap.log.length, 'no voice node, no messages').toBe(0);
  expect(lv.vocal).toBe(0);
  expect(lv.sarangi, 'the sarangi sounds').toBeGreaterThan(1e-3);
  expect(lv.sitar, 'the sitar sounds').toBeGreaterThan(1e-3);
});
