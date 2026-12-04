
import { Phrase } from './phrase';
import { Trajectory } from './trajectory';
import { Raga } from './raga';
import { Chikari } from './chikari';
import { Group } from './group';
import { Section } from './section';
import { Pitch } from './pitch';
import { Assemblage } from './assemblage';
import { Instrument } from '@shared/enums';
import { 
	SecCatType, 
	ExcerptRange, 
	BolDisplayType,
	SargamDisplayType,
	PhraseDivDisplayType,
	VowelDisplayType,
	ConsonantDisplayType,
	ChikariDisplayType,
	OutputType,
	NumObj,
	AssemblageDescriptor
} from '@shared/types';
import { Meter } from '@/js/meter';
import { getStarts, getEnds } from '@/ts/utils';
import { findLastIndex } from 'lodash';
import {
  Syllable,
  System,
  Pack,
  Violation,
  LegacyFields,
  LEGACY_PACK,
  packOf,
  resolveSystem,
  healTrajs,
  trackIsPhonetic,
  vocalTrack,
  wellFormedSyllable,
  projectTrack,
  spansFromAnchors,
  checkInvariants,
  splitViolations,
  legacyFormOf,
  silent,
} from '@shared/syllables';
import { SyllableParts, romanizationOf } from '@shared/syllableText';

/** Result of a lyric-mode edit: refused edits say why, in words for the person. */
export type SyllableEditResult = { ok: true; syllable?: Syllable; warning?: string } | { ok: false; reason: string };

/** One syllable as the lyric lane shows it. */
export interface SyllableSpan {
  syllable: Syllable;
  /** row-0 trajectories it spans, in order */
  trajs: Trajectory[];
  /** absolute times (s) */
  start: number;
  end: number;
  /** stored in a frozen phrase: shown, never edited */
  frozen: boolean;
}

const initSecCategorization = (): SecCatType => {
  return {
    "Pre-Chiz Alap": {
      "Pre-Chiz Alap": false
    },
    "Alap": {
      "Alap": false,
      "Jor": false,
      "Alap-Jhala": false
    },
    "Composition Type": {
      "Dhrupad": false,
      "Bandish": false,
      "Thumri": false,
      "Ghazal": false,
      "Qawwali": false,
      "Dhun": false,
      "Tappa": false,
      "Bhajan": false,
      "Kirtan": false,
      "Kriti": false,
      "Masitkhani Gat": false,
      "Razakhani Gat": false,
      "Ferozkhani Gat": false,
    },
    "Comp.-section/Tempo": {
      "Ati Vilambit": false,
      "Vilambit": false,
      "Madhya": false,
      "Drut": false,
      "Ati Drut": false,
      "Jhala": false,
    },
    "Tala": {
      "Ektal": false,
      "Tintal": false,
      "Rupak": false,
    },
    "Improvisation": {
      "Improvisation": false,
    },
    "Other": {
      "Other": false,
    },
    "Top Level": "None"
  }
}

const durationsOfFixedPitches = (trajs: Trajectory[], {
  inst = 0, 
  outputType = 'pitchNumber',
  countType = 'cumulative'  // 'cumulative' or 'proportional'
}: {
  inst?: number,
  outputType?: OutputType,
  countType?: 'cumulative' | 'proportional'
} = {}) => {
  const pitchDurs: NumObj = {};
  trajs.forEach(traj => {
	const trajPitchDurs = traj.durationsOfFixedPitches({ 
	  outputType: outputType,
	});
	if (typeof trajPitchDurs !== 'object' || trajPitchDurs === null) {
	  throw new SyntaxError(`invalid trajPitchDurs type, must be object: ` +
		`${trajPitchDurs}`)
	}
	Object.keys(trajPitchDurs).forEach(pitchNumber => {
	  if (pitchDurs[pitchNumber]) {
		pitchDurs[pitchNumber] += trajPitchDurs[pitchNumber];
	  } else {
		pitchDurs[pitchNumber] = trajPitchDurs[pitchNumber];
	  }
	})
  })
  if (countType === 'cumulative') {
	return pitchDurs
  } else if (countType === 'proportional') {
	let totalDuration = 0;
	Object.keys(pitchDurs).forEach(pitchNumber => {
	  totalDuration += pitchDurs[pitchNumber];
	})
	Object.keys(pitchDurs).forEach(pitchNumber => {
	  pitchDurs[pitchNumber] /= totalDuration;
	})
	return pitchDurs
  }
}

/**
 * Invariant errors that freeze a stored phrase (Jon, 2026-11-13). These are the ones
 * where projecting the tier would overwrite legacy fields from data that does
 * not describe the phrase (a dangling, misplaced or unreadable anchor). Key and
 * coverage errors are not here: routine edits on non-Hindi pieces produce
 * unanchored-start, and freezing for it would switch off re-homing.
 */
const FREEZE_CODES = new Set([
  'syllable-malformed', 'anchor-missing', 'anchor-silence', 'anchor-order', 'traj-uid-missing',
]);

class Piece {
  // phrases: Phrase[];
  durTot?: number;
  // durArray?: number[];
  raga: Raga;
  title: string;
  dateCreated: Date;
  dateModified: Date;
  location: string;
  _id?: string;
  audioID?: string;
  audio_DB_ID?: string;
  userID?: string;
  name?: string;
  family_name?: string;
  given_name?: string;
  permissions?: string;
  instrumentation: Instrument[];
  trackTitles: string[];
  possibleTrajs: { [key: string]: number[] };
  meters: Meter[];
  explicitPermissions: {
    edit: string[],
    view: string[],
    publicView: boolean
  };
  soloist?: string;
  soloInstrument?: string;
  phraseGrid: Phrase[][];
  durArrayGrid: number[][];
  private _sectionStartsGrid?: number[][]; // Legacy storage for migration
  sectionCatGrid: SecCatType[][];
  excerptRange?: ExcerptRange;
  adHocSectionCatGrid: string[][][];
  assemblageDescriptors: AssemblageDescriptor[];
  /**
   * PROP-7: the transcription system. undefined = Hindustani. Its presence is
   * the syllable-tier feature flag (see syllableTierEnabled).
   */
  system?: System;
  /** PROP-8: per-track source text as given; reference only, never parsed. */
  lyricsText?: (string | null)[];
  /**
   * PROP-8 in-memory syllable tier for every track: one pool, each syllable
   * anchored to a row-0 trajectory uniqueId. Phrase membership is derived from
   * the anchor at save time (Piece.syncSyllables), which IS re-homing: a
   * syllable always lands in the phrase that holds its anchor trajectory, so
   * phrase splits, merges and moved divisions need no bookkeeping here, and a
   * merge cannot lose a deleted phrase's list. A syllable whose trajectory no
   * longer exists is dropped.
   */
  syllablePool?: Syllable[];
  /** Phrases / row-0 trajectories that arrived with (or were saved with) a stored tier. */
  storedSyllablePhraseUids: Set<string> = new Set();
  storedSyllableTrajUids: Set<string> = new Set();
  /**
   * Phrases whose STORED tier is structurally broken on load (FREEZE_CODES;
   * Jon, 2026-11-13). Such a phrase is frozen: its
   * stored list is re-emitted verbatim, its legacy fields are never projected
   * over or resynced, and the rest of the track treats it like a silence.
   * Nothing is lost and nothing throws. Other errors (unknown keys,
   * unanchored-start, ...) are reported and never block a save.
   */
  frozenSyllablePhraseUids: Set<string> = new Set();
  /**
   * 'auto' (default): persist the tier per the feature flag. 'all': persist
   * every phrase's tier as if the flag were on; the dry-run harness and the
   * conformance tests use it to exercise the full 0.3.0 save.
   */
  persistSyllables: 'auto' | 'all' = 'auto';
  /**
   * Each syllable's extent (row-0 uniqueIds) as of the last load, save or tier
   * edit, so a syllable whose anchor trajectory is deleted can move to the next
   * sounding trajectory of its old extent (spec §13) instead of vanishing.
   */
  private lastSyllableExtents: WeakMap<Syllable, string[]> = new WeakMap();
  /** Load-time invariant violations (errors and the track-not-vocal warning). */
  syllableViolations: Violation[] = [];

  constructor({
    phrases = [],
    durTot = undefined,
    durArray = undefined,
    raga = new Raga(),
    title = 'untitled',
    dateCreated = new Date(),
    dateModified = new Date(),
    location = 'Santa Cruz',
    _id = undefined,
    audioID = undefined,
    audio_DB_ID = undefined,
    userID = undefined,
    name = undefined,
    family_name = undefined,
    given_name = undefined,
    permissions = undefined,
    sectionStarts = undefined,
    instrumentation = [Instrument.Sitar],
    trackTitles = undefined,
    meters = [],
    sectionCategorization = undefined,
    explicitPermissions = undefined,
    soloist = undefined,
    soloInstrument = undefined,
    phraseGrid = undefined,
    durArrayGrid = undefined,
    sectionStartsGrid = undefined,
    sectionCatGrid = undefined,
    excerptRange = undefined,
    adHocSectionCatGrid = undefined,
	assemblageDescriptors = undefined,
    system = undefined,
    lyricsText = undefined,

  }: {
    phrases?: Phrase[],
    durTot?: number,
    durArray?: number[],
    raga?: Raga,
    title?: string,
    dateCreated?: Date,
    dateModified?: Date,
    location?: string,
    _id?: string,
    audioID?: string,
    audio_DB_ID?: string,
    userID?: string,
    name?: string,
    family_name?: string,
    given_name?: string,
    permissions?: string,
    sectionStarts?: number[],
    instrumentation?: Instrument[],
    trackTitles?: string[],
    meters?: Meter[],
    sectionCategorization?: SecCatType[],
    explicitPermissions?: {
      edit: string[],
      view: string[],
      publicView: boolean
    },
    soloist?: string,
    soloInstrument?: string,
    phraseGrid?: Phrase[][],
    durArrayGrid?: number[][],
    sectionStartsGrid?: number[][],
    sectionCatGrid?: SecCatType[][],
    excerptRange?: ExcerptRange,
    adHocSectionCatGrid?: string[][][],
	assemblageDescriptors?: AssemblageDescriptor[],
    system?: System | null,
    lyricsText?: (string | null)[] | null,
  } = {}) {
    this.system = system === null || system === undefined
      ? undefined : JSON.parse(JSON.stringify(system));
    this.lyricsText = lyricsText === null || lyricsText === undefined
      ? undefined : [...lyricsText];
    this.meters = meters;

    // setting up grids so they can transform from non-grid specs
    if (phraseGrid !== undefined) {
      this.phraseGrid = phraseGrid;
    } else {
      this.phraseGrid = [phrases];
    }
    for (let i = 1; i < instrumentation.length; i++) {
      this.phraseGrid.push([])
    }
    this.phraseGrid.length = instrumentation.length;
    if (durArrayGrid !== undefined) {
      this.durArrayGrid = durArrayGrid;
    } else {
      this.durArrayGrid = durArray === undefined ? [[]] : [durArray];
    }
    for (let i = 1; i < instrumentation.length; i++) {
      this.durArrayGrid.push([])
    }
    this.durArrayGrid.length = instrumentation.length;

    // Migration: Handle old sectionStartsGrid format
    if (sectionStartsGrid !== undefined) {
      // Use setter to convert to phrase properties
      this.sectionStartsGrid = sectionStartsGrid;
    } else if (sectionStarts !== undefined) {
      // Old single-track format
      this.sectionStartsGrid = [sectionStarts];
    } else {
      // Default: first phrase of each track is a section start
      this.phraseGrid.forEach((phrases, trackIdx) => {
        if (phrases.length > 0 && phrases[0]) {
          phrases[0].isSectionStart = true;
        }
      });
    }
    if (sectionCatGrid !== undefined) {
      this.sectionCatGrid = sectionCatGrid;
      if (this.sectionCatGrid.length === 0) {
        const ss = this.sectionStartsGrid[0];
        this.sectionCatGrid.push(ss.map(() => initSecCategorization()));
      }
      for (let i = 1; i < instrumentation.length; i++) {
        const ss = this.sectionStartsGrid[i];
        this.sectionCatGrid.push(ss.map(() => initSecCategorization()))
      }
    } else {
      this.sectionCatGrid = this.sectionStartsGrid.map((ss, ssIdx) => {
        if (ssIdx === 0) {
          if (sectionCategorization !== undefined) {
            const sc = sectionCategorization;
            sc.forEach(this.cleanUpSectionCategorization);
            return sc;
          } else {
            return ss.map(() => initSecCategorization())
          }
        }
        return ss.map(() => initSecCategorization())
      })
    }
    if (adHocSectionCatGrid !== undefined) {
      this.adHocSectionCatGrid = adHocSectionCatGrid;
      // Remove any empty-string entries from the nested ad-hoc arrays
      this.adHocSectionCatGrid = this.adHocSectionCatGrid.map(track =>
        track.map(fields => fields.filter(field => field !== ''))
      );
    } else {
      this.adHocSectionCatGrid = this.sectionCatGrid.map(sc => {
        return sc.map(() => [])
      })
    }
    while (this.adHocSectionCatGrid.length < this.sectionStartsGrid.length) {
      this.adHocSectionCatGrid.push(this.adHocSectionCatGrid[0].map(() => []))
    }
    this.raga = raga;
    if (this.phrases.length === 0) {
      if (durTot === undefined) {
        this.durTot = 1;
        this.durArray = [];
      } else {
        this.durTot = durTot;
        this.durArray = []
      }
    } else {
      this.durTotFromPhrases();
      this.durArrayFromPhrases();
      this.updateStartTimes()
    }
    this.putRagaInPhrase();
    this.title = title;
    this.dateCreated = dateCreated;
    this.dateModified = dateModified;
    this.location = location;
    this._id = _id;
    this.audioID = audioID;
    this.audio_DB_ID = audio_DB_ID;
    this.userID = userID;
    this.permissions = permissions;
    this.name = name;
    this.family_name = family_name;
    this.given_name = given_name;
    this.soloist = soloist;
    this.soloInstrument = soloInstrument;
    this.instrumentation = instrumentation;

    // Initialize trackTitles array to match instrumentation length
    if (trackTitles !== undefined) {
      this.trackTitles = trackTitles;
    } else {
      // Create empty strings for each instrument track
      this.trackTitles = new Array(this.instrumentation.length).fill('');
    }
    // Ensure trackTitles array matches instrumentation length
    while (this.trackTitles.length < this.instrumentation.length) {
      this.trackTitles.push('');
    }
    while (this.trackTitles.length > this.instrumentation.length) {
      this.trackTitles.pop();
    }

    // this is really confusing becuase id12 is silent. The current solution 
    // is to just skip that number; so 12 listed below is really id13
    this.possibleTrajs = {
      [Instrument.Sitar]: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13], 
      [Instrument.Vocal_M]: [0, 1, 2, 3, 4, 5, 6, 12, 13],
      [Instrument.Vocal_F]: [0, 1, 2, 3, 4, 5, 6, 12, 13],
      [Instrument.Bansuri]: [0, 1, 2, 3, 4, 5, 6, 12, 13],
      [Instrument.Esraj]: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      [Instrument.Sarangi]: [0, 1, 2, 3, 4, 5, 6, 12, 13],
      [Instrument.Rabab]: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      [Instrument.Santoor]: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      [Instrument.Sarod]: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      [Instrument.Shehnai]: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      [Instrument.Surbahar]: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      [Instrument.Veena_Saraswati]: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      [Instrument.Veena_Vichitra]: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      [Instrument.Veena_Rudra_Bin]: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13],
      [Instrument.Violin]: [0, 1, 2, 3, 4, 5, 6, 12, 13],
      [Instrument.Harmonium]: [0, 12, 13],
    }

    this.sectionStartsGrid.forEach((ss, ssIdx) => {
      // A track can have section starts but no categorization row (e.g. a
      // track added after the grid was saved); start it empty and fill below.
      if (this.sectionCatGrid[ssIdx] === undefined) {
        this.sectionCatGrid[ssIdx] = [];
      }
      if (ss.length > this.sectionCatGrid[ssIdx].length) {
        const dif = ss.length - this.sectionCatGrid[ssIdx].length;
        for (let i = 0; i < dif; i++) {
          this.sectionCatGrid[ssIdx].push(initSecCategorization())
        }
      }
    })
    if (explicitPermissions === undefined) {
      this.explicitPermissions = {
        edit: [],
        view: [],
        publicView: true
      }
    } else {
      this.explicitPermissions = explicitPermissions
    }
    this.excerptRange = excerptRange;
	if (assemblageDescriptors === undefined) {
	  this.assemblageDescriptors = [];
	} else {
		this.assemblageDescriptors = assemblageDescriptors;
	}
    
    // Ensure string synchronization for polyphonic instruments
    this.ensureStringSynchronization();
  }

  ensureStringSynchronization() {
    this.phraseGrid.forEach((trackPhrases, trackIdx) => {
      const instrument = this.instrumentation[trackIdx];
      
      // Only for Sitar and Sarangi
      if (instrument === Instrument.Sitar || instrument === Instrument.Sarangi) {
        trackPhrases.forEach(phrase => {
          // Ensure trajectoryGrid[1] exists
          if (!phrase.trajectoryGrid[1]) {
            phrase.trajectoryGrid[1] = [];
          }
          
          // Only add silent trajectory if there's no content at all
          // OR if all existing trajectories are already silent
          const hasNonSilentContent = phrase.trajectoryGrid[1].some(traj => traj.id !== 12);
          
          if (phrase.trajectoryGrid[1].length === 0 || !hasNonSilentContent) {
            // Clear any existing silent trajectories first
            phrase.trajectoryGrid[1] = [];

            // Create single silent trajectory matching phrase duration
            const silentTraj = new Trajectory({
              id: 12,
              durTot: phrase.durTot,
              fundID12: this.raga.fundamental,
              startTime: 0
            });
            phrase.trajectoryGrid[1].push(silentTraj);

            // CRITICAL: Reset phrase to update indices
            phrase.reset();
          } else {
            // Reconcile a drifted second string with the phrase duration
            // (the main string is authoritative). Historic phrase divisions
            // could leave string-2 trajectories spanning the pre-division
            // range, stretching the piece timeline against the audio.
            const eps = 1e-6;
            const target = phrase.durTot ?? 0;
            const stringTrajs = phrase.trajectoryGrid[1];
            let sum = stringTrajs.reduce((a, t) => a + t.durTot, 0);
            if (sum > target + eps) {
              // Trim trailing silence; never cut sounding trajectories
              for (let i = stringTrajs.length - 1; i >= 0; i--) {
                if (sum <= target + eps || stringTrajs[i].id !== 12) break;
                const cut = Math.min(sum - target, stringTrajs[i].durTot);
                stringTrajs[i].durTot -= cut;
                sum -= cut;
                if (stringTrajs[i].durTot < eps) stringTrajs.splice(i, 1);
              }
              if (sum > target + eps) {
                console.warn(
                  `ensureStringSynchronization: track ${trackIdx}, phrase ` +
                  `${phrase.pieceIdx}: second-string trajectories span ` +
                  `${sum}s but the phrase is ${target}s; sounding content ` +
                  `extends past the phrase and was left untouched.`
                );
              }
              phrase.reset();
            } else if (sum < target - eps) {
              stringTrajs.push(new Trajectory({
                id: 12,
                durTot: target - sum,
                fundID12: this.raga.fundamental,
                startTime: sum
              }));
              phrase.reset();
            }
          }
        });
      }
    });
  }

  get phrases() {
    return this.phraseGrid[0]
  }

  set phrases(arr) {
    this.phraseGrid[0] = arr
  }

  get durArray() {
    return this.durArrayGrid[0]
  }

  set durArray(arr) {
    this.durArrayGrid[0] = arr
  }

  // Computed property that derives section starts from phrase properties
  get sectionStartsGrid(): number[][] {
    return this.phraseGrid.map(phrases =>
      phrases
        .map((p, idx) => ({ phrase: p, idx }))
        .filter(({ phrase }) => phrase.isSectionStart)
        .map(({ idx }) => idx)
    );
  }

  // Setter for backward compatibility during migration
  set sectionStartsGrid(grid: number[][]) {
    grid.forEach((sectionIndices, trackIdx) => {
      if (this.phraseGrid[trackIdx]) {
        this.phraseGrid[trackIdx].forEach((phrase, pIdx) => {
          phrase.isSectionStart = sectionIndices.includes(pIdx);
        });
      }
    });
  }

  get sectionStarts() {
    return this.sectionStartsGrid[0]
  }

  set sectionStarts(arr) {
    this.sectionStartsGrid[0] = arr
  }

  get sectionCategorization() {
    return this.sectionCatGrid[0]
  }

  set sectionCategorization(arr) { 
    this.sectionCatGrid[0] = arr
  }
  
  get assemblages(): Assemblage[] {
	return this.assemblageDescriptors.map(ad => 
	  Assemblage.fromDescriptor(ad, this.phraseGrid.flat())
	)
  }

  // Ensure trackTitles array stays synchronized with instrumentation
  syncTrackTitles() {
    // Initialize trackTitles if it doesn't exist
    if (!this.trackTitles) {
      this.trackTitles = new Array(this.instrumentation.length).fill('');
    }

    // Ensure trackTitles array matches instrumentation length
    while (this.trackTitles.length < this.instrumentation.length) {
      this.trackTitles.push('');
    }
    while (this.trackTitles.length > this.instrumentation.length) {
      this.trackTitles.pop();
    }
  }

  chikariFreqs(instIdx: number) {
    return this.raga.chikariPitches.map(p => p ? p.frequency : 0);
  }

  updateFundamental(fundamental: number) {
    this.raga.fundamental = fundamental;
    this.phraseGrid.forEach(phrases => {
      phrases.forEach(phrase => phrase.updateFundamental(fundamental))
    })
  }

  cleanUpSectionCategorization(c: SecCatType) {
    if (c['Improvisation'] === undefined) {
      c['Improvisation'] = { "Improvisation": false }
    }
    if (c['Other'] === undefined) {
      c['Other'] = { "Other": false }
    }
    if (c['Top Level'] === undefined) {
      const com = c['Composition Type'];
      let comSecTemp = c['Comp.-section/Tempo'];
      if (comSecTemp === undefined) {
      // @ts-ignore
      comSecTemp = c['Composition-section/Tempo']
      }
      const tala = c['Tala'];
      const improv = c['Improvisation'];
      const other = c['Other'];
      const someTrue = (obj: object) => {
        return Object.values(obj).some(v => v)
      };
      if (c['Pre-Chiz Alap']['Pre-Chiz Alap']) {
        c['Top Level'] = 'Pre-Chiz Alap'
      } else if (someTrue(c['Alap'])) {
        c['Top Level'] = 'Alap'
      } else if (someTrue(com) || someTrue(comSecTemp) || someTrue(tala)) {
        c['Top Level'] = 'Composition'
      } else if (improv['Improvisation']) {
        c['Top Level'] = 'Improvisation'
      } else if (other['Other']) {
        c['Top Level'] = 'Other'
      } else {
        c['Top Level'] = 'None'
      }
    }
    if (c['Comp.-section/Tempo'] === undefined) {
      // @ts-ignore
      c['Comp.-section/Tempo'] = c['Composition-section/Tempo'];
      // @ts-ignore
      delete c['Composition-section/Tempo']
    }
  }

  putRagaInPhrase() {
    this.phraseGrid.forEach(ps => ps.forEach(p => p.raga = this.raga))
  }

  addMeter(meter: Meter) {
    if (this.meters.length === 0) {
      this.meters.push(meter);
    } else {
      const start = meter.startTime;
      const end = start + meter.durTot;
      // Small tolerance for near-overlaps (e.g., user tapped slightly before previous meter ended)
      const tolerance = 0.1; // 100ms tolerance

      this.meters.forEach(m => {
        const mEnd = m.startTime + m.durTot;

        // Check overlap with tolerance - allow small overlaps within tolerance
        // c1: new meter starts inside existing meter (with tolerance)
        const c1 = m.startTime <= start && mEnd - tolerance > start;
        // c2: new meter ends inside existing meter
        const c2 = m.startTime < end && mEnd > end;
        // c3: new meter completely contains existing meter
        const c3 = m.startTime > start && mEnd < end;

        if (c1 || c2 || c3) {
          throw new Error('meters overlap')
        }
      })
      this.meters.push(meter);
    }
  }

  removeMeter(meter: Meter) {
    const idx = this.meters.indexOf(meter);
    this.meters.splice(idx, 1);
  }

  durStarts(track=0) {
    if (this.durArray === undefined) {
      throw new Error('durArray is undefined')
    }
    if (this.durTot === undefined) {
      throw new Error('durTot is undefined')
    }
    const starts = getStarts(this.durArrayGrid[track]
        .map(d => d * this.durTot!));
    return starts
  }

  get trajIdxs() {
    return this.possibleTrajs[this.instrumentation[0]]
  }
 
  get trajIdxsGrid() {
    return this.instrumentation.map(i => this.possibleTrajs[i])
  }

  allGroups({ instrumentIdx = 0 }: { instrumentIdx?: number } = {}) {
    const allGroups: Group[] = [];
    this.phrases.forEach(p => {
      allGroups.push(...p.getGroups(instrumentIdx))
    });
    return allGroups

  }

  updateStartTimes() {
    this.phraseGrid.forEach((phrases, idx) => {
      phrases.forEach((p, i) => {
        p.startTime = this.durStarts(idx)[i];
        p.pieceIdx = i;
        p.assignPhraseIdx();
      })
    })
  }

  durTotFromPhrases() {
    const durTots = this.phraseGrid.map(ps => {
      return ps
        .map(p => p.durTot as number)
        .reduce((a, b) => a + b, 0)
    });
    const maxDurTot = Math.max(...durTots);
    this.durTot = maxDurTot;
    durTots.forEach((d, t) => {
      if (d !== maxDurTot) {
        const extra = maxDurTot - d;
        const phrases = this.phraseGrid[t];
        const extraSilent = new Trajectory({
          id: 12,
          durTot: extra,
          fundID12: this.raga!.fundamental,
        });
        if (phrases.length === 0) {
          phrases.push(new Phrase({
            trajectories: [extraSilent],
            durTot: extra,
            raga: this.raga,
            instrumentation: this.instrumentation
          }));
          phrases[0].reset();
        } else {
          const lastPhrase = phrases[phrases.length - 1];
          lastPhrase.trajectories.push(extraSilent);
          lastPhrase.reset();
        }
      }
    })
  }

  durArrayFromPhrases() {
    this.durTotFromPhrases();
    this.phraseGrid.forEach((phrases, idx) => {
      this.durArrayGrid[idx] = phrases.map(p => {
        if (p.durTot === undefined) {
          throw new Error('p.durTot is undefined')
        } else if (isNaN(p.durTot)) {
          const removes = p.trajectories.filter(t => isNaN(t.durTot))
          removes.forEach(r => {
            const rIdx = p.trajectories.indexOf(r);
            p.trajectories.splice(rIdx, 1)
          })
          p.durTot = p.trajectories.map(t => {
            return t.durTot
          }).reduce((a, b) => a + b, 0)
        }
        return p.durTot / this.durTot!
      })
      this.updateStartTimes();
    })
  }

  realignPitches() {
    this.phraseGrid.forEach(ps => ps.forEach(p => p.realignPitches()))
  }


  // set up for one instrumnet, shoudl still work as is.
  get sections() {

    return this.sectionsGrid[0]
  }

  get sectionsGrid() {
    return this.sectionStartsGrid.map((ss, i) => {
      const sections: Section[] = [];
      ss.forEach((s, j) => {
        let slice;
        if (j === ss.length - 1) {
          slice = this.phraseGrid[i].slice(s)
        } else {
          slice = this.phraseGrid[i].slice(s, ss[j + 1])
        }
        sections.push(new Section({
          phrases: slice,
          categorization: this.sectionCatGrid[i][j],
          adHocCategorization: this.adHocSectionCatGrid[i][j],
        }))
      });
      return sections
    })
  }

  trackFromTraj(traj: Trajectory) {
    let track: number | undefined = undefined;
    for (let i = 0; i < this.instrumentation.length; i++) {
      // Check both strings for the trajectory
      for (let stringIdx = 0; stringIdx < 2; stringIdx++) {
        const trajs = this.allTrajectories(i, stringIdx);
        const trajUIds = trajs.map(t => t.uniqueId);
        if (trajUIds.includes(traj.uniqueId)) {
          track = i;
          break;
        }
      }
      if (track !== undefined) break;
    }
    if (track === undefined) {
      throw new Error('Trajectory not found')
    }
    return track
  }

  trackFromTrajUId(trajUId: string) {
    let track: number | undefined = undefined;
    for (let i = 0; i < this.instrumentation.length; i++) {
      // Check both strings for the trajectory
      for (let stringIdx = 0; stringIdx < 2; stringIdx++) {
        const trajs = this.allTrajectories(i, stringIdx);
        const trajUIds = trajs.map(t => t.uniqueId);
        if (trajUIds.includes(trajUId)) {
          track = i;
          break;
        }
      }
      if (track !== undefined) break;
    }
    if (track === undefined) {
      throw new Error('Trajectory not found')
    }
    return track
  }

  stringFromTraj(traj: Trajectory) {
    const track = this.trackFromTraj(traj);
    for (let stringIdx = 0; stringIdx < 2; stringIdx++) {
      const trajs = this.allTrajectories(track, stringIdx);
      const trajUIds = trajs.map(t => t.uniqueId);
      if (trajUIds.includes(traj.uniqueId)) {
        return stringIdx;
      }
    }
    throw new Error('Trajectory not found in any string');
  }

  phraseFromUId(uId: string): Phrase {
    let phrase: Phrase | undefined = undefined;
    this.phraseGrid.forEach(ps => {
      ps.forEach(p => {
        if (p.uniqueId === uId) {
          phrase = p
        }
      })
    });
    if (phrase === undefined) {
      throw new Error('Phrase not found')
    }
    return phrase
  }

  trackFromPhraseUId(phraseUId: string) {
    let track: number | undefined = undefined;
    for (let i = 0; i < this.instrumentation.length; i++) {
      const phrases = this.phraseGrid[i];
      const phraseUIds = phrases.map(p => p.uniqueId);
      if (phraseUIds.includes(phraseUId)) {
        track = i;
        break
      }
    }
    if (track === undefined) {
      throw new Error('Phrase not found')
    }
    return track
  }

  allPitches({ repetition=true, pitchNumber=false } = {}, track=0) {
    let allPitches: Pitch[] = [];
    const phrases = this.phraseGrid[track];
    phrases.forEach(p => allPitches.push(...p.allPitches()));
    if (!repetition) {
      allPitches = allPitches.filter((pitch, i) => {
        if (typeof pitch === 'number') {
          throw new Error('pitch is a number')
        }
        const c1 = i === 0;
        const lastP = allPitches[i-1];
        if (typeof lastP === 'number') {
          throw new Error('lastP is a number')
        }
        const c2 = pitch.swara === lastP?.swara;
        const c3 = pitch.oct === lastP?.oct;
        const c4 = pitch.raised === lastP?.raised;
        return c1 || !(c2 && c3 && c4)
      })
    }
    if (pitchNumber) {
      const allPitchNumbers = allPitches.map((p) => {
        if (typeof p === 'number') {
          throw new Error('p is a number')
        }
        return p.numberedPitch
      })
      return allPitchNumbers
    } else {
      return allPitches
    }
  }

  get highestPitchNumber() {
    return Math.max(...this.allPitches({ pitchNumber: true }) as number[]);
  }

  get lowestPitchNumber() {
    return Math.min(...this.allPitches({ pitchNumber: true }) as number[])
  }

  allTrajectories(inst = 0, stringIdx = 0) {
    const allTrajectories: Trajectory[] = [];
    this.phraseGrid[inst].forEach((phrase, pIdx) => {
      if (phrase.trajectoryGrid[stringIdx]) {
        allTrajectories.push(...phrase.trajectoryGrid[stringIdx]);
      }
    });
    return allTrajectories
  }

  trajFromTime(time: number, track: number, stringIdx = 0) {
    const trajs = this.allTrajectories(track, stringIdx);
    const starts = this.trajStartTimes(track, stringIdx);
    const endTimes = starts.map((s, i) => s + trajs[i].durTot);
    const idx = findLastIndex(starts, s => time >= s);
    if (idx === -1) {
      return trajs[0]
    } else {
      const eT = endTimes[idx];
      if (time < eT) {
        return trajs[idx]
      } else {
        return trajs[idx + 1]
      }
    }
  }

  trajFromUId(uId: string, track: number) {
    // Check both strings for the trajectory
    let traj = this.allTrajectories(track, 0).find(t => t.uniqueId === uId);
    if (!traj) {
      traj = this.allTrajectories(track, 1).find(t => t.uniqueId === uId);
    }
    if (traj === undefined) {
      throw new Error('Trajectory not found')
    }
    return traj
  }

  phraseFromTime(time: number, track: number) {
    const starts = this.durStarts(track);
    const idx = findLastIndex(starts, s => time >= s);
    return this.phraseGrid[track][idx]
  }

  phraseIdxFromTime(time: number, track: number) {
    const starts = this.durStarts(track);
    const idx = findLastIndex(starts, s => time >= s);
    return idx
  }

  trajStartTimes(inst = 0, stringIdx = 0) {
    const trajs = this.allTrajectories(inst, stringIdx);
    
    // For second string, use phrase-boundary calculation since the trajectory 
    // structures don't match between strings (different counts/durations)
    if (stringIdx > 0) {
      return trajs.map(traj => {
        const phrase = this.phraseGrid[inst].find(p => 
          p.trajectoryGrid[stringIdx] && p.trajectoryGrid[stringIdx].includes(traj)
        );
        if (!phrase) {
          console.error(`Phrase not found for trajectory ${traj.uniqueId} on string ${stringIdx}`);
          return 0;
        }
        return phrase.startTime! + traj.startTime!;
      });
    }
    
    // For primary string, use cumulative duration 
    const durs = trajs.map(t => t.durTot);
    return durs.reduce((acc, dur, idx) => {
      if (idx < durs.length - 1) {
        acc.push(acc[acc.length - 1] + dur);
      }
      return acc
    }, [0]);
  }


  // --- Per-chunk queries -----------------------------------------------------
  // The chunked*() methods below build every chunk of the whole piece and the
  // renderer then keeps one of them, so loading a single chunk cost
  // O(items x chunks). These return exactly chunked*()[idx] in O(items).

  private chunkOf<T>(items: T[], time: (item: T) => number, duration: number, idx: number): T[] {
    const start = idx * duration;
    const end = start + duration;
    return items.filter(item => {
      const t = time(item);
      return t >= start && t < end;
    });
  }

  /** Same as chunkedTrajs(inst, duration, stringIdx)[idx]. */
  trajsInChunk(inst = 0, duration = 30, stringIdx = 0, idx = 0) {
    const trajs = this.allTrajectories(inst, stringIdx);
    const durs = trajs.map(t => t.durTot);
    const starts = getStarts(durs);
    const endTimes = getEnds(durs);
    const i = idx * duration;
    return trajs.filter((_, j) => {
      const s = starts[j];
      const e = endTimes[j];
      return (s >= i && s < i + duration) ||
        (e > i && e <= i + duration) ||
        (s < i && e > i + duration);
    });
  }

  /** Same as chunkedDisplaySargam(inst, duration, stringIdx)[idx]. */
  displaySargamInChunk(inst = 0, duration = 30, stringIdx = 0, idx = 0) {
    return this.chunkOf(this.allDisplaySargam(inst, stringIdx), s => s.time, duration, idx);
  }

  /** Same as chunkedDisplayVowels(inst, duration)[idx]. */
  displayVowelsInChunk(inst = 0, duration = 30, idx = 0) {
    return this.chunkOf(this.allDisplayVowels(inst), v => v.time, duration, idx);
  }

  /** Same as chunkedDisplayConsonants(inst, duration, stringIdx)[idx]. */
  displayConsonantsInChunk(inst = 0, duration = 30, stringIdx = 0, idx = 0) {
    return this.chunkOf(this.allDisplayEndingConsonants(inst, stringIdx), c => c.time, duration, idx);
  }

  /** Same as chunkedDisplayChikaris(inst, duration)[idx]. */
  displayChikarisInChunk(inst = 0, duration = 30, idx = 0) {
    return this.chunkOf(this.allDisplayChikaris(inst), c => c.time, duration, idx);
  }

  /** Same as chunkedDisplayBols(inst, duration, stringIdx)[idx]. */
  displayBolsInChunk(inst = 0, duration = 30, stringIdx = 0, idx = 0) {
    return this.chunkOf(this.allDisplayBols(inst, stringIdx), b => b.time, duration, idx);
  }

  /** Same as chunkedPhraseDivs(inst, duration)[idx]. */
  phraseDivsInChunk(inst = 0, duration = 30, idx = 0) {
    return this.chunkOf(this.allPhraseDivs(inst), pd => pd.time, duration, idx);
  }

  /** Same as chunkedMeters(duration)[idx]. */
  metersInChunk(duration = 30, idx = 0) {
    return this.chunkOf(this.meters, m => m.startTime, duration, idx);
  }

  chunkedTrajs(inst = 0, duration = 30, stringIdx = 0) {
    // for all trajs in the piece, return an array of arrays of trajs, each
    // containing trajs that overlap with a chunk of the given duration
    const trajs = this.allTrajectories(inst, stringIdx);
    const durs = trajs.map(t => t.durTot);
    const starts = getStarts(durs);
    const endTimes = getEnds(durs);
    const chunks: Trajectory[][] = [];
    for (let i = 0; i < this.durTot!; i += duration) {
      const f1 = (startTime: number) => {
        return startTime >= i && startTime < i + duration
      };
      const f2 = (endTime: number) => {
        return endTime > i && endTime <= i + duration
      };
      const f3 = (startTime: number, endTime: number) => {
        return startTime < i && endTime > i + duration
      };
      const chunk = trajs.filter((_, j) => {
        return f1(starts[j]) || f2(endTimes[j]) || f3(starts[j], endTimes[j])
      });
      chunks.push(chunk)
    }
    const lastChunk = trajs.filter((_, j) => {
      return starts[j] >= this.durTot! - duration
    });
    return chunks
  }

  allDisplayBols(inst = 0, stringIdx = 0) {
    const trajs = this.allTrajectories(inst, stringIdx);
    const starts = this.trajStartTimes(inst);
    const idxs: number[] = [];
    const bols: BolDisplayType[] = trajs
      .filter((t, tIdx) => {
        const hasPluck = t.articulations['0.00'] && t.articulations['0.00'].name === 'pluck';
        const hasValidLogFreq = t.logFreqs.length > 0 && isFinite(t.logFreqs[0]);
        if (hasPluck && hasValidLogFreq) {
          idxs.push(tIdx)
        }
        return hasPluck && hasValidLogFreq
      })
      .map((t, tIdx) => {
        const time = starts[idxs[tIdx]];
        const bol = t.articulations['0.00'].strokeNickname!;
        const uId = t.uniqueId!;
        const logFreq = t.logFreqs[0];
        return { time, bol, uId, logFreq, track: inst }
      })
    return bols
  }

  allDisplaySargam(inst = 0, stringIdx = 0){
    const trajs = this.allTrajectories(inst, stringIdx);
    const starts = this.trajStartTimes(inst);
    const sargams: SargamDisplayType[] = [];
    let lastPitch: { logFreq?: number, time?: number } = {
      logFreq: undefined,
      time: undefined
    };
    trajs.forEach((t, i) => {
      if (t.id !== 12) {
        const subDurs = t.durArray!.map(d => d * t.durTot);
        let timePts = getStarts(subDurs);
        timePts.push(t.durTot);
        timePts = timePts.map(d => d + starts[i]);
        timePts.forEach((tp, tpIdx) => {
          const logFreq = t.logFreqs[tpIdx] ? 
            t.logFreqs[tpIdx] : 
            t.logFreqs[tpIdx - 1];
          const cLF = lastPitch.logFreq === logFreq;
          const cT = lastPitch.time === tp;
          if (!(cLF || (cLF && cT))) {
            sargams.push({
              logFreq: logFreq!,
              sargam: t.pitches[tpIdx].sargamLetter,
              time: tp,
              uId: t.uniqueId!,
              track: inst,
              solfege: t.pitches[tpIdx].solfegeLetter,
              pitchClass: t.pitches[tpIdx].chroma.toString(),
              westernPitch: t.pitches[tpIdx].westernPitch,
            })
          };
          lastPitch = {
            logFreq: logFreq,
            time: tp
          }
        })
      }
    });
    const phraseDivs = (this.phraseGrid[inst].map(p => p.startTime! + p.durTot!));
    const pwr = 10 ** 5;
    const roundedPDS = phraseDivs.map(pd => Math.round(pd * pwr) / pwr);
    
    sargams.forEach((s, sIdx) => {
      let pos: number = 1;
      let lastHigher = true;
      let nextHigher = true;
      if (sIdx !== 0 && sIdx !== sargams.length - 1) {
        const lastS = sargams[sIdx - 1];
        const nextS = sargams[sIdx + 1];
        lastHigher = lastS.logFreq! > s.logFreq!;
        nextHigher = nextS.logFreq! > s.logFreq!;
      }
      if (lastHigher && nextHigher) {
        pos = 0
      } else if (!lastHigher && !nextHigher) {
        pos = 1
      } else if (lastHigher && !nextHigher) {
        pos = 3
      } else if (!lastHigher && nextHigher) {
        pos = 2
      }
      if (roundedPDS.includes(Math.round(s.time * pwr) / pwr)) {
        if (nextHigher) {
          pos = 5
        } else {
          pos = 4
        }
      }
      s.pos = pos
    })

    return sargams
  }

  allPhraseDivs(inst = 0) {
    const phraseDivObjs: PhraseDivDisplayType[] = [];
    this.phraseGrid[inst].forEach((p, pIdx) => {
      if (pIdx !== 0) {
        phraseDivObjs.push({
          time: p.startTime!,
          type: this.sectionStartsGrid[inst].includes(pIdx) ? 
            'section' : 
            'phrase',
          idx: pIdx,
          track: inst,
          uId: p.uniqueId
        })
      }
    });
    return phraseDivObjs
  }

  allDisplayVowels(inst = 0, stringIdx = 0) {
    const vocalInsts = [Instrument.Vocal_M, Instrument.Vocal_F];
    const displayVowels: VowelDisplayType[] = []
    if (vocalInsts.includes(this.instrumentation[inst])) {
      this.phraseGrid[inst].forEach(phrase => {
        const firstTrajIdxs = phrase.firstTrajIdxs(stringIdx);
        const phraseStart = phrase.startTime!;
        firstTrajIdxs.forEach(tIdx => {
          if (phrase.trajectoryGrid[stringIdx] && phrase.trajectoryGrid[stringIdx][tIdx]) {
            const traj = phrase.trajectoryGrid[stringIdx][tIdx];
          const time = phraseStart + traj.startTime!;
          const logFreq = traj.logFreqs[0];
          const withC = traj.startConsonant !== undefined;
          const art = withC ? traj.articulations['0.00'] : undefined;
          let text: string = '';
          const ipaText = withC ? art!.ipa + traj.vowelIpa! : traj.vowelIpa!;
          const devanagariText = withC ? 
            art!.hindi + traj.vowelHindi! :
            traj.vowelHindi!;
          const englishText = withC ?
            art!.engTrans + traj.vowelEngTrans! :
            traj.vowelEngTrans!;
          const uId = traj.uniqueId!;
          displayVowels.push({
            time, 
            logFreq, 
            ipaText, 
            devanagariText, 
            englishText,
            uId
          })
          }
        })
      })
    } else {
      throw new Error('instrumentation is not vocal')
    }
    return displayVowels
  }

  allDisplayEndingConsonants(inst = 0, stringIdx = 0) {
    const vocalInsts = ['Vocal (M)', 'Vocal (F)'];
    const displayEndingConsonants: ConsonantDisplayType[] = [];
    const trajs = this.allTrajectories(inst, stringIdx);
    trajs.forEach((t, i) => {
      if (t.endConsonant !== undefined) {
        const phrase = this.phraseGrid[inst].find(p => p.trajectories.includes(t));
        const phraseStart = phrase?.startTime;
        const time = phraseStart! + t.startTime! + t.durTot!;
        const logFreq = t.logFreqs[t.logFreqs.length - 1];
        const art = t.articulations['1.00'];
        const ipaText = art!.ipa!;
        const devanagariText = art!.hindi!;
        const englishText = art!.engTrans!;
        const uId = t.uniqueId!;
        displayEndingConsonants.push({
          time,
          logFreq,
          ipaText,
          devanagariText,
          englishText,
          uId
        })
      }
    });
    return displayEndingConsonants
  }

  allDisplayChikaris(inst = 0) {
    const chikaris: ChikariDisplayType[] = [];
    this.phraseGrid[inst].forEach(p => {
      const keys = Object.keys(p.chikaris);
      keys.forEach(k => {
        const chikari = p.chikaris[k];
        const time = p.startTime! + Number(k);
        chikaris.push({
          time,
          phraseTimeKey: k,
          phraseIdx: p.pieceIdx!,
          track: inst,
          chikari: chikari,
          uId: chikari.uniqueId
        })
      })
    })
    return chikaris
  }

  chunkedDisplayChikaris(inst = 0, duration = 30) {
    const displayChikaris = this.allDisplayChikaris(inst);
    const chunks: ChikariDisplayType[][] = [];
    for (let i = 0; i < this.durTot!; i += duration) {
      const chunk = displayChikaris.filter(c => {
        return c.time >= i && c.time < i + duration
      });
      chunks.push(chunk)
    }
    return chunks
  }

  chunkedDisplayConsonants(inst = 0, duration = 30, stringIdx = 0) {
    const displayEndingConsonants = this.allDisplayEndingConsonants(inst, stringIdx);
    const chunks: ConsonantDisplayType[][] = [];
    for (let i = 0; i < this.durTot!; i += duration) {
      const chunk = displayEndingConsonants.filter(c => {
        return c.time >= i && c.time < i + duration
      });
      chunks.push(chunk)
    }
    return chunks
  }

  chunkedDisplayVowels(inst = 0, duration = 30) {
    const displayVowels = this.allDisplayVowels(inst);
    const chunks: VowelDisplayType[][] = [];
    for (let i = 0; i < this.durTot!; i += duration) {
      const chunk = displayVowels.filter(v => {
        return v.time >= i && v.time < i + duration
      });
      chunks.push(chunk)
    }
    return chunks
  }

  chunkedDisplaySargam(inst = 0, duration = 30, stringIdx = 0) {
    const displaySargam = this.allDisplaySargam(inst, stringIdx);
    const chunks: SargamDisplayType[][] = [];
    for (let i = 0; i < this.durTot!; i += duration) {
      const chunk = displaySargam.filter(s => {
        return s.time >= i && s.time < i + duration
      });
      chunks.push(chunk)
    }
    return chunks
  }

  chunkedDisplayBols(inst = 0, duration = 30, stringIdx = 0) {
    const displayBols = this.allDisplayBols(inst, stringIdx);
    const chunks: BolDisplayType[][] = [];
    for (let i = 0; i < this.durTot!; i += duration) {
      const chunk = displayBols.filter(b => {
        return b.time >= i && b.time < i + duration
      });
      chunks.push(chunk)
    }
    return chunks
  }

  chunkedPhraseDivs(inst = 0, duration = 30) {
    const phraseDivs = this.allPhraseDivs(inst);
    const chunks: PhraseDivDisplayType[][] = [];
    for (let i = 0; i < this.durTot!; i += duration) {
      const chunk = phraseDivs.filter(pd => {
        return pd.time >= i && pd.time < i + duration
      });
      chunks.push(chunk)
    }
    return chunks
  }

  chunkedMeters(duration = 30) {
    const meters = this.meters;
    const chunks: Meter[][] = [];
    for (let i = 0; i < this.durTot!; i += duration) {
      const chunk = meters.filter(m => {
        return m.startTime >= i && m.startTime < i + duration
      });
      chunks.push(chunk)
    }
    return chunks
  }

  mostRecentTraj(time: number, inst: number = 0, stringIdx = 0) {
    const trajs = this.allTrajectories(inst, stringIdx);
    const endTimes = trajs.map(t => {
      const phrase = this.phraseGrid[inst].find(p => 
        p.trajectoryGrid[stringIdx] && p.trajectoryGrid[stringIdx].includes(t)
      );
      const phraseStart = phrase?.startTime;
      return phraseStart! + t.startTime! + t.durTot!
    })
    // find the latest endTime that is less than time
    const latestTime = endTimes
      .filter(t => t <= time)
      .reduce((max, t) => t > max ? t : max, -Infinity);
    const idx = endTimes.indexOf(latestTime);
    return trajs[idx]

  }

  durationsOfFixedPitches({ 
    inst = 0, 
    outputType = 'pitchNumber',
    stringIdx = 0 }: {
      inst?: number,
      outputType?: OutputType,
      stringIdx?: number
    } = {}) {
    const trajs = this.allTrajectories(inst, stringIdx);
    return durationsOfFixedPitches(trajs, { 
      inst: inst, 
      outputType: outputType 
    })
  }

  proportionsOfFixedPitches({ 
    inst = 0, 
    outputType = 'pitchNumber' 
  }: {
    inst?: number,
    outputType?: OutputType
  } = {}) {
    const pitchDurs = this.durationsOfFixedPitches({ 
      inst: inst,
      outputType: outputType
    })!;
    let totalDur = 0;
    Object.keys(pitchDurs).forEach(key => {
      totalDur += pitchDurs[key];
    });
    const pitchProps: NumObj = {};
    for (let key in pitchDurs) {
      pitchProps[key] = pitchDurs[key] / totalDur;
    }
    return pitchProps
  }

  setDurTot(durTot: number) {
    for (let inst = 0; inst < this.instrumentation.length; inst++) {
      const phrases = this.phraseGrid[inst];

      let lastPhrase: Phrase = phrases[phrases.length - 1];
      while (lastPhrase.durTot === 0) {
        phrases.pop();
        this.durTotFromPhrases();
        this.durArrayFromPhrases();
        lastPhrase = phrases[phrases.length - 1];
      }
      const trajs = lastPhrase.trajectories;
      const lastTraj: Trajectory = trajs[trajs.length - 1];
      if (lastTraj.id === 12) {
        const extraDur = durTot - this.durTot!;
        lastTraj.durTot += extraDur;
        lastPhrase.durTotFromTrajectories();
        lastPhrase.durArrayFromTrajectories();
        this.durArrayFromPhrases();
        this.updateStartTimes();
      }
    }
  }

  pulseFromId(id: string) {
    const allPulses = this.meters.map(m => m.allPulses).flat();
    const pulse = allPulses.find(p => p.uniqueId === id);
    return pulse
  }

  sIdxFromPIdx(pIdx: number, inst = 0) {
    // section index from phrase index
    // const ss = this.sectionStarts!;
    const ss = this.sectionStartsGrid[inst];
    const sIdx = ss.length - 1 - ss.slice().reverse().findIndex(s => pIdx >= s);
    return sIdx
  }

  pIdxFromGroup(g: Group) {
    const pIdx = this.phrases.findIndex(p => { // this `phrases` needs addressing, mostly in query.ts
      let bool = false;
      p.groupsGrid.forEach(gg => {
        if (gg.includes(g)) {
          bool = true
        }
      })
      return bool
    });
    return pIdx
  }

  toJSON() {
    // PROP-8: re-home, fold legacy edits into the tier, dual-write.
    this.syncSyllables();
    return {
      raga: this.raga,
      durTot: this.durTot,
      // durArray: removed — duplicate of durArrayGrid[0]
      title: this.title,
      dateCreated: this.dateCreated,
      dateModified: this.dateModified,
      location: this.location,
      _id: this._id,
      audioID: this.audioID,
      userID: this.userID,
      permissions: this.permissions,
      name: this.name,
      family_name: this.family_name,
      given_name: this.given_name,
      // sectionStarts: removed - now computed from phrase.isSectionStart
      instrumentation: this.instrumentation,
      trackTitles: this.trackTitles,
      meters: this.meters,
      // sectionCategorization: removed — duplicate of sectionCatGrid[0]
      explicitPermissions: this.explicitPermissions,
      soloist: this.soloist,
      soloInstrument: this.soloInstrument,
      phraseGrid: this.phraseGrid,
      durArrayGrid: this.durArrayGrid,
      // sectionStartsGrid: removed - now computed from phrase.isSectionStart
      sectionCatGrid: this.sectionCatGrid,
      excerptRange: this.excerptRange,
      adHocSectionCatGrid: this.adHocSectionCatGrid,
      assemblageDescriptors: this.assemblageDescriptors,
      system: this.system,
      lyricsText: this.lyricsText,
    }
  }

  // ------------------------------------------------------------ syllable tier
  // idtap-contract 0.3.0, PROP-7/8/9. Rules live in shared/syllables.ts (a port
  // of the contract's conformance/syllables.py); this is the model glue.

  /**
   * The feature flag: the tier is enabled only when the piece carries a
   * `system`. Disabled: stored syllables are kept and re-emitted unchanged,
   * healed ones are never persisted (PROP-8 "preserve, never create").
   */
  get syllableTierEnabled(): boolean {
    return this.system !== undefined && this.system !== null;
  }

  get resolvedSystem(): System {
    return resolveSystem(this);
  }

  /** The phoneme pack (PROP-9) of this piece, or undefined for an unknown id. */
  get pack(): Pack | undefined {
    try {
      return packOf(this);
    } catch {
      return undefined;
    }
  }

  private syllableLocations() {
    const loc = new Map<string, { track: number, flat: number, phrase: Phrase, ti: number }>();
    this.phraseGrid.forEach((track, k) => {
      let flat = 0;
      track.forEach(ph => {
        (ph.trajectoryGrid[0] || []).forEach((t, ti) => {
          loc.set(t.uniqueId!, { track: k, flat: flat++, phrase: ph, ti });
        });
      });
    });
    return loc;
  }

  /**
   * Build the pool from the phrases: a phrase with a stored list keeps it (even
   * []); a phrase without one is healed from its legacy fields (firstTrajIdxs
   * rule), or gets [] when its track has no phonetic data. Then check the
   * invariants of the tier as loaded and freeze every stored phrase that has an
   * error (frozenSyllablePhraseUids): its syllables stay out of the pool.
   * `uidMissing` adds traj-uid-missing for stored trajectories the loader had to
   * give an id. Returns the violations.
   */
  private initSyllablePool(uidMissing: string[] = []): Violation[] {
    this.storedSyllablePhraseUids = new Set();
    this.storedSyllableTrajUids = new Set();
    this.frozenSyllablePhraseUids = new Set();
    const lists = this.phraseGrid.map((track, k) => {
      const vocal = vocalTrack(this, k);
      const phonetic = trackIsPhonetic(track.map(ph => ({ trajectoryGrid: [ph.trajectoryGrid[0] || []] })));
      return track.map(ph => {
        if (ph.syllables !== undefined) {
          this.storedSyllablePhraseUids.add(ph.uniqueId);
          (ph.trajectoryGrid[0] || []).forEach(t => this.storedSyllableTrajUids.add(t.uniqueId!));
          return ph.syllables as any; // as stored, even if malformed: the check reports it
        }
        // non-vocal tracks: nothing is created, legacy fields stand as stored
        return vocal && phonetic ? healTrajs(ph.trajectoryGrid[0] || []) : [];
      });
    });
    const violations = [
      ...this.invariantsOf(lists),
      ...uidMissing.map(where => ['traj-uid-missing', where] as Violation),
    ].sort((a, b) => (a[0] + '\u0000' + a[1] < b[0] + '\u0000' + b[1] ? -1 : 1));
    const errorAt = new Set<string>();
    violations.forEach(([code, where]) => {
      const m = /^track (\d+) phrase (\d+)/.exec(where);
      if (m && FREEZE_CODES.has(code)) errorAt.add(`${m[1]}/${m[2]}`);
    });
    const pool: Syllable[] = [];
    this.phraseGrid.forEach((track, k) => track.forEach((ph, pi) => {
      if (ph.syllables !== undefined && errorAt.has(`${k}/${pi}`)) {
        this.frozenSyllablePhraseUids.add(ph.uniqueId);
        return;
      }
      const list = lists[k][pi];
      if (Array.isArray(list)) pool.push(...list.filter(wellFormedSyllable));
    }));
    this.syllablePool = pool;
    return violations;
  }

  private isFrozen(ph: Phrase): boolean {
    return this.frozenSyllablePhraseUids.has(ph.uniqueId);
  }

  /**
   * A track's row-0 trajectories as the tier sees them: a frozen phrase becomes
   * one silence, so no syllable spans into it and nothing is projected there.
   */
  private tierTrajs(track: Phrase[]): Trajectory[] {
    return track.flatMap(ph => this.isFrozen(ph)
      ? [{ id: 12, uniqueId: `__frozen:${ph.uniqueId}` } as unknown as Trajectory]
      : (ph.trajectoryGrid[0] || []));
  }

  /** Called at the end of Piece.fromJSON: heal, check invariants, project stored tiers into memory. */
  loadSyllables(uidMissing: string[] = []) {
    this.syllableViolations = this.initSyllablePool(uidMissing);
    const [errors] = splitViolations(this.syllableViolations);
    if (errors.length > 0) {
      console.warn(`syllable tier: ${errors.length} invariant violation(s) on load` +
        (this.frozenSyllablePhraseUids.size ? `; ${this.frozenSyllablePhraseUids.size} phrase(s) kept as stored` : ''),
        this.syllableViolations);
    }
    // Where a phrase carries syllables they are the source of truth: show their
    // projection in the in-memory legacy fields (what the dropdowns edit).
    // Frozen phrases keep their stored legacy fields.
    const stored = new Set<Phrase>();
    this.phraseGrid.forEach(track => track.forEach(ph => {
      if (ph.syllables !== undefined && !this.isFrozen(ph)) stored.add(ph);
    }));
    if (stored.size > 0) this.projectSyllablesOnto(stored);
    this.rememberSyllableExtents();
  }

  private invariantsOf(lists: Syllable[][][]): Violation[] {
    const view = {
      system: this.system,
      instrumentation: this.instrumentation,
      phraseGrid: this.phraseGrid.map((track, k) => track.map((ph, pi) => ({
        trajectoryGrid: [ph.trajectoryGrid[0] || []],
        syllables: lists[k][pi],
      }))),
    };
    try {
      return checkInvariants(view);
    } catch (e) {
      console.warn('syllable tier: invariants not checked', e);
      return [];
    }
  }

  /** The current tier, distributed to phrases by anchor: [track][phrase] lists. */
  syllablesByPhrase(): Syllable[][][] {
    if (this.syllablePool === undefined) this.initSyllablePool();
    const loc = this.syllableLocations();
    const lists = this.phraseGrid.map(track => track.map(() => [] as [number, Syllable][]));
    this.syllablePool!.forEach(s => {
      const l = loc.get(s.anchor.traj);
      if (!l || this.isFrozen(l.phrase)) return;
      const pi = this.phraseGrid[l.track].indexOf(l.phrase);
      lists[l.track][pi].push([l.ti, s]);
    });
    return lists.map((track, k) => track.map((b, pi) => {
      const ph = this.phraseGrid[k][pi];
      // a frozen phrase's list is what was stored
      if (this.isFrozen(ph)) return (Array.isArray(ph.syllables) ? ph.syllables : []) as Syllable[];
      return b.sort((a, c) => a[0] - c[0]).map(x => x[1]);
    }));
  }

  /**
   * One track as the tier's span rule reads it (shared/syllables `spans`): per phrase, its row-0 trajectories
   * and its syllables; a frozen phrase is one silence, so no syllable spans into it. For the vocal voice
   * (src/ts/klatt/vocalTrack.ts), like the Python client's `_tier_view`.
   */
  syllableTrackView(k: number): { trajectoryGrid: Trajectory[][]; syllables: Syllable[] }[] {
    const lists = this.syllablesByPhrase()[k] || [];
    return this.phraseGrid[k].map((ph, pi) => this.isFrozen(ph)
      ? { trajectoryGrid: [this.tierTrajs([ph])], syllables: [] }
      : { trajectoryGrid: [ph.trajectoryGrid[0] || []], syllables: lists[pi] || [] });
  }

  /**
   * Move the syllable anchored on `fromUid` to `toUid`, for an edit that hands
   * a trajectory's start (and its start consonant) to a new trajectory in front
   * of it (TranscriptionLayer insertFixedTrajLeft). The syllable keeps all its
   * fields. No-op when `fromUid` anchors nothing.
   */
  reanchorSyllable(fromUid: string, toUid: string) {
    if (this.syllablePool === undefined) this.initSyllablePool();
    const s = this.syllablePool!.find(x => x.anchor.traj === fromUid);
    if (s) s.anchor = { ...s.anchor, traj: toUid };
  }

  /** Invariants of the current in-memory tier. */
  checkSyllableInvariants(): Violation[] {
    return this.invariantsOf(this.syllablesByPhrase());
  }

  private poolForTrack(trajs: Trajectory[]): Syllable[] {
    const uids = new Set(trajs.map(t => t.uniqueId!));
    return (this.syllablePool || []).filter(s => uids.has(s.anchor.traj));
  }

  /** Dual-write: project the tier into the legacy fields of the given phrases' row 0. */
  private projectSyllablesOnto(phrases: Set<Phrase>) {
    const pack = this.pack;
    if (!pack) return; // unknown phonology id: leave the legacy fields alone
    this.phraseGrid.forEach((track, k) => {
      if (!vocalTrack(this, k)) return; // never projected: stored fields stand
      if (!track.some(ph => phrases.has(ph))) return;
      const trajs = this.tierTrajs(track);
      const proj = projectTrack(pack, trajs, this.poolForTrack(trajs));
      track.forEach(ph => {
        if (!phrases.has(ph) || this.isFrozen(ph)) return;
        (ph.trajectoryGrid[0] || []).forEach(t => t.applyLegacy(proj[t.uniqueId!]));
      });
    });
  }

  /**
   * Legacy-field edits (the per-trajectory vowel / consonant dropdowns, or a
   * hand-built trajectory) reach the tier here. A row-0 trajectory whose
   * in-memory vowel / startConsonant / endConsonant differs from what the tier
   * projects onto it was edited through the legacy surface. Around those
   * trajectories the tier is re-derived from the legacy fields (the heal), over
   * the smallest region closed under both the old and the new syllable spans;
   * everything outside the region is kept as it is (a Swift-written melisma
   * across a phrase boundary survives). A re-derived syllable on an existing
   * anchor keeps that syllable's other fields (orthography, tone, sung, ...) and
   * any key the legacy fields cannot carry; a changed vowel becomes
   * lyric.source 'human'. hindi-urdu only: other packs have no legacy fields.
   */
  private resyncFromLegacy(pack: Pack) {
    const norm = (v: string | null | undefined) => (v === undefined || v === null ? null : v);
    const keyFields = ['vowel', 'startConsonant', 'endConsonant'] as const;
    this.phraseGrid.forEach((track, k) => {
      if (!vocalTrack(this, k)) return; // no tier is built on a non-vocal track
      const trajs = this.tierTrajs(track);
      const syls = this.poolForTrack(trajs);
      const proj = projectTrack(pack, trajs, syls);
      const region = new Set<string>();
      trajs.forEach(t => {
        if (silent(t)) return;
        const p = proj[t.uniqueId!] as unknown as { [k: string]: string | undefined };
        if (keyFields.some(k => norm(t[k]) !== norm(p[k]))) region.add(t.uniqueId!);
      });
      if (region.size === 0) return;

      const phonetic = trackIsPhonetic(track.map(ph => ({ trajectoryGrid: [ph.trajectoryGrid[0] || []] })));
      const healed = phonetic
        ? track.filter(ph => !this.isFrozen(ph)).flatMap(ph => healTrajs(ph.trajectoryGrid[0] || []))
        : [];
      const byAnchor = (list: Syllable[]) => new Map(list.map(s => [s.anchor.traj, s]));
      const oldSpans = spansFromAnchors(trajs, byAnchor(syls)).spans;
      const newSpans = spansFromAnchors(trajs, byAnchor(healed)).spans;
      const all = [...oldSpans, ...newSpans].map(([, ts]) => ts.map(t => t.uniqueId!));
      let grew = true;
      while (grew) {
        grew = false;
        for (const span of all) {
          if (span.some(u => region.has(u)) && span.some(u => !region.has(u))) {
            span.forEach(u => region.add(u));
            grew = true;
          }
        }
      }
      const inRegion = (span: Trajectory[]) => span.some(t => region.has(t.uniqueId!));
      const replaced = new Set(oldSpans.filter(([, ts]) => inRegion(ts)).map(([s]) => s));
      const oldByAnchor = byAnchor(syls);
      const fresh = newSpans.filter(([, ts]) => inRegion(ts)).map(([nw]) => {
        const old = oldByAnchor.get(nw.anchor.traj);
        if (!old || !replaced.has(old)) return { ...nw, lyric: { ...nw.lyric, source: 'human' } };
        return Piece.mergeHealedSyllable(pack, old, nw);
      });
      const trackSet = new Set(syls);
      this.syllablePool = (this.syllablePool || [])
        .filter(s => !trackSet.has(s) || !replaced.has(s))
        .concat(fresh);
    });
  }

  private static mergeHealedSyllable(pack: Pack, old: Syllable, nw: Syllable): Syllable {
    const out: Syllable = { ...old };
    const tables = { onset: 'consonants', coda: 'codas', nucleus: 'vowels' } as const;
    (['onset', 'nucleus', 'coda'] as const).forEach(f => {
      if (nw[f] !== undefined) {
        (out as any)[f] = nw[f];
      } else if (old[f] !== undefined && legacyFormOf(pack, tables[f], old[f]) !== null) {
        delete out[f]; // the legacy surface cleared it
      } // else: a key the legacy fields cannot show (e.g. ṇa): keep it
    });
    const vowel = out.nucleus ?? null;
    if ((old.lyric?.vowel ?? null) !== vowel) out.lyric = { vowel, source: 'human' };
    return out;
  }

  /**
   * Bring the tier and the wire up to date; runs before every save (toJSON).
   * 1. Drop syllables whose anchor trajectory is gone (returned).
   * 2. Fold legacy-field edits into the tier (resyncFromLegacy).
   * 3. Re-home: give each phrase the syllables anchored in its row 0, in
   *    trajectory order. A phrase whose list did not change keeps it as-is, so
   *    a stored tier is re-emitted byte-identical.
   * 4. Persist only where allowed: every phrase when the tier is enabled;
   *    otherwise only phrases that arrived with a tier, or now hold
   *    trajectories from one (a split keeps its key on both halves).
   * 5. Dual-write: project the tier into the legacy fields of the persisted
   *    phrases. Unpersisted phrases keep their legacy fields as they are.
   */

  // ------------------------------------------------------------ lyric mode
  // Editing operations for the syllable UI. They edit the pool only (saving is
  // syncSyllables, as for every other change) and re-project the track's legacy
  // fields at once, so the save-time legacy-edit detection never mistakes a tier
  // edit for a legacy one. Frozen phrases are never touched. Each returns
  // { ok: false, reason } instead of throwing.

  /** Row-0 trajectories of a track with their phrase and absolute start time. */
  private lyricFlat(track: number) {
    const out: { traj: Trajectory, phrase: Phrase, start: number, frozen: boolean }[] = [];
    (this.phraseGrid[track] || []).forEach(ph => {
      const frozen = this.isFrozen(ph);
      (ph.trajectoryGrid[0] || []).forEach(t => {
        out.push({ traj: t, phrase: ph, start: (ph.startTime ?? 0) + (t.startTime ?? 0), frozen });
      });
    });
    return out;
  }

  /** The tier is editable on this track: system set, vocal track, pack known. */
  syllableEditingAllowed(track: number): { ok: true } | { ok: false, reason: string } {
    if (!this.syllableTierEnabled) return { ok: false, reason: 'Set a tradition for this piece first (Edit Tradition).' };
    if (!vocalTrack(this, track)) return { ok: false, reason: 'Syllables go on vocal tracks only.' };
    if (!this.pack) return { ok: false, reason: `This piece's phonology (${this.resolvedSystem.phonology}) has no pack in this version.` };
    return { ok: true };
  }

  /** Every syllable of a track as the lane shows it, frozen phrases included. */
  syllableSpans(track: number): SyllableSpan[] {
    if (this.syllablePool === undefined) this.initSyllablePool();
    const phrases = this.phraseGrid[track] || [];
    const out: SyllableSpan[] = [];
    const absStart = (ph: Phrase, t: Trajectory) => (ph.startTime ?? 0) + (t.startTime ?? 0);
    const phraseOf = new Map<string, Phrase>();
    phrases.forEach(ph => (ph.trajectoryGrid[0] || []).forEach(t => phraseOf.set(t.uniqueId!, ph)));
    const trajs = this.tierTrajs(phrases);
    const pool = this.poolForTrack(trajs.filter(t => !t.uniqueId!.startsWith('__frozen:')));
    const { spans } = spansFromAnchors(trajs, new Map(pool.map(x => [x.anchor.traj, x])));
    for (const [syllable, ts] of spans) {
      const first = ts[0], last = ts[ts.length - 1];
      const p0 = phraseOf.get(first.uniqueId!)!, p1 = phraseOf.get(last.uniqueId!)!;
      out.push({ syllable, trajs: ts, start: absStart(p0, first), end: absStart(p1, last) + last.durTot, frozen: false });
    }
    // frozen phrases: their stored, well-formed syllables, spanned within the phrase
    phrases.filter(ph => this.isFrozen(ph)).forEach(ph => {
      const row = ph.trajectoryGrid[0] || [];
      const stored = (Array.isArray(ph.syllables) ? ph.syllables : []).filter(wellFormedSyllable);
      const sp = spansFromAnchors(row, new Map(stored.map(x => [x.anchor.traj, x]))).spans;
      for (const [syllable, ts] of sp) {
        const last = ts[ts.length - 1];
        out.push({ syllable, trajs: ts, start: absStart(ph, ts[0]), end: absStart(ph, last) + last.durTot, frozen: true });
      }
    });
    return out.sort((a, b) => a.start - b.start);
  }

  /** Keep the in-memory legacy fields equal to the tier's projection (after a tier edit). */
  private reprojectTrack(track: number) {
    const set = new Set<Phrase>((this.phraseGrid[track] || []).filter(ph => !this.isFrozen(ph)));
    if (set.size) this.projectSyllablesOnto(set);
    this.rememberSyllableExtents();
  }

  private rememberSyllableExtents() {
    this.phraseGrid.forEach((_, k) => {
      for (const sp of this.syllableSpans(k)) {
        if (!sp.frozen) this.lastSyllableExtents.set(sp.syllable, sp.trajs.map(t => t.uniqueId!));
      }
    });
  }

  /** “x”: how a syllable is named in a status line or a refusal. */
  static syllableLabel(syl: Syllable | undefined): string {
    if (!syl) return '“?”';
    return '“' + (syl.romanization || syl.orthography || '?') + '”';
  }

  /**
   * Write parts onto a syllable (spec §5.4, §6.4): keys; nucleus = lyric.vowel;
   * source human; romanization regenerated from the keys. Orthography: Hindi
   * keeps typed Devanagari, and a change of keys without new Devanagari clears
   * it (it would no longer match); Kurmanji's is the romanization; Cantonese's
   * comes only from the character box. -> a status note when something was cleared.
   */
  private writeParts(syl: Syllable, parts: SyllableParts): string | undefined {
    const before = JSON.stringify([syl.onset, syl.nucleus, syl.coda, syl.tone]);
    for (const k of ['onset', 'nucleus', 'coda', 'tone'] as const) {
      if (parts[k] === undefined || parts[k] === null || (Array.isArray(parts[k]) && (parts[k] as string[]).length === 0)) delete syl[k];
      else (syl as any)[k] = parts[k];
    }
    syl.lyric = { vowel: syl.nucleus ?? null, source: 'human' };
    const roman = this.pack ? romanizationOf(this.pack, syl) : undefined;
    if (roman === undefined) delete syl.romanization; else syl.romanization = roman;
    const keysChanged = before !== JSON.stringify([syl.onset, syl.nucleus, syl.coda, syl.tone]);
    let note: string | undefined;
    const packId = this.pack?.id;
    if (packId === 'kurmanji') {
      if (syl.romanization) syl.orthography = syl.romanization; else delete syl.orthography;
    } else if (parts.orthography !== undefined) {
      if (parts.orthography === '') delete syl.orthography; else syl.orthography = parts.orthography;
    } else if (packId === 'hindi-urdu' && keysChanged && syl.orthography) {
      delete syl.orthography;
      note = 'The typed Devanagari no longer matched, so it was cleared.';
    }
    if (parts.wordStart !== undefined) {
      if (parts.wordStart) syl.wordStart = true; else delete syl.wordStart;
    }
    return note;
  }

  private spanIndexOf(spans: SyllableSpan[], syl: Syllable) {
    return spans.findIndex(x => x.syllable === syl);
  }

  /**
   * Make one syllable over a run of row-0 trajectories (firstUid..lastUid, in
   * track order; may cross phrase lines). Syllables anchored inside the run are
   * removed; one that ran on past the run is re-anchored just after it, so the
   * run's end stays a boundary. The new syllable starts on the run's first
   * sounding trajectory. A warning says when its extent still runs past the run.
   */
  setSyllableOnRun(track: number, firstUid: string, lastUid: string, parts: SyllableParts = {}): SyllableEditResult {
    const allowed = this.syllableEditingAllowed(track);
    if (!allowed.ok) return allowed;
    const f = this.lyricFlat(track);
    let a = f.findIndex(x => x.traj.uniqueId === firstUid);
    let b = f.findIndex(x => x.traj.uniqueId === lastUid);
    if (a < 0 || b < 0) return { ok: false, reason: 'Those notes are not on this track.' };
    if (a > b) [a, b] = [b, a];
    if (f.slice(a, b + 1).some(x => x.frozen)) return { ok: false, reason: 'Part of this run is in a phrase whose stored syllables are damaged; it is kept as stored and cannot be edited.' };
    let k = a;
    while (k <= b && silent(f[k].traj)) k++;
    if (k > b) return { ok: false, reason: 'A syllable cannot start on a silence.' };
    const hasSound = (['onset', 'nucleus', 'coda', 'tone'] as const).some(x => {
      const v = parts[x]; return v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0);
    });
    if (!hasSound) return { ok: false, reason: 'Pick or type a sound first: a syllable needs at least one.' };
    const spans = this.syllableSpans(track).filter(x => !x.frozen);
    const idxOf = new Map(f.map((x, i) => [x.traj.uniqueId!, i]));
    const inside = spans.filter(x => { const i = idxOf.get(x.syllable.anchor.traj)!; return i >= a && i <= b; });
    const lastIn = inside[inside.length - 1];
    let keep: Syllable | null = null;
    if (lastIn) {
      const lastK = idxOf.get(lastIn.trajs[lastIn.trajs.length - 1].uniqueId!)!;
      const next = f[b + 1];
      const nextAnchored = next && spans.some(x => x.syllable.anchor.traj === next.traj.uniqueId);
      if (lastK > b && next && !silent(next.traj) && !next.frozen && !nextAnchored) keep = lastIn.syllable;
    }
    const remove = new Set(inside.map(x => x.syllable).filter(x => x !== keep));
    this.syllablePool = this.syllablePool!.filter(x => !remove.has(x));
    if (keep) keep.anchor = { ...keep.anchor, traj: f[b + 1].traj.uniqueId!, t: 0 };
    const syl = { anchor: { traj: f[k].traj.uniqueId!, t: 0 } } as Syllable;
    this.writeParts(syl, { wordStart: true, ...parts });
    this.syllablePool!.push(syl);
    this.reprojectTrack(track);
    // spec §8.1 step 5: the syllable stops at the first silence in the run;
    // §7.2: or it runs on past the run, to the next start or silence
    const sil = f.slice(k, b + 1).findIndex(x => silent(x.traj));
    let warning: string | undefined;
    if (sil >= 0) warning = `${Piece.syllableLabel(syl)} stops at the silence at note ${k + sil + 1}.`;
    else {
      const mine = this.syllableSpans(track).find(x => x.syllable === syl);
      const endK = mine ? f.findIndex(x => x.traj.uniqueId === mine.trajs[mine.trajs.length - 1].uniqueId) : b;
      if (endK > b) warning = `${Piece.syllableLabel(syl)} is held on to note ${endK + 1} until the next syllable starts.`;
    }
    return { ok: true, syllable: syl, warning };
  }

  /** Syllables whose start lies in a run (the confirmation before setSyllableOnRun replaces them). */
  syllablesStartingInRun(track: number, firstUid: string, lastUid: string): Syllable[] {
    const f = this.lyricFlat(track);
    let a = f.findIndex(x => x.traj.uniqueId === firstUid);
    let b = f.findIndex(x => x.traj.uniqueId === lastUid);
    if (a < 0 || b < 0) return [];
    if (a > b) [a, b] = [b, a];
    const inRun = new Set(f.slice(a, b + 1).map(x => x.traj.uniqueId!));
    return this.syllableSpans(track).filter(x => !x.frozen && inRun.has(x.syllable.anchor.traj)).map(x => x.syllable);
  }

  /** Put a syllable back exactly as `snapshot` (the inline box's Esc): no source change. */
  restoreSyllable(track: number, syl: Syllable, snapshot: Syllable) {
    if (!this.syllablePool!.includes(syl)) return;
    const s = syl as any;
    Object.keys(s).forEach(k => delete s[k]);
    Object.assign(s, JSON.parse(JSON.stringify(snapshot)));
    this.reprojectTrack(track);
  }

  /** Picked or typed parts for an existing syllable (lyric.source becomes human). */
  setSyllableParts(track: number, syl: Syllable, parts: SyllableParts): SyllableEditResult {
    const allowed = this.syllableEditingAllowed(track);
    if (!allowed.ok) return allowed;
    if (!this.syllablePool!.includes(syl)) return { ok: false, reason: 'That syllable cannot be edited here (it is stored in a damaged phrase, or gone).' };
    const note = this.writeParts(syl, parts);
    this.reprojectTrack(track);
    return { ok: true, syllable: syl, warning: note };
  }

  /**
   * Move a syllable's start one trajectory left (-1) or right (+1); the
   * neighbour grows or shrinks. Refused where PROP-8 would break: a start right
   * after a silence (or the track's first note) cannot move right
   * (unanchored-start), no start on a silence, none onto or past a neighbour's.
   */
  moveSyllableStart(track: number, syl: Syllable, dir: -1 | 1): SyllableEditResult {
    const allowed = this.syllableEditingAllowed(track);
    if (!allowed.ok) return allowed;
    const f = this.lyricFlat(track);
    const spans = this.syllableSpans(track).filter(x => !x.frozen);
    const i = this.spanIndexOf(spans, syl);
    if (i < 0) return { ok: false, reason: 'That syllable cannot be edited here.' };
    const k = f.findIndex(x => x.traj.uniqueId === syl.anchor.traj);
    const nk = k + dir;
    const mandatory = k === 0 || silent(f[k - 1].traj);
    if (mandatory && dir > 0) return { ok: false, reason: 'The first note after a silence must start a syllable (unanchored-start), so this start cannot move right.' };
    if (nk < 0 || nk >= f.length || silent(f[nk].traj)) return { ok: false, reason: dir < 0 ? 'A syllable cannot reach back across a silence.' : 'A syllable cannot start on a silence.' };
    if (f[nk].frozen) return { ok: false, reason: 'The neighbouring phrase is kept as stored and cannot be edited.' };
    const neighbour = spans[i + dir];
    const nIdx = neighbour ? f.findIndex(x => x.traj.uniqueId === neighbour.syllable.anchor.traj) : -1;
    if (neighbour && (dir < 0 ? nk <= nIdx : nk >= nIdx)) return { ok: false, reason: `That note already starts ${Piece.syllableLabel(neighbour.syllable)}.` };
    syl.anchor = { ...syl.anchor, traj: f[nk].traj.uniqueId!, t: 0 };
    this.reprojectTrack(track);
    return { ok: true, syllable: syl };
  }

  /**
   * Spec §8.4: `/` does not change the data. It returns the run the editor
   * selects for the second syllable: from the split point (the trajectory given,
   * if it is after the start; otherwise the middle) to the end of the extent.
   * The first pick or typed commit then creates it through setSyllableOnRun.
   */
  splitRunFor(track: number, syl: Syllable, atUid?: string):
    { ok: true; firstUid: string; lastUid: string } | { ok: false; reason: string } {
    const allowed = this.syllableEditingAllowed(track);
    if (!allowed.ok) return allowed;
    const spans = this.syllableSpans(track).filter(x => !x.frozen);
    const me = spans[this.spanIndexOf(spans, syl)];
    if (!me) return { ok: false, reason: 'That syllable cannot be edited here.' };
    if (me.trajs.length < 2) return { ok: false, reason: 'A one-note syllable cannot be split. Use split note here.' };
    let at = atUid ? me.trajs.findIndex(t => t.uniqueId === atUid) : -1;
    if (at <= 0) at = Math.floor(me.trajs.length / 2);
    return { ok: true, firstUid: me.trajs[at].uniqueId!, lastUid: me.trajs[me.trajs.length - 1].uniqueId! };
  }

  /**
   * Spec §8.3 "Split note here": split a row-0 trajectory at `fraction` (0..1,
   * exclusive) and anchor `syl` on the second part at t = 0. The first part
   * keeps its uniqueId, so other anchors on it stay put. Only held notes
   * (fixed, id 0) split without changing what is heard: a glide or a vibrato
   * would be reshaped (two vibratos restart their cycle at the split), so they
   * are refused in this build, as is a note in a group (groups must stay
   * contiguous).
   */
  splitNoteHere(track: number, syl: Syllable, trajUid: string, fraction: number): SyllableEditResult {
    const allowed = this.syllableEditingAllowed(track);
    if (!allowed.ok) return allowed;
    if (!(fraction > 0 && fraction < 1)) return { ok: false, reason: 'The split point must be inside the note.' };
    const f = this.lyricFlat(track);
    const x = f.find(y => y.traj.uniqueId === trajUid);
    if (!x) return { ok: false, reason: 'That note is not on this track.' };
    if (x.frozen) return { ok: false, reason: `Phrase ${this.phraseGrid[track].indexOf(x.phrase) + 1} is frozen.` };
    if (!this.syllablePool!.includes(syl)) return { ok: false, reason: 'That syllable cannot be edited here.' };
    const t = x.traj;
    if (t.groupId !== undefined && t.groupId !== null) {
      return { ok: false, reason: 'This note is in a group; ungroup it before splitting it.' };
    }
    if (t.id !== 0) {
      return { ok: false, reason: `Split note here works on held notes in this build; this note is ${t.id === 13 ? 'a vibrato' : 'a glide'}, which a split would reshape.` };
    }
    const row = x.phrase.trajectoryGrid[0];
    const idx = row.indexOf(t);
    const total = t.durTot;
    const json: any = t.toJSON();
    const second = new Trajectory({
      ...json,
      pitches: t.pitches.map(p => new Pitch(p)),
      durTot: total * (1 - fraction),
      durArray: [1],
      articulations: {},
      instrumentation: t.instrumentation,
      uniqueId: undefined, num: undefined, groupId: undefined, automation: undefined,
      vowel: undefined, startConsonant: undefined, endConsonant: undefined,
    });
    t.durTot = total * fraction;
    // a consonant mirror at '1.00' belongs to the end of the note: move it over
    const endArt = t.articulations['1.00'];
    if (endArt) { second.articulations['1.00'] = endArt; delete t.articulations['1.00']; }
    row.splice(idx + 1, 0, second);
    x.phrase.reset();
    syl.anchor = { ...syl.anchor, traj: second.uniqueId!, t: 0 };
    this.reprojectTrack(track);
    return { ok: true, syllable: syl };
  }

  /**
   * Remove a syllable; its notes join the previous syllable. Refused for the
   * first syllable after a silence (it has no previous one to join): clear its
   * text instead. The UI confirms before calling this (there is no undo).
   */
  mergeSyllableIntoPrevious(track: number, syl: Syllable): SyllableEditResult {
    const allowed = this.syllableEditingAllowed(track);
    if (!allowed.ok) return allowed;
    const f = this.lyricFlat(track);
    const spans = this.syllableSpans(track).filter(x => !x.frozen);
    const i = this.spanIndexOf(spans, syl);
    if (i < 0) return { ok: false, reason: 'That syllable cannot be edited here.' };
    const k = f.findIndex(x => x.traj.uniqueId === syl.anchor.traj);
    if (k === 0 || silent(f[k - 1].traj)) return { ok: false, reason: 'This syllable follows a silence, so it has no previous syllable to join (unanchored-start).' };
    if (f[k - 1].frozen) return { ok: false, reason: 'The previous phrase is kept as stored and cannot be edited.' };
    this.syllablePool = this.syllablePool!.filter(x => x !== syl);
    this.reprojectTrack(track);
    const prev = spans[i - 1];
    return { ok: true, syllable: prev?.syllable };
  }


  syncSyllables(): { dropped: string[] } {
    if (this.syllablePool === undefined) this.initSyllablePool();
    const loc = this.syllableLocations();
    const dropped: string[] = [];
    // spec §13: a syllable whose anchor trajectory is gone moves to the next
    // sounding trajectory of its old extent that starts nothing; otherwise it
    // is dropped. Two syllables on one trajectory: the first is kept.
    const anchoredUids = new Set(this.syllablePool!.filter(s => loc.has(s.anchor.traj)).map(s => s.anchor.traj));
    const trajOf = new Map<string, Trajectory>();
    this.phraseGrid.forEach(track => track.forEach(ph => (ph.trajectoryGrid[0] || []).forEach(t => trajOf.set(t.uniqueId!, t))));
    const seen = new Set<string>();
    this.syllablePool = this.syllablePool!.filter(s => {
      if (!loc.has(s.anchor.traj)) {
        const old = this.lastSyllableExtents.get(s) || [];
        const next = old.slice(1).find(u => {
          const t = trajOf.get(u); const l = loc.get(u);
          return t && l && !silent(t) && !this.isFrozen(l.phrase) && !anchoredUids.has(u);
        });
        if (!next) { dropped.push(s.anchor.traj); return false; }
        s.anchor = { ...s.anchor, traj: next, t: 0 };
        anchoredUids.add(next);
      }
      if (seen.has(s.anchor.traj)) { dropped.push(s.anchor.traj); return false; }
      seen.add(s.anchor.traj);
      return true;
    });
    const pack = this.pack;
    // Legacy-field edits only exist where the legacy surface is editable: a
    // piece with no system (the dropdowns show). With a system set, the tier is
    // the only entry point; a new note has no legacy fields on purpose and must
    // not read as an edit (it joins the syllable it falls in, then projects).
    if (pack && pack.id === LEGACY_PACK && !this.syllableTierEnabled) this.resyncFromLegacy(pack);
    this.syllablePool.sort((a, b) => {
      const la = loc.get(a.anchor.traj)!;
      const lb = loc.get(b.anchor.traj)!;
      return la.track - lb.track || la.flat - lb.flat;
    });
    const lists = this.syllablesByPhrase();
    const persisted = new Set<Phrase>();
    this.phraseGrid.forEach((track, k) => track.forEach((ph, pi) => {
      const row = ph.trajectoryGrid[0] || [];
      const create = (this.syllableTierEnabled || this.persistSyllables === 'all') && vocalTrack(this, k);
      const keep = create
        || this.storedSyllablePhraseUids.has(ph.uniqueId)
        || row.some(t => this.storedSyllableTrajUids.has(t.uniqueId!));
      if (!keep) {
        ph.syllables = undefined;
        return;
      }
      if (this.isFrozen(ph)) return; // stored list and legacy fields left exactly as stored
      const list = lists[k][pi];
      const same = ph.syllables !== undefined && ph.syllables.length === list.length
        && ph.syllables.every((s, i) => s === list[i]);
      if (!same) ph.syllables = list;
      this.storedSyllablePhraseUids.add(ph.uniqueId);
      row.forEach(t => this.storedSyllableTrajUids.add(t.uniqueId!));
      persisted.add(ph);
    }));
    if (persisted.size > 0) this.projectSyllablesOnto(persisted);
    this.rememberSyllableExtents();
    return { dropped };
  }

  static fromJSON(obj: any): Piece {
    const raga = obj.raga ? Raga.fromJSON(obj.raga) : new Raga();
    const ratios = raga.stratifiedRatios;
    const fundamental = raga.fundamental;
    obj.raga = raga;

    // PROP-2: normalize dates to real Date objects (handles ISO strings and
    // legacy Mongo extended-JSON {$date}), so toJSON emits ISO-8601 UTC and never
    // leaks {$date} to the wire.
    const normDate = (d: any): Date =>
      d instanceof Date ? d
        : (d && typeof d === 'object' && '$date' in d) ? new Date(d.$date)
        : new Date(d);
    if (obj.dateCreated !== undefined) obj.dateCreated = normDate(obj.dateCreated);
    if (obj.dateModified !== undefined) obj.dateModified = normDate(obj.dateModified);

    if (obj.phraseGrid === undefined && obj.phrases !== undefined) {
      obj.phraseGrid = [obj.phrases];
      while (obj.phraseGrid.length < obj.instrumentation.length) {
        obj.phraseGrid.push([]);
      }
    }

    // PROP-8 traj-uid-missing: the loader assigns ids below, so note which
    // stored row-0 trajectories lacked one for the load-time invariant report.
    const uidMissing: string[] = [];
    (obj.phraseGrid || []).forEach((phrases: any[], k: number) => {
      (phrases || []).forEach((p: any, pi: number) => {
        ((p?.trajectoryGrid || [])[0] || []).forEach((t: any, i: number) => {
          if (typeof t?.uniqueId !== 'string' || t.uniqueId === '') {
            uidMissing.push(`track ${k} phrase ${pi} traj ${i}`);
          }
        });
      });
    });

    obj.phraseGrid = (obj.phraseGrid || []).map((phrases: any[], instIdx: number) => {
      return phrases.map((p: any) => Phrase.fromJSON(p, ratios, fundamental));
    });

    // Migration: Convert old sectionStartsGrid format to phrase.isSectionStart
    if (obj.sectionStartsGrid && Array.isArray(obj.sectionStartsGrid)) {
      obj.phraseGrid.forEach((phrases: Phrase[], trackIdx: number) => {
        const sectionIndices = obj.sectionStartsGrid[trackIdx] || [];
        phrases.forEach((phrase: Phrase, pIdx: number) => {
          // Only set isSectionStart if not already set (preserve new format)
          if (phrase.isSectionStart === undefined) {
            phrase.isSectionStart = sectionIndices.includes(pIdx);
          }
        });
      });
    }

    if (obj.meters) {
      obj.meters = obj.meters.map((m: any) => new Meter(m));
    }

    const piece = new Piece(obj);

    // reconnect groups to actual trajectories
    piece.phraseGrid.forEach((phrases) => {
      phrases.forEach((phrase) => {
        if (phrase.groupsGrid) {
          phrase.groupsGrid = phrase.groupsGrid.map((groups) =>
            groups.map((g) => {
              g.trajectories = g.trajectories.map((t: Trajectory) => {
                const tIdx = t.num!;
                return phrase.trajectoryGrid[0][tIdx];
              });
              return new Group(g);
            })
          );
        }
      });
    });

    // fix articulations named slide at start
    piece.phraseGrid.forEach((phrases) => {
      phrases.forEach((phrase) => {
        // Handle both strings
        [0, 1].forEach(stringIdx => {
          if (phrase.trajectoryGrid[stringIdx]) {
            phrase.trajectoryGrid[stringIdx].forEach((traj) => {
          const arts = traj.articulations;
          const a1 = arts[0] && arts[0].name === 'slide';
          const a2 = arts['0.00'] && arts['0.00'].name === 'slide';
          if (a1 || a2) {
            arts['0.00'].name = 'pluck';
          }
            });
          }
        });
        phrase.consolidateSilentTrajs();
      });
    });

    piece.durArrayFromPhrases();
    // No need to deduplicate sectionStartsGrid - it's now computed from phrase properties
    // Ensure string synchronization for polyphonic instruments
    piece.ensureStringSynchronization();
    // PROP-8: heal on load (after uniqueIds exist and silences are consolidated).
    piece.loadSyllables(uidMissing);
    return piece;
  }
}

export { Piece, initSecCategorization, durationsOfFixedPitches }
