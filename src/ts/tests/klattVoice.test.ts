/**
 * IDTAP's Klatt voice in the web app: the vocal track handed to the voice is the one the Python client hands it
 * (fixture written by idtap-client `idtap.synthesis.voice.track_spec` from serialization_test.json), and the
 * worklet plays the voice's rows, handed to it a chunk at a time, on time.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Piece } from '@model';
import { vocalTrackSpec } from '@/ts/klatt/vocalTrack';
import { instantiateKlatt, trackRows, ROWS, type KlattExports, type TrackRows } from '@/ts/klatt/wasm';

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

  it('leaves out what is not finite: such a trajectory is not a span, such a frame is silent', () => {
    const piece = Piece.fromJSON(fixture('serialization_test.json'));
    const clean = vocalTrackSpec(piece, 0);
    const trajs = piece.allTrajectories(0, 0), starts = piece.trajStartTimes(0, 0);
    const sung = trajs.map((t, i) => i).filter(i => trajs[i].id !== 12 && trajs[i].durTot > 0);
    const [a, b] = [sung[1], sung[3]];
    trajs[a].compute = () => NaN;
    trajs[b].automation = { valueAtX: () => Infinity } as any;
    const got = vocalTrackSpec(piece, 0);
    expect(got.f0.every(Number.isFinite) && got.gain.every(Number.isFinite)).toBe(true);
    expect(JSON.stringify([got.f0, got.gain])).not.toContain('null');
    const mid = (i: number) => Math.round((starts[i] + trajs[i].durTot / 2) * 100);
    expect(clean.f0[mid(a)]).toBeGreaterThan(0);
    expect(got.f0[mid(a)]).toBe(0);
    expect(got.gain[mid(b)]).toBe(0);
    expect(got.f0[mid(b)]).toBe(clean.f0[mid(b)]);
    expect(got.spans.length).toBe(clean.spans.length);

    // a trajectory of unbounded length: it and those after it have no finite place, and the track keeps
    // the piece's length
    const piece2 = Piece.fromJSON(fixture('serialization_test.json'));
    const t2 = piece2.allTrajectories(0, 0);
    Object.defineProperty(t2[sung[2]], 'durTot', { value: Infinity });
    const cut = vocalTrackSpec(piece2, 0);
    expect(cut.f0.length).toBe(clean.f0.length);
    expect(cut.spans.length).toBeLessThan(clean.spans.length);
    expect(cut.spans.every(s => Number.isFinite(s.start) && Number.isFinite(s.end))).toBe(true);
    expect(cut.f0.every(Number.isFinite)).toBe(true);
  });
});

// ---------------------------------------------------------------- the worklet, in a stub AudioWorkletGlobalScope
type Proc = {
  port: { onmessage: (e: { data: any }) => void; postMessage: (m: any) => void };
  process: (i: any, o: Float32Array[][]) => boolean;
  playing: boolean;
  x: KlattExports;
};
const g = globalThis as any;
let Processor: new (o: any) => Proc;
let x: KlattExports;
let json: string;
let rows: TrackRows;          // the fixture track's rows, in chunks
let whole: Float64Array;      // the same, (70, frames) row-major, from idtap_klatt_sing_rows

const withBytes = <T>(s: string, f: (p: number, n: number) => T) => {
  const b = new TextEncoder().encode(s);
  const p = x.idtap_klatt_alloc_bytes(b.length);
  new Uint8Array(x.memory.buffer, p, b.length).set(b);
  const r = f(p, b.length);
  x.idtap_klatt_dealloc_bytes(p, b.length);
  return r;
};

beforeAll(async () => {
  g.sampleRate = 48000;
  g.currentTime = 0;
  g.AudioWorkletProcessor = class { port = { onmessage: (_: any) => {}, postMessage: (_: any) => {} }; };
  g.registerProcessor = (_: string, c: any) => { Processor = c; };
  await import('@/audioWorklets/klattVoice.worklet.js');
  x = await instantiateKlatt(wasmBytes());
  json = JSON.stringify(fixture('klatt_track_spec.json'));
  rows = trackRows(x, json, 512);
  const s = withBytes(json, (p, n) => x.idtap_klatt_sing_new(p, n));
  expect(s).not.toBe(0);
  const o = x.idtap_klatt_alloc(ROWS * rows.frames);
  x.idtap_klatt_sing_rows(s, o);
  whole = new Float64Array(x.memory.buffer, o, ROWS * rows.frames).slice();
  x.idtap_klatt_dealloc(o, ROWS * rows.frames);
  x.idtap_klatt_sing_free(s);
});

function run(proc: Proc, seconds: number, at: (t: number) => void = () => {}, t0 = 0) {
  const n = Math.round(seconds * g.sampleRate / 128);
  const out = new Float32Array(n * 128);
  for (let b = 0; b < n; b++) {
    g.currentTime = t0 + b * 128 / g.sampleRate;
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

const make = () => new Processor({ processorOptions: { wasm: wasmBytes() } });
const send = (p: Proc, data: any) => p.port.onmessage({ data });
/** The rows, as the feed sends them: begin, then the chunks (copies: the worklet gives each buffer away). */
const load = (p: Proc, id: number, r: TrackRows = rows, seed = 0) => {
  send(p, { type: 'rows-begin', id, frames: r.frames, seed });
  r.chunks.forEach((c, i) => send(p, { type: 'rows-chunk', id, rows: c.slice(), last: i === r.chunks.length - 1 }));
};
/** A whole-track singer's samples from `from` seconds at `ratio`, as float32. */
const reference = (from: number, ratio: number, n: number, seed = 0) => {
  const p = x.idtap_klatt_alloc(whole.length);
  new Float64Array(x.memory.buffer, p, whole.length).set(whole);
  const s = x.idtap_klatt_sing_from_rows(p, rows.frames, seed);
  x.idtap_klatt_dealloc(p, whole.length);
  x.idtap_klatt_sing_set_rate(s, 1, ratio);
  x.idtap_klatt_sing_seek(s, from);
  const o = x.idtap_klatt_alloc(n);
  x.idtap_klatt_sing_render(s, o, n);
  const y = Float32Array.from(new Float64Array(x.memory.buffer, o, n));
  x.idtap_klatt_dealloc(o, n);
  x.idtap_klatt_sing_free(s);
  return y;
};
/** At the voice's own rate the worklet does not resample: its output is the singer's, sample for sample. */
const at441 = <T>(f: () => T): T => {
  g.sampleRate = 44100;
  try { return f(); } finally { g.sampleRate = 48000; }
};

describe('rows in chunks (trackRows)', () => {
  it('are the rows idtap_klatt_sing_rows gives for the track, frame-major', () => {
    expect(rows.frames).toBe(fixture('klatt_track_spec.json').f0.length);
    expect(rows.chunks.length).toBe(Math.ceil(rows.frames / 512));
    expect(rows.chunks.reduce((a, c) => a + c.length, 0)).toBe(ROWS * rows.frames);
    let k = 0, differ = 0;
    for (const c of rows.chunks) {
      expect(c.length % ROWS).toBe(0);
      for (let i = 0; i < c.length; i += ROWS, k++) {
        for (let r = 0; r < ROWS; r++) if (c[i + r] !== whole[r * rows.frames + k]) differ++;
      }
    }
    expect(k).toBe(rows.frames);
    expect(differ).toBe(0);
    expect(whole.some(v => v !== 0)).toBe(true);
  });

  it('do not depend on the chunk size, and a bad track is an error', () => {
    const flat = (r: TrackRows) => r.chunks.flatMap(c => Array.from(c));
    expect(flat(trackRows(x, json))).toEqual(flat(rows));
    expect(flat(trackRows(x, json, 7))).toEqual(flat(rows));
    expect(() => trackRows(x, '{"f0": [1, 2')).toThrow();
  });
});

describe('klattVoice worklet', () => {
  const sr = () => g.sampleRate;

  it('is silent until `when`, then sings the track from `from`', () => {
    const p = make();
    load(p, 1);
    send(p, { type: 'play', id: 1, when: 0.5, from: 0, ratio: 1 });
    const y = run(p, 3);
    const i0 = Math.ceil(0.5 * sr());
    expect(rms(y, 0, i0)).toBe(0);
    expect(rms(y, i0, y.length)).toBeGreaterThan(1e-3);
    expect(y.every(Number.isFinite)).toBe(true);
  });

  it('fed chunks, plays sample for sample what a singer made from the whole track plays', () => at441(() => {
    for (const [from, ratio] of [[0, 1], [1.7, 2 ** (-400 / 1200)]]) {
      const p = make();
      load(p, 1);
      send(p, { type: 'play', id: 1, when: 0, from, ratio });
      const y = run(p, 4);
      const ref = reference(from, ratio, y.length);
      let differ = 0;
      for (let i = 0; i < y.length; i++) if (y[i] !== ref[i]) differ++;
      expect(differ).toBe(0);
      expect(rms(y, 0, y.length)).toBeGreaterThan(1e-3);
    }
  }));

  it('acknowledges each rows message, and is silent until the last chunk is in', () => {
    const p = make();
    const acks: any[] = [];
    p.port.postMessage = m => acks.push(m);
    send(p, { type: 'play', id: 7, when: 0, from: 0, ratio: 1 });
    send(p, { type: 'rows-begin', id: 7, frames: rows.frames, seed: 0 });
    rows.chunks.slice(0, -1).forEach(c => send(p, { type: 'rows-chunk', id: 7, rows: c.slice(), last: false }));
    // a chunk of other rows is not taken
    send(p, { type: 'rows-chunk', id: 6, rows: rows.chunks[0].slice(), last: true });
    expect(rms(run(p, 1), 0, Infinity)).toBe(0);
    expect(p.playing).toBe(false);
    send(p, { type: 'rows-chunk', id: 7, rows: rows.chunks[rows.chunks.length - 1].slice(), last: true });
    expect(acks.map(a => a.type)).toEqual(new Array(rows.chunks.length + 2).fill('rows-ack'));
    expect(acks[0]).toEqual({ type: 'rows-ack', id: 7, left: rows.frames });
    expect(acks[1].left).toBe(rows.frames - 512);
    expect(acks[1].rows.length).toBe(ROWS * 512);
    expect(acks[acks.length - 2]).toMatchObject({ id: 6, left: -1 });
    expect(acks[acks.length - 1]).toMatchObject({ id: 7, left: 0 });
    expect(rms(run(p, 3, undefined, 1), 0, Infinity)).toBeGreaterThan(1e-3);
  });

  it('waits for the rows it was told to play, and starts where the playhead is by then', () => at441(() => {
    const late = make();
    send(late, { type: 'play', id: 2, when: 0, from: 0.5, ratio: 1 });
    const q = 128 / sr();
    // the rows arrive a chunk per quantum from 1 s on
    let next = -1;
    const y = run(late, 4, t => {
      if (t < 1) return;
      if (next < 0) send(late, { type: 'rows-begin', id: 2, frames: rows.frames, seed: 0 });
      else if (next < rows.chunks.length) send(late, { type: 'rows-chunk', id: 2, rows: rows.chunks[next].slice(), last: next === rows.chunks.length - 1 });
      next++;
    });
    // it starts in the quantum the last chunk came in, singing what a voice started on time is at by then
    const started = Math.ceil(1 / q) * q + rows.chunks.length * q;
    const i0 = Math.round(started * sr());
    const ref = reference(0.5 + started, 1, y.length - i0);
    let differ = 0;
    for (let i = i0; i < y.length; i++) if (y[i] !== ref[i - i0]) differ++;
    expect(differ).toBe(0);
    expect(rms(y, 0, i0)).toBe(0);
    expect(rms(y, i0, y.length)).toBeGreaterThan(1e-3);
  }));

  it('does not start when it was stopped before the rows came', () => {
    const p = make();
    send(p, { type: 'play', id: 3, when: 0, from: 0, ratio: 1 });
    const y = run(p, 3, t => {
      if (t >= 0.5 && t < 0.5 + 128 / sr()) send(p, { type: 'stop', when: 0.51 });
      if (t >= 1 && t < 1 + 128 / sr()) load(p, 3);
    });
    expect(rms(y, 0, y.length)).toBe(0);
    expect(p.playing).toBe(false);
    // and the next play starts it
    send(p, { type: 'play', id: 3, when: 3, from: 0, ratio: 1 });
    expect(rms(run(p, 3, undefined, 3), 0, Infinity)).toBeGreaterThan(1e-3);
  });

  it('does not play rows other than the ones the play names', () => {
    const p = make();
    load(p, 4);
    send(p, { type: 'play', id: 5, when: 0, from: 0, ratio: 1 });
    expect(rms(run(p, 2), 0, Infinity)).toBe(0);
    // new rows silence the voice until a play names them
    send(p, { type: 'play', id: 4, when: 2, from: 0, ratio: 1 });
    expect(rms(run(p, 2, undefined, 2), 0, Infinity)).toBeGreaterThan(1e-3);
    load(p, 5);
    expect(rms(run(p, 2, undefined, 4), 0, Infinity)).toBe(0);
  });

  it('keeps a transposition that arrives while a play is waiting', () => at441(() => {
    const ratio = 2 ** (300 / 1200);
    for (const rowsFirst of [true, false]) {
      const p = make();
      if (rowsFirst) load(p, 1);
      send(p, { type: 'play', id: 1, when: 0.5, from: 1.7, ratio: 1 });
      send(p, { type: 'rate', ratio });
      if (!rowsFirst) load(p, 1);
      const y = run(p, 3);
      const i0 = Math.ceil(0.5 * sr());
      const ref = reference(1.7, ratio, y.length - i0);
      let differ = 0;
      for (let i = i0; i < y.length; i++) if (y[i] !== ref[i - i0]) differ++;
      expect(differ).toBe(0);
      const plain = reference(1.7, 1, y.length - i0);
      expect(plain.some((v, i) => v !== ref[i])).toBe(true);
    }
  }));

  it('fades out on stop', () => {
    const p = make();
    load(p, 1);
    send(p, { type: 'play', id: 1, when: 0, from: 0, ratio: 1 });
    const y = run(p, 3, t => { if (t >= 2 && t < 2 + 128 / sr()) send(p, { type: 'stop', when: 2.0 }); });
    expect(rms(y, Math.round(2.011 * sr()), y.length)).toBe(0);
    expect(rms(y, Math.round(1.5 * sr()), Math.round(2 * sr()))).toBeGreaterThan(0);
    expect(p.playing).toBe(false);
  });

  it('stops itself past the end of the track, and plays again when told to', () => {
    const end = rows.frames / 100;
    const p = make();
    load(p, 1);
    send(p, { type: 'play', id: 1, when: 0, from: end - 1, ratio: 1 });
    run(p, 0.9);
    expect(p.playing).toBe(true);
    run(p, 0.3, undefined, 0.9);
    expect(p.playing).toBe(false);
    // a play from beyond the end stops at once
    send(p, { type: 'play', id: 1, when: 2, from: end + 5, ratio: 1 });
    expect(rms(run(p, 0.1, undefined, 2), 0, Infinity)).toBe(0);
    expect(p.playing).toBe(false);
    send(p, { type: 'play', id: 1, when: 3, from: 1.7, ratio: 1 });
    expect(rms(run(p, 2, undefined, 3), 0, Infinity)).toBeGreaterThan(1e-3);
    expect(p.playing).toBe(true);
  });

  it('takes longer rows in a new wasm instance, so its heap stays the size of one track', () => {
    const p = make();
    load(p, 1);
    const first = p.x;
    load(p, 2);
    expect(p.x).toBe(first);
    const spec = fixture('klatt_track_spec.json');
    const longer = trackRows(x, JSON.stringify({ ...spec, f0: [...spec.f0, 0, 0, 0], gain: [...spec.gain, 0, 0, 0] }), 512);
    load(p, 3, longer);
    expect(p.x).not.toBe(first);
    send(p, { type: 'play', id: 3, when: 0, from: 0, ratio: 1 });
    expect(rms(run(p, 3), 0, Infinity)).toBeGreaterThan(1e-3);
  });

  it('plays the rows the voice renders, resampled to the context rate', () => {
    // direct render at 44.1 kHz vs the worklet at 48 kHz: same level over each half-second
    const d = reference(0, 1, 44100 * 4);
    const p = make();
    load(p, 1);
    send(p, { type: 'play', id: 1, when: 0, from: 0, ratio: 1 });
    const y = run(p, 4);
    for (let t = 0; t < 3.5; t += 0.5) {
      const [a, b] = [rms(y, t * 48000, (t + 0.5) * 48000), rms(d, t * 44100, (t + 0.5) * 44100)];
      expect(Math.abs(a - b)).toBeLessThan(0.1 * Math.max(a, b) + 1e-4);
    }
  });
});
