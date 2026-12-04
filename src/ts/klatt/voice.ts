/**
 * The web app's side of IDTAP's Klatt voice: fetch the wasm once, compute a vocal track's rows on a worker,
 * and feed them to the track's worklet node a chunk at a time (VoiceFeed).
 *
 * Rows are 70 doubles per 10 ms of piece (3.4 MB a minute). They are kept in one place only, the worklet's
 * singer: the worker frees its copy once the chunks are out, the chunks are transferred rather than copied,
 * and this thread remembers just which track the node holds.
 */
import wasmURL from '@/audioWorklets/idtap_klatt.wasm?url';
import RowsWorker from './rowsWorker.ts?worker';
import type { TrackRows } from './wasm';

let wasmBytes: Promise<ArrayBuffer> | undefined;
/** The voice's wasm module. A failed fetch is not kept: the next call tries again. */
export function klattWasm(): Promise<ArrayBuffer> {
  if (!wasmBytes) {
    const p: Promise<ArrayBuffer> = fetch(wasmURL).then(r => {
      if (!r.ok) throw new Error(`idtap_klatt.wasm: ${r.status}`);
      return r.arrayBuffer();
    });
    p.catch(() => { if (wasmBytes === p) wasmBytes = undefined; });
    wasmBytes = p;
  }
  return wasmBytes;
}

// ---------------------------------------------------------------------------------- the rows worker
// One worker, made on demand. Its wasm heap never shrinks (it peaks at a few times a track's rows), so it
// is terminated once it has been idle for a while.
export const WORKER_IDLE_MS = 30_000;
let worker: Worker | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let nextRequest = 0;
const pending = new Map<number, { resolve: (v: TrackRows) => void; reject: (e: Error) => void }>();

/** Terminates the worker; with `err`, the requests it had not answered fail with it. */
function dropWorker(err?: Error) {
  clearTimeout(idleTimer);
  idleTimer = undefined;
  if (worker) {
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    worker.terminate();
    worker = undefined;
  }
  if (err) {
    const waiting = [...pending.values()];
    pending.clear();
    waiting.forEach(p => p.reject(err));
  }
}

function settled() {
  if (pending.size > 0) return;
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => dropWorker(), WORKER_IDLE_MS);
}

/** Terminates the rows worker now if it is idle (else when it next is, by the idle timer). */
export function releaseRowsWorker() {
  if (pending.size === 0) dropWorker();
}

/** A track's rows (JSON of a VocalTrack), computed on the worker. */
export function computeRows(json: string): Promise<TrackRows> {
  return klattWasm().then(wasm => new Promise<TrackRows>((resolve, reject) => {
    const id = nextRequest++;
    pending.set(id, { resolve, reject });
    clearTimeout(idleTimer);
    try {
      let fresh = false;
      if (!worker) {
        fresh = true;
        const w: Worker = new RowsWorker();
        w.onmessage = (e: MessageEvent<{ id: number; frames?: number; chunks?: Float64Array[]; error?: string }>) => {
          const p = pending.get(e.data.id);
          pending.delete(e.data.id);
          settled();
          if (!p) return;
          if (e.data.error !== undefined) p.reject(new Error(e.data.error));
          else p.resolve({ frames: e.data.frames!, chunks: e.data.chunks! });
        };
        // the script did not load, or it threw outside a request: nothing pending will be answered
        w.onerror = ev => {
          ev.preventDefault?.();
          dropWorker(new Error(`Klatt rows worker: ${ev.message || 'failed to load'}`));
        };
        w.onmessageerror = () => dropWorker(new Error('Klatt rows worker: unreadable message'));
        worker = w;
      }
      worker.postMessage({ id, json, wasm: fresh ? wasm : undefined });
    } catch (e) {
      dropWorker(e instanceof Error ? e : new Error(String(e)));
    }
  }));
}

// ---------------------------------------------------------------------------------- feeding a node
/** The port of a klattVoice worklet node. */
export interface VoicePort {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage: ((e: MessageEvent) => void) | null;
}

let nextRowsId = 1;

/**
 * Keeps one worklet node supplied with the rows of its track. Each distinct track gets a small id, which is
 * what `play` messages name. The rows go to the node as `rows-begin` and then one `rows-chunk` at a time,
 * the next only after the node has acknowledged the last, so the audio thread never has more than one
 * chunk's work queued.
 */
export class VoiceFeed {
  /** the track the node holds or is being sent */
  private cur?: { json: string; id: number; done: Promise<void> };
  private stream?: { id: number; chunks: (Float64Array | undefined)[]; next: number; resolve: () => void };
  private closed = false;

  constructor(private port: VoicePort) {
    port.onmessage = e => this.onAck(e.data);
  }

  /**
   * Has the node take this track's rows, unless they are the ones it has or is being sent. Returns their id
   * at once (a `play` naming it starts when the rows are complete) and `done`, which settles when the node
   * has them all, or at once if a later track replaced this one; it rejects if the rows cannot be computed.
   */
  rows(json: string, seed: number): { id: number; done: Promise<void> } {
    if (this.cur && this.cur.json === json) return this.cur;
    const id = nextRowsId++;
    const done = computeRows(json).then(r => {
      // rows of a track that is no longer the node's (a newer one was asked for meanwhile) are dropped
      if (this.closed || this.cur?.id !== id) return;
      return new Promise<void>(resolve => {
        this.stream?.resolve();
        this.stream = { id, chunks: r.chunks, next: 0, resolve };
        this.port.postMessage({ type: 'rows-begin', id, frames: r.frames, seed });
      });
    });
    // a failure is not kept: the same track asked for again is computed again
    done.catch(() => { if (this.cur?.id === id) this.cur = undefined; });
    this.cur = { json, id, done };
    return this.cur;
  }

  private onAck(m: { type?: string; id?: number }) {
    const s = this.stream;
    if (!s || m?.type !== 'rows-ack' || m.id !== s.id) return;
    if (s.next >= s.chunks.length) {
      this.stream = undefined;
      s.resolve();
      return;
    }
    const rows = s.chunks[s.next]!;
    s.chunks[s.next++] = undefined;
    this.port.postMessage({ type: 'rows-chunk', id: s.id, rows, last: s.next === s.chunks.length }, [rows.buffer]);
  }

  /** Forgets the track and stops feeding the node. */
  close() {
    this.closed = true;
    this.cur = undefined;
    this.stream?.resolve();
    this.stream = undefined;
    this.port.onmessage = null;
  }
}
