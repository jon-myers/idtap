// IDTAP's Klatt voice (HAI-Res/idtap-klatt, built to idtap_klatt.wasm by scripts/build-klatt-wasm.sh) as an
// AudioWorklet. The node is handed the wasm bytes at construction (processorOptions.wasm) and, per vocal
// track, the voice's 70 control rows (computed off this thread by src/ts/klatt/rowsWorker.ts). It plays them
// from a musical time at a context time, resampled from the voice's 44.1 kHz to the context's rate.
//
// port messages:
//   { type: 'rows', key, rows: Float64Array (70 x frames, row-major), frames, seed }
//   { type: 'play', key, when, from, ratio }  start at context time `when` from `from` seconds of the track,
//                                             once the rows named `key` are here (late rows start in sync)
//   { type: 'stop', when }                    fade out over 10 ms from `when`
//   { type: 'rate', ratio }                   transposition, as a frequency ratio

const VOICE_SR = 44100;
const CHUNK = 256;
const FADE_S = 0.01;

class KlattVoiceProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const wasm = options.processorOptions.wasm;
    const module = wasm instanceof WebAssembly.Module ? wasm : new WebAssembly.Module(wasm);
    this.x = new WebAssembly.Instance(module, {}).exports;
    this.buf = this.x.idtap_klatt_alloc(CHUNK);
    this.singer = 0;
    this.key = null;
    this.play = null;        // pending { key, when, from, ratio }
    this.playing = false;
    this.stopAt = Infinity;
    this.step = VOICE_SR / sampleRate;
    this.frac = 0;
    this.prev = 0;
    this.cur = 0;
    this.chunk = null;
    this.ci = CHUNK;
    this.port.onmessage = e => this.onMessage(e.data);
  }

  onMessage(m) {
    const x = this.x;
    if (m.type === 'rows') {
      if (this.singer) x.idtap_klatt_sing_free(this.singer);
      this.singer = 0;
      this.playing = false;
      const n = m.rows.length;
      const p = x.idtap_klatt_alloc(n);
      new Float64Array(x.memory.buffer, p, n).set(m.rows);
      this.singer = x.idtap_klatt_sing_from_rows(p, m.frames, m.seed >>> 0);
      x.idtap_klatt_dealloc(p, n);
      this.key = this.singer ? m.key : null;
    } else if (m.type === 'play') {
      this.play = m;
      this.playing = false;
      this.stopAt = Infinity;
    } else if (m.type === 'stop') {
      this.play = null;
      this.stopAt = m.when;
    } else if (m.type === 'rate') {
      if (this.singer) x.idtap_klatt_sing_set_rate(this.singer, 1, m.ratio);
    }
  }

  next() {
    if (this.ci >= CHUNK) {
      this.x.idtap_klatt_sing_render(this.singer, this.buf, CHUNK);
      this.chunk = new Float64Array(this.x.memory.buffer, this.buf, CHUNK);
      this.ci = 0;
    }
    return this.chunk[this.ci++];
  }

  start(atTime) {
    const p = this.play;
    this.play = null;
    const x = this.x;
    x.idtap_klatt_sing_set_rate(this.singer, 1, p.ratio || 1);
    x.idtap_klatt_sing_seek(this.singer, p.from + Math.max(0, atTime - p.when));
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
    if (this.play && this.singer && this.play.key === this.key) {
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
    return true;
  }
}

registerProcessor('idtap-klatt-voice', KlattVoiceProcessor);
