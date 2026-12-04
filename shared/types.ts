import { 
  Raga, 
  Trajectory, 
  Piece,
  Pitch,
  Phrase,
  Chikari,
} from '@model';

import {
  ValueFn
} from 'd3';

import { 
  Instrument, 
  PlayheadAnimations, 
  ScaleSystem,
  TimingDisplay,
  Segmentation,
  PitchInclusionMethod,
  PitchRepresentation,
 } from '@shared/enums';
import TrajSelectPanel from '@/comps/editor/TrajSelectPanel.vue';
import Renderer from '@/comps/editor/Renderer.vue';
import EditorAudioPlayer from '@/comps/editor/audioPlayer/EditorAudioPlayer.vue';
import TranscriptionLayer from '@/comps/editor/renderer/TranscriptionLayer.vue';
import SpectrogramLayer from '@/comps/editor/renderer/SpectrogramLayer.vue';
import YAxis from '@/comps/editor/renderer/YAxis.vue';
import LabelEditor from '@/comps/editor/LabelEditor.vue';
import MeterControls from '@/comps/editor/audioPlayer/MeterControls.vue';
import AssemblageEditor from '@/comps/editor/AssemblageEditor.vue';


type CollectionType = {
  _id?: string;
  title: string;
  userID: string;
  permissions: {
    view: string[]; // list of userIDs
    edit: string[]; // list of userIDs
    publicView: boolean; // potentially overrides the need for view list
  };
  purpose: 'Pedagogical' | 'Research' | 'Appreciative' | 'Creative' | 'Other';
  description?: string;
  audioRecordings: string[]; // list of audioRecordingIDs
  audioEvents: string[]; // list of audioEventIDs
  transcriptions: string[]; // list of transcriptionIDs
  userName?: string;
  dateCreated?: Date;
  dateModified?: Date;
  color?: string;
  inviteCode?: string;
}

type AutoValue = {
  normTime: number,
  value: number
}

type UserType = {
  email: string;
  family_name: string;
  given_name: string;
  name: string;
  picture: string;
  sub: string;
  waiverAgreed: boolean;
  _id: string;
}

type ContextMenuOptionType = {
  text: string,
  action: () => void,
  enabled?: boolean,
}

type TransMetadataType = {
  title: string,
  audioID: string | undefined,
  dateCreated: Date,
  dateModified: Date,
  durTot: number,
  family_name: string,
  given_name: string,
  instrumentation: Instrument[],
  location: string,
  name: string,
  permissions: string,
  raga: {
    name: string,
    fundamental: number,
    ratios: number[]
  },
  userID: string,
  _id: string,
  explicitPermissions: {
    publicView: boolean,
    edit: string[],
    view: string[]
  },
  soloist?: string,
  soloInstrument?: string,
}


type MusicianDBType = {
  _id: string;
  'Initial Name': string;
  'Full Name'?: string;
  'First Name'?: string;
  'Middle Name'?: string;
  'Second Middle Name'?: string;
  'Last Name'?: string;
  'Alternative Name'?: string;
  Born?: number;
  Died?: number;
  Gharana?: string;
  Gender?: 'M' | 'F' | 'O';
  Instrument?: string;
  'All Instruments'?: string[];
}

type GharanaType = {
  _id: string;
  name: string;
  members: string[];
}


type CategoryType = (
  'trajectoryID' |
  'pitch' |
  'vowel' |
  'startingConsonant' |
  'endingConsonant' |
  'anyConsonant' |
  'pitchSequenceStrict' |
  'pitchSequenceLoose' |
  'trajSequenceStrict' | 
  'trajSequenceLoose' |
  'sectionTopLevel' |
  'alapSection' |
  'compType' | 
  'compSecTempo' |
  'tala' | 
  'phraseType' |
  'elaborationType' |
  'vocalArtType' | 
  'instArtType' |
  'incidental'
)

type DesignatorType = 'includes' | 'excludes' | 'startsWith' | 'endsWith';

type SegmentationType = (
  'phrase' |
  'group' |
  'sequenceOfTrajectories' |
  'connectedSequenceOfTrajectories'
)

type SecCatType = {
  "Pre-Chiz Alap": {
    "Pre-Chiz Alap": boolean,
  },
  "Alap": {
    "Alap": boolean,
    "Jor": boolean,
    "Alap-Jhala": boolean,
  },
  "Composition Type": {
    "Dhrupad": boolean,
    "Bandish": boolean,
    "Thumri": boolean,
    "Ghazal": boolean,
    "Qawwali": boolean,
    "Dhun": boolean,
    "Tappa": boolean,
    "Bhajan": boolean,
    "Kirtan": boolean,
    "Kriti": boolean,
    "Masitkhani Gat": boolean,
    "Razakhani Gat": boolean,
    "Ferozkhani Gat": boolean,
  },
  "Comp.-section/Tempo": {
    "Ati Vilambit": boolean,
    "Vilambit": boolean,
    "Madhya": boolean,
    "Drut": boolean,
    "Ati Drut": boolean,
    "Jhala": boolean,
  },
  "Tala": {
    "Ektal": boolean,
    "Tintal": boolean,
    "Rupak": boolean
  },
  "Improvisation": {
    "Improvisation": boolean,
  },
  "Other": {
    "Other": boolean,
  },
  "Top Level": (
    "Pre-Chiz Alap" | 
    "Alap" | 
    "Composition" | 
    "Improvisation" | 
    "Other" |
    "None"
  )
}

type QueryType = {
  category: CategoryType,
  designator: DesignatorType,
  pitch?: Pitch,
  trajectoryID?: number,
  vowel?: string,
  consonant?: string,
  pitchSequence?: Pitch[],
  trajIdSequence?: number[],
  sectionTopLevel?: SecCatType['Top Level'],
  alapSection?:  keyof SecCatType['Alap'],
  compType?: keyof SecCatType['Composition Type'],
  compSecTempo?: keyof SecCatType['Comp.-section/Tempo'],
  tala?: keyof SecCatType['Tala'],
  phraseType?: keyof PhraseCatType['Phrase'],
  elaborationType?: keyof PhraseCatType['Elaboration'],
  vocalArtType?: keyof PhraseCatType['Vocal Articulation'],
  instArtType?: keyof PhraseCatType['Instrumental Articulation'],
  incidental?: keyof PhraseCatType['Incidental'],
  instrumentIdx: number,
}

type MultipleReturnType = [
  Trajectory[][], 
  (number | string | { phraseIdx: number, trajIdx: number })[],
  QueryAnswerType[],
];


type QueryAnswerType = {
  trajectories: Trajectory[],
  identifier: (number | string | { phraseIdx: number, trajIdx: number }),
  title: string,
  startTime: number,
  endTime: number,
  duration: number,
  segmentation: SegmentationType,
}

type MultipleOptionType = {
  transcriptionID?: string,
  segmentation?: SegmentationType,
  sequenceLength?: number,
  piece?: Piece,
  minDur?: number,
  maxDur?: number,
  every?: boolean,
  instrumentIdx?: number,
}

type PhraseCatType = {
  "Phrase": {
    "Mohra": boolean,
    "Mukra": boolean,
    "Asthai": boolean,
    "Antara": boolean,
    "Manjha": boolean,
    "Abhog": boolean,
    "Sanchari": boolean,
    "Jhala": boolean
  },
  "Elaboration": {
    "Vistar": boolean,
    "Barhat": boolean,
    "Prastar": boolean,
    "Bol Banao": boolean,
    "Bol Alap": boolean,
    "Bol Bandt": boolean,
    "Behlava": boolean,
    "Gat-kari": boolean,
    "Tan (Sapat)": boolean,
    "Tan (Gamak)": boolean,
    "Laykari": boolean,
    "Tihai": boolean,
    "Chakradar": boolean,
  },
  "Vocal Articulation": {
    "Bol": boolean,
    "Non-Tom": boolean,
    "Tarana": boolean,
    "Aakar": boolean,
    "Sargam": boolean
  },
  "Instrumental Articulation": {
    "Bol": boolean,
    "Non-Bol": boolean
  },
  "Incidental": {
    "Talk/Conversation": boolean,
      "Praise ('Vah')": boolean,
      "Tuning": boolean,
      "Pause": boolean,
  }
}

type UserDataType = {
  sub: string,
  picture: string,
  email: string,
  name: string,
  given_name: string,
  family_name: string
}

type RaisedLoweredType = {
  lowered: boolean,
  raised: boolean
}
type RuleProfileType = {
  sa: boolean,
  re: RaisedLoweredType,
  ga: RaisedLoweredType,
  ma: RaisedLoweredType,
  pa: boolean,
  dha: RaisedLoweredType,
  ni: RaisedLoweredType
}

type PCountType = {
  [key: number]: { pattern: number[], count: number }[],
  maxSize: number
}

type PitchNameType = 'Sa' | 're' | 'Re' | 'ga' | 'Ga' | 'ma' | 'Ma' | 'Pa' | 
  'dha' | 'Dha' | 'ni' | 'Ni';
type ParamType = (
  number | 
  { value: (CategoryType | DesignatorType), text: string } | 
  PitchNameType |
  string |
  PitchSeqObjType[] | 
  PitchSeqObjType |
  number[]
  );

type PitchSeqObjType = {
  swara: PitchNameType,
  oct: number,
}

type MusicianType = {
  instrument?: string,
  role?: 'Soloist' | 'Accompanist' | 'Percussionist' | 'Drone',
  gharana?: string
}

type MusicianNameType = { 
  'First Name'?: string,
  'Last Name'?: string,
  'Initial Name': string,
  'Middle Name'?: string,
}

type RecObjType = {
  musicians: {
    [key: string]: {
      instrument: string,
      role: string,
      gharana: string
    }
  },
  date: {
    year: string,
    month: string,
    day: string
  },
  location: {
    continent: string,
    country: string,
    city: string
  },
  raags: {
    [key: string]: RaagType
  }
}
type PSecType = {
  end: number,
  start: number
}

type RaagType = {
  end: number,
  start: number,
  'performance sections'?: {
    [key: string]: PSecType
  }
}

type RecType = {
  audioFileId: string,
  date: {
    day: number,
    month: string,
    year: number
  },
  duration: number,
  location: {
    city: string,
    country: string,
    continent: string
  },
  musicians: {
    [key: string]: MusicianType
  },
  octOffset: number,
  raags: {
    [key: string]: RaagType
  },
  saEstimate: number,
  saVerified: boolean,
  _id?: string,
  parentID?: string,
  parentTitle?: string,
  parentTrackNumber?: string,
  explicitPermissions?: {
    edit: string[],
    view: string[],
    publicView: boolean
  },
  dateModified: string | Date,
  userID: string,
  title?: string,
  excerptRange?: ExcerptRange,
}

type AudioEventType = {
  'event type': string,
  name: string,
  permissions: string,
  userID: string,
  _id: string,
  recordings: {
    [key: number]: RecType
  },
  visible?: boolean,
  explicitPermissions?: {
    edit: string[],
    view: string[],
    publicView: boolean
  }
}

type LocationType = {
  _id: string,
} & {
  [key: string]: {
    [key: string]: string[]
  }
}

type RaagTimingType = {
  start: {
    hours: string,
    minutes: string,
    seconds: string
  },
  end: {
    hours: string,
    minutes: string,
    seconds: string
  }
}

type RecUpdateType = {
  musicians: { [name: string]: MusicianType },
  location: {
    continent?: string,
    country?: string,
    city?: string,
  },
  date: {
    year?: string,
    month?: string,
    day?: string,
  },
  raags: {
    [name: string]: {
      'performance sections': {
        [name: string]: PSecType
      }
    }
  },
  saEstimate: number,
  saVerified: boolean,
  octOffset: -1 | 0,
  explicitPermissions?: {
    publicView: boolean,
    edit: string[],
    view: string[]
  },
  title?: string,
};

type EditingSecType = {
  name?: string,
  start: number, 
  end: number, 
  startSecs: string, 
  startMins: string, 
  startHours: string,
  endSecs: string,
  endMins: string,
  endHours: string,
}

type TFuncType = ValueFn<
  SVGPathElement, 
  { x: number, y: number | null; }, 
  string>

type DrawDataType = {
  x: number,
  y: number,
  i?: number,
}

type NewPieceInfoType = {
  title: string;
  system?: { phonology: string };
  transcriber?: string;
  raga: string | Raga;
  audioID: string;
  permissions: string;
  explicitPermissions: {
    publicView: boolean;
    edit: string[];
    view: string[];
  };
  clone?: boolean;
  origID: string;
  instrumentation?: string[];
  trackTitles?: string[];
  phrases?: Phrase[];
  family_name?: string;
  given_name?: string;
  name?: string;
  soloist?: string;
  soloInstrument?: string;
  fundamental?: number;
}

type BoolObj = { [key: string]: boolean };


type RuleSetType = {[key: string]: (boolean | BoolObj) };


type RagaNewPieceInfoType = {
  title: string;
  system?: { phonology: string };
  transcriber?: string;
  raga: Raga;
  audioID: string;
  permissions: string;
  explicitPermissions: {
    publicView: boolean;
    edit: string[];
    view: string[];
  };
  clone?: boolean;
  origID: string;
  instrumentation?: Instrument[];
  trackTitles?: string[];
  phrases?: Phrase[];
  family_name?: string;
  given_name?: string;
  name?: string;
  fundamental?: number;
  excertRange?: ExcerptRange;
}

type RagaSeedType = {
  name: string;
  fundamental: number;
  ratios: number[];
}

type PassedDataType = {
  title: string;
  raga: RagaSeedType;
  audioEvent: string;
  audioRecording?: RecType;
  origID: string;
  family_name?: string;
  given_name?: string;
  name?: string;
  instrumentation?: Instrument[];
  transcriber?: string;
  soloist?: string;
  soloInstrument?: string;
}

type AudioEventMetadataType = {
  _id: string,
  userID: string,
  permissions: string,
  "event type": string,
  name: string,
  recordings: RecType[],
  explicitPermissions?: {
    edit: string[],
    view: string[]
    publicView: boolean
  }
}

type IpaVowelType = {
  eng_trans: string,
  english: string,
  hindi: { initial: string, final: string | null },
  ipa: string,
  iso_15919: string,
  type: string
  urdu: { initial: string, final: string, medial?: string },
  null: boolean
}

type IPAConsonantType = {
  eng_trans: string,
  example: string,
  hindi: string,
  ipa: string,
  iso_15919: string,
  type: string,
}

type NewPieceDataType = {
  acknowledged: boolean,
  insertedId: string
}

type OnProgressType = (percent: number) => void;

type RulesType = {
  sa: boolean,
  re: {
    lowered: boolean,
    raised: boolean
  },
  ga: {
    lowered: boolean,
    raised: boolean
  },
  ma: {
    lowered: boolean,
    raised: boolean
  },
  pa: boolean,
  dha: {
    lowered: boolean,
    raised: boolean
  },
  ni: {
    lowered: boolean,
    raised: boolean
  }
}

// Vibrato v2 (idtap-contract PROP-6). Units: rate in Hz (independent of durTot);
// extentStart / extentEnd / vertOffset in log2 (1 log2 = 1200 cents); phase in
// radians, [0, 2pi). Emitted on the wire only when the trajectory id is 13.
type VibObjType = {
  rate: number;
  extentStart: number;
  extentEnd: number;
  vertOffset: number;
  phase: number;
}

// Vibrato v1 (pre PROP-6). Detected by the presence of `periods`; healed
// losslessly to VibObjType on load and never written back. The old sliders
// stored their values as strings, so every numeric field may be a string.
type LegacyVibObjType = {
  periods: number | string;
  vertOffset: number | string;
  initUp: boolean;
  extent: number | string;
}

type IdType = 'id0' | 'id1' | 'id2' | 'id3' | 'id4' | 'id5' | 'id6' | 'id7' |
  'id8' | 'id9' | 'id10' | 'id12' | 'id13';

type TrajIdFunction =
  ((x: number, lf?: number[], sl?: number, da?: number[]) => number) |
  ((x: number, lf?: number[], da?: number[]) => number) |
  ((x: number, lf?: number[], sl?: number) => number) |
  ((x: number, lf?: number[]) => number) |
  ((x: number) => number);

type OutputType = 'pitchNumber' | 'chroma' | 'pitch' | 'pitchClass';

type AffiliationType = { 
  psId: string, 
  idx: number, 
  layer?: number,
  segmentedMeterIdx: number,
  strong: boolean,
};

type ArtNameType = (
  'pluck' | 'hammer-off' | 'hammer-on' | 'slide' | 'dampen' | 'consonant'
)
type StrokeNicknameType = "d" | "r" | "da" | "ra" | "di" | "ri"

import { SortState } from '@shared/enums';

type SortFuncType = ((a: RecType, b: RecType) => (-1 | 0 | 1)) | 
                  ((a: TransMetadataType, b: TransMetadataType) => (-1 | 0 | 1))

type GetDisplayType = (item: RecType | TransMetadataType) => string | number;

type FilterableTableType = {
  label: string,
  minWidth: number,
  prioritization: number,
  sortFunction?: SortFuncType,
  growable: boolean,
  initSortState: SortState,
  getDisplay: GetDisplayType
}

type UserCheckType = (item: RecType | TransMetadataType, userID: string) => boolean;

export enum CMap {
  Blues = 'interpolateBlues',
  BrBG = 'interpolateBrBG',
  BuGn = 'interpolateBuGn',
  BuPu = 'interpolateBuPu',
  Cividis = 'interpolateCividis',
  Cool = 'interpolateCool',
  CubehelixDefault = 'interpolateCubehelixDefault',
  GnBu = 'interpolateGnBu',
  Greens = 'interpolateGreens',
  Greys = 'interpolateGreys',
  Inferno = 'interpolateInferno',
  Magma = 'interpolateMagma',
  OrRd = 'interpolateOrRd',
  Oranges = 'interpolateOranges',
  PRGn = 'interpolatePRGn',
  PiYG = 'interpolatePiYG',
  Plasma = 'interpolatePlasma',
  PuBu = 'interpolatePuBu',
  PuBuGn = 'interpolatePuBuGn',
  PuOr = 'interpolatePuOr',
  PuRd = 'interpolatePuRd',
  Purples = 'interpolatePurples',
  Rainbow = 'interpolateRainbow',
  RdBu = 'interpolateRdBu',
  RdGy = 'interpolateRdGy',
  RdPu = 'interpolateRdPu',
  RdYlBu = 'interpolateRdYlBu',
  RdYlGn = 'interpolateRdYlGn',
  Reds = 'interpolateReds',
  Sinebow = 'interpolateSinebow',
  Spectral = 'interpolateSpectral',
  Turbo = 'interpolateTurbo',
  Viridis = 'interpolateViridis',
  Warm = 'interpolateWarm',
  YlGn = 'interpolateYlGn',
  YlGnBu = 'interpolateYlGnBu',
  YlOrBr = 'interpolateYlOrBr',
  YlOrRd = 'interpolateYlOrRd'  
}

type RenderCall = {
  canvasIdx: number,
  startX: number,
  width: number
}

type MessageType = 'initial' | 'crop' | 'scale' | 'power' | 'color';


interface ProcessMessage {
  type: MessageType;
  extData?: number[];
  extDataShape?: [number, number];
  logMin?: number;
  logMax?: number;
  newScaledShape?: [number, number];
  newPower?: number;
  newCMap?: CMap;
  audioID?: string;
  newVerbose?: boolean;
  normedStart?: number; // (0 - 1)
  normedEnd?: number; // (0 - 1)
}

interface WorkerMessage {
  msg: 'process' | 'requestRenderData' | 'prefetch';
  payload: ProcessMessage
    | { startX: number, width: number, canvasIdx: number }
    | { audioID: string };
}

type MelographData = {
  data_chunks: number[][],
  time_chunk_starts: number[],
  time_increment: number,
}

type SargamDisplayType = { 
  sargam: string,
  solfege: string,
  pitchClass: string,
  westernPitch: string,
  time: number, 
  logFreq: number,
  uId: string,
  track: number,
  pos?: number,
};

type BolDisplayType = {
  bol: string,
  time: number,
  logFreq: number,
  uId: string,
  track: number,
}

type VowelDisplayType = {
  time: number,
  logFreq: number,
  ipaText: string,
  devanagariText: string,
  englishText: string,
  uId: string,
}

type ConsonantDisplayType = {
  time: number,
  logFreq: number,
  ipaText: string,
  devanagariText: string,
  englishText: string,
  uId: string
}

type InstrumentTrackType = {
  inst: Instrument,
  idx: number,
  displaying: boolean,
  sounding: boolean,
  color: string,
  selColor: string,
}

type PhraseDivDisplayType = {
  time: number,
  type: 'phrase' | 'section',
  idx: number,
  track: number,
  uId: string,
}

type TrajSelectionStatus = {
  trajs: Trajectory[],
  instrument: Instrument,
} | undefined;

type ChikariDisplayType = {
  time: number,
  phraseTimeKey: string,
  phraseIdx: number,
  track: number,
  chikari: Chikari,
  uId: string,
}

type TrajRenderObj = {
  uniqueId: string,
  renderStatus: boolean,
  selectedStatus: boolean,
  track: number
}

type TrajTimePoint = {
  time: number,
  logFreq: number,
  pIdx: number,
  tIdx: number,
  track: number,
  stringIdx?: number,
}

type LabelEditorOptions = {
  type: 'Phrase' | 'Section',
  idx: number,
  track: number,
}

type TooltipData = {
  text: string,
  x: number,
  y: number,
}

type DisplaySettings = {
  title: string,
  colors: {
    background: string,
    axes: string,
    melograph: string,
    sargamLines: string,
    meter: string,
    selectedMeter: string,
    playhead: string
  },
  instruments: {
    display: boolean,
    sonify: boolean,
    trajColor: string,
    selectedTrajColor: string,
  }[],
  spectrogram: {
    colorMap: CMap,
    intensity: number,
  },
  pitchRange: {
    max: {
      swara: number,
      raised: boolean,
      oct: number
    },
    min: {
      swara: number,
      raised: boolean,
      oct: number
    }
  },
  zoomXFactor: number,
  zoomYFactor: number,
  playheadAnimationStyle: PlayheadAnimations,
  highlightTrajs: boolean,
  uniqueId: string,
  scaleSystem?: ScaleSystem,
  timingDisplay?: TimingDisplay,
  visibility?: {
    spectrogram: boolean,
    melograph: boolean,
    sargam: boolean,
    sargamLines: boolean,
    bols: boolean,
    transcription: boolean,
    meter: boolean,
    phonemes: boolean,
    phraseDivs: boolean,
    phraseLabels: boolean,
    vibhagLabels: boolean,
  }
}

type DottedLine = {
  id: string;
  creationTime: number;
  position: number;
  opacity: number;
  createdAt: number;
}

interface LoopSourceNode extends AudioBufferSourceNode {
  playing?: boolean;
}

interface ChikariNodeType extends AudioWorkletNode {
  freq0?: AudioParam;
  freq1?: AudioParam;
  freq2?: AudioParam;
  freq3?: AudioParam;
  cutoff?: AudioParam;
  stringGain0?: AudioParam;
  stringGain1?: AudioParam;
  stringGain2?: AudioParam;
  stringGain3?: AudioParam;
  parameters: Map<string, AudioParam>;
}

interface PluckNodeType extends AudioWorkletNode {
  frequency?: AudioParam;
  cutoff?: AudioParam;
  parameters: Map<string, AudioParam>;
}

interface SarangiNodeType extends AudioWorkletNode {
  freq?: AudioParam;
  bowGain?: AudioParam;
  gain?: AudioParam;
  parameters: Map<string, AudioParam>;
}

interface CaptureNodeType extends AudioWorkletNode {
  bufferSize?: AudioParam;
  active?: AudioParam;
  cancel?: AudioParam;
  parameters: Map<string, AudioParam>;
}

/** IDTAP's Klatt voice worklet (src/audioWorklets/klattVoice.worklet.js): driven by port messages. */
interface KlattNodeType extends AudioWorkletNode {}


type ParamName = (
  'frequency' | 
  'cutoff' | 
  'dampen' | 
  'outGain' | 
  'intSitarGain' |
  'extSitarGain' |
  'intChikariGain' |
  'extChikariGain' |
  'intSarangiGain' | // this basically just turns from 0 to 1 when 'play trajs'
  // is started. Doesn't get controlled granularly. This is so that there is 
  // a line that can be tapped by "capture" node, for loopign playback.
  'extSarangiGain' | // this is controlled by user controlled slider
  'dynamicSarangiGain' // dynamic is controlled by automation controls
)


type SynthControl = SitarSynthControl | SarangiSynthControl | KlattSynthControl;

type SitarSynthControl = {
  inst: Instrument.Sitar,
  idx: number,
  params: {
    dampen: number,
    outGain: number,
    extSitarGain: number,
    extChikariGain: number,
    chikariFreq0: number,
    chikariFreq1: number,
    chikariFreq2?: number,
    chikariFreq3?: number,
  }
}

type SarangiSynthControl = {
  inst: Instrument.Sarangi,
  idx: number,
  params: {
    extSarangiGain: number
  }
}

type KlattSynthControl = {
  inst: Instrument.Vocal_M | Instrument.Vocal_F,
  idx: number,
  params: {
    extGain: number
  }
}

type SynthType = SitarSynthType | SarangiSynthType | KlattSynthType;

type SitarSynthType = {
  sitarNode: PluckNodeType,
  jorNode: PluckNodeType,                    // NEW: jor string node
  chikariNode: ChikariNodeType,
  sDCOffsetNode: BiquadFilterNode,
  lpNode: BiquadFilterNode,
  outGainNode: GainNode,
  intSitarGainNode: GainNode,
  intJorGainNode: GainNode,                  // NEW: internal jor gain node
  extSitarGainNode: GainNode,
  intChikariGainNode: GainNode,
  extChikariGainNode: GainNode,
  mainStringsSubmix: GainNode,               // NEW: submix for main + jor for capture
  idx: number,
  sitarLoopSourceNode: LoopSourceNode,
  jorLoopSourceNode: LoopSourceNode,         // NEW: jor loop source
  chikariLoopSourceNode: LoopSourceNode,
  capture: CaptureNodeType,
  sitarLoopGainNode: GainNode,
  jorLoopGainNode: GainNode,                 // NEW: jor loop gain node
  chikariLoopGainNode: GainNode,
  sonifyNode: GainNode,
}

type SarangiSynthType = {
  sarangiNode: SarangiNodeType,
  secondNode: SarangiNodeType,              // NEW: second string node
  intGain: GainNode,
  intSecondGain: GainNode,                  // NEW: internal second string gain
  mainStringsSubmix: GainNode,              // NEW: submix for main + second for capture
  extGain: GainNode,
  idx: number,
  capture: CaptureNodeType,
  sarangiLoopSourceNode: LoopSourceNode,
  sarangiLoopGainNode: GainNode,
  sonifyNode: GainNode,
}

type KlattSynthType = {
  node: KlattNodeType | null,   // null: the voice could not be loaded, the track is silent
  envGain: GainNode,
  intGain: GainNode,
  extGain: GainNode,
  idx: number,
  capture: CaptureNodeType,
  klattLoopSourceNode: LoopSourceNode,
  klattLoopGainNode: GainNode,
  sonifyNode: GainNode,
  // feeds the node its track's rows (src/ts/klatt/voice.ts VoiceFeed)
  feed: { rows(json: string, seed: number): { id: number, done: Promise<void> }, close(): void } | null,
}

type BurstOption = {
  when: number,
  dur?: number,
  to: AudioNode,
  atk?: number,
  amp?: number,
  highpassFreq?: number,
}

type ChikariStrum = {
  strings: boolean[];     // [true, false, true, true] = hit strings 0, 2, 3
  strumDelay: number;     // delay between strings in seconds (e.g., 0.01)
  baseAmp: number;        // base amplitude
  when: number;           // when to start the strum
}

type TSPType = InstanceType<typeof TrajSelectPanel>;
type RendererType = InstanceType<typeof Renderer>;
type APType = InstanceType<typeof EditorAudioPlayer>;
type TLayerType = InstanceType<typeof TranscriptionLayer>;
type SLayerType = InstanceType<typeof SpectrogramLayer>;
type YAxisType = InstanceType<typeof YAxis>;
type LabelEditorType = InstanceType<typeof LabelEditor>;
type MeterControlsType = InstanceType<typeof MeterControls>;
type AssemblageEditorType = InstanceType<typeof AssemblageEditor>;

type NumObj = { [key: string]: number };
type TuningType = { [key: string]: number | NumObj };

type ExcerptRange = {
  start: number,
  end: number,
}

type DN_ExtractorOptions = {
  segmentation: Segmentation,
  pitchJustification: PitchInclusionMethod,
  durThreshold: number,
  track: number,
  pitchRepresentation: PitchRepresentation,
  endSequenceLength: number,
}

type Temporality = {
	startTime: number;
	endTime: number;
	duration: number;
}

type AssemblageDescriptor = {
  instrument: Instrument;
  strands: {
    label: string;
    phraseIDs: string[];
    id: string;
  }[],
  name: string;
  id: string;
  loosePhraseIDs: string[];
}

interface MusicalTime {
  cycleNumber: number;
  hierarchicalPosition: number[];
  fractionalBeat: number;
}

type VibhagaBeat = 'X' | 'O' | number;

type TalaDefinition = {
  hierarchy: (number | number[])[];
  vibhaga: VibhagaBeat[];
}


export type { 
  CollectionType, 
  UserType, 
  ContextMenuOptionType,
  MusicianDBType,
  GharanaType,
  CategoryType,
  DesignatorType,
  SegmentationType,
  QueryType,
  MultipleReturnType,
  QueryAnswerType,
  MultipleOptionType,
  SecCatType,
  PhraseCatType,
  UserDataType,
  RaisedLoweredType,
  RuleProfileType,
  PCountType,
  PitchNameType, 
  ParamType,
  PitchSeqObjType,
  MusicianType,
  RecObjType,
  PSecType,
  RaagType,
  RecType,
  AudioEventType,
  LocationType,
  RaagTimingType,
  RecUpdateType,
  EditingSecType,
  TransMetadataType,
  TFuncType,
  DrawDataType,
  NewPieceInfoType,
  RagaNewPieceInfoType,
  PassedDataType,
  AudioEventMetadataType,
  IpaVowelType,
  IPAConsonantType,
  NewPieceDataType,
  OnProgressType,
  RulesType,
  VibObjType,
  LegacyVibObjType,
  IdType,
  TrajIdFunction,
  OutputType,
  AffiliationType,
  ArtNameType,
  StrokeNicknameType,
  AutoValue,
  FilterableTableType,
  SortFuncType,
  GetDisplayType,
  UserCheckType,
  MusicianNameType,
  RenderCall,
  MessageType,
  ProcessMessage,
  WorkerMessage,
  MelographData,
  SargamDisplayType,
  VowelDisplayType,
  ConsonantDisplayType,
  InstrumentTrackType,
  PhraseDivDisplayType,
  TrajSelectionStatus,
  ChikariDisplayType,
  TrajRenderObj,
  TrajTimePoint,
  LabelEditorOptions,
  TooltipData,
  DisplaySettings,
  DottedLine,
  BolDisplayType,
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
  BoolObj,
  RuleSetType,
  TSPType,
  RendererType,
  APType,
  TLayerType,
  SLayerType,
  YAxisType,
  LabelEditorType,
  MeterControlsType,
  NumObj,
  TuningType,
  ExcerptRange,
  DN_ExtractorOptions,
  Temporality,
  AssemblageDescriptor,
  AssemblageEditorType,
  MusicalTime,
  TalaDefinition,
  VibhagaBeat,
};

