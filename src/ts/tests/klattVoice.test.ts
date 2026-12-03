/**
 * IDTAP's Klatt voice in the web app: the vocal track handed to the voice is the one the Python client hands it
 * (fixture written by idtap-client `idtap.synthesis.voice.track_spec` from serialization_test.json), and the
 * worklet plays the voice's rows on time.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Piece } from '@model';
import { vocalTrackSpec } from '@/ts/klatt/vocalTrack';
import { instantiateKlatt, type KlattExports } from '@/ts/klatt/wasm';

const here = path.dirname(new URL(import.meta.url).pathname);
const fixture = (f: string) => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', f), 'utf8'));
const wasmBytes = () => {
  const b = fs.readFileSync(path.join(here, '../../audioWorklets/idtap_klatt.wasm'));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};

describe('vocal track (vocalTrackSpec)', () => {
  it('is the track the Python client builds', () => {
    const piece = Piece.fromJSON(fixture('serialization_test.json'));
    const got = vocalTrackSpec(piece, 0);
    const want = fixture('klatt_track_spec.json');
    expect(got.f0.length).toBe(want.f0.length);
    for (let i = 0; i < want.f0.length; i++) {
      expect(got.f0[i]).toBeCloseTo(want.f0[i], 9);
      expect(got.gain[i]).toBeCloseTo(want.gain[i], 9);
    }
    const drop = (o: any) => JSON.parse(JSON.stringify(o, (_, v) => v === null ? undefined : v));
    expect(got.spans.length).toBe(want.spans.length);
    got.spans.forEach((s, i) => {
      const w = drop(want.spans[i]);
      expect(s.start).toBeCloseTo(w.start, 9);
      expect(s.end).toBeCloseTo(w.end, 9);
      expect(drop({ ...s, start: 0, end: 0, syllable: s.syllable && { ...s.syllable, start: 0, duration: 0 } }))
        .toEqual({ ...w, start: 0, end: 0, syllable: w.syllable && { ...w.syllable, start: 0, duration: 0 } });
    });
    expect(got.spans.some(s => s.syllable && s.onset)).toBe(true);
    expect([got.female, got.seed, got.dur_tot]).toEqual([want.female, want.seed, want.dur_tot]);
  });
});

// ---------------------------------------------------------------- the worklet, in a stub AudioWorkletGlobalScope
type Proc = { port: { onmessage: (e: { data: any }) => void }; process: (i: any, o: Float32Array[][]) => boolean };
const g = globalThis as any;
let Processor: new (o: any) => Proc;
let x: KlattExports;
let rows: { rows: Float64Array; frames: number };

beforeAll(async () => {
  g.sampleRate = 48000;
  g.currentTime = 0;
  g.AudioWorkletProcessor = class { port = { onmessage: (_: any) => {} }; };
  g.registerProcessor = (_: string, c: any) => { Processor = c; };
  await import('@/audioWorklets/klattVoice.worklet.js');
  x = await instantiateKlatt(wasmBytes());
  const json = new TextEncoder().encode(JSON.stringify(fixture('klatt_track_spec.json')));
  const p = x.idtap_klatt_alloc_bytes(json.length);
  new Uint8Array(x.memory.buffer, p, json.length).set(json);
  const s = x.idtap_klatt_sing_new(p, json.length);
  expect(s).not.toBe(0);
  const frames = x.idtap_klatt_sing_frames(s);
  const o = x.idtap_klatt_alloc(70 * frames);
  x.idtap_klatt_sing_rows(s, o);
  rows = { rows: new Float64Array(x.memory.buffer, o, 70 * frames).slice(), frames };
});

function run(proc: Proc, seconds: number, at: (t: number) => void = () => {}) {
  const n = Math.round(seconds * g.sampleRate / 128);
  const out = new Float32Array(n * 128);
  for (let b = 0; b < n; b++) {
    g.currentTime = b * 128 / g.sampleRate;
    at(g.currentTime);
    const o = [[new Float32Array(128)]];
    proc.process([], o);
    out.set(o[0][0], b * 128);
  }
  return out;
}
const rms = (a: Float32Array, j0: number, j1: number) => {
  const [i0, i1] = [Math.round(j0), Math.min(Math.round(j1), a.length)];
  let s = 0;
  for (let i = i0; i < i1; i++) s += a[i] * a[i];
  return Math.sqrt(s / Math.max(1, i1 - i0));
};

describe('klattVoice worklet', () => {
  const make = () => new Processor({ processorOptions: { wasm: wasmBytes() } });
  const send = (p: Proc, data: any) => p.port.onmessage({ data });
  const sr = () => g.sampleRate;

  it('is silent until `when`, then sings the track from `from`', () => {
    const p = make();
    send(p, { type: 'rows', key: 'a', ...rows, seed: 0 });
    send(p, { type: 'play', key: 'a', when: 0.5, from: 0, ratio: 1 });
    const y = run(p, 3);
    const i0 = Math.ceil(0.5 * sr());
    expect(rms(y, 0, i0)).toBe(0);
    expect(rms(y, i0, y.length)).toBeGreaterThan(1e-3);
    expect(y.every(Number.isFinite)).toBe(true);
  });

  it('waits for the rows it was told to play, and starts where the playhead is by then', () => {
    const late = make();
    send(late, { type: 'play', key: 'b', when: 0, from: 0, ratio: 1 });
    const y = run(late, 4, t => { if (t >= 1 && t < 1 + 128 / sr()) send(late, { type: 'rows', key: 'b', ...rows, seed: 0 }); });
    const ref = make();
    send(ref, { type: 'rows', key: 'b', ...rows, seed: 0 });
    send(ref, { type: 'play', key: 'b', when: 0, from: 0, ratio: 1 });
    const r = run(ref, 4);
    expect(rms(y, 0, sr())).toBe(0);
    // from 1.1 s on both play the same musical time: same loudness contour (the voices' noise differs)
    for (let t = 1.1; t < 3.9; t += 0.2) {
      const [a, b] = [rms(y, t * sr(), (t + 0.2) * sr()), rms(r, t * sr(), (t + 0.2) * sr())];
      expect(Math.abs(a - b)).toBeLessThan(0.25 * Math.max(a, b) + 1e-4);
    }
  });

  it('fades out on stop', () => {
    const p = make();
    send(p, { type: 'rows', key: 'c', ...rows, seed: 0 });
    send(p, { type: 'play', key: 'c', when: 0, from: 0, ratio: 1 });
    const y = run(p, 3, t => { if (t >= 2 && t < 2 + 128 / sr()) send(p, { type: 'stop', when: 2.0 }); });
    expect(rms(y, Math.round(2.011 * sr()), y.length)).toBe(0);
    expect(rms(y, Math.round(1.5 * sr()), Math.round(2 * sr()))).toBeGreaterThan(0);
  });

  it('plays the rows the voice renders, resampled to the context rate', () => {
    // direct render at 44.1 kHz vs the worklet at 48 kHz: same level over each half-second
    const s = x.idtap_klatt_sing_from_rows((() => {
      const p = x.idtap_klatt_alloc(rows.rows.length);
      new Float64Array(x.memory.buffer, p, rows.rows.length).set(rows.rows);
      return p;
    })(), rows.frames, 0);
    const o = x.idtap_klatt_alloc(44100 * 4);
    x.idtap_klatt_sing_render(s, o, 44100 * 4);
    const d = Float32Array.from(new Float64Array(x.memory.buffer, o, 44100 * 4));
    const p = make();
    send(p, { type: 'rows', key: 'd', ...rows, seed: 0 });
    send(p, { type: 'play', key: 'd', when: 0, from: 0, ratio: 1 });
    const y = run(p, 4);
    for (let t = 0; t < 3.5; t += 0.5) {
      const [a, b] = [rms(y, t * 48000, (t + 0.5) * 48000), rms(d, t * 44100, (t + 0.5) * 44100)];
      expect(Math.abs(a - b)).toBeLessThan(0.1 * Math.max(a, b) + 1e-4);
    }
  });
});
