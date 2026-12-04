<template>
</template>
<script lang='ts'>
import { defineComponent, PropType, onMounted, onBeforeUnmount, ref, watch } from 'vue';
import {
  InstrumentTrackType,
} from '@shared/types';
import { Instrument } from '@shared/enums';
import ksURL from '@/audioWorklets/karplusStrong2.worklet.js?url';
import cURL from '@/audioWorklets/chikaris2.worklet.js?url';
import c4URL from '@/audioWorklets/chikaris4.worklet.js?url';
import ssURL from '@/audioWorklets/sarangi.worklet.js?url';
import caURL from '@/audioWorklets/captureAudio.worklet.js?url';
import klattVoiceURL from '@/audioWorklets/klattVoice.worklet.js?url';
import { klattWasm, releaseRowsWorker, VoiceFeed } from '@/ts/klatt/voice';
import { vocalTrackSpec } from '@/ts/klatt/vocalTrack';
import { 
  Piece, 
  Trajectory, 
  Phrase
} from '@model';
import {
  getStarts, 
  getEnds,
} from '@/ts/utils'
import { v4 as uuidv4 } from 'uuid';
import { WoodblockSynth } from '@/synths/woodblock';
import {
  LoopSourceNode,
  ChikariNodeType,
  PluckNodeType,
  SarangiNodeType,
  CaptureNodeType,
  KlattNodeType,
  ParamName,
  SynthControl,
  SitarSynthControl,
  SarangiSynthControl,
  KlattSynthControl,
  SynthType,
  SitarSynthType,
  SarangiSynthType,
  KlattSynthType,
  BurstOption,
  ChikariStrum,
} from '@shared/types';


export default defineComponent({
  name: 'Synths',
  props: {
    ac: {
      type: AudioContext,
      required: true
    },
    instTracks: {
      type: Array as PropType<InstrumentTrackType[]>,
      required: true
    },
    piece: {
      type: Object as PropType<Piece>,
      required: true
    },
    controls: {
      type: Array as PropType<SynthControl[]>,
      required: true
    },
    gainVal: {
      type: Number,
      required: true
    },
    curPlayTime: {
      type: Number,
      required: true
    },
    transposition: {
      type: Number,
      required: true
    },
    uniformVowel: {
      type: Boolean,
      required: true
    }
  },
  setup(props, { emit }) {
    const bursts: { [key: string]: AudioBufferSourceNode } = {};
    const now = () => props.ac.currentTime;
    const mixNode = props.ac.createGain()
    mixNode.gain.setValueAtTime(props.gainVal, now());
    mixNode.connect(props.ac.destination);

    // set up metronome gain and woodblock synths
    const metroGain = props.ac.createGain()
    const metroToggle = props.ac.createGain()
    // Initialize gains explicitly (default is 1, but be explicit for clarity)
    metroGain.gain.setValueAtTime(0.5, props.ac.currentTime);
    metroToggle.gain.setValueAtTime(1, props.ac.currentTime);
    metroGain.connect(metroToggle).connect(mixNode)

    const woodblock = new WoodblockSynth(props.ac, metroGain);
    
    const synths: SynthType[] = [];
    const lagTime = 0.025;
    // the voice's output level in the mix (its rows carry the trajectories' loudness)
    let playFrom = 0;           // the playhead the current playback was started from (playAllTrajs)
    const KLATT_LEVEL = 0.12;   // the old klatt-syn chain's level (equal rms on two real pieces)
    const firstEnvelopes: Float32Array[] = [];
    const firstLPEnvelopes: Float32Array[] = [];
    const endRecTime = ref(0);
    // bursts
    const sendBurst = (option: BurstOption) => {
      const sr = props.ac.sampleRate;
      const whiteNoise = () => Math.random() * 2 - 1;
      option.atk = option.atk ?? 0.05;
      option.amp = option.amp ?? 1;
      option.dur = option.dur ?? 0.01;
      option.amp *= 2;

      const bufSize = sr * option.dur;
      const attackSize = sr * option.atk;
      const noiseBuf = props.ac.createBuffer(1, bufSize, sr);
      const out = noiseBuf.getChannelData(0);
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < bufSize; i++) {
        const white = whiteNoise();
        b0 = 0.99886 * b0 + white * 0.0555179;
        b1 = 0.99332 * b1 + white * 0.0750759;
        b2 = 0.96900 * b2 + white * 0.1538520;
        b3 = 0.86650 * b3 + white * 0.3104856;
        b4 = 0.55000 * b4 + white * 0.5329522;
        b5 = -0.7616 * b5 - white * 0.0168980;
        out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
        b6 = white * 0.115926;
      }
      for (let i = 0; i < attackSize; i++) {
        out[i] *= i / attackSize;
      }
      for (let i = 0; i < bufSize; i++) {
        out[i] *= option.amp;
      }
      const bufferSourceNode = props.ac.createBufferSource();
      const uId = uuidv4();
      bursts[uId] = bufferSourceNode;
      bufferSourceNode.buffer = noiseBuf;
      if (option.highpassFreq !== undefined) {
        const hpNode = props.ac.createBiquadFilter();
        hpNode.type = 'highpass';
        hpNode.frequency.value = option.highpassFreq;
        bufferSourceNode.connect(hpNode);
        hpNode.connect(option.to);
      } else {
        bufferSourceNode.connect(option.to);
      }
      bufferSourceNode.start(option.when);
      bufferSourceNode.onended = () => {
        bufferSourceNode.disconnect();
        delete bursts[uId];
      };
    };

    const cancelBursts = (when?: number) => {
      if (when === undefined) when = now();
      Object.values(bursts).forEach(burst => {
        burst.stop(when);
      });
    };

    // chikari strum function
    const sendChikariStrum = (strum: ChikariStrum, to: ChikariNodeType) => {
      // Send bursts with progressive delays for enabled strings only
      // This approach avoids pops by simply not exciting strings that should be muted
      let delayOffset = 0;
      strum.strings.forEach((enabled, index) => {
        if (enabled && index < 4) {
          sendBurst({ 
            when: strum.when + delayOffset, 
            to, 
            atk: 0.025, 
            amp: strum.baseAmp 
          });
          delayOffset += strum.strumDelay;
        }
      });
    };

    // Helper function to create a chikari strum with specified strings
    const createChikariStrum = (
      strings: boolean[],
      when: number,
      strumDelay: number = 0.0025,
      baseAmp: number = 0.2
    ): ChikariStrum => {
      return {
        strings,
        strumDelay,
        baseAmp,
        when
      };
    };

    // spawn Synths
    const spawnSitar = async (control: SitarSynthControl): Promise<SitarSynthType> => {
      if (control.inst !== Instrument.Sitar) {
        throw new Error('spawnSitar called with non-Sitar control');
      }
      try {
        // load audio worklets
        await props.ac.audioWorklet.addModule(ksURL);
        await props.ac.audioWorklet.addModule(cURL);
        await props.ac.audioWorklet.addModule(c4URL);

        // initialize nodes
        const sitarNode = new AudioWorkletNode(props.ac, 'karplusStrong') as 
          PluckNodeType;
        const jorNode = new AudioWorkletNode(props.ac, 'karplusStrong') as 
          PluckNodeType;                                                // NEW: jor string node
        const sDCOffsetNode = props.ac.createBiquadFilter();
        const lpNode = props.ac.createBiquadFilter();
        const intSitarGainNode = props.ac.createGain();
        const intJorGainNode = props.ac.createGain();                  // NEW: internal jor gain
        const extSitarGainNode = props.ac.createGain();
        const mixChikariNode = props.ac.createGain();
        const intChikariGainNode = props.ac.createGain();
        const extChikariGainNode = props.ac.createGain();
        const outGainNode = props.ac.createGain();
        const mainStringsSubmix = props.ac.createGain();                 // NEW: submix for main + jor for capture
        const cOpt = { numberOfInputs: 1, numberOfOutputs: 2 };
        const chikariNode = new AudioWorkletNode(props.ac, 'chikaris4', cOpt) as 
          ChikariNodeType;
        const cDCOffsetNode = props.ac.createBiquadFilter();
        const capOpts = { numberOfInputs: 2, numberOfOutputs: 0 };
        const capture = new AudioWorkletNode(props.ac, 'captureAudio', capOpts) as 
          CaptureNodeType;
        const sitarLoopSourceNode = props.ac.createBufferSource();
        const jorLoopSourceNode = props.ac.createBufferSource();        // NEW: jor loop source
        const chikariLoopSourceNode = props.ac.createBufferSource();
        const sitarLoopGainNode = props.ac.createGain();
        const jorLoopGainNode = props.ac.createGain();                   // NEW: jor loop gain
        const chikariLoopGainNode = props.ac.createGain();
        const sonifyNode = props.ac.createGain();

        // map parameters
        sitarNode.frequency = sitarNode.parameters.get('Frequency');
        sitarNode.cutoff = sitarNode.parameters.get('Cutoff');
        jorNode.frequency = jorNode.parameters.get('Frequency');              // NEW: jor parameters
        jorNode.cutoff = jorNode.parameters.get('Cutoff');
        chikariNode.freq0 = chikariNode.parameters.get('freq0');
        chikariNode.freq1 = chikariNode.parameters.get('freq1');
        chikariNode.freq2 = chikariNode.parameters.get('freq2');
        chikariNode.freq3 = chikariNode.parameters.get('freq3');
        chikariNode.cutoff = chikariNode.parameters.get('Cutoff');
        chikariNode.stringGain0 = chikariNode.parameters.get('stringGain0');
        chikariNode.stringGain1 = chikariNode.parameters.get('stringGain1');
        chikariNode.stringGain2 = chikariNode.parameters.get('stringGain2');
        chikariNode.stringGain3 = chikariNode.parameters.get('stringGain3');
        capture.bufferSize = capture.parameters.get('BufferSize');
        capture.active = capture.parameters.get('Active');
        capture.cancel = capture.parameters.get('Cancel');

        // set parameters
        sDCOffsetNode.type = 'highpass';
        sDCOffsetNode.frequency.value = 5
        cDCOffsetNode.type = 'highpass';
        cDCOffsetNode.frequency.value = 5;
        lpNode.type = 'lowpass';
        const fund = props.piece.raga.fundamental;
        lpNode.frequency.value = fund * 2 ** 3
        sitarNode.cutoff!.value = control.params.dampen!
        outGainNode.gain.value = control.params.outGain! * 0.707;            // -3dB compensation
        intSitarGainNode.gain.value = 0;
        intJorGainNode.gain.value = 0;                                        // NEW: jor starts at 0
        extSitarGainNode.gain.value = control.params.extSitarGain!;
        mixChikariNode.gain.value = 1;
        intChikariGainNode.gain.value = 0;
        extChikariGainNode.gain.value = control.params.extChikariGain!;
        chikariNode.cutoff!.value = 0.7;
        sitarLoopGainNode.gain.value = 0;
        jorLoopGainNode.gain.value = 0;                                      // NEW: jor loop gain
        chikariLoopGainNode.gain.value = 0;
        sitarLoopSourceNode.loop = true;
        jorLoopSourceNode.loop = true;                                       // NEW: jor loop source
        chikariLoopSourceNode.loop = true;
        chikariNode.freq0!.value = control.params.chikariFreq0!;
        chikariNode.freq1!.value = control.params.chikariFreq1!;
        chikariNode.freq2!.value = control.params.chikariFreq2 || 110;
        chikariNode.freq3!.value = control.params.chikariFreq3 || 110;
        chikariNode.stringGain0!.value = 1.0;
        chikariNode.stringGain1!.value = 1.0;
        chikariNode.stringGain2!.value = control.params.chikariFreq2 ? 1.0 : 0;
        chikariNode.stringGain3!.value = control.params.chikariFreq3 ? 1.0 : 0;

        // Configure strum order: sorted low-to-high by frequency
        const chikariFreqs = [
          control.params.chikariFreq0!,
          control.params.chikariFreq1!,
          control.params.chikariFreq2 || 0,
          control.params.chikariFreq3 || 0,
        ];
        const strumStep = Math.round(2 ** -9 * props.ac.sampleRate); // ~2ms per string
        const sortedIndices = chikariFreqs
          .map((f, i) => ({ freq: f, idx: i }))
          .filter(e => e.freq > 0)
          .sort((a, b) => a.freq - b.freq)
          .map(e => e.idx);
        const delays = [0, 0, 0, 0];
        sortedIndices.forEach((strIdx, order) => {
          delays[strIdx] = strumStep * order;
        });
        chikariNode.port.postMessage({ type: 'setStrumDelays', delays });

        sonifyNode.gain.value = props.instTracks[control.idx].sounding ? 1 : 0;

        // connect nodes - main sitar string
        sitarNode
          .connect(sDCOffsetNode)
          .connect(lpNode)
          .connect(intSitarGainNode)
          .connect(extSitarGainNode)
          .connect(outGainNode)
          .connect(sonifyNode)
          .connect(mixNode);
        // NEW: jor string routing (bypasses filters, shares external gain)
        jorNode
          .connect(intJorGainNode)
          .connect(extSitarGainNode);                                     // converges at shared external gain
        
        // NEW: Connect both strings to submix for capture
        intSitarGainNode.connect(mainStringsSubmix);
        intJorGainNode.connect(mainStringsSubmix);
        chikariNode.connect(mixChikariNode, 0);
        chikariNode.connect(mixChikariNode, 1);
        mixChikariNode
          .connect(cDCOffsetNode)
          .connect(intChikariGainNode)
          .connect(extChikariGainNode)
          .connect(outGainNode);
        sitarLoopSourceNode
          .connect(sitarLoopGainNode)
          .connect(extSitarGainNode);
        jorLoopSourceNode                                                 // NEW: jor loop connections
          .connect(jorLoopGainNode)
          .connect(extSitarGainNode);                                     // shares sitar external gain
        chikariLoopSourceNode
          .connect(chikariLoopGainNode)
          .connect(extChikariGainNode);

        return {
          sitarNode,
          jorNode,                                                        // NEW
          chikariNode,
          sDCOffsetNode,
          lpNode,
          intSitarGainNode,
          intJorGainNode,                                                 // NEW
          intChikariGainNode,
          extChikariGainNode,
          outGainNode,
          extSitarGainNode,
          mainStringsSubmix,                                              // NEW
          idx: control.idx,
          sitarLoopSourceNode,
          jorLoopSourceNode,                                              // NEW
          chikariLoopSourceNode,
          capture,
          sitarLoopGainNode,
          jorLoopGainNode,                                                // NEW
          chikariLoopGainNode,
          sonifyNode
        }
      } catch (e) {
        throw new Error('Error adding Karplus-Strong module');
      }
    };
    const spawnSarangi = async (
      control: SarangiSynthControl
    ): Promise<SarangiSynthType> => {
      if (control.inst !== Instrument.Sarangi) {
        throw new Error('spawnSarangi called with non-Sarangi control');
      }
      try {
        // load audio worklets
        await props.ac.audioWorklet.addModule(ssURL);

        // initialize nodes
        const sarangiNode = new AudioWorkletNode(props.ac, 'sarangi') as 
          SarangiNodeType;
        const secondNode = new AudioWorkletNode(props.ac, 'sarangi') as 
          SarangiNodeType;                                                // NEW: second string node
        const intGain = props.ac.createGain();
        const intSecondGain = props.ac.createGain();                      // NEW: second string internal gain
        const mainStringsSubmix = props.ac.createGain();                  // NEW: submix for main + second for capture
        const extGain = props.ac.createGain();
        const capOpts = { numberOfInputs: 2, numberOfOutputs: 0 };
        const capture = new AudioWorkletNode(props.ac, 'captureAudio', capOpts) as 
        CaptureNodeType;
        const sarangiLoopSourceNode = props.ac.createBufferSource();
        const sarangiLoopGainNode = props.ac.createGain();
        const sonifyNode = props.ac.createGain();
        
        // map parameters
        sarangiNode.freq = sarangiNode.parameters.get('Frequency');
        sarangiNode.bowGain = sarangiNode.parameters.get('BowGain');
        sarangiNode.gain = sarangiNode.parameters.get('Gain');
        secondNode.freq = secondNode.parameters.get('Frequency');         // NEW: second string parameters
        secondNode.bowGain = secondNode.parameters.get('BowGain');
        secondNode.gain = secondNode.parameters.get('Gain');
        capture.bufferSize = capture.parameters.get('BufferSize');
        capture.active = capture.parameters.get('Active');
        capture.cancel = capture.parameters.get('Cancel');

        // set parameters
        sarangiNode.bowGain!.value = 0;
        sarangiNode.gain!.value = 1;
        secondNode.bowGain!.value = 0;                                    // NEW: second string parameters
        secondNode.gain!.value = 1;
        intGain.gain.value = 0;
        intSecondGain.gain.value = 0;                                     // NEW: second string internal gain
        extGain.gain.value = control.params.extSarangiGain!;
        sarangiLoopGainNode.gain.value = 0;
        sarangiLoopSourceNode.loop = true;
        sonifyNode.gain.value = props.instTracks[control.idx].sounding ? 1 : 0;

        // connect nodes - main string
        sarangiNode
          .connect(intGain)
          .connect(mainStringsSubmix);                                    // NEW: connect to submix first
        // NEW: second string routing
        secondNode
          .connect(intSecondGain)
          .connect(mainStringsSubmix);                                    // NEW: connect to submix first
        
        // NEW: submix connects to external gain (for user volume control)
        mainStringsSubmix.connect(extGain);
        
        // Final routing to mix
        extGain
          .connect(sonifyNode)
          .connect(mixNode);
        
        // Loop source connects to external gain (after submix)
        sarangiLoopSourceNode
          .connect(sarangiLoopGainNode)
          .connect(extGain);

        return {
          sarangiNode,
          secondNode,                                                     // NEW
          intGain,
          intSecondGain,                                                  // NEW
          mainStringsSubmix,                                              // NEW: submix for mixed capture
          extGain,
          idx: control.idx,
          capture, 
          sarangiLoopSourceNode,
          sarangiLoopGainNode,
          sonifyNode
        }
      } catch (e) {
        throw new Error('Error adding Sarangi module');
      }
    };

    // The vocal voice: IDTAP's Klatt voice (HAI-Res/idtap-klatt) from wasm in an AudioWorklet. Its rows are
    // computed from the piece on play (src/ts/klatt), so a vocal track sings its vowels, consonants and
    // syllable tier the way the Python client and the Swift app do.
    const spawnKlatt = async (
      control: KlattSynthControl
    ): Promise<KlattSynthType> => {
      // If the voice cannot be loaded the track is left silent (node: null) and the other synths still mount.
      let kn: KlattNodeType | null = null;
      try {
        const [wasm] = await Promise.all([
          klattWasm(),
          props.ac.audioWorklet.addModule(klattVoiceURL),
        ]);
        kn = new AudioWorkletNode(props.ac, 'idtap-klatt-voice', {
          numberOfInputs: 0,
          outputChannelCount: [1],
          processorOptions: { wasm },
        }) as KlattNodeType;
        kn.onprocessorerror = e => console.error('Klatt voice processor', e);
      } catch (e) {
        console.error('Klatt voice not loaded: the vocal track will be silent', e);
        kn = null;
      }
      try {
        const envGain = props.ac.createGain();
        const intGain = props.ac.createGain();
        const extGain = props.ac.createGain();
        const capture = new AudioWorkletNode(props.ac, 'captureAudio') as
          CaptureNodeType;
        const klattLoopSourceNode = props.ac.createBufferSource();
        const klattLoopGainNode = props.ac.createGain();
        const sonifyNode = props.ac.createGain();
        capture.bufferSize = capture.parameters.get('BufferSize');
        capture.active = capture.parameters.get('Active');
        capture.cancel = capture.parameters.get('Cancel');

        envGain.gain.value = KLATT_LEVEL;
        intGain.gain.value = 0;
        extGain.gain.value = control.params.extGain!;
        klattLoopGainNode.gain.value = 0;
        klattLoopSourceNode.loop = true;

        if (kn) kn.connect(envGain);
        envGain
          .connect(intGain)
          .connect(extGain)
          .connect(sonifyNode)
          .connect(mixNode);
        klattLoopSourceNode
          .connect(klattLoopGainNode)
          .connect(extGain);

        const synth: KlattSynthType = {
          node: kn,
          envGain,
          intGain,
          extGain,
          idx: control.idx,
          capture,
          klattLoopSourceNode,
          klattLoopGainNode,
          sonifyNode,
          feed: kn ? new VoiceFeed(kn.port) : null,
        };
        // compute the rows now so the first play starts at once
        sendKlattRows(synth);
        return synth;
      } catch (e) {
        console.error('Error adding Klatt module');
        throw e
      }
    };
    const klattTrack = (synth: KlattSynthType) =>
      vocalTrackSpec(props.piece, synth.idx, { uniformVowel: props.uniformVowel });
    // Has the node take the rows of the piece as it is now (unless it has them) and returns their id. The
    // track is rebuilt from the piece each time: edits are direct writes all over the editor and nothing
    // counts them, so comparing the track itself is the only reliable way to tell that it changed.
    const sendKlattRows = (synth: KlattSynthType) => {
      if (!synth.feed) return -1;
      try {
        const track = klattTrack(synth);
        const r = synth.feed.rows(JSON.stringify(track), track.seed);
        r.done.catch(e => console.error('Klatt voice rows', e));
        return r.id;
      } catch (e) {
        console.error('Klatt voice rows', e);
        return -1;
      }
    };

    // initialize Capture
    const initializeSitarCapture = (synth: SitarSynthType) => {
      synth.mainStringsSubmix.connect(synth.capture, 0, 0);  // Connect submix (main + jor) to input 0
      synth.intChikariGainNode.connect(synth.capture, 0, 1);
      synth.capture.port.onmessage = e => {
        const realNow = now();
        const sitarArr = new Float32Array(e.data[0]);
        const sr = props.ac.sampleRate;
        const sitarBuffer = props.ac.createBuffer(1, sitarArr.length, sr);
        sitarBuffer.copyToChannel(sitarArr, 0);
        const chikariArr = new Float32Array(e.data[1]);
        const chikariBuffer = props.ac.createBuffer(1, chikariArr.length, sr);
        chikariBuffer.copyToChannel(chikariArr, 0);
        let offset = realNow - endRecTime.value;
        if (offset < 0) offset = 0;
        synth.sitarLoopSourceNode.buffer = sitarBuffer;
        synth.sitarLoopSourceNode.start(realNow, offset);
        synth.sitarLoopSourceNode.playing = true;
        synth.chikariLoopSourceNode.buffer = chikariBuffer;
        synth.chikariLoopSourceNode.start(realNow, offset);
        synth.chikariLoopSourceNode.playing = true;
      }
    };
    const initializeSarangiCapture = (synth: SarangiSynthType) => {
      synth.mainStringsSubmix.connect(synth.capture, 0, 0);  // Connect submix (main + second) to input 0
      const emptyGainNode = props.ac.createGain();
      emptyGainNode.gain.value = 0;
      emptyGainNode.connect(synth.capture, 0, 1);
      synth.capture.port.onmessage = e => {
        const realNow = now();
        const arr = new Float32Array(e.data[0]);
        const sr = props.ac.sampleRate;
        const buffer = props.ac.createBuffer(1, arr.length, sr);
        buffer.copyToChannel(arr, 0);
        let offset = realNow - endRecTime.value;
        if (offset < 0) offset = 0;
        synth.sarangiLoopSourceNode.buffer = buffer;
        synth.sarangiLoopSourceNode.start(realNow, offset);
        synth.sarangiLoopSourceNode.playing = true;
      }
    };
    const initializeKlattCapture = (synth: KlattSynthType) => {
      synth.envGain.connect(synth.capture, 0, 0);
      synth.capture.port.onmessage = e => {
        const realNow = now();
        const arr = new Float32Array(e.data[0]);
        const sr = props.ac.sampleRate;
        const buffer = props.ac.createBuffer(1, arr.length, sr);
        buffer.copyToChannel(arr, 0);
        let offset = realNow - endRecTime.value;
        if (offset < 0) offset = 0;
        synth.klattLoopSourceNode.buffer = buffer;
        synth.klattLoopSourceNode.start(realNow, offset);
        synth.klattLoopSourceNode.playing = true;
      }
    };

    const scheduleMetronome = () => {
      const realNow = now();
      props.piece.meters.forEach(m => {
        // Calculate vibhag beat indices from hierarchy
        // For Tintal [[4,4,4,4], 4]: vibhag at 0, 4, 8, 12
        // For Jhoomra [[3,4,3,4], 4]: vibhag at 0, 3, 7, 10
        const vibhagIndices = new Set<number>();
        let matrasPerCycle = 0;

        // Get the vibhag structure - either from hierarchy[0] if it's an array,
        // or from the tala preset if this is a tala meter
        let vibhagStructure: number[] | null = null;
        if (Array.isArray(m.hierarchy[0])) {
          vibhagStructure = m.hierarchy[0] as number[];
        } else if (m.talaName && Meter.talaPresets[m.talaName]) {
          const preset = Meter.talaPresets[m.talaName];
          if (Array.isArray(preset.hierarchy[0])) {
            vibhagStructure = preset.hierarchy[0] as number[];
          }
        }

        if (vibhagStructure) {
          let cumSum = 0;
          vibhagIndices.add(0);
          for (const v of vibhagStructure) {
            cumSum += v;
            vibhagIndices.add(cumSum);
          }
          matrasPerCycle = cumSum;
        }

        // Filter to matra-level pulses only (lowestLayer === 0)
        // and track their index within the cycle
        let matraIdx = 0;
        m.allPulses
          .filter(p => p.lowestLayer === 0)
          .forEach(pulse => {
            if (pulse.realTime >= playFrom) {
              const when = realNow + pulse.realTime - playFrom;
              const indexInCycle = matrasPerCycle > 0 ? matraIdx % matrasPerCycle : 0;
              if (vibhagIndices.has(indexInCycle)) {
                // Lower, fuller click for vibhag
                woodblock.scheduleAttack(when, 600, 0.6);
              } else {
                // Higher, shorter click for matra
                woodblock.scheduleAttack(when, 900, 0.4);
              }
            }
            matraIdx++;
          })
      })
    };

    const cancelMetronome = () => {
      woodblock.cancelScheduled();
    };


    // play Trajectories, from the playhead `from`. The caller passes it: `props.curPlayTime` is refreshed
    // only when the parent re-renders, so straight after a seek during playback it is still the old place.
    const playAllTrajs = (from?: number) => {
      playFrom = from ?? props.curPlayTime;
      props.instTracks.forEach((track, idx) => {
        if (track.inst === Instrument.Sitar) {
          playSitarTrajs(synths[idx] as SitarSynthType);
        } else if (track.inst === Instrument.Sarangi) {
          playSarangiTrajs(synths[idx] as SarangiSynthType);
        } else if ([Instrument.Vocal_M, Instrument.Vocal_F].includes(track.inst)) {
          playKlattTrajs(synths[idx] as KlattSynthType);
        }
      })
      scheduleMetronome();
    };
    const playSitarArticulations = (
        traj: Trajectory, 
        startTime: number, 
        to: PluckNodeType
      ) => {
      const arts = traj.articulations;
      if (traj.id !== 12) {
        const keys = Object.keys(arts);
        const plucks = keys.filter(k => arts[k].name === 'pluck');
        const hammerOffs = keys.filter(k => arts[k].name === 'hammer-off');
        const hammerOns = keys.filter(k => arts[k].name === 'hammer-on');
        const slides = keys.filter(k => arts[k].name === 'slide');
        const dampens = keys.filter(k => arts[k].name === 'dampen');
        plucks.forEach(time => {
          const when = startTime + Number(time) * traj.durTot;
          sendBurst({ when, to, amp: 0.5 })
        });
        hammerOffs.forEach(time => {
          const when = startTime + Number(time) * traj.durTot;
          sendBurst({ when, to, amp: 0.5 })
        });
        hammerOns.forEach(time => {
          const when = startTime + Number(time) * traj.durTot;
          sendBurst({ when, to, amp: 0.3 })
        });
        slides.forEach(time => {
          const when = startTime + Number(time) * traj.durTot;
          sendBurst({ when, to, amp: 0.1 })
        });
        dampens.forEach(time => {
          const when = startTime + Number(time) * traj.durTot;
          const curVal = to.cutoff!.value;
          const durs = [lagTime, 0.025, 0.005];
          const times = Array(durs.length + 1).fill(0).map((_, i) => {
            return when + durs.slice(0, i).reduce((a, b) => a + b, 0)
          });
          to.cutoff!.setValueAtTime(curVal, times[0]);
          to.cutoff!.linearRampToValueAtTime(0, times[1]);
          to.cutoff!.setValueAtTime(0, times[2]);
          to.cutoff!.linearRampToValueAtTime(curVal, times[3]);
        })
      }
    }
    const playSitarFreqContour = (
        traj: Trajectory, 
        startTime: number,
        synth: SitarSynthType,
        first: boolean,
      ) => {
      const node = synth.sitarNode;
      const lpNode = synth.lpNode;
      const track = synth.idx;
      const valueDur = 0.02;
      const endTime = startTime + traj.durTot;
      const valueCt = Math.round((endTime - startTime) / valueDur);
      const freq = node.frequency !;
      const lpFreq = lpNode.frequency!;
      const verySmall = 0.000000000001;
      if (first) {
        const offset = startTime < now() ? now() - startTime : 0;
        const start = startTime + offset;
        const duration = endTime - start - verySmall;
        if (duration < 0) {
          throw new Error('Negative duration');
        }
        freq.setValueCurveAtTime(firstEnvelopes[track], start, duration);
        lpFreq.setValueCurveAtTime(firstLPEnvelopes[track], start, duration);
      } else {
        const env = new Float32Array(valueCt);
        const lpEnv = new Float32Array(valueCt);
        const transp = 2 ** (props.transposition / 1200);
        for (let i = 0; i < valueCt; i++) {
          env[i] = transp * traj.compute(i / (valueCt - 1));
          lpEnv[i] = transp * traj.compute(i / (valueCt - 1)) * 2 ** 3;
        }
        const duration = endTime - startTime - verySmall;
        if (duration < 0) {
          throw new Error('Negative duration');
        }
        freq.setValueCurveAtTime(env, startTime, duration);
        lpFreq.setValueCurveAtTime(lpEnv, startTime, duration);
      }
    }
    // NEW: Jor string frequency contour (bypasses filters)
    const playSitarJorFreqContour = (
        traj: Trajectory, 
        startTime: number,
        synth: SitarSynthType,
        first: boolean,
      ) => {
      const node = synth.jorNode;  // Uses jor node instead of main sitar node
      const track = synth.idx;
      const valueDur = 0.02;
      const endTime = startTime + traj.durTot;
      const valueCt = Math.round((endTime - startTime) / valueDur);
      const freq = node.frequency!;  // Same as main sitar frequency parameter
      const verySmall = 0.000000000001;
      if (first) {
        const offset = startTime < now() ? now() - startTime : 0;
        const start = startTime + offset;
        const duration = endTime - start - verySmall;
        if (duration < 0) {
          throw new Error('Negative duration');
        }
        // Use same envelope but for jor string
        freq.setValueCurveAtTime(firstEnvelopes[track], start, duration);
      } else {
        const env = new Float32Array(valueCt);
        const transp = 2 ** (props.transposition / 1200);
        for (let i = 0; i < valueCt; i++) {
          env[i] = transp * traj.compute(i / (valueCt - 1));
        }
        const duration = endTime - startTime - verySmall;
        if (duration < 0) {
          throw new Error('Negative duration');
        }
        freq.setValueCurveAtTime(env, startTime, duration);
      }
    }
    const playSitarTrajs = (synth: SitarSynthType) => {
      const realNow = now();
      const fundamental = props.piece.raga.fundamental;
      
      // Main string gains
      synth.intSitarGainNode.gain.setValueAtTime(0, realNow);
      synth.intSitarGainNode.gain.linearRampToValueAtTime(1, realNow + lagTime);
      synth.intChikariGainNode.gain.setValueAtTime(0, realNow);
      synth.intChikariGainNode.gain.linearRampToValueAtTime(1, realNow + lagTime);
      
      // Main string trajectories
      const mainTrajs = props.piece.allTrajectories(synth.idx, 0);
      const mainStarts = getStarts(mainTrajs.map(t => t.durTot));
      const mainStartIdx = mainStarts.findIndex(s => s >= playFrom);
      const remainingMainTrajs = mainTrajs.slice(mainStartIdx);
      remainingMainTrajs.forEach((traj, tIdx) => {
        const i = tIdx + mainStartIdx;
        if (traj.id !== 12) {
          const startTime = realNow + mainStarts[i] - playFrom;
          playSitarArticulations(traj, startTime, synth.sitarNode);
          playSitarFreqContour(traj, startTime, synth, i === 0);
        }
      });

      // NEW: Jor string - check for non-silent content
      const jorTrajs = props.piece.allTrajectories(synth.idx, 1);
      const hasJorContent = jorTrajs.some(traj => traj.id !== 12);
      
      if (hasJorContent) {
        // Set up jor gain ramping (same pattern as main)
        synth.intJorGainNode.gain.setValueAtTime(0, realNow);
        synth.intJorGainNode.gain.linearRampToValueAtTime(1, realNow + lagTime);
        
        // Play jor trajectories
        const jorStarts = getStarts(jorTrajs.map(t => t.durTot));
        const jorStartIdx = jorStarts.findIndex(s => s >= playFrom);
        const remainingJorTrajs = jorTrajs.slice(jorStartIdx);
        remainingJorTrajs.forEach((traj, tIdx) => {
          const i = tIdx + jorStartIdx;
          if (traj.id !== 12) {
            const startTime = realNow + jorStarts[i] - playFrom;
            playSitarArticulations(traj, startTime, synth.jorNode);
            playSitarJorFreqContour(traj, startTime, synth, i === 0);
          }
        });
      }
      // chikaris
      
      props.piece.phraseGrid[synth.idx].forEach((phrase: Phrase, pIdx: number) => {
        Object.keys(phrase.chikaris).forEach((key) => {
          const time = realNow + phrase.startTime! + Number(key) - playFrom;
          if (time >= realNow) {
            // Default to all 4 strings - can be customized based on chikari data
            const strum = createChikariStrum([true, true, true, true], time);
            sendChikariStrum(strum, synth.chikariNode);
          }
        })
      })
    };
    const playSarangiTraj = (
      traj: Trajectory,
      startTime: number,
      synth: SarangiSynthType,
      fromSil = false,
      toSil = false
    ) => {
      const valueDur = 0.02;
      const durTot = traj.durTot;
      const valueCt = Math.round(durTot / valueDur);
      const freq = synth.sarangiNode.freq!;
      const bowGain = synth.sarangiNode.bowGain!;
      const verySmall = 0.000000000001;
      const env = new Float32Array(valueCt);
      const gainEnv = traj.automation!.generateValueCurve(valueDur, durTot);
      const transp = 2 ** (props.transposition / 1200);
      for (let i = 0; i < valueCt; i++) {
        env[i] = transp * traj.compute(i / (valueCt - 1));
      }
      const duration = durTot - verySmall;
      
      // Schedule bowGain ramps first, before the main curves
      if (fromSil) {
        bowGain.setValueAtTime(0, startTime - 0.001);  // Start slightly before to avoid overlap
        bowGain.linearRampToValueAtTime(0.5, startTime + 0.01);
      }
      if (toSil) {
        bowGain.setValueAtTime(0.5, startTime + durTot - 0.01);
        bowGain.linearRampToValueAtTime(0, startTime + durTot);
      }
      
      // Then schedule the main curves
      freq.setValueCurveAtTime(env, startTime, duration);
      synth.sarangiNode.gain!.setValueCurveAtTime(gainEnv, startTime, duration);
    };
    // NEW: Second string playback for Sarangi  
    const playSarangiSecondTraj = (
      traj: Trajectory,
      startTime: number,
      synth: SarangiSynthType,
      fromSil = false,
      toSil = false
    ) => {
      const valueDur = 0.02;
      const durTot = traj.durTot;
      const valueCt = Math.round(durTot / valueDur);
      const freq = synth.secondNode.freq!;  // Use second string node
      const bowGain = synth.secondNode.bowGain!;
      const verySmall = 0.000000000001;
      const env = new Float32Array(valueCt);
      const gainEnv = traj.automation!.generateValueCurve(valueDur, durTot);
      const transp = 2 ** (props.transposition / 1200);
      for (let i = 0; i < valueCt; i++) {
        env[i] = transp * traj.compute(i / (valueCt - 1));
      }
      const duration = durTot - verySmall;
      
      // Schedule bowGain ramps first, before the main curves
      if (fromSil) {
        bowGain.setValueAtTime(0, startTime - 0.001);  // Start slightly before to avoid overlap
        bowGain.linearRampToValueAtTime(0.5, startTime + 0.01);
      }
      if (toSil) {
        bowGain.setValueAtTime(0.5, startTime + durTot - 0.01);
        bowGain.linearRampToValueAtTime(0, startTime + durTot);
      }
      
      // Then schedule the main curves
      freq.setValueCurveAtTime(env, startTime, duration);
      synth.secondNode.gain!.setValueCurveAtTime(gainEnv, startTime, duration);  // Use gain, not bowGain for automation
    };
    const playSarangiTrajs = (synth: SarangiSynthType) => {
      const realNow = now();
      
      // Main string gains
      synth.intGain.gain.setValueAtTime(0, realNow);
      synth.intGain.gain.linearRampToValueAtTime(1, realNow + lagTime);
      
      // Main string trajectories
      const mainTrajs = props.piece.allTrajectories(synth.idx, 0);
      const mainStarts = getStarts(mainTrajs.map(t => t.durTot));
      const mainStartIdx = mainStarts.findIndex(s => s >= playFrom);
      const remainingMainTrajs = mainTrajs.slice(mainStartIdx);
      remainingMainTrajs.forEach((traj, tIdx) => {
        const i = tIdx + mainStartIdx;
        if (traj.id !== 12) {
          const st = realNow + mainStarts[i] - playFrom;
          const lastTraj = remainingMainTrajs[tIdx - 1];
          const fromSil = tIdx === 0 || !lastTraj || lastTraj.id === 12;
          const last = tIdx === remainingMainTrajs.length - 1;
          const toSil = last || remainingMainTrajs[tIdx + 1].id === 12;
          playSarangiTraj(traj, st, synth, fromSil, toSil);
        }
      });

      // NEW: Second string - check for non-silent content
      const secondTrajs = props.piece.allTrajectories(synth.idx, 1);
      const hasSecondContent = secondTrajs.some(traj => traj.id !== 12);
      
      if (hasSecondContent) {
        // Set up second string gain ramping
        synth.intSecondGain.gain.setValueAtTime(0, realNow);
        synth.intSecondGain.gain.linearRampToValueAtTime(1, realNow + lagTime);
        
        // Play second string trajectories
        const secondStarts = getStarts(secondTrajs.map(t => t.durTot));
        const secondStartIdx = secondStarts.findIndex(s => s >= playFrom);
        const remainingSecondTrajs = secondTrajs.slice(secondStartIdx);
        remainingSecondTrajs.forEach((traj, tIdx) => {
          const i = tIdx + secondStartIdx;
          if (traj.id !== 12) {
            const st = realNow + secondStarts[i] - playFrom;
            const lastTraj = remainingSecondTrajs[tIdx - 1];
            const fromSil = tIdx === 0 || !lastTraj || lastTraj.id === 12;
            const last = tIdx === remainingSecondTrajs.length - 1;
            const toSil = last || remainingSecondTrajs[tIdx + 1].id === 12;
            playSarangiSecondTraj(traj, st, synth, fromSil, toSil);
          }
        });
      }
    };
    const playKlattTrajs = (synth: KlattSynthType) => {
      const realNow = now();
      synth.intGain.gain.setValueAtTime(0, realNow);
      synth.intGain.gain.linearRampToValueAtTime(1, realNow + lagTime);
      // Posted now, before the rows of an edited piece are ready: the node starts where the playhead is by
      // the time it has the rows named `id`, and a pause in between (`stop`) withdraws the play.
      const id = sendKlattRows(synth);
      const ratio = 2 ** (props.transposition / 1200);
      synth.node?.port.postMessage({ type: 'play', id, when: realNow, from: playFrom, ratio });
    };

    // cancel Trajectories
    const cancelAllTrajs = () => {
      props.instTracks.forEach((track, idx) => {
        if (track.inst === Instrument.Sitar) {
          cancelSitarTrajs(synths[idx] as SitarSynthType);
        } else if (track.inst === Instrument.Sarangi) {
          cancelSarangiTrajs(synths[idx] as SarangiSynthType);
        } else if ([Instrument.Vocal_M, Instrument.Vocal_F].includes(track.inst)) {
          cancelKlattTrajs(synths[idx] as KlattSynthType);
        }
      })
    };
    const cancelSitarTrajs = (synth: SitarSynthType) => {
      const realNow = now();
      synth.intChikariGainNode.gain.cancelScheduledValues(realNow);
      synth.intSitarGainNode.gain.cancelScheduledValues(realNow);
      synth.extChikariGainNode.gain.cancelScheduledValues(realNow);
      synth.extSitarGainNode.gain.cancelScheduledValues(realNow);
      synth.intSitarGainNode.gain.setValueAtTime(1, realNow);
      synth.intSitarGainNode.gain.linearRampToValueAtTime(0, realNow + lagTime);
      synth.intChikariGainNode.gain.setValueAtTime(1, realNow);
      synth.intChikariGainNode.gain.linearRampToValueAtTime(0, realNow + lagTime);
      synth.sitarNode.cutoff!.cancelScheduledValues(realNow);
      cancelBursts();
      const freq = synth.sitarNode.frequency!;
      const lpFreq = synth.lpNode.frequency!;
      freq.cancelScheduledValues(realNow);
      lpFreq.cancelScheduledValues(realNow);
      
      // Cancel jor string if it exists
      if (synth.jorNode && synth.intJorGainNode) {
        synth.intJorGainNode.gain.cancelScheduledValues(realNow);
        synth.intJorGainNode.gain.setValueAtTime(1, realNow);
        synth.intJorGainNode.gain.linearRampToValueAtTime(0, realNow + lagTime);
        if (synth.jorNode.frequency) {
          synth.jorNode.frequency.cancelScheduledValues(realNow);
        }
        if (synth.jorNode.cutoff) {
          synth.jorNode.cutoff.cancelScheduledValues(realNow);
        }
      }
    };
    const cancelSarangiTrajs = (synth:SarangiSynthType) => {
      const when = now();
      // Cancel main string
      synth.sarangiNode.freq!.cancelScheduledValues(when);
      synth.sarangiNode.bowGain!.cancelScheduledValues(when);
      synth.sarangiNode.gain!.cancelScheduledValues(when);
      const curBowGain = synth.sarangiNode.bowGain!.value;
      synth.sarangiNode.bowGain!.setValueAtTime(curBowGain, when);
      synth.sarangiNode.bowGain!.linearRampToValueAtTime(0, when + lagTime);
      const curGain = synth.sarangiNode.gain!.value;
      synth.sarangiNode.gain!.setValueAtTime(curGain, when);
      synth.sarangiNode.gain!.linearRampToValueAtTime(0, when + lagTime);
      
      // Cancel second string if it exists
      if (synth.secondNode) {
        synth.secondNode.freq!.cancelScheduledValues(when);
        synth.secondNode.bowGain!.cancelScheduledValues(when);
        synth.secondNode.gain!.cancelScheduledValues(when);
        const curSecondBowGain = synth.secondNode.bowGain!.value;
        synth.secondNode.bowGain!.setValueAtTime(curSecondBowGain, when);
        synth.secondNode.bowGain!.linearRampToValueAtTime(0, when + lagTime);
        const curSecondGain = synth.secondNode.gain!.value;
        synth.secondNode.gain!.setValueAtTime(curSecondGain, when);
        synth.secondNode.gain!.linearRampToValueAtTime(0, when + lagTime);
      }
    }
    const cancelKlattTrajs = (synth: KlattSynthType) => {
      const n = now();
      synth.node?.port.postMessage({ type: 'stop', when: n + 0.01 });
      synth.intGain.gain.cancelScheduledValues(n);
      synth.extGain.gain.cancelScheduledValues(n);
      const kmCurGain = synth.intGain.gain.value;
      synth.intGain.gain.setValueAtTime(kmCurGain, n);
      synth.intGain.gain.linearRampToValueAtTime(0, n + 0.01);
    };


    const preSetFirstEnvelopes = () => {
      const valueCt = 256;
      props.instTracks.forEach((track, idx) => {
        const traj = props.piece.allTrajectories(idx)[0];
        const env = new Float32Array(valueCt);
        const lpEnv = new Float32Array(valueCt);
        const transp = 2 ** (props.transposition / 1200);
        for (let i = 0; i < valueCt; i++) {
          env[i] = transp * traj.compute(i / (valueCt - 1));
          lpEnv[i] = transp * traj.compute(i / (valueCt - 1)) * 2 ** 3;
        }
        firstEnvelopes.push(env);
        firstLPEnvelopes.push(lpEnv);
      })
    };

    // recording
    const recordAllSynths = (start: number, end: number) => {
      endRecTime.value = end;
      props.instTracks.forEach((track, idx) => {
        if (track.inst === Instrument.Sitar) {
          const synth = synths[idx] as SitarSynthType;
          recordSitar(synth, start, end);
        } else if (track.inst === Instrument.Sarangi) {
          const synth = synths[idx] as SarangiSynthType;
          recordSarangi(synth, start, end);
        } else if ([Instrument.Vocal_M, Instrument.Vocal_F].includes(track.inst)) {
          const synth = synths[idx] as KlattSynthType;
          recordKlatt(synth, start, end);
        }
      })
    };
    const stopRecordingSynths = () => {
      props.instTracks.forEach((track, idx) => {
        if (track.inst === Instrument.Sitar) {
          const synth = synths[idx] as SitarSynthType;
          stopRecordingSitar(synth);
        } else if (track.inst === Instrument.Sarangi) {
          const synth = synths[idx] as SarangiSynthType;
          stopRecordingSarangi(synth);
        } else if ([Instrument.Vocal_M, Instrument.Vocal_F].includes(track.inst)) {
          const synth = synths[idx] as KlattSynthType;
          stopRecordingKlatt(synth);
        }
      })
    }
    const recordSitar = (synth: SitarSynthType, start: number, end: number) => {
      const bufSize = (end - start) * props.ac.sampleRate;
      synth.capture.bufferSize!.setValueAtTime(bufSize, now());
      synth.capture.active!.setValueAtTime(1, start);
      synth.capture.active!.setValueAtTime(0, end);
      const curSitarGain = synth.intSitarGainNode.gain.value;
      synth.intSitarGainNode.gain.setValueAtTime(curSitarGain, end);
      synth.intSitarGainNode.gain.setValueAtTime(0, end + lagTime);
      const curChikariGain = synth.intChikariGainNode.gain.value;
      synth.intChikariGainNode.gain.setValueAtTime(curChikariGain, end);
      synth.intChikariGainNode.gain.setValueAtTime(0, end + lagTime);
      synth.sitarLoopGainNode.gain.setValueAtTime(0, end - lagTime);
      synth.sitarLoopGainNode.gain.setValueAtTime(1, end);
      synth.chikariLoopGainNode.gain.setValueAtTime(0, end - lagTime);
      synth.chikariLoopGainNode.gain.setValueAtTime(1, end);
    };
    const stopRecordingSitar = (synth: SitarSynthType) => {
      const realNow = now()
      const sBufNode = synth.sitarLoopSourceNode;
      const cBufNode = synth.chikariLoopSourceNode;
      const sGainNode = synth.sitarLoopGainNode;
      const cGainNode = synth.chikariLoopGainNode;
      if (sBufNode.playing && cBufNode.playing) {
        // turn gain off
        sGainNode.gain.setValueAtTime(1, realNow);
        sGainNode.gain.linearRampToValueAtTime(0, realNow + lagTime);
        cGainNode.gain.setValueAtTime(1, realNow);
        cGainNode.gain.linearRampToValueAtTime(0, realNow + lagTime);

        // stop buffers
        sBufNode.stop(realNow + lagTime);
        cBufNode.stop(realNow + lagTime);

        // disconnect, reset, and reconnect
        sBufNode.onended = () => {
          sBufNode.disconnect();
          synth.sitarLoopSourceNode = props.ac.createBufferSource();
          synth.sitarLoopSourceNode.loop = true;
          synth.sitarLoopSourceNode.connect(sGainNode);
        };
        cBufNode.onended = () => {
          cBufNode.disconnect();
          synth.chikariLoopSourceNode = props.ac.createBufferSource();
          synth.chikariLoopSourceNode.loop = true;
          synth.chikariLoopSourceNode.connect(cGainNode);
        };
      }
    }
    const recordSarangi = (synth: SarangiSynthType, start: number, end: number) => {
      const bufSize = (end - start) * props.ac.sampleRate;
      synth.capture.bufferSize!.setValueAtTime(bufSize, now());
      synth.capture.active!.setValueAtTime(1, start);
      synth.capture.active!.setValueAtTime(0, end);
      const curMainGain = synth.intGain.gain.value;
      synth.intGain.gain.setValueAtTime(curMainGain, end);
      synth.intGain.gain.setValueAtTime(0, end + lagTime);
      // NEW: Also handle second string gain
      const curSecondGain = synth.intSecondGain.gain.value;
      synth.intSecondGain.gain.setValueAtTime(curSecondGain, end);
      synth.intSecondGain.gain.setValueAtTime(0, end + lagTime);
      synth.sarangiLoopGainNode.gain.setValueAtTime(0, end - lagTime);
      synth.sarangiLoopGainNode.gain.setValueAtTime(1, end);
    };
    const stopRecordingSarangi = (synth: SarangiSynthType) => {
      const realNow = now()
      const bufNode = synth.sarangiLoopSourceNode;
      const gainNode = synth.sarangiLoopGainNode;
      if (bufNode.playing) {
        // turn gain off
        gainNode.gain.setValueAtTime(1, realNow);
        gainNode.gain.linearRampToValueAtTime(0, realNow + lagTime);

        // stop buffer
        bufNode.stop(realNow + lagTime);

        // disconnect, reset, and reconnect
        bufNode.onended = () => {
          bufNode.disconnect();
          synth.sarangiLoopSourceNode = props.ac.createBufferSource();
          synth.sarangiLoopSourceNode.loop = true;
          synth.sarangiLoopSourceNode.connect(gainNode);
        };
      }
    }
    const recordKlatt = (synth: KlattSynthType, start: number, end: number) => {
      const bufSize = (end - start) * props.ac.sampleRate;
      synth.capture.bufferSize!.setValueAtTime(bufSize, now());
      synth.capture.active!.setValueAtTime(1, start);
      synth.capture.active!.setValueAtTime(0, end);
      const curGain = synth.intGain.gain.value;
      synth.intGain.gain.setValueAtTime(curGain, end);
      synth.intGain.gain.setValueAtTime(0, end + lagTime);
      synth.klattLoopGainNode.gain.setValueAtTime(0, end - lagTime);
      synth.klattLoopGainNode.gain.setValueAtTime(1, end);
    };
    const stopRecordingKlatt = (synth: KlattSynthType) => {
      const realNow = now()
      const bufNode = synth.klattLoopSourceNode;
      const gainNode = synth.klattLoopGainNode;
      if (bufNode.playing) {
        // turn gain off
        gainNode.gain.setValueAtTime(1, realNow);
        gainNode.gain.linearRampToValueAtTime(0, realNow + lagTime);

        // stop buffer
        bufNode.stop(realNow + lagTime);

        // disconnect, reset, and reconnect
        bufNode.onended = () => {
          bufNode.disconnect();
          synth.klattLoopSourceNode = props.ac.createBufferSource();
          synth.klattLoopSourceNode.loop = true;
          synth.klattLoopSourceNode.connect(gainNode);
        };
      }
    };

    // watchers
    // The voice follows a transposition change while it plays (the other synths take it at the next start).
    watch(() => props.transposition, cents => {
      const ratio = 2 ** (cents / 1200);
      props.instTracks.forEach((track, idx) => {
        if ([Instrument.Vocal_M, Instrument.Vocal_F].includes(track.inst) && synths[idx]) {
          (synths[idx] as KlattSynthType).node?.port.postMessage({ type: 'rate', ratio });
        }
      });
    });
    watch(
      () => props.instTracks.map(t => t.sounding), 
      (newVal, oldVal) => {
        const realNow = now();
        for (let i = 0; i < newVal.length; i++) {
          if (newVal[i] !== oldVal[i]) {
            const node = synths[i].sonifyNode;
            if (newVal[i]) {
              node.gain.setValueAtTime(0, realNow);
              node.gain.linearRampToValueAtTime(1, realNow + lagTime);
            } else {
              node.gain.setValueAtTime(1, realNow);
              node.gain.linearRampToValueAtTime(0, realNow + lagTime);
            }
          }
        }
      },
      { deep: true }
    );

    onMounted(async () => {
      // add capture worklet
      emit('synthsMounted', false);
      try {
        await props.ac.audioWorklet.addModule(caURL);
        const synthPromises = props.instTracks.map(async (track, idx) => {
          const vox = [Instrument.Vocal_M, Instrument.Vocal_F];
          if (track.inst === Instrument.Sitar) {
            const sitar = await spawnSitar(props.controls[idx] as SitarSynthControl);
            initializeSitarCapture(sitar);
            return sitar;
          } else if (track.inst === Instrument.Sarangi) {
            const sarangi = await spawnSarangi(props.controls[idx] as SarangiSynthControl);
            initializeSarangiCapture(sarangi);
            return sarangi;
          } else if (vox.includes(track.inst)) {
            const klatt = await spawnKlatt(props.controls[idx] as KlattSynthControl);
            initializeKlattCapture(klatt);
            return klatt;
          }
          return null;
        });
        const resolvedSynths = await Promise.all(synthPromises);
        resolvedSynths.forEach(synth => {
          if (synth !== null) {
            synths.push(synth)
          } else {
            throw new Error('Synth not resolved')
          }
        });
        preSetFirstEnvelopes();
        emit('synthsMounted', true);
      } catch (e) {
        console.error('Error mounting synths');
        throw e;
      } 
    });
    // The rows of a long piece are large: stop feeding the nodes and let the worker (and its heap) go.
    onBeforeUnmount(() => {
      synths.forEach(s => (s as Partial<KlattSynthType>).feed?.close());
      releaseRowsWorker();
    });
    return {
      mixNode,
      synths,
      sendBurst,
      cancelBursts,
      playAllTrajs,
      firstEnvelopes,
      cancelAllTrajs,
      recordAllSynths,
      stopRecordingSynths,
      metroToggle,
      metroGain,
      cancelMetronome,
    }
  }
})
</script>
<style scoped>
</style>
