/* ==========================================================================
   temperament.js - 自動和音判定・調固定純正律・♯/♭表記対応 (HD-W2 v2.4)
   ========================================================================== */
(function (global) {
  'use strict';

  const HD = (global.HD = global.HD || {});

  const NOTE_NAMES_FLAT = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
  const NOTE_NAMES_SHARP = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
  // D, E, G, A, B（およびF♯）を長調ルートとする調・和音では♯系音名表記を用いる
  const SHARP_ROOT_PCS = new Set([2, 4, 6, 7, 9, 11]);
  // C♯m, Em, F♯m, G♯m, Bm を短調主音とする調では♯系音名表記を用いる
  const SHARP_MINOR_ROOT_PCS = new Set([1, 4, 6, 8, 11]);

  /**
   * 整数比 r と平均律の半音数 k からセント補正値（cent）を算出する
   * @param {number} ratio
   * @param {number} semitone
   * @returns {number}
   */
  function ratioToCentOffset(ratio, semitone) {
    return 1200 * Math.log2(ratio) - 100 * semitone;
  }

  // 根音（0）に対する各半音差（0〜11）の基本純正音程セント補正値（長調ベース）
  const BASE_PURE_CENTS = {
    0: ratioToCentOffset(1 / 1, 0),    //   0.00 cent（完全1度）
    1: ratioToCentOffset(16 / 15, 1),  // +11.73 cent（短2度）
    2: ratioToCentOffset(9 / 8, 2),    //  +3.91 cent（長2度 / 9th）
    3: ratioToCentOffset(6 / 5, 3),    // +15.64 cent（短3度）
    4: ratioToCentOffset(5 / 4, 4),    // -13.69 cent（長3度）
    5: ratioToCentOffset(4 / 3, 5),    //  -1.96 cent（完全4度）
    6: ratioToCentOffset(7 / 5, 6),    // -17.49 cent（減5度 / 増4度）
    7: ratioToCentOffset(3 / 2, 7),    //  +1.96 cent（完全5度）
    8: ratioToCentOffset(8 / 5, 8),    // +13.69 cent（短6度）
    9: ratioToCentOffset(5 / 3, 9),    // -15.64 cent（長6度）
    10: ratioToCentOffset(16 / 9, 10), //  -3.91 cent（短7度：AUTO/KEYの各分岐で個別に上書きされる）
    11: ratioToCentOffset(15 / 8, 11)  // -11.73 cent（長7度）
  };

  // 短調固定（Pure Minor）時の主音（0）に対する各半音差（0〜11）の純正律セント補正値
  // ♭VII（9/5 = +17.60c）により、i / iv / V / ♭III / v がすべて純正響きになる
  const BASE_PURE_MINOR_CENTS = {
    0: ratioToCentOffset(1 / 1, 0),    //   0.00 cent（主音 i）
    1: ratioToCentOffset(16 / 15, 1),  // +11.73 cent（短2度）
    2: ratioToCentOffset(9 / 8, 2),    //  +3.91 cent（長2度）
    3: ratioToCentOffset(6 / 5, 3),    // +15.64 cent（短3度：♭III根音）
    4: ratioToCentOffset(5 / 4, 4),    // -13.69 cent（長3度）
    5: ratioToCentOffset(4 / 3, 5),    //  -1.96 cent（完全4度：iv根音）
    6: ratioToCentOffset(7 / 5, 6),    // -17.49 cent（減5度 / 増4度）
    7: ratioToCentOffset(3 / 2, 7),    //  +1.96 cent（完全5度：V根音）
    8: ratioToCentOffset(8 / 5, 8),    // +13.69 cent（短6度：♭VI根音・iv第3音）
    9: ratioToCentOffset(5 / 3, 9),    // -15.64 cent（長6度）
    10: ratioToCentOffset(9 / 5, 10),  // +17.60 cent（自然短7度：♭III第5音・v第3音）
    11: ratioToCentOffset(15 / 8, 11)  // -11.73 cent（和声短音階の導音：V第3音）
  };

  // 短7度（半音10）の和音種類別セント値と、aug和音の増5度（25/16）セント値
  const HARMONIC_7TH_CENT = ratioToCentOffset(7 / 4, 10);    // -31.17 cent（自然七度 4:5:6:7）
  const PYTHAGOREAN_7TH_CENT = ratioToCentOffset(16 / 9, 10); // -3.91 cent（純正短7度 16:9）
  const JUST_9_5_7TH_CENT = ratioToCentOffset(9 / 5, 10);    // +17.60 cent（10:12:15:18）
  const AUG_5TH_CENT = ratioToCentOffset(25 / 16, 8);        // -27.37 cent（16:20:25）

  // 属七の第7音タイプ（設定画面で選択可能）。既定は機能和声に馴染む 16:9
  const DOM7_MODES = ['pythagorean16_9', 'harmonic7_4', 'just9_5'];
  const DEFAULT_DOM7_MODE = 'pythagorean16_9';

  // 3音〜5音和音の判定用テンプレート一覧
  const CHORD_TEMPLATES = [
    // 5音和音
    { intervals: [0, 2, 4, 7, 10], suffix: '9', minorSeventhMode: 'harmonic', baseScore: 116 },
    { intervals: [0, 2, 4, 7, 11], suffix: 'M9', baseScore: 114 },
    { intervals: [0, 2, 3, 7, 10], suffix: 'm9', minorSeventhMode: 'just9_5', baseScore: 112 },

    // 4音和音
    { intervals: [0, 4, 7, 10], suffix: '7', minorSeventhMode: 'harmonic', baseScore: 112 },
    { intervals: [0, 4, 7, 11], suffix: 'M7', baseScore: 110 },
    { intervals: [0, 4, 8, 10], suffix: '7(#5)', augFifth: true, minorSeventhMode: 'harmonic', baseScore: 109 },
    { intervals: [0, 3, 7, 10], suffix: 'm7', minorSeventhMode: 'just9_5', baseScore: 108 },
    { intervals: [0, 4, 7, 9], suffix: '6', baseScore: 107 },
    { intervals: [0, 2, 4, 7], suffix: 'add9', baseScore: 105 },
    { intervals: [0, 3, 6, 10], suffix: 'm7♭5', minorSeventhMode: 'just9_5', baseScore: 104 },
    { intervals: [0, 3, 7, 9], suffix: 'm6', baseScore: 103 },
    { intervals: [0, 3, 7, 11], suffix: 'mM7', baseScore: 101 },
    { intervals: [0, 2, 3, 7], suffix: 'm(add9)', baseScore: 100 },
    // 7sus4 は長3度を持たず完全4度(4/3)と完全5度関係を作るため 16:9 (-3.91c) を適用しウルフ五度を防ぐ
    { intervals: [0, 5, 7, 10], suffix: '7sus4', minorSeventhMode: 'pythagorean16_9', baseScore: 99 },
    { intervals: [0, 3, 6, 9], suffix: 'dim7', baseScore: 96 },

    // 3音和音（基本三和音・省略形）
    { intervals: [0, 4, 7], suffix: '', baseScore: 100 },
    { intervals: [0, 3, 7], suffix: 'm', baseScore: 98 },
    { intervals: [0, 4, 10], suffix: '7', minorSeventhMode: 'harmonic', baseScore: 90 },
    { intervals: [0, 4, 11], suffix: 'M7', baseScore: 86 },
    { intervals: [0, 3, 10], suffix: 'm7', minorSeventhMode: 'just9_5', baseScore: 85 },
    { intervals: [0, 5, 7], suffix: 'sus4', baseScore: 84 },
    { intervals: [0, 2, 7], suffix: 'sus2', baseScore: 82 },
    { intervals: [0, 3, 6], suffix: 'dim', baseScore: 80 },
    { intervals: [0, 4, 8], suffix: 'aug', augFifth: true, baseScore: 78 }
  ];

  // 2音インターバル用の表記マップ（すべての半音差 1〜11 を網羅）
  const TWO_NOTE_LABELS = {
    1: ' (短2度)',
    2: '2 (長2度)',
    3: 'm (短3度)',
    4: ' (長3度)',
    5: '4 (完全4度)',
    6: '♭5 (増4/減5度)',
    7: '5 (完全5度)',
    9: '6 (長6度)',
    10: '7 (短7度)',
    11: 'M7 (長7度)'
  };

  /**
   * ピッチクラス（0〜11）を正規化する
   * @param {number} value
   * @returns {number}
   */
  function normalizePc(value) {
    return ((value % 12) + 12) % 12;
  }

  /**
   * 基準ルート音（またはコード根音）に応じて♯系／♭系の音名配列を選択する
   * @param {number} rootPc
   * @param {boolean} [isMinor=false]
   * @returns {string[]}
   */
  function getNoteNamesForRoot(rootPc, isMinor = false) {
    const sharpSet = isMinor ? SHARP_MINOR_ROOT_PCS : SHARP_ROOT_PCS;
    return sharpSet.has(normalizePc(rootPc)) ? NOTE_NAMES_SHARP : NOTE_NAMES_FLAT;
  }

  /**
   * 配列 a と b の全要素が完全一致するか判定する
   * @param {number[]} a
   * @param {number[]} b
   * @returns {boolean}
   */
  function arraysEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  /**
   * テンプレートの全音程が入力集合に含まれているか判定する
   * @param {number[]} templateIntervals
   * @param {Set<number>} relSet
   * @returns {boolean}
   */
  function isSubsetOf(templateIntervals, relSet) {
    for (let i = 0; i < templateIntervals.length; i += 1) {
      if (!relSet.has(templateIntervals[i])) return false;
    }
    return true;
  }

  /**
   * 和音名文字列を組み立てる
   * @param {number} rootPc
   * @param {number} bassPc
   * @param {string|null} suffix
   * @param {boolean} isTwoNoteInterval
   * @returns {string|null}
   */
  function formatChordName(rootPc, bassPc, suffix, isTwoNoteInterval) {
    if (suffix === null || suffix === undefined) return null;

    const names = getNoteNamesForRoot(rootPc);
    const rootName = names[rootPc];
    const bassName = names[bassPc];

    if (isTwoNoteInterval) {
      if (rootPc !== bassPc) {
        return `${rootName}/${bassName}`;
      }
      return `${rootName}${suffix}`;
    }

    if (rootPc !== bassPc) {
      return `${rootName}${suffix}/${bassName}`;
    }

    if (suffix === '') {
      return `${rootName} Major`;
    }
    return `${rootName}${suffix}`;
  }

  /**
   * 3音以上のユニークピッチクラス集合から最適な根音とテンプレートを探索する
   * @param {number[]} uniquePcs
   * @param {number} bassPc
   * @returns {{ rootPc: number, template: object|null }}
   */
  function detectMultiNoteChord(uniquePcs, bassPc) {
    let bestExact = null;
    let bestSubset = null;

    for (let rootPc = 0; rootPc < 12; rootPc += 1) {
      const relIntervals = uniquePcs
        .map((pc) => normalizePc(pc - rootPc))
        .sort((a, b) => a - b);
      const relSet = new Set(relIntervals);
      const isBassRoot = rootPc === bassPc;

      for (let i = 0; i < CHORD_TEMPLATES.length; i += 1) {
        const tpl = CHORD_TEMPLATES[i];

        if (arraysEqual(relIntervals, tpl.intervals)) {
          const score = tpl.baseScore + (isBassRoot ? 8 : 0);
          if (!bestExact || score > bestExact.score) {
            bestExact = { rootPc, template: tpl, score };
          }
          continue;
        }

        if (isSubsetOf(tpl.intervals, relSet)) {
          const score = tpl.intervals.length * 30 + tpl.baseScore + (isBassRoot ? 10 : 0);
          if (!bestSubset || score > bestSubset.score) {
            bestSubset = { rootPc, template: tpl, score };
          }
        }
      }
    }

    if (bestExact) {
      return { rootPc: bestExact.rootPc, template: bestExact.template };
    }
    if (bestSubset) {
      return { rootPc: bestSubset.rootPc, template: bestSubset.template };
    }
    return { rootPc: bassPc, template: null };
  }

  /**
   * 押下／HOLD中の記譜MIDIノート配列を解析し、コード名・セント補正値・目標周波数を返す
   * ※pureRootMode === 'key' 時は pureRootPc を「実音（Concert Key）主調」として扱うため、
   *   移調設定（in B♭ / E♭ / F）と併用しても実際の音響ピッチと100%整合する。
   * @param {number[]} writtenMidis - 昇順ソート済みの記譜MIDIノート配列
   * @param {object} options
   * @param {'pure'|'equal'} options.temperament
   * @param {'auto'|'key'} [options.pureRootMode='auto']
   * @param {number} [options.pureRootPc=0] - 実音ベースの固定主音ピッチクラス (0..11)
   * @param {'major'|'minor'} [options.pureKeyScale='major'] - 調固定（KEY）時の長調／短調
   * @param {'pythagorean16_9'|'harmonic7_4'|'just9_5'} [options.dom7Mode='pythagorean16_9'] - AUTO時の属七第7音
   * @param {number} options.transpose
   * @param {number} options.a4Pitch
   * @returns {{
   *   freqMap: Map<number, number>,
   *   writtenChord: string|null,
   *   concertChord: string|null,
   *   centEntries: Array<{ writtenNote: string, concertNote: string, cents: number }>
   * }}
   */
  function analyze(writtenMidis, options = {}) {
    const temperament = options.temperament === 'equal' ? 'equal' : 'pure';
    const pureRootMode = options.pureRootMode === 'key' ? 'key' : 'auto';
    const pureConcertRootPc = normalizePc(
      Number.isFinite(options.pureRootPc) ? options.pureRootPc : 0
    );
    const pureKeyScale = options.pureKeyScale === 'minor' ? 'minor' : 'major';
    const dom7Mode = DOM7_MODES.includes(options.dom7Mode) ? options.dom7Mode : DEFAULT_DOM7_MODE;
    const transpose = Number.isFinite(options.transpose) ? options.transpose : 0;
    const a4Pitch = Number.isFinite(options.a4Pitch) ? options.a4Pitch : 442;

    const freqMap = new Map();
    if (!writtenMidis || writtenMidis.length === 0) {
      return {
        freqMap,
        writtenChord: null,
        concertChord: null,
        centEntries: []
      };
    }

    // 最低音から登場順に重複のない記譜ピッチクラス列を作成
    const bassPc = normalizePc(writtenMidis[0]);
    const orderedUniquePcs = [];
    const seenPc = new Set();
    for (let i = 0; i < writtenMidis.length; i += 1) {
      const pc = normalizePc(writtenMidis[i]);
      if (!seenPc.has(pc)) {
        seenPc.add(pc);
        orderedUniquePcs.push(pc);
      }
    }

    let detectedRootPc = bassPc;
    let suffix = null;
    let minorSeventhMode = 'harmonic';
    let isAugFifth = false;
    let isTwoNote = false;

    if (orderedUniquePcs.length === 1) {
      detectedRootPc = bassPc;
    } else if (orderedUniquePcs.length === 2) {
      isTwoNote = true;
      const otherPc = orderedUniquePcs[1];
      const diff = normalizePc(otherPc - bassPc);

      if (diff === 8) {
        detectedRootPc = otherPc;
        suffix = '';
      } else {
        detectedRootPc = bassPc;
        suffix = TWO_NOTE_LABELS[diff] || null;
      }
    } else {
      const detected = detectMultiNoteChord(orderedUniquePcs, bassPc);
      detectedRootPc = detected.rootPc;
      if (detected.template) {
        suffix = detected.template.suffix;
        minorSeventhMode = detected.template.minorSeventhMode || 'harmonic';
        isAugFifth = Boolean(detected.template.augFifth);
      }
    }

    // 調固定（KEY）モード時は実音主調（pureConcertRootPc）から記譜側の基準ルートを逆算して整合を保つ
    const pitchWrittenRootPc =
      pureRootMode === 'key' ? normalizePc(pureConcertRootPc - transpose) : detectedRootPc;

    const pcCentsMap = new Map();
    orderedUniquePcs.forEach((pc) => {
      if (temperament === 'equal') {
        pcCentsMap.set(pc, 0);
        return;
      }

      if (pureRootMode === 'auto' && orderedUniquePcs.length === 1) {
        pcCentsMap.set(pc, 0);
        return;
      }

      const rel = normalizePc(pc - pitchWrittenRootPc);
      const isKeyMinor = pureRootMode === 'key' && pureKeyScale === 'minor';
      const table = isKeyMinor ? BASE_PURE_MINOR_CENTS : BASE_PURE_CENTS;
      let cents = table[rel] || 0;

      if (pureRootMode === 'auto') {
        if (rel === 8 && isAugFifth) {
          cents = AUG_5TH_CENT;
        } else if (rel === 10) {
          if (minorSeventhMode === 'just9_5') {
            cents = JUST_9_5_7TH_CENT;
          } else if (minorSeventhMode === 'pythagorean16_9') {
            cents = PYTHAGOREAN_7TH_CENT;
          } else {
            // 属七系：dom7Mode 設定に従う（既定 16:9 = -3.91c。7:4 は約31c低く旋律的に沈んで聴こえやすい）
            if (dom7Mode === 'harmonic7_4') {
              cents = HARMONIC_7TH_CENT;
            } else if (dom7Mode === 'just9_5') {
              cents = JUST_9_5_7TH_CENT;
            } else {
              cents = PYTHAGOREAN_7TH_CENT;
            }
          }
        }
      } else if (rel === 10 && !isKeyMinor) {
        // 長調固定時は常に 16:9（下属音 4/3 のさらに完全4度上）。G7(KEY C)のFとも整合し、
        // 7:4 を当てると ♭VII 系の和音（KEY C の B♭ Major / Gm など）が大きく崩れるため。
        // 短調固定時は BASE_PURE_MINOR_CENTS[10]（9/5 = +17.60c）をそのまま維持し、♭III と v を純正にする。
        cents = PYTHAGOREAN_7TH_CENT;
      }

      pcCentsMap.set(pc, cents);
    });

    writtenMidis.forEach((midi) => {
      const pc = normalizePc(midi);
      const concertMidi = midi + transpose;
      const equalFreq = a4Pitch * Math.pow(2, (concertMidi - 69) / 12);
      const cents = pcCentsMap.get(pc) || 0;
      const pureFreq = equalFreq * Math.pow(2, cents / 1200);
      freqMap.set(midi, pureFreq);
    });

    // 記譜ルートおよび実音ルートそれぞれに適した♯/♭音名表記を選択
    const isKeyMinor = pureRootMode === 'key' && pureKeyScale === 'minor';
    const writtenNamesTable = getNoteNamesForRoot(
      pureRootMode === 'key' ? pitchWrittenRootPc : detectedRootPc,
      isKeyMinor
    );
    const concertRootPc = normalizePc(detectedRootPc + transpose);
    const concertNamesTable = getNoteNamesForRoot(
      pureRootMode === 'key' ? pureConcertRootPc : concertRootPc,
      isKeyMinor
    );

    const centEntries = orderedUniquePcs.map((pc) => ({
      writtenNote: writtenNamesTable[pc],
      concertNote: concertNamesTable[normalizePc(pc + transpose)],
      cents: pcCentsMap.get(pc) || 0
    }));

    const writtenChord = formatChordName(detectedRootPc, bassPc, suffix, isTwoNote);
    const concertChord = formatChordName(
      concertRootPc,
      normalizePc(bassPc + transpose),
      suffix,
      isTwoNote
    );

    return {
      freqMap,
      writtenChord,
      concertChord,
      centEntries
    };
  }

  /**
   * セント値を符号付き小数第1位（例: ±0.0, -13.7, +2.0）へ整形する
   * @param {number} cents
   * @returns {string}
   */
  function formatCents(cents) {
    const rounded = Math.round(cents * 10) / 10;
    if (Math.abs(rounded) < 0.05) {
      return '±0.0';
    }
    const sign = rounded > 0 ? '+' : '';
    return `${sign}${rounded.toFixed(1)}`;
  }

  /**
   * 方向矢印付きセント表記（例: ±0.0, ▼-13.7, ▲+2.0）へ整形する
   * @param {number} cents
   * @returns {string}
   */
  function formatCentsWithArrow(cents) {
    const rounded = Math.round(cents * 10) / 10;
    if (Math.abs(rounded) < 0.05) {
      return '±0.0';
    }
    const arrow = rounded > 0 ? '▲+' : '▼';
    return `${arrow}${rounded.toFixed(1)}`;
  }

  /**
   * 調固定（KEY）モード時の実音ピッチクラスに対する純正律セント補正値を返す
   * @param {number} concertPc
   * @param {number} pureConcertRootPc
   * @param {'major'|'minor'} [pureKeyScale='major']
   * @returns {number}
   */
  function getPureKeyCentOffset(concertPc, pureConcertRootPc, pureKeyScale = 'major') {
    const rel = normalizePc(concertPc - pureConcertRootPc);
    if (pureKeyScale === 'minor') {
      return BASE_PURE_MINOR_CENTS[rel] || 0;
    }
    if (rel === 10) {
      return PYTHAGOREAN_7TH_CENT;
    }
    return BASE_PURE_CENTS[rel] || 0;
  }

  HD.Temperament = {
    analyze,
    getPureKeyCentOffset,
    formatCents,
    formatCentsWithArrow,
    NOTE_NAMES_FLAT,
    NOTE_NAMES_SHARP,
    getNoteNamesForRoot,
    DOM7_MODES,
    DEFAULT_DOM7_MODE
  };
})(window);
