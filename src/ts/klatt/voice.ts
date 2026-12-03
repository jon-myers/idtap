/**
 * The web app's side of IDTAP's Klatt voice: fetch the wasm once, compute a vocal track's rows on a worker
 * (cached per track, so replaying an unedited piece reuses them), and hand them to a track's worklet node.
 */
import wasmURL from '@/audioWorklets/idtap_klatt.wasm?url';
import RowsWorker from './rowsWorker.ts?worker';
import type { VocalTrack } from './vocalTrack';

export interface VoiceRows { key: string; rows: Float64Array; frames: number; seed: number }

let wasmBytes: Promise<ArrayBuffer> | undefined;
export const klattWasm = (): Promise<ArrayBuffer> =>
  (wasmBytes = wasmBytes ?? fetch(wasmURL).then(r => {
    if (!r.ok) throw new Error(`idtap_klatt.wasm: ${r.status}`);
    return r.arrayBuffer();
  }));

let worker: Worker | undefined;
let workerHasWasm = false;
let nextId = 0;
const pending = new Map<number, { resolve: (v: { rows: Float64Array; frames: number }) => void; reject: (e: Error) => void }>();
const cache = new Map<string, Promise<VoiceRows>>();
const CACHE_MAX = 4;

function getWorker(): Worker {
  if (!worker) {
    worker = new RowsWorker();
    worker.onmessage = (e: MessageEvent<{ id: number; rows?: Float64Array; frames?: number; error?: string }>) => {
      const p = pending.get(e.data.id);
      if (!p) return;
      pending.delete(e.data.id);
      if (e.data.error !== undefined) p.reject(new Error(e.data.error));
      else p.resolve({ rows: e.data.rows!, frames: e.data.frames! });
    };
  }
  return worker;
}

/** The voice's rows for a track; the same track (an unedited piece) gets the same rows without recomputing. */
export function rowsFor(track: VocalTrack): Promise<VoiceRows> {
  const key = JSON.stringify(track);
  const hit = cache.get(key);
  if (hit) return hit;
  const p = klattWasm().then(wasm => new Promise<VoiceRows>((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve: r => resolve({ key, ...r, seed: track.seed }), reject });
    getWorker().postMessage({ id, json: key, wasm: workerHasWasm ? undefined : wasm });
    workerHasWasm = true;
  }));
  p.catch(() => cache.delete(key));
  cache.set(key, p);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return p;
}
