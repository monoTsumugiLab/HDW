/* ==========================================================================
   metronomeEngine.js - 事前合成PCMバッファ＆高精度Lookaheadメトロノーム (HD-W2 v2.4)
   - 全クリック波形をサンプル単位で事前合成した AudioBuffer から再生し、位相・アタック・音量のばらつきを完全にゼロ化
   - AudioParam 初期値スパイクやサブサンプル境界ジッターを根絶
   - file:/// 直開き時のメインスレッドタイマーでも遅延しない 220ms 先読み＋即時再スケジュール対応
   ========================================================================== */
(function (global) {
  'use strict';

  const HD = (global.HD = global.HD || {});

  const MIN_BPM = 30;
  const MAX_BPM = 250;
  const MIN_BEATS = 0;
  const MAX_BEATS = 6;
  const LOOKAHEAD_MS = 20;
  const SCHEDULE_AHEAD_FOREGROUND = 0.22;
  const SCHEDULE_AHEAD_BACKGROUND = 0.55;

  // 電子メトロノーム（YAMAHA HD / KORG系）のクリアで合奏中でも最大限抜ける超高音圧クリック定義
  const CLICK_SPECS = {
    accent: { freq: 2093, gain: 0.995, duration: 0.068, hold: 0.011, tau: 0.021 },
    quarter: { freq: 1319, gain: 0.99, duration: 0.064, hold: 0.010, tau: 0.019 },
    sub: { freq: 988, gain: 0.82, duration: 0.042, hold: 0.0055, tau: 0.012 },
    offbeatHead: { freq: 740, gain: 0.58, duration: 0.036, hold: 0.004, tau: 0.010 },
    offbeatClick: { freq: 1568, gain: 0.99, duration: 0.064, hold: 0.010, tau: 0.019 }
  };

  /**
   * 単一クリック音のモノラルPCM AudioBuffer をサンプル精度で事前合成する
   * （固定周波数＋整数倍音＋短いボディ持続＋ソフト飽和で、クリップせず十分な音圧を生成）
   * @param {BaseAudioContext} ctx
   * @param {{ freq: number, gain: number, duration: number, hold: number, tau: number }} spec
   * @returns {AudioBuffer}
   */
  function buildClickBuffer(ctx, spec) {
    const sampleRate = ctx.sampleRate;
    const length = Math.max(1, Math.ceil(spec.duration * sampleRate));
    const buffer = ctx.createBuffer(1, length, sampleRate);
    const data = buffer.getChannelData(0);

    // 0.5ms の鋭いコサイン立ち上がり（サンプル0は厳密に0.0でプチノイズを防ぎつつ、打音のキレを確保）
    const attackSec = 0.0005;
    const holdEnd = attackSec + (spec.hold || 0.004);
    const twoPiF = 2 * Math.PI * spec.freq;
    let rawPeak = 0;

    for (let i = 0; i < length; i += 1) {
      const t = i / sampleRate;
      const progress = t / spec.duration;

      let env;
      if (t < attackSec) {
        env = 0.5 * (1 - Math.cos((Math.PI * t) / attackSec));
      } else if (t < holdEnd) {
        env = 1.0;
      } else {
        const expDecay = Math.exp(-(t - holdEnd) / spec.tau);
        // 終端20%を滑らかにゼロへ収束させてクリックノイズを防止
        const tailWindow =
          progress > 0.80
            ? 0.5 * (1 + Math.cos((Math.PI * (progress - 0.80)) / 0.20))
            : 1;
        env = expDecay * tailWindow;
      }

      // 固定ピッチの整った1〜3次倍音＋強めのソフト飽和（tanh）で実効音圧(RMS)を最大化
      const harmonicEnv = Math.exp(-t / 0.014);
      const rawWave =
        Math.sin(twoPiF * t) * 0.72 +
        Math.sin(twoPiF * 2 * t) * 0.34 +
        Math.sin(twoPiF * 3 * t) * 0.18 * harmonicEnv;
      const saturated = Math.tanh(rawWave * 4.8);

      const sample = saturated * env;
      data[i] = sample;
      const absS = Math.abs(sample);
      if (absS > rawPeak) {
        rawPeak = absS;
      }
    }

    // フルスケール近傍（spec.gain）へ正規化して音割れゼロ・最大音圧化
    const normScale = rawPeak > 1e-6 ? spec.gain / rawPeak : 1;
    for (let i = 0; i < length; i += 1) {
      data[i] *= normScale;
    }
    data[0] = 0;

    return buffer;
  }

  /**
   * 全クリック種別の AudioBuffer マップを生成する
   * @param {BaseAudioContext} ctx
   * @returns {Record<string, AudioBuffer>}
   */
  function createClickBufferMap(ctx) {
    const buffers = {};
    Object.keys(CLICK_SPECS).forEach((key) => {
      buffers[key] = buildClickBuffer(ctx, CLICK_SPECS[key]);
    });
    return buffers;
  }

  /**
   * Lookahead スケジューラによる高精度メトロノームクラス
   */
  class MetronomeEngine {
    /**
     * @param {HD.AudioEngine} audioEngine
     * @param {object} [options]
     */
    constructor(audioEngine, options = {}) {
      this.audioEngine = audioEngine;
      this.bpm = this._clampBpm(options.bpm ?? 120);
      this.beats = this._clampBeats(options.beats ?? 4);
      this.subdivision = this._normalizeSubdivision(options.subdivision ?? 1);
      this.volume = this._clampVolume(options.volume ?? 80);

      this.onBeat = options.onBeat || function () {};
      this.onStop = options.onStop || function () {};

      this.isPlaying = false;
      this.ctx = null;
      this.metroGain = null;
      this._clickBuffers = null;
      this._bufferSampleRate = 0;

      this._timerId = null;
      this._worker = null;
      this._workerUrl = null;
      this._uiTimers = new Set();
      this._scheduledNodes = new Set();

      this._nextNoteTime = 0;
      this._lastScheduledStepSec = 0;
      this._currentBeat = 0;
      this._currentSub = 0;

      // タップテンポ計測用の時刻履歴
      this._tapTimestamps = [];
    }

    /**
     * @param {unknown} bpm
     * @returns {number}
     */
    _clampBpm(bpm) {
      if (typeof bpm !== 'number' || !Number.isFinite(bpm)) return 120;
      return Math.max(MIN_BPM, Math.min(MAX_BPM, Math.round(bpm)));
    }

    /**
     * @param {unknown} beats
     * @returns {number}
     */
    _clampBeats(beats) {
      if (typeof beats !== 'number' || !Number.isFinite(beats)) return 4;
      return Math.max(MIN_BEATS, Math.min(MAX_BEATS, Math.round(beats)));
    }

    /**
     * @param {unknown} sub
     * @returns {1|2|3|4|'offbeat'}
     */
    _normalizeSubdivision(sub) {
      if (sub === 'offbeat') return 'offbeat';
      const n = Number(sub);
      if (n === 2 || n === 3 || n === 4) return n;
      return 1;
    }

    /**
     * @param {unknown} vol
     * @returns {number}
     */
    _clampVolume(vol) {
      if (typeof vol !== 'number' || !Number.isFinite(vol)) return 80;
      return Math.max(0, Math.min(100, Math.round(vol)));
    }

    /**
     * @returns {number}
     */
    _getStepsPerBeat() {
      return this.subdivision === 'offbeat' ? 2 : this.subdivision;
    }

    /**
     * Web Worker タイマーの初期化を試み、不可時は null を返してメインスレッドへフォールバックする
     * @returns {Worker|null}
     */
    _ensureWorker() {
      if (this._worker) return this._worker;
      if (typeof global.Worker !== 'function' || typeof global.Blob !== 'function') {
        return null;
      }
      try {
        const code = [
          'let id = null;',
          'self.onmessage = function(e) {',
          '  if (e.data === "start") {',
          '    if (id !== null) clearInterval(id);',
          `    id = setInterval(function(){ self.postMessage("tick"); }, ${LOOKAHEAD_MS});`,
          '  } else if (e.data === "stop") {',
          '    if (id !== null) { clearInterval(id); id = null; }',
          '  }',
          '};'
        ].join('\n');
        const blob = new global.Blob([code], { type: 'application/javascript' });
        this._workerUrl = global.URL.createObjectURL(blob);
        const worker = new global.Worker(this._workerUrl);
        worker.onmessage = () => this._scheduler();
        this._worker = worker;
        return this._worker;
      } catch (_) {
        return null;
      }
    }

    /**
     * オーディオ出力バスと事前合成クリックバッファを準備する
     * @returns {boolean}
     */
    _ensureAudioNode() {
      if (!this.audioEngine || typeof this.audioEngine.getAudioGraph !== 'function') {
        return false;
      }
      const graph = this.audioEngine.getAudioGraph();
      if (!graph) return false;

      if (!this.ctx || this.ctx !== graph.ctx || !this.metroGain) {
        this.ctx = graph.ctx;
        this.metroGain = this.ctx.createGain();
        this.metroGain.gain.value = this._volumeToGain(this.volume);
        this.metroGain.connect(graph.outputNode);
      }

      if (!this._clickBuffers || this._bufferSampleRate !== this.ctx.sampleRate) {
        this._clickBuffers = createClickBufferMap(this.ctx);
        this._bufferSampleRate = this.ctx.sampleRate;
      }
      return true;
    }

    /**
     * @param {number} volumePercent
     * @returns {number}
     */
    _volumeToGain(volumePercent) {
      if (!Number.isFinite(volumePercent) || volumePercent <= 0) return 0;
      const normalized = Math.max(0, Math.min(1, volumePercent / 100));
      return Math.pow(normalized, 0.7) * 1.0;
    }

    /**
     * メトロノームを開始する
     * @returns {boolean}
     */
    start() {
      if (this.isPlaying) return true;
      if (!this._ensureAudioNode()) return false;

      this.isPlaying = true;
      this._currentBeat = 0;
      this._currentSub = 0;
      this._lastScheduledStepSec = 0;
      this._nextNoteTime = this.ctx.currentTime + 0.03;

      if (this.ctx.state === 'running') {
        this._scheduler();
      }

      const worker = this._ensureWorker();
      if (worker) {
        worker.postMessage('start');
      } else {
        this._timerId = global.setInterval(() => this._scheduler(), LOOKAHEAD_MS);
      }
      return true;
    }

    /**
     * AudioContext が running になった際にスケジュール基準時刻を同期する
     */
    resyncOnContextRunning() {
      if (!this.isPlaying || !this.ctx || this.ctx.state !== 'running') return;
      this._cancelFutureScheduledClicks(this.ctx.currentTime);
      this._currentBeat = 0;
      this._currentSub = 0;
      this._nextNoteTime = this.ctx.currentTime + 0.025;
      this._scheduler();
    }

    /**
     * 指定時刻以降に鳴る予定の未発音クリックおよびUI通知をキャンセルし、一番早いキャンセル情報を返す
     * @param {number} cutoffTime
     * @returns {{ time: number, beat: number, sub: number } | null}
     */
    _cancelFutureScheduledClicks(cutoffTime) {
      if (!this.ctx) return null;
      const now = this.ctx.currentTime;
      let earliest = null;

      this._scheduledNodes.forEach((entry) => {
        if (entry.time >= cutoffTime) {
          if (!earliest || entry.time < earliest.time) {
            earliest = { time: entry.time, beat: entry.beat, sub: entry.sub };
          }
          if (entry.uiTimerId !== null) {
            global.clearTimeout(entry.uiTimerId);
            this._uiTimers.delete(entry.uiTimerId);
          }
          try {
            if (entry.time > now + 0.004) {
              entry.gain.gain.setValueAtTime(0, now);
              entry.source.stop(now);
            } else {
              entry.gain.gain.setValueAtTime(entry.gain.gain.value, now);
              entry.gain.gain.linearRampToValueAtTime(0.0001, now + 0.003);
              entry.source.stop(now + 0.004);
            }
          } catch (_) {
            // 無視
          }
          this._scheduledNodes.delete(entry);
        }
      });

      return earliest;
    }

    /**
     * メトロノームを即時停止し、スケジュール済みのクリックノードと視覚通知もキャンセルする
     */
    stop() {
      if (this._worker) {
        this._worker.postMessage('stop');
      }
      if (this._timerId !== null) {
        global.clearInterval(this._timerId);
        this._timerId = null;
      }

      this._uiTimers.forEach((id) => global.clearTimeout(id));
      this._uiTimers.clear();

      if (this.ctx) {
        const now = this.ctx.currentTime;
        this._scheduledNodes.forEach((entry) => {
          try {
            if (entry.time > now + 0.004) {
              entry.gain.gain.setValueAtTime(0, now);
              entry.source.stop(now);
            } else {
              entry.gain.gain.setValueAtTime(entry.gain.gain.value, now);
              entry.gain.gain.linearRampToValueAtTime(0.0001, now + 0.004);
              entry.source.stop(now + 0.006);
            }
          } catch (_) {
            // 無視
          }
        });
      }
      this._scheduledNodes.clear();

      const wasPlaying = this.isPlaying;
      this.isPlaying = false;
      if (wasPlaying) {
        this.onStop();
      }
    }

    /**
     * @returns {boolean}
     */
    toggle() {
      if (this.isPlaying) {
        this.stop();
      } else {
        this.start();
      }
      return this.isPlaying;
    }

    /**
     * テンポ変更（先読み済みの未発音拍も新テンポ間隔へ即座に再配置する）
     * @param {number} bpm
     * @returns {number}
     */
    setBpm(bpm) {
      const nextBpm = this._clampBpm(bpm);
      if (nextBpm === this.bpm) return this.bpm;
      const prevStepSec = 60 / this.bpm / this._getStepsPerBeat();
      this.bpm = nextBpm;
      this._realignScheduleOnChange(prevStepSec);
      return this.bpm;
    }

    /**
     * 拍子（0〜6）を更新する
     * @param {number} beats
     * @returns {number}
     */
    setBeats(beats) {
      const nextBeats = this._clampBeats(beats);
      if (nextBeats === this.beats) return this.beats;
      this.beats = nextBeats;

      if (this.isPlaying && this.ctx && this.ctx.state === 'running') {
        const earliest = this._cancelFutureScheduledClicks(this.ctx.currentTime + 0.012);
        if (earliest) {
          this._nextNoteTime = earliest.time;
          this._currentBeat = this.beats > 0 ? earliest.beat % this.beats : 0;
          this._currentSub = earliest.sub;
        } else if (this.beats > 0 && this._currentBeat >= this.beats) {
          this._currentBeat = 0;
        }
        this._scheduler();
      } else if (this.beats > 0 && this._currentBeat >= this.beats) {
        this._currentBeat = 0;
      }
      return this.beats;
    }

    /**
     * リズム分割（1=4分, 2=8分, 3=3連, 4=16分, 'offbeat'=裏拍）を更新する
     * @param {number|string} sub
     * @returns {1|2|3|4|'offbeat'}
     */
    setSubdivision(sub) {
      const prevStepSec = 60 / this.bpm / this._getStepsPerBeat();
      const nextSub = this._normalizeSubdivision(sub);
      if (nextSub === this.subdivision) return this.subdivision;
      this.subdivision = nextSub;

      if (this._currentSub >= this._getStepsPerBeat()) {
        this._currentSub = 0;
      }
      this._realignScheduleOnChange(prevStepSec);
      return this.subdivision;
    }

    /**
     * テンポや分割の変更時に、未発音の先読みクリックを新しいステップ間隔で即座に再スケジュールする
     * @param {number} prevStepSec
     */
    _realignScheduleOnChange(prevStepSec) {
      if (!this.isPlaying || !this.ctx || this.ctx.state !== 'running') return;
      const now = this.ctx.currentTime;
      const newStepSec = 60 / this.bpm / this._getStepsPerBeat();
      const earliest = this._cancelFutureScheduledClicks(now + 0.012);

      if (earliest) {
        const lastPlayedTime = earliest.time - prevStepSec;
        this._nextNoteTime = Math.max(now + 0.012, lastPlayedTime + newStepSec);
        this._currentBeat = this.beats > 0 ? earliest.beat % this.beats : 0;
        this._currentSub = earliest.sub < this._getStepsPerBeat() ? earliest.sub : 0;
      } else {
        const maxAllowedTime = now + newStepSec + 0.015;
        if (this._nextNoteTime > maxAllowedTime) {
          this._nextNoteTime = maxAllowedTime;
        }
      }
      this._scheduler();
    }

    /**
     * @param {number} volumePercent
     * @returns {number}
     */
    setVolume(volumePercent) {
      this.volume = this._clampVolume(volumePercent);
      if (this.ctx && this.metroGain) {
        const now = this.ctx.currentTime;
        this.metroGain.gain.setTargetAtTime(this._volumeToGain(this.volume), now, 0.012);
      }
      return this.volume;
    }

    /**
     * タップ間隔からテンポを算出して反映する
     * @returns {number|null}
     */
    tap() {
      const now = global.performance ? global.performance.now() : Date.now();
      const prev = this._tapTimestamps[this._tapTimestamps.length - 1];
      if (prev !== undefined && now - prev > 2000) {
        this._tapTimestamps = [];
      }

      this._tapTimestamps.push(now);
      if (this._tapTimestamps.length > 4) {
        this._tapTimestamps.shift();
      }

      if (this._tapTimestamps.length < 2) {
        return null;
      }

      let totalInterval = 0;
      for (let i = 1; i < this._tapTimestamps.length; i += 1) {
        totalInterval += this._tapTimestamps[i] - this._tapTimestamps[i - 1];
      }
      const avgMs = totalInterval / (this._tapTimestamps.length - 1);
      if (avgMs <= 0) return null;

      return this.setBpm(60000 / avgMs);
    }

    /**
     * Lookahead ウィンドウ内のクリックを事前スケジュールする
     */
    _scheduler() {
      if (!this.isPlaying || !this.ctx || this.ctx.state !== 'running') return;

      const now = this.ctx.currentTime;
      const aheadWindow =
        global.document && global.document.hidden
          ? SCHEDULE_AHEAD_BACKGROUND
          : SCHEDULE_AHEAD_FOREGROUND;

      // スリープ復帰や大幅なメインスレッド停止で過去時刻になった場合は、次拍間隔が詰まらないよう基準自体を再同期する
      if (this._nextNoteTime < now + 0.002) {
        this._nextNoteTime = now + 0.015;
      }

      while (this._nextNoteTime < now + aheadWindow) {
        this._scheduleCurrentStep(this._nextNoteTime);
        this._advanceStep();
      }
    }

    /**
     * 現在の拍・分割ステップの音声クリックと視覚通知をスケジュールする
     * @param {number} time
     */
    _scheduleCurrentStep(time) {
      const beatIndex = this._currentBeat;
      const subIndex = this._currentSub;
      const isQuarterHead = subIndex === 0;
      const isAccent = isQuarterHead && this.beats > 0 && beatIndex === 0;

      let clickType = null;
      if (this.subdivision === 'offbeat') {
        if (isQuarterHead) {
          if (isAccent || this.beats === 0) {
            clickType = 'offbeatHead';
          }
        } else {
          clickType = 'offbeatClick';
        }
      } else if (isAccent) {
        clickType = 'accent';
      } else if (isQuarterHead) {
        clickType = 'quarter';
      } else {
        clickType = 'sub';
      }

      let uiTimerId = null;
      if (isQuarterHead) {
        const beats = this.beats;
        const latencySec = (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0);
        const delayMs = Math.max(0, (time - this.ctx.currentTime + latencySec) * 1000);

        uiTimerId = global.setTimeout(() => {
          this._uiTimers.delete(uiTimerId);
          if (!this.isPlaying) return;
          this.onBeat({ beatIndex, beats, isAccent });
        }, delayMs);

        this._uiTimers.add(uiTimerId);
      }

      if (clickType !== null) {
        this._scheduleClick(time, clickType, beatIndex, subIndex, uiTimerId);
      }
    }

    /**
     * 事前合成済み AudioBuffer をサンプル精度で1音ぶん再生スケジュールする
     * @param {number} time
     * @param {'accent'|'quarter'|'sub'|'offbeatHead'|'offbeatClick'} type
     * @param {number} beat
     * @param {number} sub
     * @param {number|null} uiTimerId
     */
    _scheduleClick(time, type, beat, sub, uiTimerId) {
      if (!this._clickBuffers) return;
      const buffer = this._clickBuffers[type] || this._clickBuffers.quarter;
      if (!buffer) return;

      const source = this.ctx.createBufferSource();
      const gain = this.ctx.createGain();

      source.buffer = buffer;
      // 通常再生中は AudioParam スケジュールを一切行わず固定ゲイン 1.0 で通し、サンプル境界ムラをゼロにする
      gain.gain.value = 1.0;

      source.connect(gain);
      gain.connect(this.metroGain);

      const entry = { source, gain, time, beat, sub, uiTimerId };
      this._scheduledNodes.add(entry);

      // サブサンプル端数によるブラウザ内部の線形補間ローパス（高域・ピークの拍ごとの揺れ）を防ぐため、
      // 1サンプル単位（48kHz時 0.02ms 精度）の厳密な整数サンプル境界へスナップして発音する
      const sr = this.ctx.sampleRate || 48000;
      const alignedTime = Math.round(time * sr) / sr;
      source.start(alignedTime);

      source.onended = () => {
        this._scheduledNodes.delete(entry);
        try {
          source.disconnect();
          gain.disconnect();
        } catch (_) {
          // 無視
        }
      };
    }

    /**
     * 次の分割ステップへ時刻・拍インデックスを進める
     */
    _advanceStep() {
      const stepsPerBeat = this._getStepsPerBeat();
      const secondsPerSub = 60 / this.bpm / stepsPerBeat;
      this._lastScheduledStepSec = secondsPerSub;
      this._nextNoteTime += secondsPerSub;

      this._currentSub += 1;
      if (this._currentSub >= stepsPerBeat) {
        this._currentSub = 0;
        if (this.beats > 0) {
          this._currentBeat = (this._currentBeat + 1) % this.beats;
        } else {
          this._currentBeat = 0;
        }
      }
    }
  }

  MetronomeEngine.createClickBufferMap = createClickBufferMap;
  HD.MetronomeEngine = MetronomeEngine;
})(window);
