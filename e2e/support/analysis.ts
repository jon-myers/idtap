// What was heard, measured against the track: level, pitch per 40 ms window against f0 at the playhead,
// and the offset between the two.
import type { Capture, Sig, Spec } from './harness';

export const WIN = 0.04;

export const rms = (x: number[], a = 0, b = x.length) => {
  let s = 0; a = Math.max(0, a | 0); b = Math.min(x.length, b | 0);
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, b - a));
};

/** Largest sample-to-sample step in [a, b): a click shows up here. */
export const maxJump = (x: number[], a: number, b: number) => {
  let m = 0;
  for (let i = Math.max(1, a | 0); i < Math.min(x.length, b | 0); i++) m = Math.max(m, Math.abs(x[i] - x[i - 1]));
  return m;
};

/** Pitch (Hz) by normalised autocorrelation of [a, a+n). 0 when unvoiced. */
export function pitch(x: number[], a: number, n: number, sr: number, lo = 80, hi = 900) {
  a = Math.round(a);
  if (a < 0 || a + n > x.length) return 0;
  let e = 0; for (let i = a; i < a + n; i++) e += x[i] * x[i];
  if (e / n < 1e-9) return 0;
  const l0 = Math.floor(sr / hi), l1 = Math.min(Math.ceil(sr / lo), n >> 1);
  let best = 0, bl = 0; const c = new Float64Array(l1 + 2);
  for (let l = l0; l <= l1; l++) {
    let s = 0, e1 = 0, e2 = 0;
    for (let i = a; i < a + n - l; i++) { s += x[i] * x[i + l]; e1 += x[i] * x[i]; e2 += x[i + l] * x[i + l]; }
    c[l] = s / Math.sqrt(e1 * e2 + 1e-20);
  }
  for (let l = l0 + 1; l < l1; l++) if (c[l] > c[l - 1] && c[l] >= c[l + 1] && c[l] > best + 0.02) { best = c[l]; bl = l; }
  if (best < 0.5 || !bl) return 0;
  const d = (c[bl - 1] - c[bl + 1]) / (2 * (c[bl - 1] - 2 * c[bl] + c[bl + 1]) || 1);
  return sr / (bl + d);
}

export const cents = (got: number, want: number) => 1200 * Math.log2(got / want);

/** Playhead (piece seconds) at context time t, from the sampled [context time, playhead] pairs; -1 when not
 *  playing or across a jump (a seek, a loop seam). */
export function playheadAt(play: [number, number][], t: number) {
  let lo = 0, hi = play.length - 1;
  if (!play.length || t < play[0][0] || t > play[hi][0]) return -1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (play[m][0] <= t) lo = m; else hi = m; }
  const [t0, p0] = play[lo], [t1, p1] = play[hi];
  if (p0 < 0 || p1 < 0) return -1;
  if (Math.abs((p1 - p0) - (t1 - t0)) > 0.05) return -1;
  return p0 + (t - t0);
}

export type Follow = {
  /** windows where the track is steadily voiced / of those, windows heard within 60 cents of the track */
  voiced: number; ok: number; frac: number;
  medianCents: number;
  /** windows where the track is silent / of those, heard silent / heard not silent */
  silent: number; silentOk: number; leak: number;
};

// level and pitch of each 40 ms window of a signal, computed once (the lag search reuses them)
type Win = { t: number; level: number; pitch: number };
const winCache = new WeakMap<Sig, Map<string, Win[]>>();
function windows(sig: Sig, sr: number, hi = 900): Win[] {
  let m = winCache.get(sig);
  if (!m) winCache.set(sig, (m = new Map()));
  const key = `${sr}/${hi}`;
  let w = m.get(key);
  if (!w) {
    w = [];
    const n = Math.round(WIN * sr);
    for (let a = 0; a + n <= sig.x.length; a += n) {
      w.push({ t: sig.t0 + (a + n / 2) / sr, level: rms(sig.x, a, a + n), pitch: pitch(sig.x, a, n, sr, 80, hi) });
    }
    m.set(key, w);
  }
  return w;
}

/** Compare the captured signal with the track: per 40 ms window, the pitch heard against f0 at the playhead.
 *  A window counts when the track is voiced throughout it; it is on pitch when the pitch heard is within 60
 *  cents of what the track does during the window (its f0 range over the window: notes glide), or, with
 *  `strict`, of f0 at the window's centre (sharper in time: the lag search uses it).
 *  ratio: expected transposition; lag (s): shift applied to the playhead; from/to: context-time bounds;
 *  fold: ignore octave errors of the estimator (default true). */
export function follow(sig: Sig, cap: Capture, spec: Spec,
  { ratio = 1, lag = 0, from = -Infinity, to = Infinity, fold = true, strict = false } = {}): Follow {
  let voiced = 0, ok = 0, silentOk = 0, silent = 0, leak = 0; const errs: number[] = [];
  for (const w of windows(sig, cap.sr, 900)) {
    if (w.t < from || w.t > to) continue;
    const m = playheadAt(cap.play, w.t + lag);
    if (m < 0) continue;
    const k = m * 100, k0 = Math.floor(k), k1 = k0 + 1;
    if (k0 < 2 || k1 + 2 >= spec.f0.length) continue;
    const near = [k0 - 2, k0 - 1, k0, k1, k1 + 1, k1 + 2];           // the window: +-25 ms
    const allOn = near.every(i => spec.f0[i] > 0 && spec.gain[i] > 0.05), allOff = near.every(i => !(spec.f0[i] > 0));
    if (allOff) { silent++; if (w.level < 2e-3) silentOk++; else leak++; continue; }
    if (!allOn) continue;
    const want = (spec.f0[k0] + (spec.f0[k1] - spec.f0[k0]) * (k - k0)) * ratio;
    voiced++;
    if (!w.pitch) continue;
    let got = w.pitch;
    if (fold) got *= 2 ** -Math.round(Math.log2(got / want));
    const c = cents(got, want);
    errs.push(c);
    const f = near.map(i => spec.f0[i] * ratio);
    const lo = strict ? want : Math.min(...f), hi = strict ? want : Math.max(...f);
    if (cents(got, lo) > -60 && cents(got, hi) < 60) ok++;
  }
  errs.sort((p, q) => p - q);
  return { voiced, ok, frac: voiced ? ok / voiced : 0, medianCents: errs.length ? errs[errs.length >> 1] : NaN, silent, silentOk, leak };
}

/** The lag (ms) at which the pitch heard best follows the track: the middle of the best stretch. */
export function bestLag(sig: Sig, cap: Capture, spec: Spec, opts: Parameters<typeof follow>[3] = {}) {
  const rs: [number, Follow][] = [];
  for (let ms = -150; ms <= 150; ms += 10) rs.push([ms, follow(sig, cap, spec, { ...opts, strict: true, lag: ms / 1000 })]);
  const top = Math.max(...rs.map(r => r[1].frac));
  const plateau = rs.filter(r => r[1].frac >= top - 0.01).map(r => r[0]);
  const at = plateau[plateau.length >> 1];
  return { lagMs: at, lo: plateau[0], hi: plateau[plateau.length - 1], ...rs.find(r => r[0] === at)![1] };
}

/** Sync from the notes' edges, which works on steady notes too: the lag (ms, positive = the sound is late)
 *  at which the heard level (10 ms hops) best correlates with the track's voiced gain at the playhead. */
export function envelopeLag(sig: Sig, cap: Capture, spec: Spec, { from = -Infinity, to = Infinity, span = 200, step = 5 } = {}) {
  const sr = cap.sr, hop = Math.round(0.01 * sr);
  const ts: number[] = [], lv: number[] = [];
  for (let a = 0; a + hop <= sig.x.length; a += hop) { ts.push(sig.t0 + (a + hop / 2) / sr); lv.push(rms(sig.x, a, a + hop)); }
  const want = (t: number) => {
    const m = playheadAt(cap.play, t);
    if (m < 0) return -1;
    const k = Math.round(m * 100);
    return spec.f0[k] > 0 ? spec.gain[k] : 0;
  };
  let best = { lagMs: 0, r: -2 };
  for (let ms = -span; ms <= span; ms += step) {
    let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i] - ms / 1000;                   // the sound at ts[i] left the track ms earlier
      if (t < from || t > to) continue;
      const w = want(t);
      if (w < 0) continue;
      const y = lv[i];
      n++; sx += w; sy += y; sxx += w * w; syy += y * y; sxy += w * y;
    }
    const r = n > 20 ? (n * sxy - sx * sy) / Math.sqrt((n * sxx - sx * sx) * (n * syy - sy * sy) + 1e-30) : -2;
    if (r > best.r) best = { lagMs: ms, r };
  }
  return best;
}

export const fmt = (r: Follow) =>
  `${r.ok}/${r.voiced} windows on pitch (${(100 * r.frac).toFixed(0)}%), median ${r.medianCents.toFixed(1)} c, silence ${r.silentOk}/${r.silent}`;
