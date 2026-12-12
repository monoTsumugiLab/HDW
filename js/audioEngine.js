/* ==========================================================================
   audioEngine.js - Web Audio API ポリフォニック発音エンジン (HD-W2 v2.3)
   - envGain / polyGain ノード分離による完全クリックレス＆タイムライン安全化
   - ボイス別キートラッキングLPFによるC1〜C7全音域バランスの均一化
   - ハーモニー / メトロノームのバス分離によるポンピング防止
   ========================================================================== */
(function (global) {
  'use strict';

  const HD = (global.HD = global.HD || {});

  // 後から設定画面等で変更可能な音響安定化パラメータの既定値
  const DEFAULT_AUDIO_SETTINGS = Object.freeze({
    // 同時打鍵安定化：オンの時、打鍵直後の時間窓内で和音が揃った際に素早く目標ピッチへ収束させる
    stabilizeChordAttack: true,
    // 同時打鍵とみなす時間窓（ミリ秒：0〜120）
    chordAttackWindowMs: 45,
    // 同時打鍵窓内での高速ピッチ収束時間（ミリ秒：1〜50）
    fastSnapMs: 6,
    // 持続中（HOLD中や音律切替時）の通常ピッチ遷移時間（ミリ秒：1〜200）
    pitchGlideMs: 25,
    // 倍音位相分散：オンの時、Schroeder位相を用いて純正律での倍音打ち消し合いを軽減する
    phaseDispersion: true
  });

  // 合奏向け4音色の倍音構成とキートラッキングLPF設定（高次倍音はC1〜C2の聴き取りやすさ向上のため12次まで定義）
  const VOICE_PRESETS = {
    organ: {
      amps: [0, 1.0, 0.58, 0.38, 0.25, 0.16, 0.11, 0.08, 0.05, 0.035, 0.025, 0.015, 0.01],
      minCutoff: 1800,
      cutoffRatio: 10
    },
    brass: {
      amps: [0, 1.0, 0.74, 0.58, 0.42, 0.28, 0.18, 0.11, 0.07, 0.04, 0.025, 0.015],
      minCutoff: 1400,
      cutoffRatio: 8.5
    },
    clarinet: {
      amps: [0, 1.0, 0.08, 0.60, 0.06, 0.34, 0.05, 0.18, 0.03, 0.09, 0.02, 0.04],
      minCutoff: 1500,
      cutoffRatio: 9
    },
    flute: {
      amps: [0, 1.0, 0.20, 0.07, 0.025, 0.01],
      minCutoff: 1200,
      cutoffRatio: 5.5
    }
  };

  /**
   * 音色名を正規化する（旧名 'soft' は 'flute' にマッピング）
   * @param {string} voiceType
   * @returns {string}
   */
  function normalizeVoice(voiceType) {
    if (voiceType === 'soft') return 'flute';
    return Object.prototype.hasOwnProperty.call(VOICE_PRESETS, voiceType) ? voiceType : 'organ';
  }

  /**
   * 数値設定を指定範囲内にクランプする
   * @param {unknown} value
   * @param {number} min
   * @param {number} max
   * @param {number} fallback
   * @returns {number}
   */
  function clampNumber(value, min, max, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return fallback;
    }
    return Math.max(min, Math.min(max, value));
  }

  /**
   * 設定オブジェクトを既定値とマージして安全な値に正規化する
   * @param {object} [raw]
   * @param {object} [base]
   * @returns {object}
   */
  function sanitizeSettings(raw = {}, base = DEFAULT_AUDIO_SETTINGS) {
    return {
      stabilizeChordAttack:
        typeof raw.stabilizeChordAttack === 'boolean'
          ? raw.stabilizeChordAttack
          : base.stabilizeChordAttack,
      chordAttackWindowMs: clampNumber(
        raw.chordAttackWindowMs,
        0,
        120,
        base.chordAttackWindowMs
      ),
      fastSnapMs: clampNumber(raw.fastSnapMs, 1, 50, base.fastSnapMs),
      pitchGlideMs: clampNumber(raw.pitchGlideMs, 1, 200, base.pitchGlideMs),
      phaseDispersion:
        typeof raw.phaseDispersion === 'boolean'
          ? raw.phaseDispersion
          : base.phaseDispersion
    };
  }

  /**
   * ポリフォニック音声合成エンジン
   */
  class AudioEngine {
    /**
     * @param {object} [options]
     * @param {'organ'|'brass'|'clarinet'|'flute'} [options.voice='organ'] - 初期音色
     * @param {number} [options.volume=75] - 初期音量（0〜100）
     * @param {object} [options.settings] - 音響安定化設定
     * @param {() => void} [options.onContextRunning] - AudioContextがrunningへ復帰した際のコールバック
     */
    constructor(options = {}) {
      this.voice = normalizeVoice(options.voice);
      this.volume =
        typeof options.volume === 'number' && Number.isFinite(options.volume)
          ? Math.max(0, Math.min(100, options.volume))
          : 75;
      this.settings = sanitizeSettings(options.settings || {}, DEFAULT_AUDIO_SETTINGS);
      this.onContextRunning = options.onContextRunning || function () {};

      this.ctx = null;
      this.harmonyGain = null;
      this.harmonyLimiter = null;
      this.metroBusGain = null;
      this.masterSafety = null;
      this.analysisTap = null;
      this.waves = {};

      // 現在発音中のボイス管理マップ（midi -> ボイス情報）
      this.activeVoices = new Map();
    }

    /**
     * 12平均律に基づいて実音MIDI番号から周波数(Hz)を計算する
     * @param {number} concertMidi
     * @param {number} a4Pitch
     * @returns {number}
     */
    static calcEqualTempFreq(concertMidi, a4Pitch) {
      return a4Pitch * Math.pow(2, (concertMidi - 69) / 12);
    }

    /**
     * @returns {object}
     */
    getSettings() {
      return { ...this.settings };
    }

    /**
     * 音響設定を部分更新し、phaseDispersion変更時はクリックレスにクロスフェード更新する
     * @param {object} partialSettings
     * @returns {object}
     */
    updateSettings(partialSettings = {}) {
      const prevPhaseDispersion = this.settings.phaseDispersion;
      this.settings = sanitizeSettings(partialSettings, this.settings);

      if (this.ctx && prevPhaseDispersion !== this.settings.phaseDispersion) {
        this._createPeriodicWaves();
        this._crossfadeActiveVoices();
      }

      return this.getSettings();
    }

    /**
     * AudioContextの初期化・ロック解除を行う
     * @returns {boolean} 利用可能か（ctx生成済みならtrue）
     */
    unlock() {
      if (!this.ctx) {
        const AudioCtx = global.AudioContext || global.webkitAudioContext;
        if (!AudioCtx) {
          return false;
        }
        this.ctx = new AudioCtx();
        this._setupMasterChain();
        this._createPeriodicWaves();

        this.ctx.addEventListener('statechange', () => {
          if (this.ctx && this.ctx.state === 'running') {
            this.onContextRunning();
          }
        });
      }

      if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
        this.ctx.resume().catch(() => {
          // ユーザー操作外での呼び出し時は次の操作で再試行する
        });
      }
      return true;
    }

    /**
     * ハーモニーとメトロノームのバスを分離したオーディオグラフを構築する
     * - ハーモニー系: voice -> harmonyGain -> harmonyLimiter -> masterSafety -> destination
     * - メトロノーム系: metroGain -> metroBusGain -> destination（コンプレッサーを一切通さず毎拍の打音音量を100%均一に保つ）
     */
    _setupMasterChain() {
      const ctx = this.ctx;

      this.harmonyGain = ctx.createGain();
      this.harmonyGain.gain.value = this._volumeToGain(this.volume);

      this.harmonyLimiter = ctx.createDynamicsCompressor();
      this.harmonyLimiter.threshold.value = -8;
      this.harmonyLimiter.knee.value = 6;
      this.harmonyLimiter.ratio.value = 4;
      this.harmonyLimiter.attack.value = 0.003;
      this.harmonyLimiter.release.value = 0.12;

      this.metroBusGain = ctx.createGain();
      this.metroBusGain.gain.value = 1.0;

      // ハーモニー最終出力保護用の安全リミッター
      this.masterSafety = ctx.createDynamicsCompressor();
      this.masterSafety.threshold.value = -2;
      this.masterSafety.knee.value = 3;
      this.masterSafety.ratio.value = 12;
      this.masterSafety.attack.value = 0.001;
      this.masterSafety.release.value = 0.08;

      this.harmonyGain.connect(this.harmonyLimiter);
      this.harmonyLimiter.connect(this.masterSafety);
      this.masterSafety.connect(ctx.destination);
      this.metroBusGain.connect(ctx.destination);

      // アナライザー内蔵音源モニター用の出力分岐タップ（destinationには接続しない）
      this.analysisTap = ctx.createGain();
      this.analysisTap.gain.value = 1.0;
      this.masterSafety.connect(this.analysisTap);
    }

    /**
     * 各音色の PeriodicWave を生成する（1/sqrt(2)の実効RMS基準で正規化し、音色間の音量差を抑える）
     */
    _createPeriodicWaves() {
      const usePhaseDispersion = Boolean(this.settings.phaseDispersion);

      Object.keys(VOICE_PRESETS).forEach((key) => {
        const amps = VOICE_PRESETS[key].amps;
        const len = amps.length;
        const maxOrder = len - 1;
        let sumSq = 0;
        for (let k = 1; k < len; k += 1) {
          sumSq += amps[k] * amps[k];
        }
        // 正弦波実効RMS（sqrt(sumSq / 2)）に基づく正規化で全音色・位相モードの音量を均一化
        const rms = Math.sqrt(sumSq * 0.5);
        const scale = rms > 0 ? 0.45 / rms : 1;

        const realArr = new Float32Array(len);
        const imagArr = new Float32Array(len);

        for (let k = 1; k < len; k += 1) {
          const amp = amps[k] * scale;
          if (usePhaseDispersion && maxOrder > 0) {
            const theta = (Math.PI * k * (k - 1)) / maxOrder;
            realArr[k] = amp * Math.cos(theta);
            imagArr[k] = amp * Math.sin(theta);
          } else {
            realArr[k] = 0;
            imagArr[k] = amp;
          }
        }

        this.waves[key] = this.ctx.createPeriodicWave(realArr, imagArr, {
          disableNormalization: true
        });
      });
    }

    /**
     * パーセント音量（0〜100）を聴感上自然な2乗カーブでゲイン値へ変換する
     * @param {number} volumePercent
     * @returns {number}
     */
    _volumeToGain(volumePercent) {
      if (typeof volumePercent !== 'number' || !Number.isFinite(volumePercent)) {
        return 0;
      }
      const clamped = Math.max(0, Math.min(100, volumePercent));
      const normalized = clamped / 100;
      return Math.pow(normalized, 1.65) * 0.72;
    }

    /**
     * 発音周波数に応じたキートラッキングLPF遮断周波数を計算する（C7〜F7の基音減衰を防止）
     * @param {number} freq
     * @returns {number}
     */
    _calcFilterCutoff(freq) {
      const preset = VOICE_PRESETS[this.voice] || VOICE_PRESETS.organ;
      const nyquist = this.ctx ? this.ctx.sampleRate * 0.5 : 22050;
      const target = Math.max(preset.minCutoff, freq * preset.cutoffRatio);
      return Math.min(nyquist * 0.45, target);
    }

    /**
     * ランプ遷移途中の現在周波数を線形補間で推定する
     * @param {object} voiceNode
     * @param {number} now
     * @returns {number}
     */
    _estimateCurrentFreq(voiceNode, now) {
      if (now >= voiceNode.rampEndTime || voiceNode.rampEndTime <= voiceNode.rampStartTime) {
        return voiceNode.targetFreq;
      }
      if (now <= voiceNode.rampStartTime) {
        return voiceNode.startFreq;
      }
      const ratio =
        (now - voiceNode.rampStartTime) / (voiceNode.rampEndTime - voiceNode.rampStartTime);
      return voiceNode.startFreq + (voiceNode.targetFreq - voiceNode.startFreq) * ratio;
    }

    /**
     * AudioParam の進行中スケジュールを途切れなくホールドする
     * @param {AudioParam} param
     * @param {number} now
     * @param {number} fallbackValue
     */
    _cancelAndHoldParam(param, now, fallbackValue) {
      if (typeof param.cancelAndHoldAtTime === 'function') {
        param.cancelAndHoldAtTime(now);
      } else {
        param.cancelScheduledValues(now);
        param.setValueAtTime(fallbackValue, now);
      }
    }

    /**
     * 発音すべきノートと周波数のマップに合わせて発音・更新・停止を同期する
     * @param {Map<number, number>} noteFreqMap - 鍵盤MIDI番号 -> 目標周波数(Hz)
     */
    syncNotes(noteFreqMap) {
      if (noteFreqMap.size === 0 && !this.ctx) {
        return;
      }
      if (!this.unlock()) {
        return;
      }

      const now = this.ctx.currentTime;

      // 1. 終了すべきボイスを滑らかにフェードアウトして停止
      this.activeVoices.forEach((voiceNode, midi) => {
        if (!noteFreqMap.has(midi)) {
          this._stopVoiceNode(voiceNode, now);
          this.activeVoices.delete(midi);
        }
      });

      // AudioContext が running になる前は停止のみ処理し、新規立ち上げを保留して爆音爆発を防ぐ
      if (this.ctx.state !== 'running') {
        return;
      }

      const noteCount = Math.max(1, noteFreqMap.size);
      // ポリフォニー補正専用ノード polyGain へのターゲット値（envGainとは分離しタイムライン競合を解消）
      const targetPolyGain = 0.36 / Math.pow(noteCount, 0.28);

      // 2. 継続中のボイスはpolyGain・周波数・LPFを更新し、新規ボイスは立ち上げる
      noteFreqMap.forEach((freq, midi) => {
        if (!Number.isFinite(freq) || freq <= 0) return;

        const existing = this.activeVoices.get(midi);
        if (existing) {
          existing.polyGain.gain.setTargetAtTime(targetPolyGain, now, 0.025);

          // 目標周波数が実質変わっていない音には周波数再スケジュールを行わない
          if (Math.abs(existing.targetFreq - freq) < 0.0005) {
            return;
          }

          const elapsedMs = (now - existing.startedAt) * 1000;
          const isWithinAttackWindow =
            this.settings.stabilizeChordAttack &&
            this.settings.chordAttackWindowMs > 0 &&
            elapsedMs <= this.settings.chordAttackWindowMs;
          const rampSec = isWithinAttackWindow
            ? Math.max(0.001, this.settings.fastSnapMs / 1000)
            : Math.max(0.001, this.settings.pitchGlideMs / 1000);

          const currentFreq = this._estimateCurrentFreq(existing, now);
          this._cancelAndHoldParam(existing.osc.frequency, now, currentFreq);
          existing.osc.frequency.linearRampToValueAtTime(freq, now + rampSec);

          const nextCutoff = this._calcFilterCutoff(freq);
          existing.voiceFilter.frequency.setTargetAtTime(nextCutoff, now, 0.02);

          existing.startFreq = currentFreq;
          existing.targetFreq = freq;
          existing.rampStartTime = now;
          existing.rampEndTime = now + rampSec;
        } else {
          const voiceNode = this._startVoiceNode(freq, now, targetPolyGain);
          this.activeVoices.set(midi, voiceNode);
        }
      });
    }

    /**
     * 単一ノートのノード群（osc -> envGain -> polyGain -> voiceFilter）を生成して立ち上げる
     * @param {number} freq
     * @param {number} now
     * @param {number} targetPolyGain
     * @returns {object}
     */
    _startVoiceNode(freq, now, targetPolyGain) {
      const osc = this.ctx.createOscillator();
      const envGain = this.ctx.createGain();
      const polyGain = this.ctx.createGain();
      const voiceFilter = this.ctx.createBiquadFilter();

      const wave = this.waves[this.voice] || this.waves.organ;
      if (wave) {
        osc.setPeriodicWave(wave);
      }
      osc.frequency.value = freq;
      osc.frequency.setValueAtTime(freq, now);

      voiceFilter.type = 'lowpass';
      voiceFilter.frequency.value = this._calcFilterCutoff(freq);
      voiceFilter.Q.value = 0.6;

      // envGainはアタック/リリース専用（0.0001 -> 1.0）に独立させ、polyGainとの競合を防ぐ
      envGain.gain.value = 0.0001;
      envGain.gain.setValueAtTime(0.0001, now);
      envGain.gain.linearRampToValueAtTime(1.0, now + 0.018);

      polyGain.gain.value = targetPolyGain;
      polyGain.gain.setValueAtTime(targetPolyGain, now);

      osc.connect(envGain);
      envGain.connect(polyGain);
      polyGain.connect(voiceFilter);
      voiceFilter.connect(this.harmonyGain);
      osc.start(now);

      return {
        osc,
        envGain,
        polyGain,
        voiceFilter,
        startedAt: now,
        startFreq: freq,
        targetFreq: freq,
        rampStartTime: now,
        rampEndTime: now
      };
    }

    /**
     * ボイスを現在エンベロープ値から滑らかに減衰させて停止・切断する
     * @param {object} voiceNode
     * @param {number} now
     */
    _stopVoiceNode(voiceNode, now) {
      const { osc, envGain, polyGain, voiceFilter } = voiceNode;
      try {
        // アタック開始後経過時間からの安全フォールバック値も計算しつつ、cancelAndHoldAtTimeを優先使用
        const attackRatio = Math.min(1, Math.max(0, (now - voiceNode.startedAt) / 0.018));
        const fallbackEnv = Math.max(0.0001, attackRatio);
        this._cancelAndHoldParam(envGain.gain, now, fallbackEnv);
        // 自然なリリース減衰（時定数 16ms で約 75ms 後に停止）
        envGain.gain.setTargetAtTime(0.0001, now, 0.016);
        osc.stop(now + 0.09);
      } catch (_) {
        // 既に停止済みのノードに対する例外を安全に無視する
      }

      osc.onended = () => {
        try {
          osc.disconnect();
          envGain.disconnect();
          polyGain.disconnect();
          voiceFilter.disconnect();
        } catch (_) {
          // 無視
        }
      };
    }

    /**
     * 発音中の全ボイスを新波形でクリックレスにクロスフェード入れ替えする
     */
    _crossfadeActiveVoices() {
      if (!this.ctx || this.activeVoices.size === 0) return;

      const now = this.ctx.currentTime;
      const snapshot = [];
      this.activeVoices.forEach((voiceNode, midi) => {
        snapshot.push({
          midi,
          freq: voiceNode.targetFreq,
          polyGain: voiceNode.polyGain.gain.value
        });
        this._stopVoiceNode(voiceNode, now);
      });
      this.activeVoices.clear();

      if (this.ctx.state !== 'running') return;

      snapshot.forEach((item) => {
        const nextNode = this._startVoiceNode(item.freq, now, item.polyGain);
        this.activeVoices.set(item.midi, nextNode);
      });
    }

    /**
     * 音色を切り替える（発音中の音色もクリックレスでクロスフェード追従させる）
     * @param {'organ'|'brass'|'clarinet'|'flute'} voiceType
     */
    setVoice(voiceType) {
      const nextVoice = normalizeVoice(voiceType);
      if (this.voice === nextVoice) return;
      this.voice = nextVoice;
      if (!this.ctx) return;
      this._crossfadeActiveVoices();
    }

    /**
     * マスター音量（0〜100）を更新する
     * @param {number} volumePercent
     */
    setVolume(volumePercent) {
      if (typeof volumePercent !== 'number' || !Number.isFinite(volumePercent)) {
        return;
      }
      this.volume = Math.max(0, Math.min(100, volumePercent));
      if (!this.ctx || !this.harmonyGain) return;

      const now = this.ctx.currentTime;
      this.harmonyGain.gain.setTargetAtTime(this._volumeToGain(this.volume), now, 0.015);
    }

    /**
     * メトロノーム等の外部モジュールへ共通AudioContextと専用分離バスを提供する
     * @returns {{ ctx: AudioContext, outputNode: AudioNode } | null}
     */
    getAudioGraph() {
      if (!this.unlock() || !this.ctx || !this.metroBusGain) {
        return null;
      }
      return {
        ctx: this.ctx,
        outputNode: this.metroBusGain
      };
    }

    /**
     * アナライザー内蔵モニター用のハーモニー出力分岐タップを提供する
     * @returns {{ ctx: AudioContext, sourceNode: AudioNode } | null}
     */
    getAnalysisTap() {
      if (!this.unlock() || !this.ctx || !this.analysisTap) {
        return null;
      }
      return {
        ctx: this.ctx,
        sourceNode: this.analysisTap
      };
    }

    /**
     * すべての音を即時停止する
     */
    stopAll() {
      this.syncNotes(new Map());
    }
  }

  AudioEngine.DEFAULT_SETTINGS = DEFAULT_AUDIO_SETTINGS;
  AudioEngine.sanitizeSettings = sanitizeSettings;
  AudioEngine.normalizeVoice = normalizeVoice;
  HD.AudioEngine = AudioEngine;
})(window);
