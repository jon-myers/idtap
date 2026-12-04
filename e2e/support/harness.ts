// Drives the editor in a headless page and listens to it: logs the messages sent to the Klatt voice node,
// taps the synth mix (and each synth's output) with a small AudioWorklet, and samples the playhead.
import { test as base, expect, type Page } from '@playwright/test';
import { stubBackend, PIECE_ID, type Net, type StubOptions } from './stubs';

export type Sig = { t0: number; x: number[] };
export type VoiceMsg = { t: number; type: string; id?: number; when?: number; from?: number; ratio?: number; frames?: number; last?: boolean; rowsLen?: number };
export type Capture = {
  sr: number;
  /** [context time, playhead in piece seconds or -1 when not playing], every ~20 ms */
  play: [number, number][];
  /** messages posted to the voice node, with the context time they were posted at */
  log: VoiceMsg[];
  errors: string[];
  /** what the page returned from the driven function */
  result: any;
  mix: Sig;
  voice: Sig;
  [tap: string]: any;
};
export type Spec = { f0: number[]; gain: number[]; spans: { start: number; end: number }[] };

// Runs before any page script: wraps AudioWorkletNode so the voice node and its messages are visible.
const INIT = () => {
  const w = window as any;
  const K = (w.__k = { log: [], nodes: [], cap: {}, errors: [], play: [], sample: false } as any);
  window.addEventListener('error', e => K.errors.push(String(e.message)));
  window.addEventListener('unhandledrejection', e => K.errors.push('rejection: ' + String((e as any).reason)));
  const Orig = window.AudioWorkletNode;
  w.AudioWorkletNode = class extends Orig {
    constructor(ctx: BaseAudioContext, name: string, opts?: AudioWorkletNodeOptions) {
      super(ctx, name, opts);
      if (name === 'idtap-klatt-voice') {
        K.nodes.push(this);
        const post = this.port.postMessage.bind(this.port);
        (this.port as any).postMessage = (m: any, t: any) => {
          const { rows, ...rest } = m;
          K.log.push({ t: ctx.currentTime, ...rest, rowsLen: rows ? rows.length : undefined });
          return post(m, t);
        };
      }
    }
  };
};

// Finds the editor's components in the Vue tree (a production build has no `app._instance`).
const FIND = () => {
  const w = window as any;
  w.__find = (name: string) => {
    const root = (document.querySelector('#app') as any)?._vnode?.component;
    if (!root) return null;
    const stack = [root];
    while (stack.length) {
      const i = stack.pop();
      if (i.type?.name === name) return i.proxy;
      const walk = (v: any) => {
        if (!v || typeof v !== 'object') return;
        if (v.component) stack.push(v.component);
        if (Array.isArray(v.children)) v.children.forEach(walk);
        if (v.suspense?.activeBranch) walk(v.suspense.activeBranch);
      };
      walk(i.subTree);
    }
    return null;
  };
};

const READY = ({ needBuffer, needVoice }: { needBuffer: boolean; needVoice: boolean }) => {
  const w = window as any;
  const ap = w.__find?.('EditorAudioPlayer');
  if (!ap || ap.loading || !ap.$refs.synths || (needVoice && !w.__k.nodes.length)) return false;
  if (needBuffer ? !ap.audioBuffer : !ap.noAudio) return false;
  // every track's synth is built (the vocal one loads the wasm first)
  const s = ap.$refs.synths;
  return !!s.mixNode && ap.instTracks.length > 0 && ap.instTracks.every((_: unknown, i: number) => !!s.synths?.[i]);
};

// Taps, the playhead sampler and the expected-f0 function, once the editor is up.
const ATTACH = async ({ volumes, settle }: { volumes: Record<number, number>; settle: number }) => {
  const w = window as any;
  const ap = (w.__ap = w.__find('EditorAudioPlayer'));
  w.__ed = w.__find('EditorComponent');
  const ac: AudioContext = ap.ac, K = w.__k;
  const src = `class Tap extends AudioWorkletProcessor{process(i){const x=i[0][0];if(x){this.port.postMessage({t:currentTime,x:x.slice()});}return true;}}registerProcessor('tap',Tap);`;
  await ac.audioWorklet.addModule(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
  K.tap = (name: string, node: AudioNode) => {
    const n = new AudioWorkletNode(ac, 'tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
    const z = ac.createGain(); z.gain.value = 0;
    node.connect(n); n.connect(z); z.connect(ac.destination);
    K.cap[name] = { on: false, chunks: [] };
    n.port.onmessage = (e: MessageEvent) => { if (K.cap[name].on) K.cap[name].chunks.push(e.data); };
  };
  // Every synth's Volume slider starts at 0. Set one as the slider does: the control's param, then the node.
  K.setVolume = (instIdx: number, v: number) => {
    const c = ap.synthControls.find((c: any) => c.idx === instIdx);
    // [the control's param, the synth's gain node], per instrument, as InstrumentControl.vue's Volume slider
    const [param, paramName] = 'extGain' in c.params ? ['extGain', 'extGain']
      : 'extSarangiGain' in c.params ? ['extSarangiGain', 'extGain'] : ['outGain', 'outGainNode'];
    c.params[param] = v;
    ap.handleUpdateGainNode({ label: 'Volume', target: v, paramName, instIdx });
  };
  Object.entries(volumes).forEach(([i, v]) => K.setVolume(Number(i), v));
  await new Promise(r => setTimeout(r, settle));       // the sliders ramp
  K.tap('mix', ap.$refs.synths.mixNode);
  if (K.nodes.length) K.tap('voice', K.nodes[K.nodes.length - 1]);
  setInterval(() => { if (K.sample) K.play.push([ac.currentTime, ap.playing ? ap.getCurTime() : -1]); }, 20);
  // Waits on the audio clock, so a slow machine stretches a test instead of moving where things happen:
  // until the playhead reaches `t` (piece seconds), or for `s` seconds of context time.
  K.until = async (t: number) => { while (ap.playing && ap.getCurTime() < t) await new Promise(r => setTimeout(r, 5)); };
  K.wait = async (s: number) => { const end = ac.currentTime + s; while (ac.currentTime < end) await new Promise(r => setTimeout(r, 5)); };
  // seek to `from` and press play; stop: press play again and let the tail ring out
  K.playFrom = async (from: number) => { await w.__ed.updateCurrentTime(from); await ap.togglePlay(); };
  K.pause = async (tail = 0.4) => { await ap.togglePlay(); await K.wait(tail); };
  // f0 and gain every 10 ms from the piece as it is now, as src/ts/klatt/vocalTrack.ts samples them
  // (the built app exposes no module to import)
  K.spec = (k: number) => {
    const piece = ap.piece, trajs = piece.allTrajectories(k, 0), starts = piece.trajStartTimes(k, 0);
    let dur = piece.durTot || 0;
    if (trajs.length) dur = Math.max(dur, starts[starts.length - 1] + trajs[trajs.length - 1].durTot);
    const n = Math.max(Math.ceil(dur * 100) + 1, 2);
    const f0 = new Array(n).fill(0), gain = new Array(n).fill(0), spans: any[] = [];
    trajs.forEach((t: any, i: number) => {
      const s = starts[i], d = t.durTot;
      if (t.id === 12 || !(d > 0)) return;
      spans.push({ start: s, end: s + d });
      const k0 = Math.ceil(s / 0.01 - 1e-9), k1 = Math.min(Math.floor((s + d) / 0.01 + 1e-9), n - 1);
      for (let f = Math.max(k0, 0); f <= k1; f++) {
        const x = Math.min(Math.max((f * 0.01 - s) / d, 0), 1);
        f0[f] = t.compute(x); gain[f] = t.automation ? t.automation.valueAtX(x) : 1;
      }
    });
    return { f0, gain, spans };
  };
};

export type Editor = {
  page: Page;
  net: Net;
  /** console errors and page errors seen so far */
  errors: string[];
  /** errors this editor's test expects */
  allowed: RegExp[];
  /** the vocal track's f0/gain every 10 ms, from the piece in the page */
  spec(track?: number): Promise<Spec>;
  /** run `fn` in the page while capturing the taps, the playhead and the voice messages */
  capture<A>(fn: (arg: A) => unknown, arg?: A): Promise<Capture>;
};

export type OpenOptions = StubOptions & {
  /** Volume sliders by track index (the app starts them all at 0). Default { 0: 1 }: the voice at full. */
  volumes?: Record<number, number>;
  /** ms to wait after setting the volumes, before the test starts (default 200) */
  settle?: number;
  /** extra taps: name -> expression (in the page, with `ap` and `synths`) giving an AudioNode */
  taps?: Record<string, string>;
  /** false: the test keeps the voice from loading, so do not wait for its node */
  voice?: boolean;
  /** console errors this test expects, on top of ALLOWED_ERRORS */
  allowErrors?: RegExp[];
};

/** Console errors that are expected in this setup and harmless, each with its reason. None are needed
 *  today: the editor opens and plays the stubbed piece without logging an error. */
export const ALLOWED_ERRORS: RegExp[] = [];

export async function openEditor(page: Page, baseURL: string, opts: OpenOptions = {}): Promise<Editor> {
  const net = await stubBackend(page.context(), baseURL, opts);
  const errors: string[] = [];
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 400)); });
  page.on('pageerror', e => errors.push('pageerror: ' + String(e).slice(0, 400)));
  page.on('dialog', d => { errors.push('dialog: ' + d.message()); d.dismiss().catch(() => {}); });
  await page.addInitScript(INIT);
  // The router lets /editor through only once the app has set its `userID` cookie, which the nav bar does
  // after `GET session/me`. So land on /logIn (open to all), wait for the cookie, then go to the editor
  // inside the app, as a logged-in user following a link does.
  try {
    await page.goto('/logIn', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => /(^|; )userID=(?!undefined)/.test(document.cookie), null, { timeout: 30_000 });
    await page.evaluate(to => (document.querySelector('#app') as any).__vue_app__.config.globalProperties.$router.push(to),
      `/editor?id=${PIECE_ID}`);
    await page.evaluate(FIND);
    await page.waitForFunction(READY, { needBuffer: opts.withAudio !== false, needVoice: opts.voice !== false }, { timeout: 60_000 });
    await page.evaluate(ATTACH, { volumes: opts.volumes ?? { 0: 1 }, settle: opts.settle ?? 200 });
    for (const [name, expr] of Object.entries(opts.taps ?? {})) {
      await page.evaluate(([name, expr]) => {
        const w = window as any, ap = w.__ap, synths = ap.$refs.synths;
        w.__k.tap(name, new Function('ap', 'synths', `return (${expr});`)(ap, synths));
      }, [name, expr]);
    }
  } catch (e) {
    // say what the page asked for and logged: a missing stub is the usual reason the editor never comes up
    const diag = { url: page.url(), unhandled: net.unhandled, external: net.external, errors, calls: net.calls.map(c => c[0]) };
    throw new Error(`editor did not open: ${String(e).slice(0, 300)}\n${JSON.stringify(diag, null, 1)}`);
  }

  const capture = async <A>(fn: (arg: A) => unknown, arg?: A): Promise<Capture> => {
    await page.evaluate(() => {
      const K = (window as any).__k;
      for (const c of Object.values(K.cap) as any[]) { c.chunks = []; c.on = true; }
      K.play = []; K.sample = true; K.log = [];
    });
    const result = await page.evaluate(fn as any, arg as any);
    const out = await page.evaluate(() => {
      const w = window as any, K = w.__k; K.sample = false;
      const out: any = { sr: w.__ap.ac.sampleRate, play: K.play, log: K.log, errors: K.errors.splice(0) };
      for (const [name, c] of Object.entries(K.cap) as [string, any][]) {
        c.on = false;
        const n = c.chunks.reduce((a: number, ch: any) => a + ch.x.length, 0);
        const x = new Float32Array(n); let o = 0;
        for (const ch of c.chunks) { x.set(ch.x, o); o += ch.x.length; }
        out[name] = { t0: c.chunks.length ? c.chunks[0].t : 0, x: Array.from(x) };
        c.chunks = [];
      }
      return out;
    });
    return { ...out, result } as Capture;
  };

  const editor: Editor = {
    page, net, errors, capture, allowed: opts.allowErrors ?? [],
    spec: (track = 0) => page.evaluate(k => (window as any).__k.spec(k), track),
  };
  opened.push(editor);
  return editor;
}

// editors opened by the running test, checked when it ends
const opened: Editor[] = [];

/** Every test: nothing left this machine, every same-origin request had a stub, and the page logged no
 *  errors beyond the allow-list. */
export function expectClean(ed: Editor) {
  expect(ed.net.external, 'requests to another host').toEqual([]);
  expect(ed.net.unhandled, 'same-origin requests without a stub').toEqual([]);
  const errors = ed.errors.filter(e => ![...ALLOWED_ERRORS, ...ed.allowed].some(r => r.test(e)));
  expect(errors, 'console errors / page errors').toEqual([]);
}

export const test = base.extend<{ editor: Editor; clean: void }>({
  /** the stubbed piece, open in the editor, voice volume at 1 */
  editor: async ({ page, baseURL }, use) => {
    await use(await openEditor(page, baseURL!));
  },
  /** after every test, whatever editors it opened must be clean */
  clean: [async ({}, use) => {
    opened.length = 0;
    await use();
    for (const ed of opened.splice(0)) expectClean(ed);
  }, { auto: true }],
});
export { expect };
