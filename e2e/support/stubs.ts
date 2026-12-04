// The whole backend, stubbed in the browser: every request the page (and its workers) makes is answered
// here or by the static preview server. Nothing reaches a real IDTAP server or any other host.
import type { BrowserContext, Route } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const dist = path.join(root, 'dist');

export const USER_ID = '634d9506a6a3647e543b7641';
export const PIECE_ID = '685c11ad80dc6827daaf017d';
export const AUDIO_ID = 'e2e0000000000000000000a1';
export const REC_DURATION = 60;

const USER = {
  _id: USER_ID, sub: 'e2e', name: 'E2E Tester', given_name: 'E2E', family_name: 'Tester',
  email: 'e2e@example.invalid', picture: '', waiverAgreed: true,
};

/** The piece: the repo's serialization fixture (Vocal M + Sarangi + Sitar, sung syllables), as the server
 *  returns it, optionally attached to the generated recording. */
export function pieceDoc({ withAudio = true }: { withAudio?: boolean } = {}) {
  const file = path.join(root, 'src/ts/tests/fixtures/serialization_test.json');
  const piece = JSON.parse(fs.readFileSync(file, 'utf8'));
  piece._id = PIECE_ID;
  piece.userID = USER_ID;
  piece.title = 'e2e: serialization_test';
  if (withAudio) piece.audioID = AUDIO_ID;
  return piece;
}

const RECORDING = {
  _id: AUDIO_ID, audioFileId: AUDIO_ID, duration: REC_DURATION, saEstimate: 246, saVerified: true, octOffset: 0,
  date: { day: 1, month: 'January', year: 2026 },
  location: { city: 'Cambridge', country: 'United States', continent: 'North America' },
  musicians: { 'E2E Singer': { instrument: 'Vocal (M)', role: 'Soloist', gharana: '' } },
  raags: { Yaman: { 'performance sections': {} } },
  dateModified: '2026-01-01T00:00:00.000Z', userID: USER_ID, title: 'e2e recording',
  explicitPermissions: { edit: [], view: [], publicView: true },
};

// a tiny spectrogram (uint8, rows x columns), all zeros
const SPEC_SHAPE: [number, number] = [64, 600];
const SPEC_GZ = zlib.gzipSync(Buffer.alloc(SPEC_SHAPE[0] * SPEC_SHAPE[1]));
const recordingBytes = () => fs.readFileSync(path.join(here, '../fixtures/recording-60s.ogg'));

type Reply = { status?: number; json?: unknown; body?: Buffer | string; contentType?: string };
type Handler = (url: URL, body: any) => Reply | undefined;

export type Net = {
  /** requests to another host (always blocked) */
  external: string[];
  /** same-origin requests with no stub and no built file behind them (answered 404) */
  unhandled: string[];
  /** every stubbed API call: [path, request body] */
  calls: [string, any][];
};

export type StubOptions = {
  withAudio?: boolean;
  /** replace or add handlers, by path (no leading slash) */
  overrides?: Record<string, Handler>;
};

/** Install the stub backend on a context. Returns what was asked of it. */
export async function stubBackend(context: BrowserContext, baseURL: string, opts: StubOptions = {}): Promise<Net> {
  const net: Net = { external: [], unhandled: [], calls: [] };
  const origin = new URL(baseURL).origin;
  const piece = pieceDoc(opts);

  const api: Record<string, Handler> = {
    'session/me': () => ({ json: USER }),
    'getOneTranscription': (_u, body) => ({ json: body?._id === PIECE_ID ? piece : null }),
    'getRaagRule': u => ({ json: u.searchParams.get('name') === 'Yaman' ? { rules: YAMAN_RULES } : null }),
    'getEditableCollections': () => ({ json: [] }),
    'updateTranscriptionViewed': () => ({ json: { acknowledged: true } }),
    'getAudioRecording': u => ({ json: u.searchParams.get('_id') === AUDIO_ID ? RECORDING : null }),
    'getSavedSettings': () => ({ json: [] }),
    'getDefaultSettings': () => ({ json: null }),
    'getIpaVowels': () => ({ json: [] }),
    'getConsonants': () => ({ json: [] }),
    [`audio/opus/${AUDIO_ID}.opus`]: () => ({ body: recordingBytes(), contentType: 'audio/ogg' }),
    [`melographs/${AUDIO_ID}/melograph.json`]: () => ({ json: { data_chunks: [], time_chunk_starts: [], time_increment: 0.01 } }),
    [`spec_data/${AUDIO_ID}/spec_data.gz`]: () => ({ body: SPEC_GZ, contentType: 'application/gzip' }),
    [`spec_data/${AUDIO_ID}/spec_shape.json`]: () => ({ json: { shape: SPEC_SHAPE } }),
    ...opts.overrides,
  };

  await context.route('**/*', async (route: Route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.protocol === 'data:' || url.protocol === 'blob:') return route.continue();
    if (url.origin !== origin) {
      // The page's one known external reference (index.html's music font stylesheet) gets an empty sheet;
      // anything else is an error. Either way the request never leaves the machine.
      if (url.href === 'https://unpkg.com/vexflow-fonts@1.2.0/bravura.css') {
        return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
      }
      net.external.push(`${req.method()} ${url.href}`);
      return route.abort('blockedbyclient');
    }
    const p = decodeURIComponent(url.pathname).replace(/^\//, '');
    const handler = api[p];
    if (handler) {
      let body: any;
      try { body = req.postDataJSON(); } catch { body = req.postData(); }
      net.calls.push([p, body]);
      const r = handler(url, body);
      if (r) {
        return route.fulfill({
          status: r.status ?? 200,
          contentType: r.contentType ?? 'application/json',
          body: r.body ?? JSON.stringify(r.json ?? null),
        });
      }
    }
    // the built app: its files, and index.html for client-side routes
    const file = path.join(dist, p);
    const isFile = p !== '' && file.startsWith(dist) && fs.existsSync(file) && fs.statSync(file).isFile();
    if (isFile || req.resourceType() === 'document') return route.continue();
    net.unhandled.push(`${req.method()} ${url.pathname}${url.search}`);
    return route.fulfill({ status: 404, contentType: 'application/json', body: 'null' });
  });
  return net;
}

// Raga rules as `getRaagRule` returns them (Yaman: tivra Ma, everything else shuddha).
const YAMAN_RULES = {
  sa: true,
  re: { lowered: false, raised: true },
  ga: { lowered: false, raised: true },
  ma: { lowered: false, raised: true },
  pa: true,
  dha: { lowered: false, raised: true },
  ni: { lowered: false, raised: true },
};
