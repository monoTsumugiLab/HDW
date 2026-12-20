/* ==========================================================================
   main.js - HD-W3 v3.0-β アプリケーション全体制御・永続化・音色アナライザー統合
   ========================================================================== */
(function (global) {
  'use strict';

  const HD = (global.HD = global.HD || {});

  const STORAGE_KEY = 'harmonyDirectorV3_state';
  // 保存データのスキーマ版（v3系：8=ノイズゲート既定値-36dB移行）
  const STATE_SCHEMA_VERSION = 8;
  // 属七の第7音の既定値（temperament.js 側の定義を優先参照：16:9 = -3.91c）
  const DEFAULT_DOM7_MODE =
    (HD.Temperament && HD.Temperament.DEFAULT_DOM7_MODE) || 'pythagorean16_9';
  const DOM7_MODES =
    (HD.Temperament && HD.Temperament.DOM7_MODES) || ['pythagorean16_9', 'harmonic7_4', 'just9_5'];
  // 過去の初期値データを自動移行するための判定用定数
  const LEGACY_M3_NOTES = [59, 62, 65, 67];
  const LEGACY_CADENCE_LABELS = ['C Major', 'F Major', 'G7', 'Am'];
  const LEGACY_V5_LABELS = ['B♭ Major', 'E♭ Major', 'F Major', 'B♭ Major'];
  const LEGACY_V5_M1_NOTES = [58, 62, 65];
  const LEGACY_V6_M1_NOTES = [58, 65, 74];

  // 移調設定のラベル定義（YAMAHA HD実機準拠）
  const TRANSPOSE_LABELS = {
    0: 'in C',
    '-2': 'in B♭ (-2)',
    3: 'in E♭ (+3)',
    5: 'in F (+5)'
  };

  // 吹奏楽の基礎合奏向け I - IV/I - V - I カデンツプリセット（すべて C3〜C5 範囲内に収まる標準ボイシング）
  const MEMORY_PRESETS = {
    Bb: [
      { label: 'B♭ Major', notes: [58, 62, 65, 70] }, // B♭3 - D4 - F4 - B♭4
      { label: 'E♭/B♭', notes: [58, 63, 67, 70] },    // B♭3 - E♭4 - G4 - B♭4
      { label: 'F Major', notes: [65, 69, 72] },      // F4 - A4 - C5
      { label: 'B♭ Major', notes: [58, 62, 65, 70] }  // B♭3 - D4 - F4 - B♭4
    ],
    C: [
      { label: 'C Major', notes: [60, 64, 67, 72] },  // C4 - E4 - G4 - C5
      { label: 'F/C', notes: [60, 65, 69, 72] },      // C4 - F4 - A4 - C5
      { label: 'G Major', notes: [55, 59, 62] },      // G3 - B3 - D4
      { label: 'C Major', notes: [60, 64, 67, 72] }   // C4 - E4 - G4 - C5
    ],
    Eb: [
      { label: 'E♭ Major', notes: [51, 55, 58, 63] }, // E♭3 - G3 - B♭3 - E♭4
      { label: 'A♭/E♭', notes: [51, 56, 60, 63] },    // E♭3 - A♭3 - C4 - E♭4
      { label: 'B♭ Major', notes: [58, 62, 65] },     // B♭3 - D4 - F4
      { label: 'E♭ Major', notes: [51, 55, 58, 63] }  // E♭3 - G3 - B♭3 - E♭4
    ],
    F: [
      { label: 'F Major', notes: [53, 57, 60, 65] },  // F3 - A3 - C4 - F4
      { label: 'B♭/F', notes: [53, 58, 62, 65] },     // F3 - B♭3 - D4 - F4
      { label: 'C Major', notes: [60, 64, 67] },      // C4 - E4 - G4
      { label: 'F Major', notes: [53, 57, 60, 65] }   // F3 - A3 - C4 - F4
    ]
  };

  // デフォルトのコード記憶プリセット（吹奏楽定番の B♭ - E♭ - F - B♭）
  const DEFAULT_CHORD_MEMORIES = MEMORY_PRESETS.Bb;

  const MIN_PITCH = 430; // 古楽器・低めの合奏ピッチにも対応
  const MAX_PITCH = 450;
  const MIN_OCTAVE = 1; // 低音楽器（C1〜）対応
  const MAX_OCTAVE = 5;
  const MAX_TOP_OCTAVE = 7; // 最高音上限（C7）
  const MAX_VISIBLE_OCTAVES = 5; // 広域表示時の最大オクターブ数
  const MIN_BPM = 30;
  const MAX_BPM = 250;
  const MIN_BEATS = 0;
  const MAX_BEATS = 6;
  const MIN_KEY_WIDTH_SCALE = 40;
  const MAX_KEY_WIDTH_SCALE = 180;
  const DEFAULT_KEY_WIDTH_SCALE = 100;

  const DEFAULT_KEYBOARD_HINT = 'KEY: A–L ; :  1–4:M  0:音律  ESC:停止';
  const IME_WARNING_HINT = '※PCキー演奏時は半角英数（IMEオフ）にしてください';

  /**
   * タッチ端末では縦持ち時も強制横画面表示になるため、実効横幅からオクターブ数を判定する
   */
  const coarsePointerQuery = window.matchMedia('(pointer: coarse)');

  function getEffectiveWidth() {
    return coarsePointerQuery.matches
      ? Math.max(window.innerWidth, window.innerHeight)
      : window.innerWidth;
  }

  function getBaseOctaves() {
    return getEffectiveWidth() >= 600 ? 2 : 1;
  }

  /**
   * 画面幅と鍵盤横幅スケールから、表示する最適なオクターブ数（1〜5）を算出する
   * @param {number} [scale=DEFAULT_KEY_WIDTH_SCALE]
   * @returns {number}
   */
  function getTargetOctaves(scale = DEFAULT_KEY_WIDTH_SCALE) {
    const baseOctaves = getBaseOctaves();
    if (!Number.isFinite(scale) || scale >= 100) {
      return baseOctaves;
    }
    const baseWhites = baseOctaves * 7 + 1;
    const neededWhites = baseWhites * (100 / Math.max(MIN_KEY_WIDTH_SCALE, scale));
    const octaves = Math.ceil((neededWhites - 1) / 7);
    return Math.max(baseOctaves, Math.min(MAX_VISIBLE_OCTAVES, octaves));
  }

  /**
   * 表示オクターブ数に応じて開始オクターブ上限を返す（C7を超えない範囲）
   * @param {number} octaves
   * @returns {number}
   */
  function getMaxBaseOctave(octaves) {
    return Math.min(MAX_OCTAVE, Math.max(MIN_OCTAVE, MAX_TOP_OCTAVE - octaves));
  }

  const initialOctaves = getTargetOctaves(DEFAULT_KEY_WIDTH_SCALE);

  const state = {
    temperament: 'pure',      // 'pure' | 'equal'
    pureRootMode: 'auto',     // 'auto' | 'key'
    pureRootPc: 0,            // 0..11（実音ベースの固定主音）
    pureKeyScale: 'major',    // 'major' | 'minor'（調固定時の長調／短調）
    dom7Mode: DEFAULT_DOM7_MODE, // 'pythagorean16_9' | 'harmonic7_4' | 'just9_5'
    keyLabelMode: 'c_only',   // 'c_only' | 'all_white' | 'with_shortcut'
    glissandoEnabled: true,   // 鍵盤スライド演奏（グリッサンド）
    keyWidthScale: DEFAULT_KEY_WIDTH_SCALE, // 60〜180 (%)
    transpose: 0,             // 0 | -2 | 3 | 5
    hold: false,
    pitch: 442,               // 438〜446 Hz
    baseOctave: initialOctaves === 2 ? 3 : 4,
    octavesVisible: initialOctaves,
    voice: 'organ',           // 'organ' | 'brass' | 'clarinet' | 'flute'
    volume: 75,               // 0〜100
    deckMode: 'harmony',      // 'harmony' | 'memory' | 'metronome'
    isMemorySaveMode: false,
    isResetConfirming: false,
    activeMemorySlot: null,   // null | 0..3
    chordMemories: DEFAULT_CHORD_MEMORIES.map((item) => ({
      label: item.label,
      notes: [...item.notes]
    })),
    metro: {
      isPlaying: false,
      bpm: 120,
      beats: 4,
      subdivision: 1,         // 1 | 2 | 3 | 4 | 'offbeat'
      volume: 80
    },
    analyzer: {
      viewMode: 'integrated', // 'integrated' | 'harmonics' | 'spectrum' | 'waveform'
      toleranceCents: 5,      // 10 | 5 | 2
      layoutMode: 'full',     // 'full' | 'split'
      instrument: 'standard', // 'standard' | 'flute' | 'clarinet' | 'trumpet' | 'horn' | 'sax' | 'oboe'
      playbackRate: 1.0,      // 1.0 | 0.75
      bestTones: [null, null, null], // B1..B3 マイ手本保存データ
      activeBestSlot: null,   // null | 0..2
      isBestSaveMode: false,
      micGainDb: 0,           // -30..18
      noiseGateDb: -36,       // -64..-16
      smoothing: 70           // 20..90
    },
    settings: {
      ...(HD.AudioEngine ? HD.AudioEngine.DEFAULT_SETTINGS : {})
    },
    pressedNotes: new Set(),
    heldNotes: new Set()
  };

  const dom = {};
  let keyboardUI = null;
  let audioEngine = null;
  let metronomeEngine = null;
  let analyzerEngine = null;
  let analyzerUI = null;
  let lastAnalysis = null;
  let beatFlashTimer = null;
  let resetConfirmTimer = null;
  let transientStatusTimer = null;
  let transientStatusText = '';
  let isClearingAll = false;
  let wakeLockSentinel = null;
  let wakeLockPending = false;

  /**
   * 画面スリープ防止（Wake Lock）を維持すべき稼働状態かを判定する
   * @returns {boolean}
   */
  function shouldKeepScreenAwake() {
    const recSt =
      analyzerEngine && typeof analyzerEngine.getRecordingStatus === 'function'
        ? analyzerEngine.getRecordingStatus()
        : { isRecording: false, isPlaying: false };
    return (
      state.metro.isPlaying ||
      state.heldNotes.size > 0 ||
      Boolean(analyzerEngine && analyzerEngine.micActive) ||
      Boolean(recSt.isRecording || recSt.isPlaying)
    );
  }

  /**
   * 再生・持続音・マイク入力・録音再生のいずれかが稼働中の間だけ画面スリープを防止する（非対応環境では何もしない）
   */
  function syncWakeLock() {
    const wakeLockApi = global.navigator && global.navigator.wakeLock;
    if (!wakeLockApi || typeof wakeLockApi.request !== 'function') return;

    const shouldLock = shouldKeepScreenAwake();

    if (shouldLock) {
      if (wakeLockSentinel || wakeLockPending || document.visibilityState !== 'visible') return;
      wakeLockPending = true;
      Promise.resolve()
        .then(() => wakeLockApi.request('screen'))
        .then((sentinel) => {
          wakeLockPending = false;
          wakeLockSentinel = sentinel;
          sentinel.addEventListener('release', () => {
            if (wakeLockSentinel === sentinel) wakeLockSentinel = null;
          });
          // 取得中に条件が外れた場合は即解放する
          if (!shouldKeepScreenAwake()) {
            syncWakeLock();
          }
        })
        .catch(() => {
          // file:/// や省電力モード等で拒否された場合は無視する
          wakeLockPending = false;
        });
    } else if (wakeLockSentinel) {
      const sentinel = wakeLockSentinel;
      wakeLockSentinel = null;
      Promise.resolve(sentinel.release()).catch(() => {});
    }
  }

  /**
   * 鍵盤横幅スケールに応じて表示オクターブ数とステージ横幅（--key-width-scale）を同期する
   * @param {boolean} [shouldRerender=true]
   */
  function applyKeyWidthScale(shouldRerender = true) {
    const nextOctaves = getTargetOctaves(state.keyWidthScale);
    const octChanged = state.octavesVisible !== nextOctaves;
    state.octavesVisible = nextOctaves;

    const maxBase = getMaxBaseOctave(state.octavesVisible);
    const baseChanged = state.baseOctave > maxBase;
    if (baseChanged) {
      state.baseOctave = maxBase;
    }

    const baseWhites = getBaseOctaves() * 7 + 1;
    const actualWhites = state.octavesVisible * 7 + 1;
    const stagePct = Math.max(100, (actualWhites / baseWhites) * state.keyWidthScale);
    document.documentElement.style.setProperty('--key-width-scale', `${stagePct.toFixed(2)}%`);

    if (shouldRerender && keyboardUI && (octChanged || baseChanged)) {
      keyboardUI.render(getStartMidi(), state.octavesVisible);
      syncControlPanel();
      syncVisualAndDisplay();
    }
  }

  /**
   * 現在の設定・状態を localStorage へ安全に保存する
   */
  function saveStateToStorage() {
    try {
      const payload = {
        schemaVersion: STATE_SCHEMA_VERSION,
        temperament: state.temperament,
        pureRootMode: state.pureRootMode,
        pureRootPc: state.pureRootPc,
        pureKeyScale: state.pureKeyScale,
        dom7Mode: state.dom7Mode,
        keyLabelMode: state.keyLabelMode,
        glissandoEnabled: state.glissandoEnabled,
        keyWidthScale: state.keyWidthScale,
        transpose: state.transpose,
        pitch: state.pitch,
        baseOctave: state.baseOctave,
        voice: state.voice,
        volume: state.volume,
        chordMemories: state.chordMemories,
        metro: {
          bpm: state.metro.bpm,
          beats: state.metro.beats,
          subdivision: state.metro.subdivision,
          volume: state.metro.volume
        },
        analyzer: {
          viewMode: state.analyzer.viewMode,
          toleranceCents: state.analyzer.toleranceCents,
          layoutMode: state.analyzer.layoutMode,
          instrument: state.analyzer.instrument,
          bestTones: state.analyzer.bestTones,
          micGainDb: state.analyzer.micGainDb,
          noiseGateDb: state.analyzer.noiseGateDb,
          smoothing: state.analyzer.smoothing
        },
        settings: state.settings
      };
      global.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (_) {
      // file:/// 環境やプライベートモードでのストレージ制限時は無視する
    }
  }

  /**
   * localStorage から前回保存した設定を安全に復元・サニタイズする
   */
  function loadStateFromStorage() {
    try {
      const raw = global.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (!saved || typeof saved !== 'object') return;
      // 保存データの旧版判定（4未満=属七既定値変更前、5未満=コード記憶初期I-IV-V-I変更前）
      const savedSchema = Number.isInteger(saved.schemaVersion) ? saved.schemaVersion : 0;
      const isLegacyDom7 = savedSchema < 4;
      const isLegacyMemory = savedSchema < 7;
      const isLegacyNoiseGate = savedSchema < 8;

      if (saved.temperament === 'pure' || saved.temperament === 'equal') {
        state.temperament = saved.temperament;
      }
      if (saved.pureRootMode === 'auto' || saved.pureRootMode === 'key') {
        state.pureRootMode = saved.pureRootMode;
      }
      if (Number.isInteger(saved.pureRootPc) && saved.pureRootPc >= 0 && saved.pureRootPc <= 11) {
        state.pureRootPc = saved.pureRootPc;
      }
      if (saved.pureKeyScale === 'major' || saved.pureKeyScale === 'minor') {
        state.pureKeyScale = saved.pureKeyScale;
      }
      // 旧データの harmonic7_4（旧既定値）は破棄して新既定値 16:9 を使う
      if (!isLegacyDom7 && DOM7_MODES.includes(saved.dom7Mode)) {
        state.dom7Mode = saved.dom7Mode;
      }
      if (
        saved.keyLabelMode === 'c_only' ||
        saved.keyLabelMode === 'all_white' ||
        saved.keyLabelMode === 'with_shortcut'
      ) {
        state.keyLabelMode = saved.keyLabelMode;
      }
      if (typeof saved.glissandoEnabled === 'boolean') {
        state.glissandoEnabled = saved.glissandoEnabled;
      }
      if (
        typeof saved.keyWidthScale === 'number' &&
        Number.isFinite(saved.keyWidthScale) &&
        saved.keyWidthScale >= MIN_KEY_WIDTH_SCALE &&
        saved.keyWidthScale <= MAX_KEY_WIDTH_SCALE
      ) {
        const stepped = Math.round(saved.keyWidthScale / 5) * 5;
        state.keyWidthScale = Math.max(MIN_KEY_WIDTH_SCALE, Math.min(MAX_KEY_WIDTH_SCALE, stepped));
      }
      if ([0, -2, 3, 5].includes(saved.transpose)) {
        state.transpose = saved.transpose;
      }
      if (Number.isInteger(saved.pitch) && saved.pitch >= MIN_PITCH && saved.pitch <= MAX_PITCH) {
        state.pitch = saved.pitch;
      }
      if (
        Number.isInteger(saved.baseOctave) &&
        saved.baseOctave >= MIN_OCTAVE &&
        saved.baseOctave <= MAX_OCTAVE
      ) {
        state.baseOctave = saved.baseOctave;
      }
      if (typeof saved.voice === 'string' && HD.AudioEngine && HD.AudioEngine.normalizeVoice) {
        state.voice = HD.AudioEngine.normalizeVoice(saved.voice);
      }
      if (typeof saved.volume === 'number' && Number.isFinite(saved.volume)) {
        state.volume = Math.max(0, Math.min(100, Math.round(saved.volume)));
      }
      if (Array.isArray(saved.chordMemories) && saved.chordMemories.length === 4) {
        const isLegacyCCadence = saved.chordMemories.every(
          (slot, idx) => slot && slot.label === LEGACY_CADENCE_LABELS[idx]
        );
        const isLegacyV5OrV6Bb =
          saved.chordMemories.every((slot, idx) => slot && slot.label === LEGACY_V5_LABELS[idx]) &&
          Array.isArray(saved.chordMemories[0].notes) &&
          ((saved.chordMemories[0].notes.length === LEGACY_V5_M1_NOTES.length &&
            saved.chordMemories[0].notes.every((n, i) => n === LEGACY_V5_M1_NOTES[i])) ||
            (saved.chordMemories[0].notes.length === LEGACY_V6_M1_NOTES.length &&
              saved.chordMemories[0].notes.every((n, i) => n === LEGACY_V6_M1_NOTES[i])));
        if (isLegacyMemory && (isLegacyCCadence || isLegacyV5OrV6Bb)) {
          state.chordMemories = DEFAULT_CHORD_MEMORIES.map((item) => ({
            label: item.label,
            notes: [...item.notes]
          }));
        } else {
          state.chordMemories = saved.chordMemories.map((slot, idx) => {
            if (slot && Array.isArray(slot.notes) && typeof slot.label === 'string') {
              const validNotes = slot.notes.filter((n) => Number.isInteger(n) && n >= 24 && n <= 108);
              const isLegacyM3 =
                isLegacyDom7 &&
                validNotes.length === LEGACY_M3_NOTES.length &&
                validNotes.every((n, i) => n === LEGACY_M3_NOTES[i]);
              if (isLegacyM3) {
                return { ...DEFAULT_CHORD_MEMORIES[idx], notes: [...DEFAULT_CHORD_MEMORIES[idx].notes] };
              }
              return { label: slot.label, notes: validNotes };
            }
            return { ...DEFAULT_CHORD_MEMORIES[idx], notes: [...DEFAULT_CHORD_MEMORIES[idx].notes] };
          });
        }
      }
      if (saved.metro && typeof saved.metro === 'object') {
        if (typeof saved.metro.bpm === 'number' && Number.isFinite(saved.metro.bpm)) {
          state.metro.bpm = Math.max(MIN_BPM, Math.min(MAX_BPM, Math.round(saved.metro.bpm)));
        }
        if (typeof saved.metro.beats === 'number' && Number.isFinite(saved.metro.beats)) {
          state.metro.beats = Math.max(MIN_BEATS, Math.min(MAX_BEATS, Math.round(saved.metro.beats)));
        }
        if (
          saved.metro.subdivision === 'offbeat' ||
          [1, 2, 3, 4].includes(Number(saved.metro.subdivision))
        ) {
          state.metro.subdivision =
            saved.metro.subdivision === 'offbeat' ? 'offbeat' : Number(saved.metro.subdivision);
        }
        if (typeof saved.metro.volume === 'number' && Number.isFinite(saved.metro.volume)) {
          state.metro.volume = Math.max(0, Math.min(100, Math.round(saved.metro.volume)));
        }
      }
      if (saved.settings && typeof saved.settings === 'object' && HD.AudioEngine) {
        state.settings = HD.AudioEngine.sanitizeSettings(
          saved.settings,
          HD.AudioEngine.DEFAULT_SETTINGS
        );
      }
      if (saved.analyzer && typeof saved.analyzer === 'object') {
        if (['integrated', 'harmonics', 'spectrum', 'waveform'].includes(saved.analyzer.viewMode)) {
          state.analyzer.viewMode = saved.analyzer.viewMode;
        }
        if ([10, 5, 2].includes(Number(saved.analyzer.toleranceCents))) {
          state.analyzer.toleranceCents = Number(saved.analyzer.toleranceCents);
        }
        if (saved.analyzer.layoutMode === 'full' || saved.analyzer.layoutMode === 'split') {
          state.analyzer.layoutMode = saved.analyzer.layoutMode;
        }
        const validInstruments = ['standard', 'flute', 'clarinet', 'trumpet', 'horn', 'sax', 'oboe'];
        if (validInstruments.includes(saved.analyzer.instrument)) {
          state.analyzer.instrument = saved.analyzer.instrument;
        }
        if (Array.isArray(saved.analyzer.bestTones) && saved.analyzer.bestTones.length === 3) {
          state.analyzer.bestTones = saved.analyzer.bestTones.map((item) => {
            if (item && typeof item === 'object' && Array.isArray(item.harmonics)) {
              return {
                noteLabel: String(item.noteLabel || '手本'),
                freq: Number.isFinite(item.freq) ? item.freq : 0,
                harmonics: item.harmonics.slice(0, 16)
              };
            }
            return null;
          });
        }
        if (typeof saved.analyzer.micGainDb === 'number' && Number.isFinite(saved.analyzer.micGainDb)) {
          state.analyzer.micGainDb = Math.max(-30, Math.min(18, Math.round(saved.analyzer.micGainDb)));
        }
        if (typeof saved.analyzer.noiseGateDb === 'number' && Number.isFinite(saved.analyzer.noiseGateDb)) {
          const roundedGate = Math.round(saved.analyzer.noiseGateDb);
          state.analyzer.noiseGateDb =
            isLegacyNoiseGate && roundedGate === -52
              ? -36
              : Math.max(-64, Math.min(-16, roundedGate));
        }
        if (typeof saved.analyzer.smoothing === 'number' && Number.isFinite(saved.analyzer.smoothing)) {
          state.analyzer.smoothing = Math.max(20, Math.min(90, Math.round(saved.analyzer.smoothing)));
        }
      }
    } catch (_) {
      // 破損データやアクセス制限時は既定値のまま続行する
    }
  }

  /**
   * 開始MIDIノート番号を算出する（例: C3 = 48, C4 = 60）
   * @returns {number}
   */
  function getStartMidi() {
    return (state.baseOctave + 1) * 12;
  }

  /**
   * 現在有効なノート番号（押下中 ∪ HOLD保持中）を昇順配列で返す
   * @returns {number[]}
   */
  function getActiveNotesSorted() {
    const merged = new Set([...state.pressedNotes, ...state.heldNotes]);
    return Array.from(merged).sort((a, b) => a - b);
  }

  /**
   * 一時案内メッセージをLCD下段（または分析タブ時は専用トースト）へ短時間表示する
   * @param {string} text
   * @param {number} [durationMs=1800]
   */
  function syncAnalyzerToast() {
    if (!dom.analyzerToast) return;
    if (state.deckMode === 'analyzer' && transientStatusText) {
      dom.analyzerToast.textContent = transientStatusText;
      dom.analyzerToast.hidden = false;
    } else {
      dom.analyzerToast.hidden = true;
    }
  }

  function showTransientStatus(text, durationMs = 1800) {
    if (transientStatusTimer !== null) {
      clearTimeout(transientStatusTimer);
      transientStatusTimer = null;
    }
    transientStatusText = text;
    updateDisplayPanel();
    syncAnalyzerToast();
    transientStatusTimer = setTimeout(() => {
      transientStatusTimer = null;
      transientStatusText = '';
      updateDisplayPanel();
      syncAnalyzerToast();
    }, durationMs);
  }

  /**
   * 鍵盤が押されたときのハンドラ
   * @param {number} midi
   */
  function handleKeyDown(midi) {
    state.pressedNotes.add(midi);
    state.activeMemorySlot = null;

    if (state.hold) {
      if (state.heldNotes.has(midi)) {
        state.heldNotes.delete(midi);
      } else {
        state.heldNotes.add(midi);
      }
    }

    syncMemoryPanel();
    syncVisualAndDisplay();
  }

  /**
   * 鍵盤が離されたときのハンドラ
   * @param {number} midi
   */
  function handleKeyUp(midi) {
    state.pressedNotes.delete(midi);
    if (isClearingAll) return;

    if (state.pressedNotes.size === 0 && state.heldNotes.size === 0 && state.activeMemorySlot !== null) {
      state.activeMemorySlot = null;
      syncMemoryPanel();
    }
    syncVisualAndDisplay();
  }

  /**
   * HOLDのオン／オフを切り替える
   */
  function toggleHold() {
    state.hold = !state.hold;

    if (state.hold) {
      state.pressedNotes.forEach((midi) => state.heldNotes.add(midi));
    } else {
      state.heldNotes.clear();
      state.activeMemorySlot = null;
    }

    syncControlPanel();
    syncMemoryPanel();
    syncVisualAndDisplay();
  }

  /**
   * すべての押下・ホールド状態を即座にクリアする（重複再計算を抑制）
   */
  function clearAllNotes() {
    isClearingAll = true;
    state.hold = false;
    state.pressedNotes.clear();
    state.heldNotes.clear();
    state.activeMemorySlot = null;
    if (keyboardUI) {
      keyboardUI.releaseAllInputs();
    }
    isClearingAll = false;
    syncControlPanel();
    syncMemoryPanel();
    syncVisualAndDisplay();
  }

  /**
   * 現在の有効ノート集合を和音・音律解析し、音声出力とLCD表示を同期する
   */
  function recalculateAndSync() {
    const activeNotes = getActiveNotesSorted();
    lastAnalysis = HD.Temperament.analyze(activeNotes, {
      temperament: state.temperament,
      pureRootMode: state.pureRootMode,
      pureRootPc: state.pureRootPc,
      pureKeyScale: state.pureKeyScale,
      dom7Mode: state.dom7Mode,
      transpose: state.transpose,
      a4Pitch: state.pitch
    });

    if (audioEngine) {
      audioEngine.syncNotes(lastAnalysis.freqMap);
    }
    updateDisplayPanel();
  }

  /**
   * 鍵盤ハイライト・画面外HOLD通知・音声出力・ディスプレイ表示を最新状態へ同期する
   */
  function syncVisualAndDisplay() {
    if (keyboardUI) {
      keyboardUI.renderActiveState(state.pressedNotes, state.heldNotes);
    }
    syncOffscreenIndicators();
    recalculateAndSync();
    syncWakeLock();
  }

  /**
   * 表示中の鍵盤範囲外にHOLD音がある場合、音域ボタンの通知ドットを点灯する
   */
  function syncOffscreenIndicators() {
    if (!dom.btnOctDown || !dom.btnOctUp) return;
    const startMidi = getStartMidi();
    const endMidi = startMidi + state.octavesVisible * 12;
    const activeNotes = getActiveNotesSorted();

    let hasLeft = false;
    let hasRight = false;
    for (let i = 0; i < activeNotes.length; i += 1) {
      const m = activeNotes[i];
      if (m < startMidi) hasLeft = true;
      if (m > endMidi) hasRight = true;
    }

    dom.btnOctDown.classList.toggle('has-offscreen-notes', hasLeft);
    dom.btnOctUp.classList.toggle('has-offscreen-notes', hasRight);
  }

  /**
   * コントロールパネルのボタン状態・数値表示を最新状態へ同期する
   */
  function syncControlPanel() {
    const isPure = state.temperament === 'pure';
    const rootNames = HD.Temperament ? HD.Temperament.NOTE_NAMES_FLAT : ['C'];

    dom.temperamentBtns.forEach((btn) => {
      const selected = btn.dataset.temperament === state.temperament;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-pressed', String(selected));
    });

    // 純正律キー固定バー（平均律時は見た目だけでなくdisabled属性でも確実に無効化）
    if (dom.pureKeyBar) {
      dom.pureKeyBar.classList.toggle('is-disabled', !isPure);
    }
    if (dom.btnPureAuto) {
      const isAuto = state.pureRootMode === 'auto';
      dom.btnPureAuto.disabled = !isPure;
      dom.btnPureAuto.classList.toggle('is-selected', isAuto);
      dom.btnPureAuto.setAttribute('aria-pressed', String(isAuto));
    }
    if (dom.btnPureKeyPrev) dom.btnPureKeyPrev.disabled = !isPure;
    if (dom.btnPureKeyNext) dom.btnPureKeyNext.disabled = !isPure;

    if (dom.pureKeyValue) {
      const baseName = rootNames[state.pureRootPc] || 'C';
      const scaleSuffix = state.pureKeyScale === 'minor' ? 'm' : '';
      const keyName = `${baseName}${scaleSuffix}`;
      const prefix = state.transpose !== 0 ? '実音:' : 'KEY: ';
      const isKeyFixed = isPure && state.pureRootMode === 'key';
      dom.pureKeyValue.disabled = !isPure;
      const scaleLabel = state.pureKeyScale === 'minor' ? 'min' : 'Maj';
      dom.pureKeyValue.textContent =
        state.pureRootMode === 'key'
          ? `${prefix}${baseName} ${scaleLabel} ⇄`
          : `(${baseName} ${scaleLabel})`;
      dom.pureKeyValue.classList.toggle('is-key-fixed', isKeyFixed);
      dom.pureKeyValue.classList.toggle('is-minor', isKeyFixed && state.pureKeyScale === 'minor');
    }

    dom.transposeBtns.forEach((btn) => {
      const selected = Number(btn.dataset.transpose) === state.transpose;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-pressed', String(selected));
    });

    dom.btnHold.classList.toggle('is-holding', state.hold);
    dom.btnHold.setAttribute('aria-pressed', String(state.hold));
    if (dom.btnAnalyzerHold) {
      dom.btnAnalyzerHold.classList.toggle('is-holding', state.hold);
      dom.btnAnalyzerHold.setAttribute('aria-pressed', String(state.hold));
    }
    if (dom.holdIndicator) {
      dom.holdIndicator.textContent = state.hold ? 'ON' : 'OFF';
    }

    dom.pitchValue.textContent = `${state.pitch} Hz`;
    dom.btnPitchDown.disabled = state.pitch <= MIN_PITCH;
    dom.btnPitchUp.disabled = state.pitch >= MAX_PITCH;
    if (dom.quickPitchSlider) dom.quickPitchSlider.value = String(state.pitch);
    if (dom.quickPitchVal) dom.quickPitchVal.textContent = `${state.pitch} Hz`;
    if (dom.pitchPresetBtns) {
      dom.pitchPresetBtns.forEach((btn) => {
        btn.classList.toggle('is-selected', Number(btn.dataset.pitchPreset) === state.pitch);
      });
    }

    const lowName = `C${state.baseOctave}`;
    const highName = `C${state.baseOctave + state.octavesVisible}`;
    dom.octaveValue.textContent = `${lowName}–${highName}`;
    dom.btnOctDown.disabled = state.baseOctave <= MIN_OCTAVE;
    dom.btnOctUp.disabled = state.baseOctave >= getMaxBaseOctave(state.octavesVisible);

    dom.voiceBtns.forEach((btn) => {
      const selected = btn.dataset.voice === state.voice;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-pressed', String(selected));
    });
    dom.volumeValue.textContent = String(state.volume);
    dom.volumeSlider.value = String(state.volume);
  }

  /**
   * 初期化ボタンの2段階確認状態をリセットする
   */
  function clearMemoryResetConfirm() {
    if (resetConfirmTimer !== null) {
      clearTimeout(resetConfirmTimer);
      resetConfirmTimer = null;
    }
    state.isResetConfirming = false;
    if (dom.memoryResetText) {
      dom.memoryResetText.textContent = '初期値';
    }
  }

  /**
   * 下段パネル（ハーモニー / メモリ / メトロノーム / 分析）の表示状態を切り替える
   */
  function syncDeckMode() {
    closeAllPopovers();
    // タブ切替時は未完了の記憶待機・初期化確認を安全にリセットする
    if (state.deckMode !== 'memory') {
      state.isMemorySaveMode = false;
      clearMemoryResetConfirm();
    }
    if (state.deckMode !== 'analyzer') {
      state.analyzer.isBestSaveMode = false;
    }

    const isAnalyzer = state.deckMode === 'analyzer';
    if (dom.deckHarmony) dom.deckHarmony.hidden = state.deckMode !== 'harmony';
    if (dom.deckMemory) dom.deckMemory.hidden = state.deckMode !== 'memory';
    if (dom.deckMetronome) dom.deckMetronome.hidden = state.deckMode !== 'metronome';
    if (dom.deckAnalyzer) dom.deckAnalyzer.hidden = !isAnalyzer;
    if (dom.analyzerStage) dom.analyzerStage.hidden = !isAnalyzer;

    if (dom.instrumentUnit) {
      dom.instrumentUnit.classList.toggle('is-analyzer-mode', isAnalyzer);
      dom.instrumentUnit.classList.toggle(
        'is-analyzer-full',
        isAnalyzer && state.analyzer.layoutMode === 'full'
      );
      dom.instrumentUnit.classList.toggle(
        'is-analyzer-split',
        isAnalyzer && state.analyzer.layoutMode === 'split'
      );
    }

    if (dom.deckModeTabs) {
      dom.deckModeTabs.forEach((tab) => {
        const active = tab.dataset.deckMode === state.deckMode;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', String(active));
      });
    }

    if (analyzerUI) {
      if (isAnalyzer) {
        analyzerUI.start();
      } else {
        analyzerUI.stop();
      }
    }
    syncAnalyzerToast();

    syncMemoryPanel();
    syncAnalyzerPanel();
    updateDisplayPanel();
  }

  /**
   * 音色アナライザー操作パネルと表示配置を最新状態へ同期する
   */
  function syncAnalyzerPanel() {
    const isMic = Boolean(analyzerEngine && analyzerEngine.source === 'mic' && analyzerEngine.micActive);
    const isFrozen = Boolean(analyzerEngine && analyzerEngine.frozenSnapshot);
    const isAnalyzer = state.deckMode === 'analyzer';
    const recSt =
      analyzerEngine && typeof analyzerEngine.getRecordingStatus === 'function'
        ? analyzerEngine.getRecordingStatus()
        : {
            isRecording: false,
            isPlaying: false,
            hasRecording: false,
            durationSec: 0,
            positionSec: 0,
            playbackRate: state.analyzer.playbackRate
          };

    if (dom.btnAnalyzerMic) {
      dom.btnAnalyzerMic.classList.toggle('is-mic-on', isMic);
      dom.btnAnalyzerMic.classList.toggle('is-selected', isMic);
      dom.btnAnalyzerMic.setAttribute('aria-pressed', String(isMic));
      if (dom.analyzerMicText) {
        dom.analyzerMicText.textContent = isMic ? 'MIC 停止' : 'MIC';
      }
    }
    if (dom.btnAnalyzerSynth) {
      const synthSelected = !isMic;
      dom.btnAnalyzerSynth.classList.toggle('is-selected', synthSelected);
      dom.btnAnalyzerSynth.setAttribute('aria-pressed', String(synthSelected));
    }
    if (dom.btnAnalyzerRec) {
      dom.btnAnalyzerRec.classList.toggle('is-recording', recSt.isRecording);
      dom.btnAnalyzerRec.classList.toggle('is-selected', recSt.isRecording);
      dom.btnAnalyzerRec.setAttribute('aria-pressed', String(recSt.isRecording));
      if (dom.analyzerRecText) {
        dom.analyzerRecText.textContent = recSt.isRecording ? '停止' : '録音';
      }
    }
    if (dom.analyzerMiniDot) {
      dom.analyzerMiniDot.classList.toggle('is-mic-active', isMic || recSt.isRecording);
      dom.analyzerMiniDot.classList.toggle('is-synth-active', !isMic && !recSt.isRecording && isAnalyzer);
    }

    const instProfiles = HD.AnalyzerEngine && HD.AnalyzerEngine.INSTRUMENT_PROFILES;
    const instLabel =
      instProfiles && instProfiles[state.analyzer.instrument]
        ? instProfiles[state.analyzer.instrument].label
        : '標準';
    if (dom.analyzerInstrumentLabel) {
      dom.analyzerInstrumentLabel.textContent = instLabel;
    }
    if (dom.instrumentOptionBtns) {
      dom.instrumentOptionBtns.forEach((btn) => {
        const selected = btn.dataset.instrumentOption === state.analyzer.instrument;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-selected', String(selected));
      });
    }

    if (dom.bestSlotBtns) {
      dom.bestSlotBtns.forEach((btn) => {
        const idx = Number(btn.dataset.bestSlot);
        const slot = state.analyzer.bestTones[idx];
        const isActive = isFrozen && state.analyzer.activeBestSlot === idx;
        btn.classList.toggle('has-data', Boolean(slot));
        btn.classList.toggle('is-selected', isActive);
        btn.classList.toggle('is-save-target', state.analyzer.isBestSaveMode);
        btn.title = slot ? `マイ手本 B${idx + 1}: ${slot.noteLabel}` : `マイ手本 B${idx + 1} (空)`;
      });
    }

    if (dom.btnBestSave) {
      dom.btnBestSave.classList.toggle('is-saving', state.analyzer.isBestSaveMode);
      dom.btnBestSave.setAttribute('aria-pressed', String(state.analyzer.isBestSaveMode));
    }

    if (dom.btnRecPlay) {
      dom.btnRecPlay.disabled = !recSt.hasRecording || recSt.isRecording;
      dom.btnRecPlay.classList.toggle('is-playing', recSt.isPlaying);
      dom.btnRecPlay.setAttribute('aria-pressed', String(recSt.isPlaying));
      if (dom.recPlayText) {
        dom.recPlayText.textContent = recSt.isPlaying ? '■ 停止' : '▶ 再生';
      }
    }
    if (dom.btnRecSlow) {
      dom.btnRecSlow.disabled = !recSt.hasRecording || recSt.isRecording;
      const isSlow = (recSt.playbackRate || state.analyzer.playbackRate) === 0.75;
      dom.btnRecSlow.classList.toggle('is-selected', isSlow);
      dom.btnRecSlow.setAttribute('aria-pressed', String(isSlow));
    }
    if (dom.btnRecClear) {
      dom.btnRecClear.disabled = !recSt.hasRecording && !recSt.isRecording;
    }
    if (dom.recTimeReadout && !recSt.isRecording && !recSt.isPlaying) {
      const dur = recSt.durationSec || 0;
      dom.recTimeReadout.textContent = `0.0 / ${dur.toFixed(1)}s`;
    }

    if (dom.analyzerViewBtns) {
      dom.analyzerViewBtns.forEach((btn) => {
        const selected = btn.dataset.analyzerView === state.analyzer.viewMode;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-pressed', String(selected));
      });
    }
    if (dom.analyzerRightPane) {
      dom.analyzerRightPane.dataset.viewMode = state.analyzer.viewMode;
    }

    if (dom.btnAnalyzerFreeze) {
      dom.btnAnalyzerFreeze.classList.toggle('is-frozen', isFrozen);
      dom.btnAnalyzerFreeze.classList.toggle('is-selected', isFrozen);
      dom.btnAnalyzerFreeze.setAttribute('aria-pressed', String(isFrozen));
      if (dom.analyzerFreezeText) {
        dom.analyzerFreezeText.textContent = isFrozen ? '手本解除' : '手本固定';
      }
    }

    if (dom.toleranceBtns) {
      dom.toleranceBtns.forEach((btn) => {
        const selected = Number(btn.dataset.tolerance) === state.analyzer.toleranceCents;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-pressed', String(selected));
      });
    }

    if (dom.analyzerLayoutBtns) {
      dom.analyzerLayoutBtns.forEach((btn) => {
        const selected = btn.dataset.analyzerLayout === state.analyzer.layoutMode;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-pressed', String(selected));
      });
    }

    if (dom.instrumentUnit) {
      dom.instrumentUnit.classList.toggle(
        'is-analyzer-full',
        isAnalyzer && state.analyzer.layoutMode === 'full'
      );
      dom.instrumentUnit.classList.toggle(
        'is-analyzer-split',
        isAnalyzer && state.analyzer.layoutMode === 'split'
      );
    }

    if (dom.analyzerSplitKeys) {
      dom.analyzerSplitKeys.hidden = !(isAnalyzer && state.analyzer.layoutMode === 'split');
    }

    if (dom.analyzerNotice && dom.analyzerNoticeText) {
      const hasErr = Boolean(analyzerEngine && analyzerEngine.micErrorDetail);
      dom.analyzerNotice.hidden = !hasErr;
      if (hasErr) {
        dom.analyzerNoticeText.textContent = analyzerEngine.micErrorDetail;
      }
    }

    syncWakeLock();
  }

  /**
   * コード記憶パネル（M1〜M4・記憶モード）を最新状態へ同期する
   */
  function syncMemoryPanel() {
    if (!dom.memorySlotBtns) return;

    dom.memorySlotBtns.forEach((btn) => {
      const idx = Number(btn.dataset.memorySlot);
      const slot = state.chordMemories[idx];
      const labelEl = document.getElementById(`memory-label-${idx}`);
      if (labelEl && slot) {
        labelEl.textContent = slot.notes.length > 0 ? slot.label : '空';
      }
      btn.classList.toggle('is-selected', state.activeMemorySlot === idx);
      btn.classList.toggle('is-save-target', state.isMemorySaveMode);
    });

    if (dom.btnMemorySave) {
      dom.btnMemorySave.classList.toggle('is-saving', state.isMemorySaveMode);
      dom.btnMemorySave.setAttribute('aria-pressed', String(state.isMemorySaveMode));
    }
  }

  /**
   * メトロノームパネルとLCDステータス表示を最新状態へ同期する
   */
  function syncMetronomePanel() {
    if (!dom.btnMetroToggle) return;

    dom.btnMetroToggle.classList.toggle('is-running', state.metro.isPlaying);
    dom.btnMetroToggle.setAttribute('aria-pressed', String(state.metro.isPlaying));
    if (dom.metroToggleText) {
      dom.metroToggleText.textContent = state.metro.isPlaying ? 'STOP' : 'START';
    }

    dom.tempoValue.textContent = `♩= ${state.metro.bpm}`;
    dom.btnTempoDown.disabled = state.metro.bpm <= MIN_BPM;
    dom.btnTempoUp.disabled = state.metro.bpm >= MAX_BPM;
    if (dom.quickTempoSlider) dom.quickTempoSlider.value = String(state.metro.bpm);
    if (dom.quickTempoInput && document.activeElement !== dom.quickTempoInput) {
      dom.quickTempoInput.value = String(state.metro.bpm);
    }
    if (dom.tempoPresetBtns) {
      dom.tempoPresetBtns.forEach((btn) => {
        btn.classList.toggle('is-selected', Number(btn.dataset.tempoPreset) === state.metro.bpm);
      });
    }

    dom.beatValue.textContent =
      state.metro.beats === 0 ? '0 (無)' : `${state.metro.beats} 拍子`;
    dom.btnBeatDown.disabled = state.metro.beats <= MIN_BEATS;
    dom.btnBeatUp.disabled = state.metro.beats >= MAX_BEATS;

    dom.subdivBtns.forEach((btn) => {
      const val = btn.dataset.subdiv === 'offbeat' ? 'offbeat' : Number(btn.dataset.subdiv);
      const selected = val === state.metro.subdivision;
      btn.classList.toggle('is-selected', selected);
      btn.setAttribute('aria-pressed', String(selected));
    });

    dom.metroVolumeSlider.value = String(state.metro.volume);
    dom.metroVolumeValue.textContent = String(state.metro.volume);
    syncWakeLock();

    if (dom.statusMetro) {
      dom.statusMetro.classList.toggle('is-running', state.metro.isPlaying);
      const prefix = state.metro.subdivision === 'offbeat' ? '♪ウラ' : state.metro.isPlaying ? '▶' : '';
      dom.statusMetro.textContent = prefix
        ? `${prefix} ♩=${state.metro.bpm}`
        : `♩= ${state.metro.bpm}`;
    }
  }

  /**
   * 拍点滅インジケータを消灯する
   */
  function clearBeatFlash() {
    if (beatFlashTimer !== null) {
      clearTimeout(beatFlashTimer);
      beatFlashTimer = null;
    }
    if (dom.metroMiniDot) dom.metroMiniDot.classList.remove('is-accent', 'is-beat');
    if (dom.metroBeatLamp) dom.metroBeatLamp.classList.remove('is-accent', 'is-beat');
  }

  /**
   * 単発で拍ランプをフラッシュさせる（TAP 1打目などにも使用）
   * @param {boolean} isAccent
   */
  function triggerBeatLampFlash(isAccent) {
    clearBeatFlash();
    const cls = isAccent ? 'is-accent' : 'is-beat';
    if (dom.metroMiniDot) dom.metroMiniDot.classList.add(cls);
    if (dom.metroBeatLamp) dom.metroBeatLamp.classList.add(cls);

    beatFlashTimer = setTimeout(() => {
      beatFlashTimer = null;
      if (dom.metroMiniDot) dom.metroMiniDot.classList.remove('is-accent', 'is-beat');
      if (dom.metroBeatLamp) dom.metroBeatLamp.classList.remove('is-accent', 'is-beat');
    }, 90);
  }

  /**
   * メトロノームの拍タイミングに合わせてLEDとLCDカウントをフラッシュ表示する
   * @param {{ beatIndex: number, beats: number, isAccent: boolean }} info
   */
  function handleMetroBeat(info) {
    triggerBeatLampFlash(info.isAccent);

    if (dom.statusMetro) {
      dom.statusMetro.classList.add('is-running');
      const prefix = state.metro.subdivision === 'offbeat' ? '♪ウラ' : '▶';
      dom.statusMetro.textContent =
        info.beats > 0
          ? `${prefix} ♩=${state.metro.bpm} [${info.beatIndex + 1}/${info.beats}]`
          : `${prefix} ♩=${state.metro.bpm}`;
    }
  }

  /**
   * メトロノーム停止時の視覚リセット処理
   */
  function handleMetroStop() {
    state.metro.isPlaying = false;
    clearBeatFlash();
    syncMetronomePanel();
  }

  /**
   * 液晶ディスプレイ部のテキスト・バッジを更新する
   */
  function updateDisplayPanel() {
    const isPure = state.temperament === 'pure';
    const rootNames = HD.Temperament ? HD.Temperament.NOTE_NAMES_FLAT : ['C'];
    const fixedKeyName = `${rootNames[state.pureRootPc] || 'C'}${state.pureKeyScale === 'minor' ? 'm' : ''}`;

    if (isPure) {
      dom.statusTemperament.textContent =
        state.pureRootMode === 'key' ? `純正律 KEY:${fixedKeyName}` : '純正律 AUTO';
    } else {
      dom.statusTemperament.textContent = '平均律 EQUAL';
    }
    dom.statusTemperament.classList.toggle('is-pure', isPure);
    dom.statusTemperament.classList.toggle('is-equal', !isPure);

    dom.statusTranspose.textContent = TRANSPOSE_LABELS[String(state.transpose)];
    dom.statusTranspose.classList.toggle('is-transposed', state.transpose !== 0);

    dom.statusPitch.textContent = `${state.pitch} Hz`;
    dom.statusRange.textContent = `C${state.baseOctave}–C${state.baseOctave + state.octavesVisible}`;

    const activeNotes = getActiveNotesSorted();
    dom.noteChordDisplay.classList.toggle('is-equal-mode', !isPure);

    if (activeNotes.length === 0) {
      dom.noteChordDisplay.textContent = '—';
      dom.noteChordDisplay.classList.add('is-empty');
      dom.concertPitchDisplay.hidden = true;
      dom.concertPitchDisplay.textContent = '';

      if (transientStatusText) {
        dom.centDisplay.textContent = transientStatusText;
      } else if (state.isMemorySaveMode) {
        dom.centDisplay.textContent = '【記憶待機】保存する和音を鳴らして M1〜M4 を押してください';
      } else if (state.hold) {
        dom.centDisplay.textContent = 'HOLD 待機中';
      } else if (isPure) {
        dom.centDisplay.textContent =
          state.pureRootMode === 'key'
            ? `純正律 実音KEY:${fixedKeyName}  ·  A4 = ${state.pitch} Hz`
            : `純正律 AUTO  ·  A4 = ${state.pitch} Hz`;
      } else {
        dom.centDisplay.textContent = `12平均律  ·  A4 = ${state.pitch} Hz`;
      }
      return;
    }

    const writtenNames = activeNotes.map((midi) => HD.NoteUtil.midiToNoteName(midi));
    dom.noteChordDisplay.classList.remove('is-empty');

    if (lastAnalysis && lastAnalysis.writtenChord) {
      const chordSpan = document.createElement('span');
      chordSpan.className = 'chord-tag';
      chordSpan.textContent = lastAnalysis.writtenChord;

      const notesSpan = document.createElement('span');
      notesSpan.textContent = writtenNames.join('  ');

      dom.noteChordDisplay.replaceChildren(chordSpan, notesSpan);
    } else {
      dom.noteChordDisplay.textContent = writtenNames.join('  ');
    }

    if (state.transpose !== 0) {
      const concertNames = activeNotes.map((midi) =>
        HD.NoteUtil.midiToNoteName(midi + state.transpose)
      );
      if (lastAnalysis && lastAnalysis.concertChord) {
        dom.concertPitchDisplay.textContent = `実音  ${lastAnalysis.concertChord}  —  ${concertNames.join('  ')}`;
      } else {
        dom.concertPitchDisplay.textContent = `実音  ${concertNames.join('  ')}`;
      }
      dom.concertPitchDisplay.hidden = false;
    } else {
      dom.concertPitchDisplay.hidden = true;
      dom.concertPitchDisplay.textContent = '';
    }

    if (transientStatusText) {
      dom.centDisplay.textContent = transientStatusText;
      return;
    }

    // 保存モード中は発音中であっても上書き先選択のガイドを明示する
    const savePrefix = state.isMemorySaveMode ? '【記憶待機:M1〜M4選択】 ' : '';

    if (isPure) {
      const canShowPureCents =
        lastAnalysis &&
        lastAnalysis.centEntries.length > 0 &&
        (state.pureRootMode === 'key' || lastAnalysis.centEntries.length >= 2);

      if (canShowPureCents) {
        const items = lastAnalysis.centEntries.map(
          (entry) => `${entry.writtenNote} ${HD.Temperament.formatCentsWithArrow(entry.cents)}`
        );
        const prefix = state.pureRootMode === 'key' ? `KEY ${fixedKeyName}:` : 'CENT:';
        dom.centDisplay.textContent = `${savePrefix}${prefix}  ${items.join('   ')}`;
      } else {
        dom.centDisplay.textContent = `${savePrefix}CENT:  ±0.0 （単音 / オクターブ）`;
      }
    } else {
      dom.centDisplay.textContent = `${savePrefix}CENT:  すべて ±0.0 （12平均律  ·  A4 = ${state.pitch} Hz）`;
    }
  }

  /**
   * 詳細設定モーダルの各UI値を最新状態へ同期する
   */
  function syncSettingsModal() {
    if (!dom.settingsModal) return;

    const s = state.settings;
    if (dom.setStabilizeAttack) {
      const on = Boolean(s.stabilizeChordAttack);
      dom.setStabilizeAttack.classList.toggle('is-selected', on);
      dom.setStabilizeAttack.setAttribute('aria-pressed', String(on));
      if (dom.setStabilizeAttackText) dom.setStabilizeAttackText.textContent = on ? 'ON' : 'OFF';
    }
    if (dom.setAttackWindow) {
      dom.setAttackWindow.value = String(s.chordAttackWindowMs);
      if (dom.setAttackWindowVal) dom.setAttackWindowVal.textContent = `${s.chordAttackWindowMs} ms`;
    }
    if (dom.setFastSnap) {
      dom.setFastSnap.value = String(s.fastSnapMs);
      if (dom.setFastSnapVal) dom.setFastSnapVal.textContent = `${s.fastSnapMs} ms`;
    }
    if (dom.setPitchGlide) {
      dom.setPitchGlide.value = String(s.pitchGlideMs);
      if (dom.setPitchGlideVal) dom.setPitchGlideVal.textContent = `${s.pitchGlideMs} ms`;
    }
    if (dom.setPhaseDispersion) {
      const on = Boolean(s.phaseDispersion);
      dom.setPhaseDispersion.classList.toggle('is-selected', on);
      dom.setPhaseDispersion.setAttribute('aria-pressed', String(on));
      if (dom.setPhaseDispersionText) dom.setPhaseDispersionText.textContent = on ? 'ON' : 'OFF';
    }
    if (dom.dom7ModeBtns) {
      dom.dom7ModeBtns.forEach((btn) => {
        const selected = btn.dataset.dom7Mode === state.dom7Mode;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-pressed', String(selected));
      });
    }
    if (dom.labelModeBtns) {
      dom.labelModeBtns.forEach((btn) => {
        const selected = btn.dataset.labelMode === state.keyLabelMode;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-pressed', String(selected));
      });
    }
    if (dom.setKeyWidth) {
      dom.setKeyWidth.value = String(state.keyWidthScale);
      if (dom.setKeyWidthVal) dom.setKeyWidthVal.textContent = `${state.keyWidthScale}%`;
    }
    if (dom.setGlissando) {
      const on = Boolean(state.glissandoEnabled);
      dom.setGlissando.classList.toggle('is-selected', on);
      dom.setGlissando.setAttribute('aria-pressed', String(on));
      if (dom.setGlissandoText) dom.setGlissandoText.textContent = on ? 'ON' : 'OFF';
    }
    if (dom.setMicGain) {
      dom.setMicGain.value = String(state.analyzer.micGainDb);
      if (dom.setMicGainVal) {
        const sign = state.analyzer.micGainDb > 0 ? '+' : '';
        dom.setMicGainVal.textContent = `${sign}${state.analyzer.micGainDb} dB`;
      }
    }
    if (dom.quickMicGain) {
      dom.quickMicGain.value = String(state.analyzer.micGainDb);
      if (dom.quickMicGainVal) {
        const sign = state.analyzer.micGainDb > 0 ? '+' : '';
        dom.quickMicGainVal.textContent = `${sign}${state.analyzer.micGainDb} dB`;
      }
    }
    if (dom.setNoiseGate) {
      dom.setNoiseGate.value = String(state.analyzer.noiseGateDb);
      if (dom.setNoiseGateVal) dom.setNoiseGateVal.textContent = `${state.analyzer.noiseGateDb} dB`;
    }
    if (dom.quickNoiseGate) {
      dom.quickNoiseGate.value = String(state.analyzer.noiseGateDb);
      if (dom.quickNoiseGateVal) dom.quickNoiseGateVal.textContent = `${state.analyzer.noiseGateDb} dB`;
    }
    if (dom.setAnalyzerSmooth) {
      dom.setAnalyzerSmooth.value = String(state.analyzer.smoothing);
      if (dom.setAnalyzerSmoothVal) dom.setAnalyzerSmoothVal.textContent = `${state.analyzer.smoothing}%`;
    }
  }

  /**
   * すべてのクイックポップオーバー（楽器選択・マイク感度・基準ピッチ・テンポ）を閉じる
   */
  function closeAllPopovers() {
    const pairs = [
      [dom.instrumentPopover, dom.btnAnalyzerInstrument],
      [dom.micTunePopover, dom.btnAnalyzerMicTune],
      [dom.pitchPopover, dom.pitchValue],
      [dom.tempoPopover, dom.tempoValue]
    ];
    pairs.forEach(([pop, btn]) => {
      if (pop) pop.hidden = true;
      if (btn) {
        btn.setAttribute('aria-expanded', 'false');
        btn.classList.remove('is-open');
      }
    });
  }

  /**
   * いずれかのポップオーバーが開いているかを返す
   * @returns {boolean}
   */
  function hasOpenPopover() {
    return [dom.instrumentPopover, dom.micTunePopover, dom.pitchPopover, dom.tempoPopover].some(
      (pop) => Boolean(pop && !pop.hidden)
    );
  }

  /**
   * 指定ポップオーバーの表示を切り替える（他は自動で閉じる）
   * @param {HTMLElement|null} popoverEl
   * @param {HTMLElement|null} triggerEl
   */
  function togglePopover(popoverEl, triggerEl) {
    if (!popoverEl) return;
    const willOpen = popoverEl.hidden;
    closeAllPopovers();
    if (willOpen) {
      popoverEl.hidden = false;
      if (triggerEl) {
        triggerEl.setAttribute('aria-expanded', 'true');
        triggerEl.classList.add('is-open');
      }
    }
  }

  /**
   * 詳細設定モーダル内の表示タブを切り替える
   * @param {'audio'|'keyboard'|'analyzer'} tabKey
   */
  function setSettingsTab(tabKey) {
    const nextKey = tabKey === 'keyboard' || tabKey === 'analyzer' ? tabKey : 'audio';
    if (dom.settingsTabs) {
      dom.settingsTabs.forEach((tab) => {
        const active = tab.dataset.settingsTab === nextKey;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', String(active));
      });
    }
    if (dom.settingsPanes) {
      dom.settingsPanes.forEach((pane) => {
        pane.hidden = pane.dataset.settingsPane !== nextKey;
      });
    }
  }

  /**
   * 詳細設定モーダルを開く／閉じる（物理キー貫通防止＆フォーカス管理付き）
   * @param {boolean} open
   */
  function toggleSettingsModal(open) {
    if (!dom.settingsModal) return;
    if (open) closeAllPopovers();
    dom.settingsModal.hidden = !open;

    if (keyboardUI && typeof keyboardUI.setInputEnabled === 'function') {
      keyboardUI.setInputEnabled(!open);
    }

    if (open) {
      // 分析タブ表示中は直接マイク設定タブを開く
      setSettingsTab(state.deckMode === 'analyzer' ? 'analyzer' : 'audio');
      syncSettingsModal();
      if (dom.btnSettingsClose) {
        dom.btnSettingsClose.focus();
      }
    } else if (dom.btnSettings) {
      dom.btnSettings.focus();
    }
  }

  /**
   * 画面サイズ・向き変化・横幅設定に合わせて鍵盤オクターブ数と横幅を同期する
   */
  function handleViewportChange() {
    applyKeyWidthScale(true);
  }

  /**
   * IMEオン検知に応じてヒント表示を更新する
   * @param {boolean} isWarning
   */
  function handleImeWarning(isWarning) {
    if (!dom.keyboardHint) return;
    dom.keyboardHint.textContent = isWarning ? IME_WARNING_HINT : DEFAULT_KEYBOARD_HINT;
    dom.keyboardHint.classList.toggle('is-warning', isWarning);
  }

  /**
   * 呼び出した和音の構成音がすべて現在の鍵盤表示範囲に収まるよう、必要に応じてオクターブと開始位置を自動調整する
   * @param {number[]} notes
   */
  function ensureNotesInKeyboardView(notes) {
    if (!Array.isArray(notes) || notes.length === 0) return;

    const minMidi = Math.min(...notes);
    const maxMidi = Math.max(...notes);
    const startMidi = getStartMidi();
    const endMidi = startMidi + state.octavesVisible * 12;

    if (minMidi >= startMidi && maxMidi <= endMidi) {
      return;
    }

    const minOct = Math.max(MIN_OCTAVE, Math.floor(minMidi / 12) - 1);
    const maxOct = Math.min(MAX_TOP_OCTAVE, Math.ceil(maxMidi / 12) - 1);
    const neededOctaves = Math.max(1, Math.min(MAX_VISIBLE_OCTAVES, maxOct - minOct));

    if (state.octavesVisible < neededOctaves) {
      state.octavesVisible = neededOctaves;
      const baseWhites = getBaseOctaves() * 7 + 1;
      const actualWhites = state.octavesVisible * 7 + 1;
      const stagePct = Math.max(100, (actualWhites / baseWhites) * state.keyWidthScale);
      document.documentElement.style.setProperty('--key-width-scale', `${stagePct.toFixed(2)}%`);
    }

    const maxBase = getMaxBaseOctave(state.octavesVisible);
    state.baseOctave = Math.max(MIN_OCTAVE, Math.min(maxBase, minOct));
    while (maxMidi > getStartMidi() + state.octavesVisible * 12 && state.baseOctave < maxBase) {
      state.baseOctave += 1;
    }

    if (keyboardUI) {
      keyboardUI.render(getStartMidi(), state.octavesVisible);
    }
  }

  /**
   * スロット番号（0〜3）の記憶または呼び出しを実行する
   * @param {number} idx
   */
  function handleMemorySlotClick(idx) {
    const slot = state.chordMemories[idx];
    if (!slot) return;

    if (state.isMemorySaveMode) {
      const currentNotes = getActiveNotesSorted();
      if (currentNotes.length === 0) {
        showTransientStatus('先に鍵盤で和音を鳴らしてから保存してください');
        return;
      }

      const analysis = HD.Temperament.analyze(currentNotes, {
        temperament: 'pure',
        transpose: 0,
        a4Pitch: state.pitch
      });
      const fallbackLabel = currentNotes.map((m) => HD.NoteUtil.midiToNoteName(m)).join(' ');
      const savedLabel = analysis.writtenChord || fallbackLabel;
      state.chordMemories[idx] = {
        label: savedLabel,
        notes: [...currentNotes]
      };
      state.isMemorySaveMode = false;
      state.activeMemorySlot = idx;
      saveStateToStorage();
      syncMemoryPanel();
      showTransientStatus(`M${idx + 1} に "${savedLabel}" を保存しました`);
      return;
    }

    // 同じスロットを再タップした場合は停止（トグル）
    if (state.activeMemorySlot === idx && state.heldNotes.size > 0) {
      clearAllNotes();
      return;
    }

    if (slot.notes.length === 0) return;

    // 物理キーの押しっぱなし残留を防ぐためKeyboardUI側も解放する
    isClearingAll = true;
    state.pressedNotes.clear();
    if (keyboardUI) {
      keyboardUI.releaseAllInputs();
    }
    isClearingAll = false;

    state.hold = true;
    state.heldNotes.clear();
    slot.notes.forEach((m) => state.heldNotes.add(m));
    state.activeMemorySlot = idx;
    ensureNotesInKeyboardView(slot.notes);

    syncControlPanel();
    syncMemoryPanel();
    syncVisualAndDisplay();
  }

  /**
   * DOM参照をキャッシュし、各種イベントリスナーを初期化する
   */
  function init() {
    loadStateFromStorage();
    // 復元済みの keyWidthScale と画面幅から初期オクターブ数・開始オクターブ・CSS変数を確定
    applyKeyWidthScale(false);

    dom.statusTemperament = document.getElementById('status-temperament');
    dom.statusTranspose = document.getElementById('status-transpose');
    dom.statusPitch = document.getElementById('status-pitch');
    dom.statusRange = document.getElementById('status-range');
    dom.noteChordDisplay = document.getElementById('note-chord-display');
    dom.concertPitchDisplay = document.getElementById('concert-pitch-display');
    dom.centDisplay = document.getElementById('cent-display');
    dom.keyboardHint = document.getElementById('keyboard-hint');

    dom.temperamentBtns = document.querySelectorAll('[data-temperament]');
    dom.pureKeyBar = document.getElementById('pure-key-bar');
    dom.btnPureAuto = document.getElementById('btn-pure-auto');
    dom.btnPureKeyPrev = document.getElementById('btn-pure-key-prev');
    dom.pureKeyValue = document.getElementById('pure-key-value');
    dom.btnPureKeyNext = document.getElementById('btn-pure-key-next');

    dom.transposeBtns = document.querySelectorAll('[data-transpose]');
    dom.btnHold = document.getElementById('btn-hold');
    dom.holdIndicator = document.getElementById('hold-indicator');
    dom.btnClear = document.getElementById('btn-clear');

    dom.btnPitchDown = document.getElementById('btn-pitch-down');
    dom.btnPitchUp = document.getElementById('btn-pitch-up');
    dom.pitchValue = document.getElementById('pitch-value');

    dom.btnOctDown = document.getElementById('btn-oct-down');
    dom.btnOctUp = document.getElementById('btn-oct-up');
    dom.octaveValue = document.getElementById('octave-value');

    dom.voiceBtns = document.querySelectorAll('[data-voice]');
    dom.volumeSlider = document.getElementById('volume-slider');
    dom.volumeValue = document.getElementById('volume-value');
    dom.btnFullscreen = document.getElementById('btn-fullscreen');

    dom.deckModeTabs = document.querySelectorAll('[data-deck-mode]');
    dom.instrumentUnit = document.querySelector('.instrument-unit');
    dom.deckHarmony = document.getElementById('deck-harmony');
    dom.deckMemory = document.getElementById('deck-memory');
    dom.deckMetronome = document.getElementById('deck-metronome');
    dom.deckAnalyzer = document.getElementById('deck-analyzer');
    dom.analyzerStage = document.getElementById('analyzer-stage');

    dom.analyzerMiniDot = document.getElementById('analyzer-mini-dot');
    dom.btnAnalyzerMic = document.getElementById('btn-analyzer-mic');
    dom.analyzerMicText = document.getElementById('analyzer-mic-text');
    dom.btnAnalyzerSynth = document.getElementById('btn-analyzer-synth');
    dom.analyzerViewBtns = document.querySelectorAll('[data-analyzer-view]');
    dom.btnAnalyzerFreeze = document.getElementById('btn-analyzer-freeze');
    dom.analyzerFreezeText = document.getElementById('analyzer-freeze-text');
    dom.toleranceBtns = document.querySelectorAll('[data-tolerance]');
    dom.analyzerLayoutBtns = document.querySelectorAll('[data-analyzer-layout]');
    dom.analyzerNotice = document.getElementById('analyzer-notice');
    dom.analyzerNoticeText = document.getElementById('analyzer-notice-text');
    dom.btnAnalyzerNoticeSynth = document.getElementById('btn-analyzer-notice-synth');
    dom.btnAnalyzerNoticeClose = document.getElementById('btn-analyzer-notice-close');
    dom.analyzerToast = document.getElementById('analyzer-toast');
    dom.analyzerRightPane = document.getElementById('analyzer-right-pane');

    dom.btnAnalyzerRec = document.getElementById('btn-analyzer-rec');
    dom.analyzerRecText = document.getElementById('analyzer-rec-text');
    dom.btnAnalyzerInstrument = document.getElementById('btn-analyzer-instrument');
    dom.analyzerInstrumentLabel = document.getElementById('analyzer-instrument-label');
    dom.instrumentPopover = document.getElementById('instrument-popover');
    dom.instrumentOptionBtns = document.querySelectorAll('[data-instrument-option]');
    dom.btnAnalyzerMicTune = document.getElementById('btn-analyzer-mic-tune');
    dom.micTunePopover = document.getElementById('mic-tune-popover');
    dom.btnMicTuneClose = document.getElementById('btn-mic-tune-close');
    dom.quickMicGain = document.getElementById('quick-mic-gain');
    dom.quickMicGainVal = document.getElementById('quick-mic-gain-val');
    dom.quickNoiseGate = document.getElementById('quick-noise-gate');
    dom.quickNoiseGateVal = document.getElementById('quick-noise-gate-val');
    dom.pitchPopover = document.getElementById('pitch-popover');
    dom.btnPitchPopoverClose = document.getElementById('btn-pitch-popover-close');
    dom.pitchPresetBtns = document.querySelectorAll('[data-pitch-preset]');
    dom.quickPitchSlider = document.getElementById('quick-pitch-slider');
    dom.quickPitchVal = document.getElementById('quick-pitch-val');
    dom.tempoPopover = document.getElementById('tempo-popover');
    dom.btnTempoPopoverClose = document.getElementById('btn-tempo-popover-close');
    dom.tempoPresetBtns = document.querySelectorAll('[data-tempo-preset]');
    dom.quickTempoSlider = document.getElementById('quick-tempo-slider');
    dom.quickTempoInput = document.getElementById('quick-tempo-input');
    dom.bestSlotBtns = document.querySelectorAll('[data-best-slot]');
    dom.btnBestSave = document.getElementById('btn-best-save');
    dom.analyzerSplitKeys = document.getElementById('analyzer-split-keys');
    dom.btnAnalyzerHold = document.getElementById('btn-analyzer-hold');
    dom.btnAnalyzerClear = document.getElementById('btn-analyzer-clear');
    dom.btnRecPlay = document.getElementById('btn-rec-play');
    dom.recPlayText = document.getElementById('rec-play-text');
    dom.btnRecSlow = document.getElementById('btn-rec-slow');
    dom.btnRecClear = document.getElementById('btn-rec-clear');
    dom.recTimeReadout = document.getElementById('rec-time-readout');

    dom.memorySlotBtns = document.querySelectorAll('[data-memory-slot]');
    dom.memoryPresetBtns = document.querySelectorAll('[data-memory-preset]');
    dom.btnMemorySave = document.getElementById('btn-memory-save');
    dom.btnMemoryReset = document.getElementById('btn-memory-reset');
    dom.memoryResetText = document.getElementById('memory-reset-text');

    dom.statusMetro = document.getElementById('status-metro');
    dom.metroMiniDot = document.getElementById('metro-mini-dot');
    dom.metroBeatLamp = document.getElementById('metro-beat-lamp');
    dom.btnMetroToggle = document.getElementById('btn-metro-toggle');
    dom.metroToggleText = document.getElementById('metro-toggle-text');
    dom.btnMetroTap = document.getElementById('btn-metro-tap');
    dom.btnTempoDown = document.getElementById('btn-tempo-down');
    dom.btnTempoUp = document.getElementById('btn-tempo-up');
    dom.tempoValue = document.getElementById('tempo-value');
    dom.btnBeatDown = document.getElementById('btn-beat-down');
    dom.btnBeatUp = document.getElementById('btn-beat-up');
    dom.beatValue = document.getElementById('beat-value');
    dom.subdivBtns = document.querySelectorAll('[data-subdiv]');
    dom.metroVolumeSlider = document.getElementById('metro-volume-slider');
    dom.metroVolumeValue = document.getElementById('metro-volume-value');

    dom.btnSettings = document.getElementById('btn-settings');
    dom.settingsModal = document.getElementById('settings-modal');
    dom.btnSettingsClose = document.getElementById('btn-settings-close');
    dom.btnSettingsDone = document.getElementById('btn-settings-done');
    dom.btnSettingsReset = document.getElementById('btn-settings-reset');
    dom.settingsTabs = document.querySelectorAll('[data-settings-tab]');
    dom.settingsPanes = document.querySelectorAll('[data-settings-pane]');
    dom.setGlissando = document.getElementById('set-glissando');
    dom.setGlissandoText = document.getElementById('set-glissando-text');
    dom.setStabilizeAttack = document.getElementById('set-stabilize-attack');
    dom.setStabilizeAttackText = document.getElementById('set-stabilize-attack-text');
    dom.setAttackWindow = document.getElementById('set-attack-window');
    dom.setAttackWindowVal = document.getElementById('set-attack-window-val');
    dom.setFastSnap = document.getElementById('set-fast-snap');
    dom.setFastSnapVal = document.getElementById('set-fast-snap-val');
    dom.setPitchGlide = document.getElementById('set-pitch-glide');
    dom.setPitchGlideVal = document.getElementById('set-pitch-glide-val');
    dom.setPhaseDispersion = document.getElementById('set-phase-dispersion');
    dom.setPhaseDispersionText = document.getElementById('set-phase-dispersion-text');
    dom.dom7ModeBtns = document.querySelectorAll('[data-dom7-mode]');
    dom.labelModeBtns = document.querySelectorAll('[data-label-mode]');
    dom.setKeyWidth = document.getElementById('set-key-width');
    dom.setKeyWidthVal = document.getElementById('set-key-width-val');
    dom.setMicGain = document.getElementById('set-mic-gain');
    dom.setMicGainVal = document.getElementById('set-mic-gain-val');
    dom.setNoiseGate = document.getElementById('set-noise-gate');
    dom.setNoiseGateVal = document.getElementById('set-noise-gate-val');
    dom.setAnalyzerSmooth = document.getElementById('set-analyzer-smooth');
    dom.setAnalyzerSmoothVal = document.getElementById('set-analyzer-smooth-val');

    // 音声エンジンの初期化（running復帰時に待機和音とメトロノームを自動再同期）
    audioEngine = new HD.AudioEngine({
      voice: state.voice,
      volume: state.volume,
      settings: state.settings,
      onContextRunning: () => {
        if (getActiveNotesSorted().length > 0) {
          recalculateAndSync();
        }
        if (metronomeEngine) {
          metronomeEngine.resyncOnContextRunning();
        }
      }
    });

    metronomeEngine = new HD.MetronomeEngine(audioEngine, {
      bpm: state.metro.bpm,
      beats: state.metro.beats,
      subdivision: state.metro.subdivision,
      volume: state.metro.volume,
      onBeat: handleMetroBeat,
      onStop: handleMetroStop
    });

    if (HD.AnalyzerEngine) {
      analyzerEngine = new HD.AnalyzerEngine(audioEngine, {
        micGainDb: state.analyzer.micGainDb,
        noiseGateDb: state.analyzer.noiseGateDb,
        smoothing: state.analyzer.smoothing,
        instrument: state.analyzer.instrument,
        onStateChange: () => syncAnalyzerPanel()
      });
    }

    if (HD.AnalyzerUI && analyzerEngine) {
      analyzerUI = new HD.AnalyzerUI(
        analyzerEngine,
        {
          tunerNote: document.getElementById('tuner-note'),
          tunerConcert: document.getElementById('tuner-concert'),
          tunerCents: document.getElementById('tuner-cents'),
          tunerFreq: document.getElementById('tuner-freq'),
          tunerModeBadge: document.getElementById('tuner-mode-badge'),
          tunerLockLed: document.getElementById('tuner-lock-led'),
          freezeBadge: document.getElementById('analyzer-freeze-badge'),
          diagSummary: document.getElementById('diag-summary'),
          diagPitchBadge: document.getElementById('diag-pitch-badge'),
          diagPitchText: document.getElementById('diag-pitch-text'),
          diagStabilityBadge: document.getElementById('diag-stability-badge'),
          diagStabilityText: document.getElementById('diag-stability-text'),
          diagToneBadge: document.getElementById('diag-tone-badge'),
          diagToneText: document.getElementById('diag-tone-text'),
          diagVibBadge: document.getElementById('diag-vib-badge'),
          diagVibText: document.getElementById('diag-vib-text'),
          recTimeReadout: dom.recTimeReadout,
          canvasMeter: document.getElementById('canvas-tuner-meter'),
          canvasHarmonics: document.getElementById('canvas-harmonics'),
          canvasSpectrum: document.getElementById('canvas-spectrum'),
          canvasWaveform: document.getElementById('canvas-waveform'),
          canvasHistory: document.getElementById('canvas-history')
        },
        () => ({
          viewMode: state.analyzer.viewMode,
          toleranceCents: state.analyzer.toleranceCents,
          instrument: state.analyzer.instrument,
          a4Pitch: state.pitch,
          transpose: state.transpose,
          temperament: state.temperament,
          pureRootMode: state.pureRootMode,
          pureRootPc: state.pureRootPc,
          pureKeyScale: state.pureKeyScale
        })
      );
    }

    const unlockAudio = () => {
      if (audioEngine) {
        audioEngine.unlock();
      }
    };
    window.addEventListener('pointerdown', unlockAudio, { passive: true });
    window.addEventListener('touchstart', unlockAudio, { passive: true });
    window.addEventListener('touchend', unlockAudio, { passive: true });
    window.addEventListener('keydown', unlockAudio, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        // タブ復帰時は自動解放されたスリープ防止を必要に応じて再取得する
        syncWakeLock();
      }
      if (document.visibilityState === 'visible' && audioEngine) {
        if (getActiveNotesSorted().length > 0 || state.metro.isPlaying) {
          audioEngine.unlock();
        }
      }
    });

    const keyboardEl = document.getElementById('keyboard');
    keyboardUI = new HD.KeyboardUI(keyboardEl, {
      startMidi: getStartMidi(),
      octaves: state.octavesVisible,
      labelMode: state.keyLabelMode,
      glissandoEnabled: state.glissandoEnabled,
      onKeyDown: handleKeyDown,
      onKeyUp: handleKeyUp,
      onImeWarning: handleImeWarning
    });

    // ポインター経由のクリックのみblur()し、キーボードTab操作者の連続操作性を維持する
    document.querySelectorAll('.upper-deck button, .chassis-topbar button').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        if (e.detail > 0) {
          btn.blur();
        }
      });
    });

    // スマホ・タブレットでの長押しテキスト選択・ドラッグ・コンテキストメニューを抑止する
    document.addEventListener('selectstart', (e) => e.preventDefault());
    document.addEventListener('dragstart', (e) => e.preventDefault());
    const unitEl = document.querySelector('.instrument-unit');
    if (unitEl) {
      unitEl.addEventListener('contextmenu', (e) => e.preventDefault());
    }

    setupFullscreenButton();

    dom.temperamentBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.temperament = btn.dataset.temperament;
        saveStateToStorage();
        syncControlPanel();
        recalculateAndSync();
      });
    });

    dom.btnPureAuto.addEventListener('click', () => {
      state.pureRootMode = 'auto';
      saveStateToStorage();
      syncControlPanel();
      recalculateAndSync();
    });

    const shiftPureKey = (delta) => {
      state.pureRootMode = 'key';
      state.pureRootPc = (state.pureRootPc + delta + 12) % 12;
      saveStateToStorage();
      syncControlPanel();
      recalculateAndSync();
    };
    dom.btnPureKeyPrev.addEventListener('click', () => shiftPureKey(-1));
    dom.btnPureKeyNext.addEventListener('click', () => shiftPureKey(1));

    // 中央の調表示ボタン：AUTO時は調固定(KEY)へ切替、調固定時は長調(Major)／短調(minor)を切替
    if (dom.pureKeyValue) {
      dom.pureKeyValue.addEventListener('click', () => {
        if (state.pureRootMode !== 'key') {
          state.pureRootMode = 'key';
        } else {
          state.pureKeyScale = state.pureKeyScale === 'major' ? 'minor' : 'major';
        }
        saveStateToStorage();
        syncControlPanel();
        recalculateAndSync();
      });
    }

    dom.transposeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.transpose = Number(btn.dataset.transpose);
        saveStateToStorage();
        syncControlPanel();
        recalculateAndSync();
      });
    });

    dom.btnHold.addEventListener('click', toggleHold);
    dom.btnClear.addEventListener('click', clearAllNotes);

    // 基準ピッチは長押しで連続増減（解放時に保存）
    const adjustPitch = (delta) => {
      const nextPitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, state.pitch + delta));
      if (nextPitch === state.pitch) return;
      state.pitch = nextPitch;
      syncControlPanel();
      recalculateAndSync();
    };
    bindHoldRepeat(dom.btnPitchDown, (step) => adjustPitch(-Math.min(step, 1)), saveStateToStorage);
    bindHoldRepeat(dom.btnPitchUp, (step) => adjustPitch(Math.min(step, 1)), saveStateToStorage);

    dom.btnOctDown.addEventListener('click', () => {
      if (state.baseOctave > MIN_OCTAVE) {
        state.baseOctave -= 1;
        keyboardUI.render(getStartMidi(), state.octavesVisible);
        saveStateToStorage();
        syncControlPanel();
        syncVisualAndDisplay();
      }
    });

    dom.btnOctUp.addEventListener('click', () => {
      if (state.baseOctave < getMaxBaseOctave(state.octavesVisible)) {
        state.baseOctave += 1;
        keyboardUI.render(getStartMidi(), state.octavesVisible);
        saveStateToStorage();
        syncControlPanel();
        syncVisualAndDisplay();
      }
    });

    dom.voiceBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.voice = btn.dataset.voice;
        audioEngine.setVoice(state.voice);
        saveStateToStorage();
        syncControlPanel();
      });
    });

    dom.volumeSlider.addEventListener('input', (e) => {
      state.volume = Number(e.target.value);
      audioEngine.setVolume(state.volume);
      dom.volumeValue.textContent = String(state.volume);
      saveStateToStorage();
    });

    bindRotatedFader(dom.volumeSlider, (nextVol) => {
      state.volume = nextVol;
      audioEngine.setVolume(nextVol);
      dom.volumeValue.textContent = String(nextVol);
      saveStateToStorage();
    });

    dom.deckModeTabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const mode = tab.dataset.deckMode;
        state.deckMode =
          mode === 'metronome' || mode === 'memory' || mode === 'analyzer' ? mode : 'harmony';
        syncDeckMode();
      });
    });

    // 音色アナライザー 操作イベント
    if (dom.btnAnalyzerMic) {
      dom.btnAnalyzerMic.addEventListener('click', () => {
        if (!analyzerEngine) return;
        if (analyzerEngine.micActive) {
          analyzerEngine.stopMic();
        } else {
          analyzerEngine.startMic();
        }
      });
    }

    if (dom.btnAnalyzerSynth) {
      dom.btnAnalyzerSynth.addEventListener('click', () => {
        if (!analyzerEngine) return;
        analyzerEngine.useSynthSource();
      });
    }

    if (dom.btnAnalyzerNoticeSynth) {
      dom.btnAnalyzerNoticeSynth.addEventListener('click', () => {
        if (!analyzerEngine) return;
        analyzerEngine.useSynthSource();
      });
    }

    if (dom.btnAnalyzerNoticeClose && dom.analyzerNotice) {
      dom.btnAnalyzerNoticeClose.addEventListener('click', () => {
        if (analyzerEngine) {
          analyzerEngine.micError = null;
          analyzerEngine.micErrorDetail = '';
        }
        dom.analyzerNotice.hidden = true;
      });
    }

    if (dom.analyzerViewBtns) {
      dom.analyzerViewBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          const nextView = btn.dataset.analyzerView;
          if (!['integrated', 'harmonics', 'spectrum', 'waveform'].includes(nextView)) return;
          state.analyzer.viewMode = nextView;
          saveStateToStorage();
          syncAnalyzerPanel();
          if (analyzerUI && state.deckMode === 'analyzer') {
            analyzerUI.renderFrame(performance.now());
          }
        });
      });
    }

    if (dom.btnAnalyzerFreeze) {
      dom.btnAnalyzerFreeze.addEventListener('click', () => {
        if (!analyzerEngine) return;
        state.analyzer.isBestSaveMode = false;
        if (analyzerEngine.frozenSnapshot) {
          state.analyzer.activeBestSlot = null;
          analyzerEngine.clearFreeze();
        } else {
          state.analyzer.activeBestSlot = null;
          const ok = analyzerEngine.freeze();
          if (!ok) {
            showTransientStatus('先に音を鳴らしてから「手本固定」を押してください');
          }
        }
      });
    }

    if (dom.btnAnalyzerRec) {
      dom.btnAnalyzerRec.addEventListener('click', () => {
        if (!analyzerEngine) return;
        const st = analyzerEngine.getRecordingStatus();
        if (st.isRecording) {
          analyzerEngine.stopRecording();
        } else {
          if (analyzerEngine.source === 'mic' && !analyzerEngine.micActive) {
            showTransientStatus('先に「MIC」または「SYNTH」で入力を準備してください');
            return;
          }
          analyzerEngine.startRecording();
        }
      });
    }

    if (dom.btnAnalyzerInstrument) {
      dom.btnAnalyzerInstrument.addEventListener('click', () => {
        togglePopover(dom.instrumentPopover, dom.btnAnalyzerInstrument);
      });
    }
    if (dom.instrumentOptionBtns) {
      dom.instrumentOptionBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          state.analyzer.instrument = btn.dataset.instrumentOption || 'standard';
          if (analyzerEngine) {
            analyzerEngine.setInstrument(state.analyzer.instrument);
          }
          saveStateToStorage();
          syncAnalyzerPanel();
          closeAllPopovers();
          if (analyzerUI && state.deckMode === 'analyzer') {
            analyzerUI.renderFrame(performance.now());
          }
        });
      });
    }

    if (dom.btnAnalyzerMicTune) {
      dom.btnAnalyzerMicTune.addEventListener('click', () => {
        syncSettingsModal();
        togglePopover(dom.micTunePopover, dom.btnAnalyzerMicTune);
      });
    }
    if (dom.btnMicTuneClose) {
      dom.btnMicTuneClose.addEventListener('click', closeAllPopovers);
    }

    // 基準ピッチ・テンポのクイック調整ポップオーバー
    if (dom.pitchValue) {
      dom.pitchValue.addEventListener('click', () => {
        togglePopover(dom.pitchPopover, dom.pitchValue);
      });
    }
    if (dom.btnPitchPopoverClose) {
      dom.btnPitchPopoverClose.addEventListener('click', closeAllPopovers);
    }
    const setPitchExact = (val) => {
      const nextPitch = Math.max(MIN_PITCH, Math.min(MAX_PITCH, Math.round(val)));
      state.pitch = nextPitch;
      syncControlPanel();
      recalculateAndSync();
      saveStateToStorage();
    };
    if (dom.pitchPresetBtns) {
      dom.pitchPresetBtns.forEach((btn) => {
        btn.addEventListener('click', () => setPitchExact(Number(btn.dataset.pitchPreset)));
      });
    }
    if (dom.quickPitchSlider) {
      dom.quickPitchSlider.addEventListener('input', (e) => setPitchExact(Number(e.target.value)));
      bindRotatedFader(dom.quickPitchSlider, setPitchExact);
    }

    if (dom.tempoValue) {
      dom.tempoValue.addEventListener('click', () => {
        togglePopover(dom.tempoPopover, dom.tempoValue);
      });
    }
    if (dom.btnTempoPopoverClose) {
      dom.btnTempoPopoverClose.addEventListener('click', closeAllPopovers);
    }
    const setTempoExact = (val) => {
      if (!Number.isFinite(val)) return;
      const clamped = Math.max(MIN_BPM, Math.min(MAX_BPM, Math.round(val)));
      state.metro.bpm = metronomeEngine ? metronomeEngine.setBpm(clamped) : clamped;
      syncMetronomePanel();
      saveStateToStorage();
    };
    if (dom.tempoPresetBtns) {
      dom.tempoPresetBtns.forEach((btn) => {
        btn.addEventListener('click', () => setTempoExact(Number(btn.dataset.tempoPreset)));
      });
    }
    if (dom.quickTempoSlider) {
      dom.quickTempoSlider.addEventListener('input', (e) => setTempoExact(Number(e.target.value)));
      bindRotatedFader(dom.quickTempoSlider, setTempoExact);
    }
    if (dom.quickTempoInput) {
      dom.quickTempoInput.addEventListener('change', (e) => setTempoExact(Number(e.target.value)));
    }

    // ポップオーバー外側タップで自動的に閉じる
    document.addEventListener('pointerdown', (e) => {
      if (!hasOpenPopover()) return;
      const target = e.target;
      if (!target || !target.closest) return;
      const inside =
        target.closest('.stage-popover') ||
        target.closest('.quick-popover') ||
        target.closest('#btn-analyzer-instrument') ||
        target.closest('#btn-analyzer-mic-tune') ||
        target.closest('#pitch-value') ||
        target.closest('#tempo-value');
      if (!inside) closeAllPopovers();
    });

    if (dom.btnAnalyzerHold) {
      dom.btnAnalyzerHold.addEventListener('click', toggleHold);
    }

    if (dom.btnAnalyzerClear) {
      dom.btnAnalyzerClear.addEventListener('click', clearAllNotes);
    }

    if (dom.btnBestSave) {
      dom.btnBestSave.addEventListener('click', () => {
        state.analyzer.isBestSaveMode = !state.analyzer.isBestSaveMode;
        if (state.analyzer.isBestSaveMode) {
          showTransientStatus('保存先スロット（B1〜B3）を押してください', 2200);
        }
        syncAnalyzerPanel();
      });
    }

    if (dom.bestSlotBtns) {
      dom.bestSlotBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          if (!analyzerEngine) return;
          const idx = Number(btn.dataset.bestSlot);
          if (idx < 0 || idx > 2) return;

          if (state.analyzer.isBestSaveMode) {
            const exported = analyzerEngine.exportCurrentSnapshot();
            if (!exported) {
              showTransientStatus('先に音を鳴らしてから保存先 (B1〜B3) を押してください');
              return;
            }
            state.analyzer.bestTones[idx] = exported;
            state.analyzer.isBestSaveMode = false;
            state.analyzer.activeBestSlot = idx;
            saveStateToStorage();
            analyzerEngine.loadFrozenSnapshot(exported);
            showTransientStatus(`B${idx + 1} (${exported.noteLabel}) をマイ手本に保存しました`);
            return;
          }

          // 通常押下：同じスロット選択中なら解除、それ以外なら呼出
          if (analyzerEngine.frozenSnapshot && state.analyzer.activeBestSlot === idx) {
            state.analyzer.activeBestSlot = null;
            analyzerEngine.clearFreeze();
            return;
          }

          const saved = state.analyzer.bestTones[idx];
          if (!saved) {
            showTransientStatus(`B${idx + 1} は空です。「保存」を押して登録してください`);
            return;
          }
          state.analyzer.activeBestSlot = idx;
          analyzerEngine.loadFrozenSnapshot(saved);
        });
      });
    }

    if (dom.btnRecPlay) {
      dom.btnRecPlay.addEventListener('click', () => {
        if (!analyzerEngine) return;
        const st = analyzerEngine.getRecordingStatus();
        if (st.isPlaying) {
          analyzerEngine.stopPlayback();
        } else {
          analyzerEngine.startPlayback(state.analyzer.playbackRate);
        }
      });
    }

    if (dom.btnRecSlow) {
      dom.btnRecSlow.addEventListener('click', () => {
        state.analyzer.playbackRate = state.analyzer.playbackRate === 0.75 ? 1.0 : 0.75;
        if (analyzerEngine) {
          analyzerEngine.setPlaybackRate(state.analyzer.playbackRate);
        }
        syncAnalyzerPanel();
      });
    }

    if (dom.btnRecClear) {
      dom.btnRecClear.addEventListener('click', () => {
        if (!analyzerEngine) return;
        analyzerEngine.clearRecording();
      });
    }

    if (dom.toleranceBtns) {
      dom.toleranceBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          const val = Number(btn.dataset.tolerance);
          if (![10, 5, 2].includes(val)) return;
          state.analyzer.toleranceCents = val;
          saveStateToStorage();
          syncAnalyzerPanel();
        });
      });
    }

    if (dom.analyzerLayoutBtns) {
      dom.analyzerLayoutBtns.forEach((btn) => {
        btn.addEventListener('click', () => {
          const nextLayout = btn.dataset.analyzerLayout === 'split' ? 'split' : 'full';
          state.analyzer.layoutMode = nextLayout;
          saveStateToStorage();
          syncAnalyzerPanel();
          if (analyzerUI && state.deckMode === 'analyzer') {
            analyzerUI.renderFrame(performance.now());
          }
        });
      });
    }

    dom.memorySlotBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        handleMemorySlotClick(Number(btn.dataset.memorySlot));
      });
    });

    // 吹奏楽向けカデンツプリセット（C / B♭ / E♭ / F）のワンタップ読込
    dom.memoryPresetBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.memoryPreset;
        const preset = MEMORY_PRESETS[key];
        if (!preset) return;
        clearMemoryResetConfirm();
        state.chordMemories = preset.map((item) => ({
          label: item.label,
          notes: [...item.notes]
        }));
        state.isMemorySaveMode = false;
        state.activeMemorySlot = null;
        saveStateToStorage();
        syncMemoryPanel();
        const displayKey = key === 'Bb' ? 'B♭' : key === 'Eb' ? 'E♭' : key;
        showTransientStatus(`${displayKey} カデンツを読み込みました`);
      });
    });

    dom.btnMemorySave.addEventListener('click', () => {
      state.isMemorySaveMode = !state.isMemorySaveMode;
      clearMemoryResetConfirm();
      syncMemoryPanel();
      updateDisplayPanel();
    });

    // 誤タップによる全記憶消失を防ぐ2段階確認
    dom.btnMemoryReset.addEventListener('click', () => {
      if (!state.isResetConfirming) {
        state.isResetConfirming = true;
        if (dom.memoryResetText) dom.memoryResetText.textContent = '本当に初期化?';
        resetConfirmTimer = setTimeout(() => {
          clearMemoryResetConfirm();
        }, 3000);
        return;
      }

      clearMemoryResetConfirm();
      state.chordMemories = DEFAULT_CHORD_MEMORIES.map((item) => ({
        label: item.label,
        notes: [...item.notes]
      }));
      state.isMemorySaveMode = false;
      state.activeMemorySlot = null;
      saveStateToStorage();
      syncMemoryPanel();
      showTransientStatus('M1〜M4 を初期カデンツに戻しました');
    });

    dom.btnMetroToggle.addEventListener('click', () => {
      if (!metronomeEngine) return;
      state.metro.isPlaying = metronomeEngine.toggle();
      syncMetronomePanel();
    });

    // タップテンポ：遅延を防ぐためpointerdown即時計測＋1打目からランプ点滅フィードバック
    const handleTapTempo = () => {
      if (!metronomeEngine) return;
      triggerBeatLampFlash(false);
      const detectedBpm = metronomeEngine.tap();
      if (detectedBpm !== null) {
        state.metro.bpm = detectedBpm;
        saveStateToStorage();
        syncMetronomePanel();
      }
    };
    dom.btnMetroTap.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      handleTapTempo();
    });
    dom.btnMetroTap.addEventListener('click', (e) => {
      if (e.detail === 0) {
        handleTapTempo();
      }
    });

    const adjustTempo = (delta) => {
      if (!metronomeEngine) return;
      const nextBpm = metronomeEngine.setBpm(state.metro.bpm + delta);
      if (nextBpm !== state.metro.bpm) {
        state.metro.bpm = nextBpm;
        syncMetronomePanel();
      }
    };
    bindHoldRepeat(dom.btnTempoDown, (step) => adjustTempo(-step), saveStateToStorage);
    bindHoldRepeat(dom.btnTempoUp, (step) => adjustTempo(step), saveStateToStorage);

    dom.btnBeatDown.addEventListener('click', () => {
      if (!metronomeEngine) return;
      state.metro.beats = metronomeEngine.setBeats(state.metro.beats - 1);
      saveStateToStorage();
      syncMetronomePanel();
    });

    dom.btnBeatUp.addEventListener('click', () => {
      if (!metronomeEngine) return;
      state.metro.beats = metronomeEngine.setBeats(state.metro.beats + 1);
      saveStateToStorage();
      syncMetronomePanel();
    });

    dom.subdivBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (!metronomeEngine) return;
        const val = btn.dataset.subdiv === 'offbeat' ? 'offbeat' : Number(btn.dataset.subdiv);
        state.metro.subdivision = metronomeEngine.setSubdivision(val);
        saveStateToStorage();
        syncMetronomePanel();
      });
    });

    dom.metroVolumeSlider.addEventListener('input', (e) => {
      state.metro.volume = Number(e.target.value);
      if (metronomeEngine) {
        metronomeEngine.setVolume(state.metro.volume);
      }
      dom.metroVolumeValue.textContent = String(state.metro.volume);
      saveStateToStorage();
    });

    bindRotatedFader(dom.metroVolumeSlider, (nextVol) => {
      state.metro.volume = nextVol;
      if (metronomeEngine) {
        metronomeEngine.setVolume(nextVol);
      }
      dom.metroVolumeValue.textContent = String(nextVol);
      saveStateToStorage();
    });

    // 詳細設定モーダル操作とフォーカストラップ
    dom.btnSettings.addEventListener('click', () => toggleSettingsModal(true));
    dom.btnSettingsClose.addEventListener('click', () => toggleSettingsModal(false));
    dom.btnSettingsDone.addEventListener('click', () => toggleSettingsModal(false));
    dom.settingsModal.addEventListener('click', (e) => {
      if (e.target === dom.settingsModal) {
        toggleSettingsModal(false);
      }
    });

    dom.settingsModal.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab') return;
      const focusables = Array.from(
        dom.settingsModal.querySelectorAll(
          'button:not([disabled]), input:not([disabled])'
        )
      ).filter((el) => el.offsetParent !== null);
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    });

    dom.setStabilizeAttack.addEventListener('click', () => {
      updateSettings({ stabilizeChordAttack: !state.settings.stabilizeChordAttack });
      syncSettingsModal();
    });

    const handleAttackWindow = (val) => {
      updateSettings({ chordAttackWindowMs: val });
      if (dom.setAttackWindowVal) dom.setAttackWindowVal.textContent = `${state.settings.chordAttackWindowMs} ms`;
    };
    dom.setAttackWindow.addEventListener('input', (e) => handleAttackWindow(Number(e.target.value)));
    bindRotatedFader(dom.setAttackWindow, handleAttackWindow);

    const handleFastSnap = (val) => {
      updateSettings({ fastSnapMs: val });
      if (dom.setFastSnapVal) dom.setFastSnapVal.textContent = `${state.settings.fastSnapMs} ms`;
    };
    dom.setFastSnap.addEventListener('input', (e) => handleFastSnap(Number(e.target.value)));
    bindRotatedFader(dom.setFastSnap, handleFastSnap);

    const handlePitchGlide = (val) => {
      updateSettings({ pitchGlideMs: val });
      if (dom.setPitchGlideVal) dom.setPitchGlideVal.textContent = `${state.settings.pitchGlideMs} ms`;
    };
    dom.setPitchGlide.addEventListener('input', (e) => handlePitchGlide(Number(e.target.value)));
    bindRotatedFader(dom.setPitchGlide, handlePitchGlide);

    dom.setPhaseDispersion.addEventListener('click', () => {
      updateSettings({ phaseDispersion: !state.settings.phaseDispersion });
      syncSettingsModal();
    });

    dom.dom7ModeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextMode = btn.dataset.dom7Mode;
        if (!DOM7_MODES.includes(nextMode)) return;
        state.dom7Mode = nextMode;
        saveStateToStorage();
        syncSettingsModal();
        recalculateAndSync();
      });
    });

    dom.labelModeBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        state.keyLabelMode = btn.dataset.labelMode;
        if (keyboardUI) {
          keyboardUI.setLabelMode(state.keyLabelMode);
          keyboardUI.renderActiveState(state.pressedNotes, state.heldNotes);
        }
        saveStateToStorage();
        syncSettingsModal();
      });
    });

    const handleKeyWidth = (val) => {
      if (typeof val !== 'number' || !Number.isFinite(val)) return;
      const stepped = Math.round(val / 5) * 5;
      state.keyWidthScale = Math.max(MIN_KEY_WIDTH_SCALE, Math.min(MAX_KEY_WIDTH_SCALE, stepped));
      applyKeyWidthScale();
      if (dom.setKeyWidthVal) dom.setKeyWidthVal.textContent = `${state.keyWidthScale}%`;
      saveStateToStorage();
    };
    if (dom.setKeyWidth) {
      dom.setKeyWidth.addEventListener('input', (e) => handleKeyWidth(Number(e.target.value)));
      bindRotatedFader(dom.setKeyWidth, handleKeyWidth);
    }

    if (dom.settingsTabs) {
      dom.settingsTabs.forEach((tab) => {
        tab.addEventListener('click', () => setSettingsTab(tab.dataset.settingsTab));
      });
    }
    if (dom.setGlissando) {
      dom.setGlissando.addEventListener('click', () => {
        state.glissandoEnabled = !state.glissandoEnabled;
        if (keyboardUI && typeof keyboardUI.setGlissandoEnabled === 'function') {
          keyboardUI.setGlissandoEnabled(state.glissandoEnabled);
        }
        saveStateToStorage();
        syncSettingsModal();
      });
    }

    const handleMicGain = (val) => {
      if (typeof val !== 'number' || !Number.isFinite(val)) return;
      state.analyzer.micGainDb = Math.max(-30, Math.min(18, Math.round(val)));
      if (analyzerEngine) analyzerEngine.updateSettings({ micGainDb: state.analyzer.micGainDb });
      const sign = state.analyzer.micGainDb > 0 ? '+' : '';
      const label = `${sign}${state.analyzer.micGainDb} dB`;
      if (dom.setMicGain) dom.setMicGain.value = String(state.analyzer.micGainDb);
      if (dom.setMicGainVal) dom.setMicGainVal.textContent = label;
      if (dom.quickMicGain) dom.quickMicGain.value = String(state.analyzer.micGainDb);
      if (dom.quickMicGainVal) dom.quickMicGainVal.textContent = label;
      saveStateToStorage();
    };
    if (dom.setMicGain) {
      dom.setMicGain.addEventListener('input', (e) => handleMicGain(Number(e.target.value)));
      bindRotatedFader(dom.setMicGain, handleMicGain);
    }
    if (dom.quickMicGain) {
      dom.quickMicGain.addEventListener('input', (e) => handleMicGain(Number(e.target.value)));
      bindRotatedFader(dom.quickMicGain, handleMicGain);
    }

    const handleNoiseGate = (val) => {
      if (typeof val !== 'number' || !Number.isFinite(val)) return;
      state.analyzer.noiseGateDb = Math.max(-64, Math.min(-16, Math.round(val / 2) * 2));
      if (analyzerEngine) analyzerEngine.updateSettings({ noiseGateDb: state.analyzer.noiseGateDb });
      const label = `${state.analyzer.noiseGateDb} dB`;
      if (dom.setNoiseGate) dom.setNoiseGate.value = String(state.analyzer.noiseGateDb);
      if (dom.setNoiseGateVal) dom.setNoiseGateVal.textContent = label;
      if (dom.quickNoiseGate) dom.quickNoiseGate.value = String(state.analyzer.noiseGateDb);
      if (dom.quickNoiseGateVal) dom.quickNoiseGateVal.textContent = label;
      saveStateToStorage();
    };
    if (dom.setNoiseGate) {
      dom.setNoiseGate.addEventListener('input', (e) => handleNoiseGate(Number(e.target.value)));
      bindRotatedFader(dom.setNoiseGate, handleNoiseGate);
    }
    if (dom.quickNoiseGate) {
      dom.quickNoiseGate.addEventListener('input', (e) => handleNoiseGate(Number(e.target.value)));
      bindRotatedFader(dom.quickNoiseGate, handleNoiseGate);
    }

    const handleAnalyzerSmooth = (val) => {
      if (typeof val !== 'number' || !Number.isFinite(val)) return;
      state.analyzer.smoothing = Math.max(20, Math.min(90, Math.round(val / 5) * 5));
      if (analyzerEngine) analyzerEngine.updateSettings({ smoothing: state.analyzer.smoothing });
      if (dom.setAnalyzerSmoothVal) dom.setAnalyzerSmoothVal.textContent = `${state.analyzer.smoothing}%`;
      saveStateToStorage();
    };
    if (dom.setAnalyzerSmooth) {
      dom.setAnalyzerSmooth.addEventListener('input', (e) => handleAnalyzerSmooth(Number(e.target.value)));
      bindRotatedFader(dom.setAnalyzerSmooth, handleAnalyzerSmooth);
    }

    dom.btnSettingsReset.addEventListener('click', () => {
      state.dom7Mode = DEFAULT_DOM7_MODE;
      state.keyLabelMode = 'c_only';
      state.glissandoEnabled = true;
      if (keyboardUI && typeof keyboardUI.setGlissandoEnabled === 'function') {
        keyboardUI.setGlissandoEnabled(true);
      }
      state.keyWidthScale = DEFAULT_KEY_WIDTH_SCALE;
      state.analyzer.micGainDb = 0;
      state.analyzer.noiseGateDb = -36;
      state.analyzer.smoothing = 70;
      if (analyzerEngine) {
        analyzerEngine.updateSettings({
          micGainDb: state.analyzer.micGainDb,
          noiseGateDb: state.analyzer.noiseGateDb,
          smoothing: state.analyzer.smoothing
        });
      }
      applyKeyWidthScale();
      updateSettings({ ...HD.AudioEngine.DEFAULT_SETTINGS });
      if (keyboardUI) {
        keyboardUI.setLabelMode(state.keyLabelMode);
        keyboardUI.renderActiveState(state.pressedNotes, state.heldNotes);
      }
      syncSettingsModal();
      recalculateAndSync();
      saveStateToStorage();
    });

    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Escape') return;
      if (dom.settingsModal && !dom.settingsModal.hidden) {
        toggleSettingsModal(false);
        return;
      }
      if (hasOpenPopover()) {
        closeAllPopovers();
        return;
      }
      clearAllNotes();
    });

    // PCショートカット：1〜4 = コード記憶 M1〜M4、0 = 純正律／平均律の切替
    const MEMORY_SHORTCUTS = {
      Digit1: 0, Digit2: 1, Digit3: 2, Digit4: 3,
      Numpad1: 0, Numpad2: 1, Numpad3: 2, Numpad4: 3
    };
    window.addEventListener('keydown', (e) => {
      if (e.repeat || e.isComposing || e.keyCode === 229) return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (dom.settingsModal && !dom.settingsModal.hidden) return;
      const activeEl = document.activeElement;
      if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')) return;

      if (Object.prototype.hasOwnProperty.call(MEMORY_SHORTCUTS, e.code)) {
        e.preventDefault();
        handleMemorySlotClick(MEMORY_SHORTCUTS[e.code]);
        return;
      }
      if (e.code === 'Digit0' || e.code === 'Numpad0') {
        e.preventDefault();
        state.temperament = state.temperament === 'pure' ? 'equal' : 'pure';
        saveStateToStorage();
        syncControlPanel();
        recalculateAndSync();
      }
    });

    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('orientationchange', handleViewportChange);
    if (coarsePointerQuery.addEventListener) {
      coarsePointerQuery.addEventListener('change', handleViewportChange);
    }

    syncDeckMode();
    syncControlPanel();
    syncMemoryPanel();
    syncMetronomePanel();
    syncVisualAndDisplay();
  }

  /**
   * 90度回転レイアウト中のスライダーを縦方向ドラッグで操作できるよう補助する（min/max/step汎用対応）
   * @param {HTMLInputElement} sliderEl
   * @param {(nextVal: number) => void} onValueChange
   */
  function bindRotatedFader(sliderEl, onValueChange) {
    if (!sliderEl) return;
    let isDragging = false;

    const applyFromPointer = (e) => {
      const rect = sliderEl.getBoundingClientRect();
      if (rect.height <= rect.width || rect.height <= 0) return false;

      const min = sliderEl.min !== '' ? Number(sliderEl.min) : 0;
      const max = sliderEl.max !== '' ? Number(sliderEl.max) : 100;
      const step = sliderEl.step !== '' && Number(sliderEl.step) > 0 ? Number(sliderEl.step) : 1;

      const ratio = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      const raw = min + ratio * (max - min);
      const stepped = Math.round((raw - min) / step) * step + min;
      const clamped = Math.max(min, Math.min(max, Math.round(stepped)));

      sliderEl.value = String(clamped);
      onValueChange(clamped);
      return true;
    };

    sliderEl.addEventListener('pointerdown', (e) => {
      if (!applyFromPointer(e)) return;
      e.preventDefault();
      isDragging = true;
      try {
        sliderEl.setPointerCapture(e.pointerId);
      } catch (_) {
        // 無視
      }
    });

    sliderEl.addEventListener('pointermove', (e) => {
      if (!isDragging) return;
      e.preventDefault();
      applyFromPointer(e);
    });

    const stopDragging = () => {
      isDragging = false;
    };
    sliderEl.addEventListener('pointerup', stopDragging);
    sliderEl.addEventListener('pointercancel', stopDragging);
  }

  /**
   * 長押しで連続増減・加速するボタン制御を登録する（PointerCaptureによる途中中断防止・連打競合回避）
   * @param {HTMLButtonElement} buttonEl
   * @param {(step: number) => void} onStep
   * @param {() => void} [onCommit] - 解放・完了時に呼ぶ保存用コールバック
   */
  function bindHoldRepeat(buttonEl, onStep, onCommit) {
    if (!buttonEl) return;
    let delayTimer = null;
    let repeatTimer = null;
    let pressStartedAt = 0;

    const stopTimers = (shouldCommit = false) => {
      const wasActive = delayTimer !== null || repeatTimer !== null;
      if (delayTimer !== null) {
        clearTimeout(delayTimer);
        delayTimer = null;
      }
      if (repeatTimer !== null) {
        clearInterval(repeatTimer);
        repeatTimer = null;
      }
      if (shouldCommit && wasActive && typeof onCommit === 'function') {
        onCommit();
      }
    };

    buttonEl.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (buttonEl.disabled) return;

      stopTimers(false);
      pressStartedAt = Date.now();
      onStep(1);

      try {
        buttonEl.setPointerCapture(e.pointerId);
      } catch (_) {
        // 無視
      }

      delayTimer = setTimeout(() => {
        repeatTimer = setInterval(() => {
          if (buttonEl.disabled) {
            stopTimers(true);
            return;
          }
          const heldMs = Date.now() - pressStartedAt;
          onStep(heldMs >= 1500 ? 5 : 1);
        }, 75);
      }, 380);
    });

    ['pointerup', 'pointercancel', 'blur'].forEach((evt) => {
      buttonEl.addEventListener(evt, () => stopTimers(true));
    });

    // キーボード（Space / Enter: e.detail === 0）からの発火のみを受け、ポインター二重発火を根絶
    buttonEl.addEventListener('click', (e) => {
      if (e.detail !== 0) return;
      onStep(1);
      if (typeof onCommit === 'function') onCommit();
    });
  }

  /**
   * 全画面表示ボタンの初期化（Fullscreen API対応端末のみ表示し、横向きロックを試みる）
   */
  function setupFullscreenButton() {
    if (!dom.btnFullscreen) return;
    const rootEl = document.documentElement;
    const canFullscreen = Boolean(
      rootEl.requestFullscreen || rootEl.webkitRequestFullscreen
    );
    if (!canFullscreen) return;

    dom.btnFullscreen.hidden = false;

    const updateFullscreenLabel = () => {
      const isFull = Boolean(
        document.fullscreenElement || document.webkitFullscreenElement
      );
      dom.btnFullscreen.textContent = isFull ? '全画面終了' : '全画面';
    };

    dom.btnFullscreen.addEventListener('click', () => {
      const isFull = Boolean(
        document.fullscreenElement || document.webkitFullscreenElement
      );
      if (isFull) {
        const exitFn = document.exitFullscreen || document.webkitExitFullscreen;
        if (exitFn) {
          Promise.resolve(exitFn.call(document)).catch(() => {});
        }
        return;
      }

      const reqFn = rootEl.requestFullscreen || rootEl.webkitRequestFullscreen;
      if (!reqFn) return;
      Promise.resolve(reqFn.call(rootEl))
        .then(() => {
          if (global.screen && global.screen.orientation && global.screen.orientation.lock) {
            return global.screen.orientation.lock('landscape').catch(() => {});
          }
          return undefined;
        })
        .catch(() => {});
    });

    document.addEventListener('fullscreenchange', updateFullscreenLabel);
    document.addEventListener('webkitfullscreenchange', updateFullscreenLabel);
    updateFullscreenLabel();
  }

  /**
   * 現在の音響安定化設定のコピーを取得する
   * @returns {object}
   */
  function getSettings() {
    return audioEngine ? audioEngine.getSettings() : { ...state.settings };
  }

  /**
   * 音響安定化設定を更新し、音声エンジンへ即時反映・永続化する
   * @param {object} partialSettings
   * @returns {object}
   */
  function updateSettings(partialSettings = {}) {
    if (audioEngine) {
      state.settings = audioEngine.updateSettings(partialSettings);
    } else if (HD.AudioEngine && HD.AudioEngine.sanitizeSettings) {
      state.settings = HD.AudioEngine.sanitizeSettings(partialSettings, state.settings);
    } else {
      state.settings = { ...state.settings, ...partialSettings };
    }
    saveStateToStorage();
    return getSettings();
  }

  /**
   * HTTP/HTTPS 環境でのみ Service Worker を登録する（file:/// 直開き時はエラーを出さずスキップ）
   */
  function registerServiceWorker() {
    const protocol = global.location && global.location.protocol;
    if (protocol !== 'https:' && protocol !== 'http:') return;
    if (!global.navigator || !('serviceWorker' in global.navigator)) return;
    global.navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  }

  document.addEventListener('DOMContentLoaded', () => {
    init();
    registerServiceWorker();
  });

  HD.App = {
    state,
    clearAllNotes,
    getSettings,
    updateSettings
  };
})(window);
