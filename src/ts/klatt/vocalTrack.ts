/**
 * A vocal track as IDTAP's Klatt voice (HAI-Res/idtap-klatt) takes it: f0 and gain every 10 ms, and one span
 * per sounding trajectory with its vowel, consonants and, where the piece has a syllable tier, the syllable's
 * pack keys and timing. The voice's front end (Rust, in the wasm) turns this into its 70 control rows.
 *
 * A port of the Python client's `idtap/synthesis/voice.py` `track_spec` and `control.py`
 * `extract_track_control` at 100 Hz, so the web app and the client hand the voice the same track
 * (vocalTrack.test.ts checks this against a spec the client wrote).
 */
import type { Piece } from '@model';
import { spans as tierSpans, vocalTrack, type Syllable } from '@shared/syllables';

export const FRAME_RATE = 100;
const SILENCE_ID = 12;

export interface TierSyllable {
  start: number;
  duration: number;
  pack: string;
  onset?: string | string[] | null;
  nucleus?: string | null;
  coda?: string | string[] | null;
  lyric_vowel?: string | null;
  first: boolean;
  last: boolean;
}

export interface TrackSpan {
  start: number;
  end: number;
  vowel?: string;
  onset?: string;
  coda?: string;
  syllable?: TierSyllable;
}

/** `sing::Track` in idtap-klatt (src/sing/mod.rs). */
export interface VocalTrack {
  f0: number[];
  gain: number[];
  spans: TrackSpan[];
  female: boolean;
  consonants: boolean;
  uniform_vowel: boolean;
  seed: number;
  dur_tot: number;
}

/** trajectory uniqueId -> the syllable it is sung in, from the tier (client voice._syllables). */
function tierSyllables(piece: Piece, k: number): Map<string, TierSyllable> {
  const out = new Map<string, TierSyllable>();
  const pack = piece.pack;
  if (!pack || !vocalTrack(piece, k)) return out;
  let view: { trajectoryGrid: any[][]; syllables: Syllable[] }[];
  try {
    view = piece.syllableTrackView(k);
  } catch {
    return out;
  }
  const trajs = piece.allTrajectories(k, 0);
  const startOf = new Map<string, number>();
  const durOf = new Map<string, number>();
  const starts = piece.trajStartTimes(k, 0);
  trajs.forEach((t, i) => {
    startOf.set(t.uniqueId!, starts[i]);
    durOf.set(t.uniqueId!, t.durTot);
  });
  for (const [syl, ts] of tierSpans(view).spans) {
    const uids = ts.map(t => t.uniqueId as string);
    if (uids.length === 0 || !startOf.has(uids[0])) continue;
    const base = {
      start: startOf.get(uids[0])!,
      duration: uids.reduce((a, u) => a + (durOf.get(u) ?? 0), 0),
      pack: pack.id,
      onset: syl.onset ?? null,
      nucleus: syl.nucleus ?? null,
      coda: syl.coda ?? null,
      lyric_vowel: syl.lyric?.vowel ?? null,
    };
    uids.forEach((u, i) => out.set(u, { ...base, first: i === 0, last: i === uids.length - 1 }));
  }
  return out;
}

const finite = (v: number) => (Number.isFinite(v) ? v : 0);

export function vocalTrackSpec(
  piece: Piece, k: number, opts: { uniformVowel?: boolean; consonants?: boolean } = {},
): VocalTrack {
  let trajs: ReturnType<Piece['allTrajectories']> = [];
  let starts: number[] = [];
  try {
    trajs = piece.allTrajectories(k, 0);
    starts = piece.trajStartTimes(k, 0);
  } catch {
    trajs = [];
    starts = [];
  }
  let durTot = piece.durTot ?? 0;
  if (trajs.length && starts.length) {
    const end = starts[starts.length - 1] + trajs[trajs.length - 1].durTot;
    if (Number.isFinite(end)) durTot = Math.max(durTot, end);
  }
  if (!Number.isFinite(durTot)) durTot = 0;
  const hop = 1 / FRAME_RATE;
  const n = Math.max(Math.ceil(durTot * FRAME_RATE) + 1, 2);
  const f0 = new Array<number>(n).fill(0);
  const gain = new Array<number>(n).fill(0);
  const tier = tierSyllables(piece, k);
  const spans: TrackSpan[] = [];
  trajs.forEach((traj, i) => {
    const start = starts[i];
    const dur = traj.durTot;
    if (traj.id === SILENCE_ID || !(dur > 0)) return;
    const end = start + dur;
    // a trajectory without a finite place in time cannot be sung
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    const s: TrackSpan = { start, end };
    if (traj.vowel) s.vowel = traj.vowel;
    if (traj.startConsonantIpa) s.onset = traj.startConsonantIpa;
    if (traj.endConsonantIpa) s.coda = traj.endConsonantIpa;
    const syl = tier.get(traj.uniqueId!);
    if (syl) s.syllable = syl;
    spans.push(s);
    const k0 = Math.ceil(start / hop - 1e-9);
    const k1 = Math.min(Math.floor(end / hop + 1e-9), n - 1);
    for (let f = Math.max(k0, 0); f <= k1; f++) {
      const x = Math.min(Math.max((f * hop - start) / dur, 0), 1);
      // a value that is not finite would be written as null in the JSON: such a frame is silent
      f0[f] = finite(traj.compute(x));
      gain[f] = finite(traj.automation ? traj.automation.valueAtX(x) : 1);
    }
  });
  return {
    f0, gain, spans,
    female: piece.instrumentation?.[k] === 'Vocal (F)',
    consonants: opts.consonants ?? true,
    uniform_vowel: opts.uniformVowel ?? false,
    seed: k,
    dur_tot: durTot,
  };
}
