/**
 * The main thread's side of the Klatt voice (src/ts/klatt/voice.ts): the wasm fetch and the rows worker
 * recover from failures, the worker goes when idle, and a VoiceFeed hands a worklet node its track's rows
 * one acknowledged message at a time. The worker is replaced by one that answers on this thread with the
 * same function the real one calls; the node is the real worklet in a stub AudioWorkletGlobalScope.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { instantiateKlatt, trackRows, ROWS, type KlattExports } from '@/ts/klatt/wasm';

const W = vi.hoisted(() => ({
  x: undefined as any,                    // a wasm instance for the stand-in worker
  rows: undefined as any,                 // trackRows
  made: [] as any[],                      // every worker constructed
  hold: false,                            // keep answers until `release`
  failLoad: false,                        // the worker script does not load
}));

vi.mock('@/audioWorklets/idtap_klatt.wasm?url', () => ({ default: '/idtap_klatt.wasm' }));
vi.mock('@/ts/klatt/rowsWorker.ts?worker', () => ({
  default: class {
    onmessage: ((e: any) => void) | null = null;
    onerror: ((e: any) => void) | null = null;
    onmessageerror: ((e: any) => void) | null = null;
    terminated = false;
    requests: any[] = [];
    held: (() => void)[] = [];
    constructor() {
      W.made.push(this);
      if (W.failLoad) setTimeout(() => this.onerror?.({ message: 'script did not load', preventDefault() {} }), 0);
    }
    postMessage(m: any) {
      this.requests.push(m);
      if (W.failLoad) return;
      const answer = () => {
        if (this.terminated) return;
        try {
          const r = W.rows(W.x, m.json, 512);
          this.onmessage?.({ data: { id: m.id, frames: r.frames, chunks: r.chunks } });
        } catch (e) {
          this.onmessage?.({ data: { id: m.id, error: String(e) } });
        }
      };
      if (W.hold) this.held.push(answer);
      else setTimeout(answer, 0);
    }
    terminate() { this.terminated = true; }
  },
}));

import { klattWasm, computeRows, releaseRowsWorker, VoiceFeed, WORKER_IDLE_MS } from '@/ts/klatt/voice';

const here = path.dirname(new URL(import.meta.url).pathname);
const wasmBytes = () => {
  const b = fs.readFileSync(path.join(here, '../../audioWorklets/idtap_klatt.wasm'));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};
const spec = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'klatt_track_spec.json'), 'utf8'));
const jsonA = JSON.stringify(spec);
const jsonB = JSON.stringify({ ...spec, female: !spec.female });
const tick = (ms = 5) => new Promise(r => setTimeout(r, ms));

type Proc = { port: any; process: (i: any, o: Float32Array[][]) => boolean; playing: boolean; id: number | null };
const g = globalThis as any;
let Processor: new (o: any) => Proc;
let x: KlattExports;
let fetches = 0;
let fetchFails: 'no' | 'rejects' | '404' = 'no';

beforeAll(async () => {
  g.sampleRate = 44100;     // the voice's own rate: the worklet's output is then the singer's, sample for sample
  g.currentTime = 0;
  g.AudioWorkletProcessor = class { port = { onmessage: (_: any) => {}, postMessage: (_: any) => {} }; };
  g.registerProcessor = (_: string, c: any) => { Processor = c; };
  await import('@/audioWorklets/klattVoice.worklet.js');
  x = await instantiateKlatt(wasmBytes());
  W.x = await instantiateKlatt(wasmBytes());
  W.rows = trackRows;
  vi.stubGlobal('fetch', async () => {
    fetches++;
    if (fetchFails === 'rejects') throw new TypeError('network');
    if (fetchFails === '404') return { ok: false, status: 404 };
    return { ok: true, status: 200, arrayBuffer: async () => wasmBytes() };
  });
});

afterEach(() => {
  W.hold = false;
  W.failLoad = false;
  releaseRowsWorker();
});

/** A worklet processor and the node port a feed talks to; messages cross one at a time, by `deliver`. */
function node() {
  const proc = new Processor({ processorOptions: { wasm: wasmBytes() } });
  const toProc: any[] = [], toMain: any[] = [], seen: any[] = [];
  const port = {
    onmessage: null as ((e: any) => void) | null,
    postMessage(m: any, transfer?: Transferable[]) {
      seen.push({ ...m, rows: m.rows ? m.rows.length : undefined });
      toProc.push(structuredClone(m, { transfer }));
    },
  };
  proc.port.postMessage = (m: any, transfer?: Transferable[]) => toMain.push(structuredClone(m, { transfer }));
  /** hands over what is queued, until nothing is; returns the most rows messages the node had waiting */
  const deliver = () => {
    let most = 0;
    while (toProc.length || toMain.length) {
      most = Math.max(most, toProc.filter(m => m.type.startsWith('rows')).length);
      if (toProc.length) proc.port.onmessage({ data: toProc.shift() });
      else {
        const data = toMain.shift();
        port.onmessage?.({ data });
      }
    }
    return most;
  };
  const run = (seconds: number, t0 = 0) => {
    const n = Math.round(seconds * g.sampleRate / 128);
    const out = new Float32Array(n * 128);
    for (let b = 0; b < n; b++) {
      g.currentTime = t0 + b * 128 / g.sampleRate;
      const o = [[new Float32Array(128)]];
      proc.process([], o);
      out.set(o[0][0], b * 128);
    }
    return out;
  };
  return { proc, port, toProc, seen, deliver, run };
}

/** What a singer made from the track itself plays from `from`. */
function reference(json: string, from: number, n: number) {
  const b = new TextEncoder().encode(json);
  const p = x.idtap_klatt_alloc_bytes(b.length);
  new Uint8Array(x.memory.buffer, p, b.length).set(b);
  const s = x.idtap_klatt_sing_new(p, b.length);
  x.idtap_klatt_dealloc_bytes(p, b.length);
  x.idtap_klatt_sing_seek(s, from);
  const o = x.idtap_klatt_alloc(n);
  x.idtap_klatt_sing_render(s, o, n);
  const y = Float32Array.from(new Float64Array(x.memory.buffer, o, n));
  x.idtap_klatt_dealloc(o, n);
  x.idtap_klatt_sing_free(s);
  return y;
}
const same = (a: Float32Array, b: Float32Array) => a.length === b.length && a.every((v, i) => v === b[i]);

describe('klattWasm', () => {
  it('does not keep a failed fetch', async () => {
    fetchFails = 'rejects';
    await expect(klattWasm()).rejects.toThrow('network');
    fetchFails = '404';
    await expect(klattWasm()).rejects.toThrow('404');
    await expect(computeRows(jsonA)).rejects.toThrow('404');
    fetchFails = 'no';
    const n = fetches;
    expect((await klattWasm()).byteLength).toBeGreaterThan(1000);
    await klattWasm();
    expect(fetches).toBe(n + 1);
  });
});

describe('the rows worker', () => {
  it('computes a track\'s rows, and is given the wasm once', async () => {
    const r = await computeRows(jsonA);
    expect(r.frames).toBe(spec.f0.length);
    expect(r.chunks.reduce((a, c) => a + c.length, 0)).toBe(ROWS * r.frames);
    await computeRows(jsonB);
    const w = W.made[W.made.length - 1];
    expect(w.requests.map((m: any) => !!m.wasm)).toEqual([true, false]);
  });

  it('a track the voice rejects fails that request alone', async () => {
    await expect(computeRows('{"f0": [1')).rejects.toThrow();
    expect((await computeRows(jsonA)).frames).toBe(spec.f0.length);
  });

  it('that fails to load rejects what was waiting, and the next request makes a new one', async () => {
    releaseRowsWorker();
    const made = W.made.length;
    W.failLoad = true;
    const [a, b] = [computeRows(jsonA), computeRows(jsonB)];
    await expect(a).rejects.toThrow('script did not load');
    await expect(b).rejects.toThrow('script did not load');
    expect(W.made.length).toBe(made + 1);
    expect(W.made[made].terminated).toBe(true);
    W.failLoad = false;
    expect((await computeRows(jsonA)).frames).toBe(spec.f0.length);
    expect(W.made.length).toBe(made + 2);
    expect(W.made[made + 1].requests[0].wasm).toBeTruthy();
  });

  it('is terminated when idle for a while, not while it has work, and made again on demand', async () => {
    await klattWasm();
    vi.useFakeTimers();
    try {
      const made = W.made.length;
      const p = computeRows(jsonA);
      await vi.advanceTimersByTimeAsync(1);
      await p;
      const w = W.made[W.made.length - 1];
      expect(W.made.length).toBe(made + 1);
      await vi.advanceTimersByTimeAsync(WORKER_IDLE_MS - 1000);
      expect(w.terminated).toBe(false);
      // a request restarts the wait
      const q = computeRows(jsonB);
      await vi.advanceTimersByTimeAsync(1);
      await q;
      await vi.advanceTimersByTimeAsync(WORKER_IDLE_MS - 1000);
      expect(w.terminated).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      expect(w.terminated).toBe(true);
      // one that is working is left alone
      W.hold = true;
      const r = computeRows(jsonA);
      await vi.advanceTimersByTimeAsync(1);
      const w2 = W.made[W.made.length - 1];
      expect(w2).not.toBe(w);
      await vi.advanceTimersByTimeAsync(2 * WORKER_IDLE_MS);
      releaseRowsWorker();
      expect(w2.terminated).toBe(false);
      w2.held.shift()();
      expect((await r).frames).toBe(spec.f0.length);
      releaseRowsWorker();
      expect(w2.terminated).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('VoiceFeed', () => {
  it('hands the node the rows one acknowledged message at a time; the node then sings the track', async () => {
    const n = node();
    const feed = new VoiceFeed(n.port);
    const r = feed.rows(jsonA, 0);
    let settled = false;
    r.done.then(() => { settled = true; });
    await tick();
    // only the first message is out until the node answers
    expect(n.seen.map(m => m.type)).toEqual(['rows-begin']);
    expect(settled).toBe(false);
    expect(n.deliver()).toBe(1);
    await r.done;
    const chunks = Math.ceil(spec.f0.length / 512);
    expect(n.seen.map(m => m.type)).toEqual(['rows-begin', ...new Array(chunks).fill('rows-chunk')]);
    expect(n.seen.every(m => m.id === r.id)).toBe(true);
    expect(n.seen.slice(1).map(m => m.last)).toEqual([...new Array(chunks - 1).fill(false), true]);
    expect(n.seen.slice(1).reduce((a, m) => a + m.rows, 0)).toBe(ROWS * spec.f0.length);
    expect(n.proc.id).toBe(r.id);
    n.port.postMessage({ type: 'play', id: r.id, when: 0, from: 1.7, ratio: 1 });
    n.deliver();
    const y = n.run(3);
    expect(same(y, reference(jsonA, 1.7, y.length))).toBe(true);
    expect(y.some(v => v !== 0)).toBe(true);
  });

  it('gives a track one small id, and does not send or compute the same track again', async () => {
    const n = node();
    const feed = new VoiceFeed(n.port);
    const a = feed.rows(jsonA, 0);
    expect(Number.isInteger(a.id)).toBe(true);
    await tick();
    n.deliver();
    await a.done;
    const [sent, asked] = [n.seen.length, W.made[W.made.length - 1].requests.length];
    const again = feed.rows(JSON.stringify(spec), 0);
    expect(again.id).toBe(a.id);
    await tick();
    n.deliver();
    expect(n.seen.length).toBe(sent);
    expect(W.made[W.made.length - 1].requests.length).toBe(asked);
    // a changed track is a new id and new rows
    const b = feed.rows(jsonB, 0);
    expect(b.id).not.toBe(a.id);
    await tick();
    n.deliver();
    await b.done;
    expect(n.proc.id).toBe(b.id);
    expect(n.seen.filter(m => m.type === 'rows-begin').map(m => m.id)).toEqual([a.id, b.id]);
  });

  it('a play posted before the rows exist starts in sync when they arrive', async () => {
    const n = node();
    const feed = new VoiceFeed(n.port);
    W.hold = true;
    const { id } = feed.rows(jsonA, 0);
    n.port.postMessage({ type: 'play', id, when: 0, from: 0.5, ratio: 1 });
    n.deliver();
    const quiet = n.run(1);
    expect(quiet.every(v => v === 0)).toBe(true);
    await tick();
    W.made[W.made.length - 1].held.shift()();
    await tick();
    n.deliver();
    const t0 = Math.round(1 * g.sampleRate / 128) * 128 / g.sampleRate;
    const y = n.run(3, t0);
    expect(same(y, reference(jsonA, 0.5 + t0, y.length))).toBe(true);
    expect(y.some(v => v !== 0)).toBe(true);
  });

  it('a pause before the rows arrive withdraws the play', async () => {
    const n = node();
    const feed = new VoiceFeed(n.port);
    W.hold = true;
    const { id, done } = feed.rows(jsonA, 0);
    n.port.postMessage({ type: 'play', id, when: 0, from: 1.7, ratio: 1 });
    n.port.postMessage({ type: 'stop', when: 0.3 });
    await tick();
    W.made[W.made.length - 1].held.shift()();
    await tick();
    n.deliver();
    await done;
    expect(n.proc.id).toBe(id);
    expect(n.run(3).every(v => v === 0)).toBe(true);
    expect(n.proc.playing).toBe(false);
  });

  it('drops rows of an older state of the track, whichever order they come back in', async () => {
    for (const order of [[0, 1], [1, 0]]) {
      const n = node();
      const feed = new VoiceFeed(n.port);
      W.hold = true;
      const a = feed.rows(jsonA, 0);
      const b = feed.rows(jsonB, 0);
      n.port.postMessage({ type: 'play', id: b.id, when: 0, from: 1.7, ratio: 1 });
      await tick();
      const w = W.made[W.made.length - 1];
      const held = w.held.splice(0);
      for (const i of order) {
        held[i]();
        await tick();
        n.deliver();
      }
      await Promise.all([a.done, b.done]);
      expect(n.seen.filter(m => m.type === 'rows-begin').map(m => m.id)).toEqual([b.id]);
      expect(n.proc.id).toBe(b.id);
      const y = n.run(3);
      expect(same(y, reference(jsonB, 1.7, y.length))).toBe(true);
      W.hold = false;
    }
  });

  it('newer rows interrupt older ones that are still being handed over', async () => {
    const n = node();
    const feed = new VoiceFeed(n.port);
    const a = feed.rows(jsonA, 0);
    await tick();
    // the node has taken the begin and one chunk of A when B is asked for
    n.proc.port.onmessage({ data: n.toProc.shift() });
    const b = feed.rows(jsonB, 0);
    await tick();
    expect(n.deliver()).toBeLessThanOrEqual(2);
    await Promise.all([a.done, b.done]);
    expect(n.proc.id).toBe(b.id);
    expect(n.seen.filter(m => m.id === a.id).length).toBeLessThan(Math.ceil(spec.f0.length / 512));
    n.port.postMessage({ type: 'play', id: b.id, when: 0, from: 1.7, ratio: 1 });
    n.deliver();
    const y = n.run(3);
    expect(same(y, reference(jsonB, 1.7, y.length))).toBe(true);
  });

  it('a failure is not kept: the same track asked for again is computed again', async () => {
    const n = node();
    const feed = new VoiceFeed(n.port);
    releaseRowsWorker();
    W.failLoad = true;
    const a = feed.rows(jsonA, 0);
    await expect(a.done).rejects.toThrow('script did not load');
    W.failLoad = false;
    const b = feed.rows(jsonA, 0);
    expect(b.id).not.toBe(a.id);
    await tick();
    n.deliver();
    await b.done;
    expect(n.proc.id).toBe(b.id);
  });

  it('closed, stops feeding the node', async () => {
    const n = node();
    const feed = new VoiceFeed(n.port);
    const a = feed.rows(jsonA, 0);
    await tick();
    feed.close();
    n.deliver();
    await a.done;
    expect(n.seen.map(m => m.type)).toEqual(['rows-begin']);
    expect(n.port.onmessage).toBe(null);
    // rows still on their way from the worker are dropped
    const m = node();
    const feed2 = new VoiceFeed(m.port);
    const c = feed2.rows(jsonB, 0);
    feed2.close();
    await c.done;
    expect(m.seen).toEqual([]);
  });
});
