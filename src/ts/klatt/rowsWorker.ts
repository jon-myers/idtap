/// <reference lib="webworker" />
/**
 * Computes a vocal track's 70 control rows with the voice's front end (idtap-klatt, wasm), off the main and
 * audio threads: building a singer takes a few hundred ms for a long piece.
 * in:  { id, json, wasm? }  (json: a VocalTrack, src/ts/klatt/vocalTrack.ts; wasm: the module's bytes, with
 *                            the first request)
 * out: { id, frames, chunks: Float64Array[] (frame-major, transferred) } | { id, error }
 */
import { instantiateKlatt, trackRows, type KlattExports } from './wasm';

let bytes: ArrayBuffer | undefined;
let ready: Promise<KlattExports> | undefined;

self.onmessage = async (e: MessageEvent<{ id: number; json: string; wasm?: ArrayBuffer }>) => {
  const { id, json } = e.data;
  const scope = self as DedicatedWorkerGlobalScope;
  try {
    bytes = e.data.wasm ?? bytes;
    if (!ready) {
      if (!bytes) throw new Error('rowsWorker: no wasm');
      // a failed instantiation is not kept: the next request tries again
      ready = instantiateKlatt(bytes).catch(err => { ready = undefined; throw err; });
    }
    const r = trackRows(await ready, json);
    scope.postMessage({ id, frames: r.frames, chunks: r.chunks }, r.chunks.map(c => c.buffer));
  } catch (err) {
    scope.postMessage({ id, error: String(err) });
  }
};
