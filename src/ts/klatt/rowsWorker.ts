/// <reference lib="webworker" />
/**
 * Computes a vocal track's 70 control rows with the voice's front end (idtap-klatt, wasm), off the main and
 * audio threads: building a singer takes a few hundred ms for a long piece.
 * in:  { id, json }  (json: a VocalTrack, src/ts/klatt/vocalTrack.ts)
 * out: { id, rows: Float64Array (70 x frames, row-major), frames } | { id, error }
 */
import { instantiateKlatt, type KlattExports } from './wasm';

let ready: Promise<KlattExports> | undefined;

self.onmessage = async (e: MessageEvent<{ id: number; json: string; wasm?: ArrayBuffer }>) => {
  const { id, json } = e.data;
  try {
    ready = ready ?? instantiateKlatt(e.data.wasm!);
    const x = await ready;
    const bytes = new TextEncoder().encode(json);
    const p = x.idtap_klatt_alloc_bytes(bytes.length);
    new Uint8Array(x.memory.buffer, p, bytes.length).set(bytes);
    const s = x.idtap_klatt_sing_new(p, bytes.length);
    x.idtap_klatt_dealloc_bytes(p, bytes.length);
    if (!s) {
      const eb = x.idtap_klatt_alloc_bytes(512);
      const len = x.idtap_klatt_last_error(eb, 512);
      const msg = new TextDecoder().decode(new Uint8Array(x.memory.buffer, eb, len));
      x.idtap_klatt_dealloc_bytes(eb, 512);
      throw new Error(msg);
    }
    const frames = x.idtap_klatt_sing_frames(s);
    const n = 70 * frames;
    const out = x.idtap_klatt_alloc(n);
    x.idtap_klatt_sing_rows(s, out);
    const rows = new Float64Array(x.memory.buffer, out, n).slice();
    x.idtap_klatt_dealloc(out, n);
    x.idtap_klatt_sing_free(s);
    (self as DedicatedWorkerGlobalScope).postMessage({ id, rows, frames }, [rows.buffer]);
  } catch (err) {
    (self as DedicatedWorkerGlobalScope).postMessage({ id, error: String(err) });
  }
};
