// IDTAP's Klatt voice (HAI-Res/idtap-klatt, built to idtap_klatt.wasm by scripts/build-klatt-wasm.sh) as an
// AudioWorklet. The node is handed the wasm bytes at construction (processorOptions.wasm) and, per vocal
// track, the voice's 70 control rows (computed off this thread by src/ts/klatt/rowsWorker.ts). It plays them
// from a musical time at a context time, resampled from the voice's 44.1 kHz to the context's rate.
//
// Rows arrive a chunk at a time so that no message costs this thread more than a fraction of a render
// quantum; each message is acknowledged and the sender waits for that before sending the next.
//
// port messages in:
//   { type: 'rows-begin', id, frames, seed }  new rows follow; the voice is silent until they are all here
//   { type: 'rows-chunk', id, rows: Float64Array (frame-major, 70 per frame), last }
//   { type: 'play', id, when, from, ratio }   start at context time `when` from `from` seconds of the track,
//                                             once the rows named `id` are here (late rows start in sync)
//   { type: 'stop', when }                    fade out over 10 ms from `when`
//   { type: 'rate', ratio }                   transposition, as a frequency ratio
// out:
//   { type: 'rows-ack', id, left, rows? }     after each rows message: frames still to come (-1: no singer);
//                                             a chunk's buffer goes back so it is freed off this thread

const VOICE_SR = 44100;
const ROWS = 70;
const FRAME_RATE = 100;
const CHUNK = 256;
const FADE_S = 0.01;
const SCRATCH_FRAMES = 2048;
const TAIL_S = 0.1;   // rendered past the track's last frame before the voice stops itself

class KlattVoiceProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const wasm = options.processorOptions.wasm;
    this.module = wasm instanceof WebAssembly.Module ? wasm : new WebAssembly.Module(wasm);
    this.instantiate();
    this.frames = 0;
    this.id = null;          // the rows the singer holds, once complete
    this.loading = null;     // the rows being received
    this.play = null;        // pending { id, when, from }
    this.ratio = 1;
    this.playing = false;
    this.stopAt = Infinity;
    this.left = 0;           // voice samples until the end stop
    this.step = VOICE_SR / sampleRate;
    this.frac = 0;
    this.prev = 0;
    this.cur = 0;
    this.chunk = null;
    this.ci = CHUNK;
    this.port.onmessage = e => this.onMessage(e.data);
  }

  instantiate() {
    this.x = new WebAssembly.Instance(this.module, {}).exports;
    this.buf = this.x.idtap_klatt_alloc(CHUNK);
    this.scratch = this.x.idtap_klatt_alloc(ROWS * SCRATCH_FRAMES);
    this.singer = 0;
    this.room = 0;           // the most frames a singer of this instance has had
  }

  onMessage(m) {
    if (m.type === 'rows-begin') {
      this.playing = false;
      this.id = null;
      // A wasm heap never shrinks, and rows longer than the last ones do not fit where those were: a new
      // instance then, so the heap stays about the size of one track's rows.
      if (this.singer && m.frames > this.room) this.instantiate();
      const x = this.x;
      if (this.singer) x.idtap_klatt_sing_free(this.singer);
      this.frames = m.frames;
      this.room = Math.max(this.room, m.frames);
      this.singer = x.idtap_klatt_sing_with_frames(m.frames, m.seed >>> 0);
      this.loading = this.singer ? m.id : null;
      this.port.postMessage({ type: 'rows-ack', id: m.id, left: this.singer ? m.frames : -1 });
    } else if (m.type === 'rows-chunk') {
      const x = this.x;
      let left = -1;
      if (this.singer && m.id === this.loading) {
        const rows = m.rows;
        for (let i = 0; i < rows.length; i += ROWS * SCRATCH_FRAMES) {
          const part = rows.subarray(i, i + ROWS * SCRATCH_FRAMES);
          new Float64Array(x.memory.buffer, this.scratch, part.length).set(part);
          left = Number(x.idtap_klatt_sing_append(this.singer, this.scratch, part.length / ROWS));
        }
        if (left === 0) {
          this.id = m.id;
          this.loading = null;
        }
      }
      this.port.postMessage({ type: 'rows-ack', id: m.id, left, rows: m.rows }, [m.rows.buffer]);
    } else if (m.type === 'play') {
      this.play = { id: m.id, when: m.when, from: m.from };
      this.ratio = m.ratio > 0 ? m.ratio : 1;
      this.playing = false;
      this.stopAt = Infinity;
    } else if (m.type === 'stop') {
      this.play = null;
      this.stopAt = m.when;
    } else if (m.type === 'rate') {
      // kept for a play that has not started yet
      this.ratio = m.ratio > 0 ? m.ratio : 1;
      if (this.id !== null) this.x.idtap_klatt_sing_set_rate(this.singer, 1, this.ratio);
    }
  }

  next() {
    if (this.ci >= CHUNK) {
      this.x.idtap_klatt_sing_render(this.singer, this.buf, CHUNK);
      this.chunk = new Float64Array(this.x.memory.buffer, this.buf, CHUNK);
      this.ci = 0;
    }
    this.left--;
    return this.chunk[this.ci++];
  }

  start(atTime) {
    const p = this.play;
    this.play = null;
    const x = this.x;
    const from = p.from + Math.max(0, atTime - p.when);
    x.idtap_klatt_sing_set_rate(this.singer, 1, this.ratio);
    x.idtap_klatt_sing_seek(this.singer, from);
    // the singer plays one musical second a second (speed 1), so the end is a fixed count of samples away
    this.left = (this.frames / FRAME_RATE + TAIL_S - from) * VOICE_SR;
    this.ci = CHUNK;
    this.frac = 0;
    this.prev = 0;
    this.cur = this.next();
    this.playing = true;
  }

  process(inputs, outputs) {
    const out = outputs[0][0];
    out.fill(0);
    const t0 = currentTime;
    const n = out.length;
    if (this.play && this.id !== null && this.play.id === this.id) {
      const i0 = Math.ceil((this.play.when - t0) * sampleRate);
      if (i0 < n) {
        this.start(t0 + Math.max(i0, 0) / sampleRate);
        this.from = Math.max(i0, 0);
      }
    }
    if (!this.playing) return true;
    const from = this.from || 0;
    this.from = 0;
    for (let i = from; i < n; i++) {
      this.frac += this.step;
      while (this.frac >= 1) {
        this.frac -= 1;
        this.prev = this.cur;
        this.cur = this.next();
      }
      let y = this.prev + (this.cur - this.prev) * this.frac;
      const t = t0 + i / sampleRate;
      if (t >= this.stopAt) {
        const g = 1 - (t - this.stopAt) / FADE_S;
        if (g <= 0) { this.playing = false; this.stopAt = Infinity; break; }
        y *= g;
      }
      out[i] = y;
    }
    // past the end of the track there is nothing left to sing
    if (this.left <= 0) this.playing = false;
    return true;
  }
}

registerProcessor('idtap-klatt-voice', KlattVoiceProcessor);
