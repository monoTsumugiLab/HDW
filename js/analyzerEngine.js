/* ==========================================================================
   analyzerEngine.js - 音色・倍音・ピッチ・波形リアルタイム解析エンジン (HD-W3 β)
   - YIN（2段階自己相関＋放物線補間）による C1〜C7 高精度ピッチ検出
   - FFT高調波抽出（第1〜16倍音）・音色4指標・フリーズ比較・時系列履歴管理
   - Web Audio マイク生音取得（echoCancellation/noiseSuppression/AGC 無効）
   - 内蔵音源モニター（audioEngine出力タップ）切替対応
   ========================================================================== */
(function (global) {
  'use strict';

  const HD = (global.HD = global.HD || {});

  const DEFAULT_ANALYZER_SETTINGS = Object.freeze({
    micGainDb: 0,
    noiseGateDb: -36,
    smoothing: 70
  });

  const HISTORY_WINDOW_MS = 8000;
  const STABILITY_WINDOW_MS = 1500;
  const VIBRATO_WINDOW_MS = 1200;
  const VIBRATO_SHORT_WINDOW_MS = 450;
  const MAX_RECORD_SEC = 20;
  const FFT_SIZE = 8192;

  // 吹奏楽主要楽器のお手本倍音プロファイル（1〜16倍音の相対振幅目安・響き適正範囲・マイク低域カット）
  const INSTRUMENT_PROFILES = Object.freeze({
    standard: {
      label: '標準',
      amps: [0, 1.0, 0.55, 0.39, 0.31, 0.25, 0.22, 0.19, 0.17, 0.15, 0.14, 0.13, 0.12, 0.11, 0.10, 0.095, 0.09],
      richnessMin: 24,
      brightnessMin: 22,
      brightnessMax: 74,
      highpassHz: 40
    },
    flute: {
      label: 'フルート',
      amps: [0, 1.0, 0.30, 0.11, 0.045, 0.02, 0.01, 0.006, 0.004, 0.003, 0.002, 0.002, 0.001, 0.001, 0.001, 0.001, 0.001],
      richnessMin: 8,
      brightnessMin: 6,
      brightnessMax: 44,
      highpassHz: 150
    },
    clarinet: {
      label: 'クラリネット',
      amps: [0, 1.0, 0.12, 0.68, 0.09, 0.42, 0.07, 0.24, 0.05, 0.14, 0.04, 0.08, 0.03, 0.05, 0.02, 0.03, 0.02],
      richnessMin: 26,
      brightnessMin: 20,
      brightnessMax: 72,
      highpassHz: 85
    },
    trumpet: {
      label: 'トランペット',
      amps: [0, 1.0, 0.85, 0.72, 0.56, 0.42, 0.30, 0.20, 0.13, 0.08, 0.05, 0.035, 0.025, 0.018, 0.014, 0.01, 0.008],
      richnessMin: 40,
      brightnessMin: 26,
      brightnessMax: 84,
      highpassHz: 95
    },
    horn: {
      label: 'ホルン',
      amps: [0, 1.0, 0.72, 0.48, 0.30, 0.17, 0.09, 0.05, 0.03, 0.02, 0.014, 0.01, 0.008, 0.006, 0.005, 0.004, 0.003],
      richnessMin: 28,
      brightnessMin: 18,
      brightnessMax: 66,
      highpassHz: 45
    },
    sax: {
      label: 'サックス',
      amps: [0, 1.0, 0.78, 0.60, 0.44, 0.30, 0.18, 0.11, 0.07, 0.045, 0.03, 0.02, 0.015, 0.01, 0.008, 0.006, 0.005],
      richnessMin: 34,
      brightnessMin: 24,
      brightnessMax: 78,
      highpassHz: 45
    },
    oboe: {
      label: 'オーボエ',
      amps: [0, 0.82, 1.0, 0.84, 0.62, 0.38, 0.22, 0.13, 0.08, 0.05, 0.03, 0.02, 0.014, 0.01, 0.008, 0.006, 0.005],
      richnessMin: 38,
      brightnessMin: 26,
      brightnessMax: 82,
      highpassHz: 140
    }
  });

  /**
   * 選択楽器のお手本倍音ガイド曲線（0..1 正規化、extractHarmonicsと同一dBスケール）を返す
   * @param {string} instrumentKey
   * @param {number} [maxOrder=16]
   * @returns {number[]}
   */
  function getProfileGuideLevels(instrumentKey, maxOrder = 16) {
    const prof = INSTRUMENT_PROFILES[instrumentKey] || INSTRUMENT_PROFILES.standard;
    const amps = prof.amps;
    let maxAmp = 0;
    for (let k = 1; k <= maxOrder; k += 1) {
      const a = amps[k] || 0;
      if (a > maxAmp) maxAmp = a;
    }
    if (maxAmp <= 0) maxAmp = 1;
    const levels = [];
    for (let k = 1; k <= maxOrder; k += 1) {
      const a = Math.max(1e-4, (amps[k] || 0.001) / maxAmp);
      const db = 20 * Math.log10(a);
      levels.push(clamp(harmonicDbToDisplayLevel(db), 0.02, 1, 0.02));
    }
    return levels;
  }

  /**
   * 指定された時系列スライスに対して線形ドリフト除去＋DFT周期性解析を行う
   * @param {Array<{ t: number, cents: number }>} pts
   * @param {number} minSpanMs
   * @param {number} minRegularity
   * @param {number} minCycles
   * @returns {{ active: boolean, rateHz: number, depthCents: number, regularity: number, depthRaw: number }}
   */
  function analyzeVibratoSlice(pts, minSpanMs, minRegularity, minCycles) {
    const empty = { active: false, rateHz: 0, depthCents: 0, regularity: 0, depthRaw: 0 };
    if (!Array.isArray(pts) || pts.length < 12) return empty;

    const t0 = pts[0].t;
    const tEnd = pts[pts.length - 1].t;
    const spanMs = tEnd - t0;
    if (spanMs < minSpanMs) return empty;

    // 等間隔 16ms (62.5Hz) へ線形リサンプリングして短窓でも十分な分解能を確保
    const stepMs = 16;
    const sampleCount = Math.floor(spanMs / stepMs) + 1;
    if (sampleCount < 22) return empty;

    const signal = new Float32Array(sampleCount);
    let srcIdx = 0;
    let sumY = 0;
    let sumXY = 0;
    for (let i = 0; i < sampleCount; i += 1) {
      const targetT = t0 + i * stepMs;
      while (srcIdx + 1 < pts.length && pts[srcIdx + 1].t < targetT) {
        srcIdx += 1;
      }
      const pA = pts[srcIdx];
      const pB = pts[Math.min(pts.length - 1, srcIdx + 1)];
      const dt = pB.t - pA.t;
      const alpha = dt > 0 ? Math.max(0, Math.min(1, (targetT - pA.t) / dt)) : 0;
      const val = pA.cents + (pB.cents - pA.cents) * alpha;
      signal[i] = val;
      sumY += val;
      sumXY += i * val;
    }

    // 最小二乗法で1次傾き（音程のドリフト／しゃくり）を除去し、純粋な周期揺れのみ抽出する
    const meanX = (sampleCount - 1) / 2;
    const meanY = sumY / sampleCount;
    const varX = (sampleCount * (sampleCount * sampleCount - 1)) / 12;
    const covXY = sumXY - sampleCount * meanX * meanY;
    const slope = varX > 1e-9 ? covXY / varX : 0;
    const intercept = meanY - slope * meanX;

    let energy = 0;
    for (let i = 0; i < sampleCount; i += 1) {
      signal[i] -= intercept + slope * i;
      energy += signal[i] * signal[i];
    }

    const rmsCents = Math.sqrt(energy / sampleCount);
    const depthRaw = Math.SQRT2 * rmsCents;
    if (depthRaw < 4.5 || depthRaw > 65 || energy < 1e-6) {
      return empty;
    }

    const sampleRateHz = 1000 / stepMs;
    let bestFreq = 0;
    let bestPowerRatio = 0;
    for (let freq = 4.0; freq <= 8.51; freq += 0.1) {
      const omega = (2 * Math.PI * freq) / sampleRateHz;
      let re = 0;
      let im = 0;
      for (let n = 0; n < sampleCount; n += 1) {
        const phase = omega * n;
        re += signal[n] * Math.cos(phase);
        im += signal[n] * Math.sin(phase);
      }
      const ratio = (2 * (re * re + im * im)) / (sampleCount * energy);
      if (ratio > bestPowerRatio) {
        bestPowerRatio = ratio;
        bestFreq = freq;
      }
    }

    const cycles = bestFreq * (spanMs / 1000);
    const regularity = clamp(bestPowerRatio, 0, 1, 0);
    return {
      active: cycles >= minCycles && regularity >= minRegularity,
      rateHz: Math.round(bestFreq * 10) / 10,
      depthCents: Math.round(depthRaw * 10) / 10,
      regularity,
      depthRaw
    };
  }

  /**
   * 直近履歴からビブラート（4.0〜8.5Hz の規則的なピッチ周期揺れ）を短窓(450ms)＋長窓(1200ms)で早期検出する
   * @param {Array<object>} recentHistory
   * @param {number} [nowMs=Date.now()]
   * @returns {{ active: boolean, rateHz: number, depthCents: number, regularity: number }}
   */
  function detectVibrato(recentHistory, nowMs = Date.now()) {
    const empty = { active: false, rateHz: 0, depthCents: 0, regularity: 0 };
    if (!Array.isArray(recentHistory) || recentHistory.length < 12) {
      return empty;
    }

    const cutoff = nowMs - VIBRATO_WINDOW_MS;
    const pts = [];
    let targetMidi = null;
    for (let i = recentHistory.length - 1; i >= 0; i -= 1) {
      const item = recentHistory[i];
      if (!item || item.t < cutoff) break;
      if (item.valid && Number.isFinite(item.cents)) {
        if (targetMidi === null) targetMidi = item.concertMidi;
        else if (item.concertMidi !== targetMidi) break;
        pts.push({ t: item.t, cents: item.cents });
      }
    }
    if (pts.length < 12) return empty;
    pts.reverse();

    const shortCutoff = nowMs - VIBRATO_SHORT_WINDOW_MS;
    const shortPts = pts.filter((p) => p.t >= shortCutoff);
    const shortRes = analyzeVibratoSlice(shortPts, 400, 0.54, 1.65);
    const longRes = analyzeVibratoSlice(pts, 750, 0.42, 2.5);

    if (longRes.active && shortRes.active) {
      return {
        active: true,
        rateHz: longRes.rateHz,
        depthCents: longRes.depthCents,
        regularity: longRes.regularity
      };
    }
    if (shortRes.active) {
      return {
        active: true,
        rateHz: shortRes.rateHz,
        depthCents: shortRes.depthCents,
        regularity: shortRes.regularity
      };
    }
    if (longRes.active && shortRes.depthRaw >= 4.5) {
      return {
        active: true,
        rateHz: longRes.rateHz,
        depthCents: longRes.depthCents,
        regularity: longRes.regularity
      };
    }
    return empty;
  }

  /**
   * 値を [min, max] の範囲へクランプする
   * @param {number} val
   * @param {number} min
   * @param {number} max
   * @param {number} fallback
   * @returns {number}
   */
  function clamp(val, min, max, fallback) {
    if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
    return Math.max(min, Math.min(max, val));
  }

  /**
   * 3点 (yPrev, yCur, yNext) に対する放物線補間の頂点オフセット (-0.5..+0.5) を求める
   * @param {number} yPrev
   * @param {number} yCur
   * @param {number} yNext
   * @returns {number}
   */
  function parabolicOffset(yPrev, yCur, yNext) {
    const denom = 2 * (yPrev - 2 * yCur + yNext);
    if (!Number.isFinite(denom) || Math.abs(denom) < 1e-12) return 0;
    const shift = (yPrev - yNext) / denom;
    return Math.max(-0.5, Math.min(0.5, shift));
  }

  /**
   * 2次バターワースHPF(Q=0.707)による周波数fの減衰量を補正dB(正値)として返す（最大+12dBで頭打ち）
   * @param {number} freq
   * @param {number} cutoffHz
   * @returns {number}
   */
  function hpfCompensationDb(freq, cutoffHz) {
    if (!Number.isFinite(freq) || freq <= 0 || !Number.isFinite(cutoffHz) || cutoffHz <= 0) {
      return 0;
    }
    const r = freq / cutoffHz;
    const r2 = r * r;
    const mag = r2 / Math.sqrt(1 + r2 * r2);
    return Math.min(12, Math.max(0, -20 * Math.log10(Math.max(mag, 1e-6))));
  }

  /**
   * 基準ピークからの相対dBを視認性とダイナミクスを両立する0..1表示スケールへ変換する
   * 振幅の0.55乗圧縮により、-12dBが約47%・-24dBが約22%となり高次倍音の過大膨張を防ぐ
   * @param {number} diffFromMaxDb
   * @returns {number}
   */
  function harmonicDbToDisplayLevel(diffFromMaxDb) {
    if (!Number.isFinite(diffFromMaxDb) || diffFromMaxDb <= -48) return 0;
    const linAmp = Math.pow(10, Math.min(0, diffFromMaxDb) / 20);
    return clamp(Math.pow(linAmp, 0.55), 0, 1, 0);
  }

  // YIN解析用スクラッチバッファ（毎フレームのGC回避のため必要長以上を確保して使い回す）
  const yinScratch = {
    dec: new Float32Array(0),
    cmndf: new Float32Array(0),
    err: new Float32Array(0)
  };
  function getScratch(key, len) {
    if (yinScratch[key].length < len) {
      yinScratch[key] = new Float32Array(len);
    }
    return yinScratch[key];
  }

  /**
   * 高速2段階YINアルゴリズムで時間領域信号から基音周波数(Hz)と明瞭度を検出する
   * @param {Float32Array|number[]} samples - 時間領域波形（-1.0〜+1.0）
   * @param {number} sampleRate
   * @param {object} [options]
   * @param {number} [options.minFreq=32]
   * @param {number} [options.maxFreq=2150]
   * @param {number} [options.threshold=0.14]
   * @param {number} [options.noiseGateDb=-52]
   * @returns {{ freq: number|null, clarity: number, rmsDb: number }}
   */
  function detectPitchYin(samples, sampleRate, options = {}) {
    const minFreq = clamp(options.minFreq, 20, 500, 32);
    const maxFreq = clamp(options.maxFreq, 200, 5000, 2150);
    const threshold = clamp(options.threshold, 0.05, 0.35, 0.14);
    const noiseGateDb = clamp(options.noiseGateDb, -90, -10, -36);

    if (!samples || samples.length < 512 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
      return { freq: null, clarity: 0, rmsDb: -100, peakAmp: 0 };
    }

    // 最新ウィンドウ（最大4096サンプル）を切り出してレイテンシと計算量を最適化
    const winLen = Math.min(4096, samples.length);
    const offset = samples.length - winLen;

    let sumSq = 0;
    let mean = 0;
    let peakAmp = 0;
    for (let i = 0; i < winLen; i += 1) {
      const s = samples[offset + i];
      const absS = Math.abs(s);
      if (absS > peakAmp) peakAmp = absS;
      mean += s;
      sumSq += s * s;
    }
    mean /= winLen;
    // DCオフセット成分を差し引いた実効RMSを算出
    const acVar = Math.max(0, sumSq / winLen - mean * mean);
    const rms = Math.sqrt(acVar);
    const rmsDb = 20 * Math.log10(Math.max(rms, 1e-7));

    if (rmsDb < noiseGateDb || rms < 1e-5) {
      return { freq: null, clarity: 0, rmsDb, peakAmp };
    }

    // 段階1：2倍間引き（移動平均LPF兼用）の最新側サンプルを使って高速CMNDF粗探索
    const n2 = Math.floor(winLen / 2);
    const sr2 = sampleRate * 0.5;
    const decimated = getScratch('dec', n2);
    for (let i = 0; i < n2; i += 1) {
      decimated[i] = 0.5 * (samples[offset + i * 2] + samples[offset + i * 2 + 1]) - mean;
    }

    const w2 = Math.min(768, Math.floor(n2 * 0.5));
    const tauMin2 = Math.max(2, Math.floor(sr2 / (maxFreq * 1.25)));
    const tauMax2 = Math.min(n2 - w2 - 1, Math.ceil(sr2 / (minFreq * 0.9)));
    if (tauMax2 <= tauMin2 + 2) {
      return { freq: null, clarity: 0, rmsDb, peakAmp };
    }

    const s2 = Math.max(0, n2 - w2 - 1 - tauMax2);
    const cmndf = getScratch('cmndf', tauMax2 + 1);
    cmndf[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= tauMax2; tau += 1) {
      let diff = 0;
      for (let j = 0; j < w2; j += 1) {
        const d = decimated[s2 + j] - decimated[s2 + j + tau];
        diff += d * d;
      }
      runningSum += diff;
      cmndf[tau] = runningSum > 1e-12 ? (diff * tau) / runningSum : 1;
    }

    let tauCoarse = -1;
    let minCmndf = 1;
    let minTau = tauMin2;

    for (let tau = tauMin2; tau <= tauMax2; tau += 1) {
      const v = cmndf[tau];
      if (v < minCmndf) {
        minCmndf = v;
        minTau = tau;
      }
      if (v < threshold) {
        let localTau = tau;
        while (localTau + 1 <= tauMax2 && cmndf[localTau + 1] < cmndf[localTau]) {
          localTau += 1;
        }
        tauCoarse = localTau;
        minCmndf = cmndf[localTau];
        break;
      }
    }

    if (tauCoarse === -1) {
      if (minCmndf <= 0.20) {
        tauCoarse = minTau;
      } else {
        return { freq: null, clarity: Math.max(0, 1 - minCmndf), rmsDb, peakAmp };
      }
    }

    // 段階2：原サンプルレート上の最新側区間でエネルギー正規化差関数を再評価＆放物線補間
    const wFull = Math.min(1536, Math.floor(winLen * 0.5));
    const tauCenter = tauCoarse * 2;
    const lo = Math.max(4, tauCenter - 6);
    const hi = Math.min(winLen - wFull - 1, tauCenter + 6);
    if (hi <= lo + 1) {
      const approxFreq = sr2 / tauCoarse;
      return { freq: approxFreq, clarity: clamp(1 - minCmndf, 0, 1, 0), rmsDb, peakAmp };
    }

    const sFull = Math.max(0, winLen - wFull - 1 - hi);
    const errLen = hi - lo + 1;
    const errNorm = getScratch('err', errLen);
    let bestIdx = 0;
    let bestErr = Infinity;

    for (let tau = lo; tau <= hi; tau += 1) {
      let diffSum = 0;
      let energySum = 0;
      for (let j = 0; j < wFull; j += 1) {
        const a = samples[offset + sFull + j] - mean;
        const b = samples[offset + sFull + j + tau] - mean;
        const d = a - b;
        diffSum += d * d;
        energySum += a * a + b * b;
      }
      const norm = energySum > 1e-12 ? diffSum / energySum : 1;
      const idx = tau - lo;
      errNorm[idx] = norm;
      if (norm < bestErr) {
        bestErr = norm;
        bestIdx = idx;
      }
    }

    let tauRefined = lo + bestIdx;
    if (bestIdx > 0 && bestIdx < errLen - 1) {
      tauRefined += parabolicOffset(
        errNorm[bestIdx - 1],
        errNorm[bestIdx],
        errNorm[bestIdx + 1]
      );
    }

    const freq = tauRefined > 0 ? sampleRate / tauRefined : null;
    if (!freq || !Number.isFinite(freq) || freq < minFreq * 0.9 || freq > maxFreq * 1.05) {
      return { freq: null, clarity: 0, rmsDb, peakAmp };
    }

    // 粗探索CMNDFと精細正規化誤差の双方から明瞭度を算出し、非周期雑音を厳格に除外する
    const refinedClarity = clamp(1 - Math.min(minCmndf, bestErr * 1.4), 0, 1, 0);
    if (refinedClarity < 0.78 || bestErr > 0.22) {
      return {
        freq: null,
        clarity: refinedClarity,
        rmsDb,
        peakAmp
      };
    }

    return {
      freq,
      clarity: refinedClarity,
      rmsDb,
      peakAmp
    };
  }

  /**
   * FFT振幅スペクトル(dB)から基音f0に対する第1〜maxOrder倍音を抽出する（必要に応じてHPF減衰を逆補正）
   * @param {Float32Array|number[]} freqDataDb
   * @param {number} sampleRate
   * @param {number} fftSize
   * @param {number|null} f0
   * @param {number} [maxOrder=16]
   * @param {object} [options]
   * @param {number} [options.hpfHz=0] - マイク入力HPFのカットオフ周波数(Hz)
   * @returns {Array<object>}
   */
  function extractHarmonics(freqDataDb, sampleRate, fftSize, f0, maxOrder = 16, options = {}) {
    const hpfHz = Number.isFinite(options.hpfHz) ? options.hpfHz : 0;
    const result = [];
    if (
      !freqDataDb ||
      freqDataDb.length === 0 ||
      !Number.isFinite(f0) ||
      f0 <= 0 ||
      !Number.isFinite(sampleRate) ||
      !Number.isFinite(fftSize)
    ) {
      for (let k = 1; k <= maxOrder; k += 1) {
        const semi = Math.round(12 * Math.log2(k));
        result.push({
          order: k,
          targetFreq: 0,
          peakFreq: 0,
          db: -100,
          relToFundDb: k === 1 ? 0 : -100,
          linAmp: 0,
          relLevel: 0,
          semitoneOffset: semi,
          theoreticalCents: 1200 * Math.log2(k) - semi * 100
        });
      }
      return result;
    }

    const nyquistLimit = sampleRate * 0.45;
    const binHz = sampleRate / fftSize;
    let maxPeakDb = -100;

    for (let k = 1; k <= maxOrder; k += 1) {
      const targetFreq = k * f0;
      const semi = Math.round(12 * Math.log2(k));
      const theoreticalCents = 1200 * Math.log2(k) - semi * 100;

      if (targetFreq >= nyquistLimit) {
        result.push({
          order: k,
          targetFreq,
          peakFreq: targetFreq,
          db: -100,
          relToFundDb: -100,
          linAmp: 0,
          relLevel: 0,
          semitoneOffset: semi,
          theoreticalCents
        });
        continue;
      }

      const centerBin = targetFreq / binHz;
      const radius = Math.max(1, Math.min(4, Math.round(centerBin * 0.025)));
      const bStart = Math.max(1, Math.floor(centerBin - radius));
      const bEnd = Math.min(freqDataDb.length - 2, Math.ceil(centerBin + radius));

      let peakBin = Math.max(1, Math.min(freqDataDb.length - 2, Math.round(centerBin)));
      let peakDb = -100;
      for (let b = bStart; b <= bEnd; b += 1) {
        const raw = freqDataDb[b];
        const v = Number.isFinite(raw) ? raw : -100;
        if (v > peakDb) {
          peakDb = v;
          peakBin = b;
        }
      }

      // 隣接ビンより高いピークなら放物線補間で精密周波数・dBを推定
      const dbL = Number.isFinite(freqDataDb[peakBin - 1]) ? freqDataDb[peakBin - 1] : -100;
      const dbC = Number.isFinite(freqDataDb[peakBin]) ? freqDataDb[peakBin] : -100;
      const dbR = Number.isFinite(freqDataDb[peakBin + 1]) ? freqDataDb[peakBin + 1] : -100;
      let interpShift = 0;
      let interpDb = dbC;
      if (dbC > dbL && dbC > dbR) {
        // 放物線極大点では shift = -p 方向になるよう反転した符号で計算
        const denom = 2 * (dbL - 2 * dbC + dbR);
        if (Math.abs(denom) > 1e-12) {
          interpShift = Math.max(-0.5, Math.min(0.5, (dbL - dbR) / denom));
          interpDb = dbC - 0.25 * (dbL - dbR) * interpShift;
        }
      }

      if (interpDb > -99.5 && hpfHz > 0) {
        interpDb += hpfCompensationDb(targetFreq, hpfHz);
      }

      if (interpDb > maxPeakDb) {
        maxPeakDb = interpDb;
      }

      result.push({
        order: k,
        targetFreq,
        peakFreq: (peakBin + interpShift) * binHz,
        db: interpDb,
        relToFundDb: 0,
        linAmp: 0,
        relLevel: 0,
        semitoneOffset: semi,
        theoreticalCents
      });
    }

    const h1Db = result[0] ? result[0].db : -100;
    for (let i = 0; i < result.length; i += 1) {
      const h = result[i];
      if (h.db <= -99.5 || maxPeakDb <= -95) {
        h.linAmp = 0;
        h.relLevel = 0;
        h.relToFundDb = h.order === 1 ? 0 : -100;
      } else {
        h.relToFundDb = h.db - h1Db;
        const diffFromMax = h.db - maxPeakDb;
        h.linAmp = Math.pow(10, diffFromMax / 20);
        // 振幅の0.55乗カーブで表示し、弱い高次倍音が過大に膨らむのを防ぐ
        h.relLevel = harmonicDbToDisplayLevel(diffFromMax);
      }
    }

    return result;
  }

  /**
   * 抽出済み倍音列・明瞭度・履歴から吹奏楽向けの音色4指標を計算する
   * @param {Array<object>} harmonics
   * @param {number} clarity
   * @param {Array<object>} [recentHistory=[]]
   * @param {number} [nowMs=Date.now()]
   * @returns {object}
   */
  function computeTimbreMetrics(harmonics, clarity, recentHistory = [], nowMs = Date.now()) {
    let sumAmp = 0;
    let weightedOrder = 0;
    let totalEnergy = 0;
    let upperEnergy = 0;
    let oddEnergy = 0;
    let evenEnergy = 0;

    if (Array.isArray(harmonics)) {
      const limit = Math.min(12, harmonics.length);
      for (let i = 0; i < limit; i += 1) {
        const h = harmonics[i];
        const amp = h && Number.isFinite(h.linAmp) ? h.linAmp : 0;
        const e = amp * amp;
        sumAmp += amp;
        weightedOrder += h.order * amp;
        totalEnergy += e;
        if (h.order >= 2) {
          upperEnergy += e;
          if (h.order % 2 === 1) {
            oddEnergy += e;
          } else {
            evenEnergy += e;
          }
        }
      }
    }

    const hasTone = sumAmp > 1e-6 && totalEnergy > 1e-9;
    const centroidOrder = hasTone ? weightedOrder / sumAmp : 1;
    const brightness = hasTone ? clamp(((centroidOrder - 1.0) / 4.2) * 100, 0, 100, 0) : 0;

    let brightnessLabel = '待機中';
    if (hasTone) {
      if (brightness < 30) brightnessLabel = '柔らか / 暗め';
      else if (brightness <= 65) brightnessLabel = '芯あり / 均整';
      else brightnessLabel = '明るめ / 硬め';
    }

    const upperRatio = hasTone ? upperEnergy / totalEnergy : 0;
    const richness = hasTone ? clamp(Math.sqrt(upperRatio) * 100, 0, 100, 0) : 0;
    let richnessLabel = '待機中';
    if (hasTone) {
      if (richness < 28) richnessLabel = '純音的 / 控えめ';
      else if (richness <= 62) richnessLabel = '標準的倍音';
      else richnessLabel = '豊かな倍音';
    }

    const overtoneTotal = oddEnergy + evenEnergy;
    const oddPct = overtoneTotal > 1e-7 ? clamp((oddEnergy / overtoneTotal) * 100, 0, 100, 50) : 50;
    let oddEvenLabel = '待機中';
    if (hasTone) {
      if (oddPct < 38) oddEvenLabel = '偶数倍音優位';
      else if (oddPct <= 62) oddEvenLabel = '奇偶バランス';
      else oddEvenLabel = '奇数倍音優位';
    }

    const clarityPct = hasTone ? Math.round(clamp(clarity * 100, 0, 100, 0)) : 0;

    // ビブラート自動計測（音程の意図的な周期揺れを検出し、安定誤減点を防ぐ）
    const vibrato = hasTone ? detectVibrato(recentHistory, nowMs) : {
      active: false,
      rateHz: 0,
      depthCents: 0,
      regularity: 0
    };

    // 直近1.5秒間の有効サンプルからピッチ安定度（セント標準偏差）＋音量安定度（dB標準偏差）を計算
    let pitchStdDevCents = 0;
    let volumeStdDevDb = 0;
    let pitchStabilityPct = hasTone ? clarityPct : 0;
    let volumeStabilityPct = hasTone ? 100 : 0;
    let stabilityPct = hasTone ? clarityPct : 0;

    if (Array.isArray(recentHistory) && recentHistory.length > 0) {
      const cutoff = nowMs - STABILITY_WINDOW_MS;
      const vals = [];
      const rmsVals = [];
      let prevMidi = null;
      for (let i = recentHistory.length - 1; i >= 0; i -= 1) {
        const item = recentHistory[i];
        if (!item || item.t < cutoff) break;
        if (item.valid && Number.isFinite(item.cents)) {
          if (prevMidi !== null && item.concertMidi !== prevMidi) break;
          prevMidi = item.concertMidi;
          vals.push(item.cents);
          if (Number.isFinite(item.rmsDb) && item.rmsDb > -90) {
            rmsVals.push(item.rmsDb);
          }
        }
      }
      if (vals.length >= 4) {
        const avg = vals.reduce((acc, v) => acc + v, 0) / vals.length;
        const variance = vals.reduce((acc, v) => acc + (v - avg) * (v - avg), 0) / vals.length;
        pitchStdDevCents = Math.sqrt(variance);
        pitchStabilityPct = Math.round(clamp(100 - pitchStdDevCents * 6.5, 0, 100, 0));

        if (rmsVals.length >= 4) {
          const rmsAvg = rmsVals.reduce((acc, v) => acc + v, 0) / rmsVals.length;
          const rmsVar =
            rmsVals.reduce((acc, v) => acc + (v - rmsAvg) * (v - rmsAvg), 0) / rmsVals.length;
          volumeStdDevDb = Math.sqrt(rmsVar);
          volumeStabilityPct = Math.round(
            clamp(100 - Math.max(0, volumeStdDevDb - 0.6) * 14, 0, 100, 100)
          );
        }

        // 規則的なビブラートが乗っており音量が安定している場合は、周期揺れによるピッチ減点を補正する
        if (vibrato.active && volumeStabilityPct >= 70) {
          pitchStabilityPct = Math.max(
            pitchStabilityPct,
            Math.round(75 + vibrato.regularity * 22)
          );
        }

        stabilityPct = Math.round(
          Math.min(pitchStabilityPct, volumeStabilityPct) * 0.65 +
            (pitchStabilityPct + volumeStabilityPct) * 0.5 * 0.35
        );
      }
    }

    const clarityStabilityPct = hasTone
      ? Math.round(clarityPct * 0.45 + stabilityPct * 0.55)
      : 0;
    let stabilityLabel = '待機中';
    if (hasTone) {
      if (clarityStabilityPct >= 80) stabilityLabel = '極めて安定';
      else if (clarityStabilityPct >= 55) stabilityLabel = '安定';
      else stabilityLabel = '揺れ / ノイズ多';
    }

    return {
      hasTone,
      centroidOrder,
      brightness: Math.round(brightness),
      brightnessLabel,
      richness: Math.round(richness),
      richnessLabel,
      oddPct: Math.round(oddPct),
      oddEvenLabel,
      clarityPct,
      pitchStabilityPct,
      volumeStabilityPct,
      stabilityPct,
      clarityStabilityPct,
      stabilityLabel,
      pitchStdDevCents,
      volumeStdDevDb,
      vibrato
    };
  }

  /**
   * 検出周波数から目標音名・記譜音名・音律考慮済み目標周波数・偏差セントを算出する
   * @param {number|null} freq
   * @param {object} [options]
   * @returns {object|null}
   */
  function evaluateTargetPitch(freq, options = {}) {
    if (!Number.isFinite(freq) || freq <= 0) return null;

    const a4Pitch = clamp(options.a4Pitch, 415, 466, 442);
    const transpose = Number.isFinite(options.transpose) ? options.transpose : 0;
    const temperament = options.temperament === 'equal' ? 'equal' : 'pure';
    const pureRootMode = options.pureRootMode === 'key' ? 'key' : 'auto';
    const pureRootPc = ((Number.isFinite(options.pureRootPc) ? options.pureRootPc : 0) % 12 + 12) % 12;
    const pureKeyScale = options.pureKeyScale === 'minor' ? 'minor' : 'major';

    const floatConcertMidi = 69 + 12 * Math.log2(freq / a4Pitch);
    const concertMidi = Math.round(floatConcertMidi);
    const writtenMidi = concertMidi - transpose;
    const concertPc = ((concertMidi % 12) + 12) % 12;

    const equalFreq = a4Pitch * Math.pow(2, (concertMidi - 69) / 12);
    let pureOffsetCents = 0;
    let modeLabel = '12平均律';

    if (temperament === 'pure' && pureRootMode === 'key') {
      if (HD.Temperament && typeof HD.Temperament.getPureKeyCentOffset === 'function') {
        pureOffsetCents = HD.Temperament.getPureKeyCentOffset(concertPc, pureRootPc, pureKeyScale);
      }
      const rootNames = (HD.Temperament && HD.Temperament.NOTE_NAMES_FLAT) || ['C'];
      const keyName = `${rootNames[pureRootPc] || 'C'}${pureKeyScale === 'minor' ? 'm' : ''}`;
      modeLabel = `純正 KEY:${keyName}`;
    } else if (temperament === 'pure') {
      modeLabel = '純正 AUTO (単音±0c)';
    }

    const targetFreq = equalFreq * Math.pow(2, pureOffsetCents / 1200);
    const cents = 1200 * Math.log2(freq / targetFreq);

    const writtenNote = HD.NoteUtil
      ? HD.NoteUtil.midiToNoteName(writtenMidi)
      : `M${writtenMidi}`;
    const concertNote = HD.NoteUtil
      ? HD.NoteUtil.midiToNoteName(concertMidi)
      : `M${concertMidi}`;

    return {
      freq,
      targetFreq,
      cents,
      pureOffsetCents,
      concertMidi,
      writtenMidi,
      writtenNote,
      concertNote,
      modeLabel
    };
  }

  /**
   * 立ち上がりゼロクロス同期で時間領域波形を切り出す（静止オシロスコープ用）
   * @param {Float32Array} timeData
   * @param {number} sampleRate
   * @param {number|null} f0
   * @param {number} [targetCycles=2.5]
   * @returns {Float32Array}
   */
  function extractTriggeredWaveform(timeData, sampleRate, f0, targetCycles = 2.5) {
    if (!timeData || timeData.length === 0) return new Float32Array(0);
    const total = timeData.length;

    if (!Number.isFinite(f0) || f0 <= 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
      const span = Math.min(256, total);
      const start = Math.max(0, Math.floor((total - span) * 0.5));
      return timeData.subarray(start, start + span);
    }

    const periodSamples = sampleRate / f0;
    const windowSamples = Math.max(
      48,
      Math.min(Math.floor(total * 0.75), Math.round(periodSamples * targetCycles))
    );

    const searchEnd = total - windowSamples - 1;
    const searchStart = Math.max(1, Math.min(searchEnd - 1, Math.floor(total * 0.35)));
    let triggerIdx = Math.max(0, Math.floor(total * 0.35));

    // DC成分を差し引いた立ち上がりゼロクロス点を探索（振幅の安定した開始点）
    let mean = 0;
    for (let i = searchStart; i < Math.min(total, searchStart + Math.ceil(periodSamples * 2)); i += 1) {
      mean += timeData[i];
    }
    const avgCount = Math.max(1, Math.min(total, searchStart + Math.ceil(periodSamples * 2)) - searchStart);
    mean /= avgCount;

    const scanLimit = Math.min(searchEnd, searchStart + Math.ceil(periodSamples * 2) + 8);
    for (let i = searchStart + 1; i <= scanLimit; i += 1) {
      if (timeData[i - 1] <= mean && timeData[i] > mean) {
        triggerIdx = i;
        break;
      }
    }

    if (triggerIdx + windowSamples > total) {
      triggerIdx = Math.max(0, total - windowSamples);
    }
    return timeData.subarray(triggerIdx, triggerIdx + windowSamples);
  }

  /**
   * 音程・安定度・響き・ビブラートの4項目○△×診断と総合一言判定を生成する
   * @param {object|null} target
   * @param {object} metrics
   * @param {number} [tolerance=5]
   * @param {object} [options]
   * @param {string} [options.instrument='standard']
   * @returns {object}
   */
  function evaluateToneDiagnosis(target, metrics, tolerance = 5, options = {}) {
    const tol = clamp(tolerance, 1, 20, 5);
    if (!target || !metrics || !metrics.hasTone) {
      return {
        state: 'idle',
        summary: '音を鳴らすと自動で判定します',
        items: {
          pitch: { level: 'idle', mark: '—', text: '待機中' },
          stability: { level: 'idle', mark: '—', text: '待機中' },
          tone: { level: 'idle', mark: '—', text: '待機中' },
          vibrato: { level: 'idle', mark: '—', text: 'なし' }
        }
      };
    }

    const prof = INSTRUMENT_PROFILES[options.instrument] || INSTRUMENT_PROFILES.standard;
    const vib = metrics.vibrato && metrics.vibrato.active ? metrics.vibrato : null;

    // 1. 音程判定
    const cents = target.cents;
    const absC = Math.abs(cents);
    let pitchItem;
    if (absC <= tol) {
      pitchItem = { level: 'good', mark: '◎', text: 'ぴったり' };
    } else if (absC <= 15) {
      pitchItem = {
        level: 'warn',
        mark: cents > 0 ? '▲' : '▼',
        text: cents > 0 ? 'やや高め' : 'やや低め'
      };
    } else {
      pitchItem = {
        level: 'bad',
        mark: cents > 0 ? '▲' : '▼',
        text: cents > 0 ? '高め' : '低め'
      };
    }

    // 2. 安定判定（音程揺れ＋音量ブレ＋ビブラート配慮）
    const pitchStab = Number.isFinite(metrics.pitchStabilityPct)
      ? metrics.pitchStabilityPct
      : metrics.stabilityPct;
    const volStab = Number.isFinite(metrics.volumeStabilityPct)
      ? metrics.volumeStabilityPct
      : 100;
    const volShaky = volStab < 75;
    const pitchShaky = pitchStab < 75;

    let stabilityItem;
    let stabilitySummary = '〜 音程が揺れています';
    if (metrics.stabilityPct >= 75) {
      stabilityItem = {
        level: 'good',
        mark: '◎',
        text: vib ? '安定したビブ' : '息が安定'
      };
    } else {
      const isWarn = metrics.stabilityPct >= 50;
      const level = isWarn ? 'warn' : 'bad';
      const mark = isWarn ? '△' : '×';

      if (volShaky && !pitchShaky) {
        stabilityItem = {
          level,
          mark,
          text: isWarn ? '音量がやや揺れ' : '音量にムラあり'
        };
        stabilitySummary = isWarn ? '〜 音量がやや揺れています' : '〜 音量が不安定です';
      } else if (volShaky && pitchShaky) {
        stabilityItem = {
          level,
          mark,
          text: isWarn ? '音程・音量が揺れ' : '音程・音量が不安定'
        };
        stabilitySummary = '〜 音程・音量が揺れています';
      } else {
        stabilityItem = {
          level,
          mark,
          text: isWarn ? 'やや揺れ' : '不安定'
        };
        stabilitySummary = '〜 音程が揺れています';
      }
    }

    // 3. 響き（選択楽器の適正範囲も踏まえた倍音・明瞭度判定）
    let toneItem;
    let toneCause = 'ok';
    if (metrics.clarityPct < 72) {
      toneItem = { level: 'warn', mark: '△', text: '息漏れ・雑音多め' };
      toneCause = 'airy';
    } else if (metrics.richness < prof.richnessMin && metrics.brightness < prof.brightnessMin) {
      toneItem = { level: 'warn', mark: '△', text: 'こもり気味' };
      toneCause = 'dark';
    } else if (metrics.brightness > prof.brightnessMax) {
      toneItem = { level: 'warn', mark: '△', text: '硬め・鋭い' };
      toneCause = 'bright';
    } else {
      toneItem = { level: 'good', mark: '◎', text: '芯があり豊か' };
    }

    // 4. ビブラート表示アイテム
    const vibratoItem = vib
      ? {
          level: 'good',
          mark: '∿',
          text: `${vib.rateHz.toFixed(1)}Hz ±${Math.round(vib.depthCents)}c`
        }
      : { level: 'idle', mark: '—', text: 'なし' };

    // 総合ステータスと最優先の一言判定
    let overallState = 'good';
    if (pitchItem.level === 'bad' || stabilityItem.level === 'bad') {
      overallState = 'bad';
    } else if (
      pitchItem.level === 'warn' ||
      stabilityItem.level === 'warn' ||
      toneItem.level === 'warn'
    ) {
      overallState = 'warn';
    }

    let summary = '◎ 良い響き・安定した音程です';
    if (pitchItem.level !== 'good') {
      summary = cents > 0 ? '▲ 音程が高めです' : '▼ 音程が低めです';
    } else if (stabilityItem.level !== 'good') {
      summary = stabilitySummary;
    } else if (toneCause === 'airy') {
      summary = '△ 息漏れが多めです';
    } else if (toneCause === 'dark') {
      summary = '△ こもり気味です';
    } else if (toneCause === 'bright') {
      summary = '△ 鋭く硬めです';
    }

    return {
      state: overallState,
      summary,
      items: {
        pitch: pitchItem,
        stability: stabilityItem,
        tone: toneItem,
        vibrato: vibratoItem
      }
    };
  }

  /**
   * リアルタイム音色アナライザーエンジン
   */
  class AnalyzerEngine {
    /**
     * @param {object} audioEngine - HD.AudioEngine インスタンス
     * @param {object} [options]
     * @param {number} [options.micGainDb=0]
     * @param {number} [options.noiseGateDb=-52]
     * @param {number} [options.smoothing=70]
     * @param {() => void} [options.onStateChange]
     */
    constructor(audioEngine, options = {}) {
      this.audioEngine = audioEngine;
      this.onStateChange = options.onStateChange || function () {};

      this.settings = {
        micGainDb: clamp(options.micGainDb, -30, 18, DEFAULT_ANALYZER_SETTINGS.micGainDb),
        noiseGateDb: clamp(options.noiseGateDb, -64, -16, DEFAULT_ANALYZER_SETTINGS.noiseGateDb),
        smoothing: clamp(options.smoothing, 20, 90, DEFAULT_ANALYZER_SETTINGS.smoothing)
      };
      this.instrument = INSTRUMENT_PROFILES[options.instrument] ? options.instrument : 'standard';

      this.source = 'synth'; // 'mic' | 'synth'
      this.micActive = false;
      this.micError = null; // null | 'insecure_context' | 'permission_denied' | 'not_found' | 'unsupported'
      this.micErrorDetail = '';

      this.ctx = null;
      this.analyser = null;
      this.micHighpass = null;
      this.micGainNode = null;
      this.micStream = null;
      this.micSourceNode = null;
      this.synthTapConnected = false;

      // 毎フレームのGCスパイクを防ぐ固定長解析バッファ
      this.timeBuf = new Float32Array(FFT_SIZE);
      this.freqBuf = new Float32Array(FFT_SIZE / 2);
      this.silentWave = new Float32Array(256);
      this.emptySpecBuf = new Float32Array(FFT_SIZE / 2);
      this.emptySpecBuf.fill(-100);

      this.history = [];
      this.frozenSnapshot = null;
      this.lastFrame = null;
      this.inTuneHoldMs = 0;
      this.lastSampleTimeMs = null;
      this.smoothedCents = null;

      // 雑音誤反応防止用のシュミットトリガー＋アタック/リリースデバウンス状態
      this.gateOpen = false;
      this.onsetStreak = 0;
      this.onsetMidi = null;
      this.silentMs = 0;
      this.heldTarget = null;
      this.heldHarmonics = null;
      this.heldMetrics = null;
      this.heldWaveform = this.silentWave;

      // 最大20秒PCM録音＆ループ再生状態
      this.recorderNode = null;
      this.recorderSilentSink = null;
      this.recSourceConnected = null; // null | 'mic' | 'synth'
      this.playGainNode = null;
      this.recording = {
        isRecording: false,
        isPlaying: false,
        sampleRate: 48000,
        chunks: [],
        totalSamples: 0,
        buffer: null,
        playSource: null,
        playStartedAtCtx: 0,
        playOffsetSec: 0,
        playbackRate: 1.0,
        hpfHz: 0
      };
    }

    /**
     * AudioContextとAnalyserNodeを初期化する（destinationへは絶対に接続しない）
     * @returns {boolean}
     */
    _ensureAnalyser() {
      if (!this.audioEngine) return false;
      const tap = this.audioEngine.getAnalysisTap();
      if (!tap || !tap.ctx) return false;

      if (this.ctx !== tap.ctx || !this.analyser) {
        this.ctx = tap.ctx;
        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = FFT_SIZE;
        this.analyser.minDecibels = -100;
        this.analyser.maxDecibels = -10;
        this.analyser.smoothingTimeConstant = this.settings.smoothing / 100;

        const prof = INSTRUMENT_PROFILES[this.instrument] || INSTRUMENT_PROFILES.standard;
        this.micHighpass = this.ctx.createBiquadFilter();
        this.micHighpass.type = 'highpass';
        this.micHighpass.frequency.value = prof.highpassHz;
        this.micHighpass.Q.value = 0.707;

        this.micGainNode = this.ctx.createGain();
        this.micGainNode.gain.value = Math.pow(10, this.settings.micGainDb / 20);
        this.micHighpass.connect(this.micGainNode);
        this.micGainNode.connect(this.analyser);
        this.synthTapConnected = false;

        this.playGainNode = this.ctx.createGain();
        this.playGainNode.gain.value = 0.95;
        this.playGainNode.connect(this.ctx.destination);
      }

      if (
        this.source === 'synth' &&
        !this.recording.isPlaying &&
        tap.sourceNode &&
        !this.synthTapConnected
      ) {
        try {
          tap.sourceNode.connect(this.analyser);
          this.synthTapConnected = true;
        } catch (_) {
          // 既に接続済みの場合は無視
        }
      }
      return true;
    }

    /**
     * 設定値を更新する（ゲイン・ノイズゲート・スムージング）
     * @param {object} partial
     */
    updateSettings(partial = {}) {
      if (typeof partial.micGainDb === 'number') {
        this.settings.micGainDb = clamp(partial.micGainDb, -30, 18, this.settings.micGainDb);
        if (this.micGainNode && this.ctx) {
          const linear = Math.pow(10, this.settings.micGainDb / 20);
          this.micGainNode.gain.setTargetAtTime(linear, this.ctx.currentTime, 0.02);
        }
      }
      if (typeof partial.noiseGateDb === 'number') {
        this.settings.noiseGateDb = clamp(partial.noiseGateDb, -64, -16, this.settings.noiseGateDb);
      }
      if (typeof partial.smoothing === 'number') {
        this.settings.smoothing = clamp(partial.smoothing, 20, 90, this.settings.smoothing);
        if (this.analyser) {
          this.analyser.smoothingTimeConstant = this.settings.smoothing / 100;
        }
      }
    }

    /**
     * 選択楽器に応じてマイク低域カット(HPF)周波数を切り替える
     * @param {string} instrumentKey
     * @returns {number} 適用されたカットオフ周波数(Hz)
     */
    setInstrument(instrumentKey) {
      const key = INSTRUMENT_PROFILES[instrumentKey] ? instrumentKey : 'standard';
      this.instrument = key;
      const hz = INSTRUMENT_PROFILES[key].highpassHz;
      if (this.micHighpass && this.micHighpass.frequency) {
        if (this.ctx && typeof this.micHighpass.frequency.setTargetAtTime === 'function') {
          this.micHighpass.frequency.setTargetAtTime(hz, this.ctx.currentTime, 0.02);
        } else {
          this.micHighpass.frequency.value = hz;
        }
      }
      return hz;
    }

    /**
     * 内蔵音源モニターへ接続を切り替える（マイクを解放し、file:///環境でも動作可能）
     */
    useSynthSource() {
      this.stopPlayback(true);
      this.stopMic(true);
      this.source = 'synth';
      this.micError = null;
      this.micErrorDetail = '';
      if (this.audioEngine && this.audioEngine.ctx) {
        this._ensureAnalyser();
      }
      this.resetTracking();
      this.onStateChange();
    }

    /**
     * マイク入力（生音設定：エコー/ノイズ抑制/AGC全オフ）を開始する
     * @returns {Promise<{ ok: boolean, error?: string }>}
     */
    async startMic() {
      this.stopPlayback(true);
      if (!global.isSecureContext) {
        this.micActive = false;
        this.micError = 'insecure_context';
        this.micErrorDetail =
          'file:/// 直開きではブラウザ制限によりマイクを使用できません。start-local-beta.ps1（localhost）で開くか「SYNTH」をご使用ください。';
        this.onStateChange();
        return { ok: false, error: this.micError };
      }

      const mediaDevices = global.navigator && global.navigator.mediaDevices;
      if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function') {
        this.micActive = false;
        this.micError = 'unsupported';
        this.micErrorDetail = 'お使いのブラウザはマイク入力API（getUserMedia）に対応していません。';
        this.onStateChange();
        return { ok: false, error: this.micError };
      }

      if (!this._ensureAnalyser()) {
        this.micActive = false;
        this.micError = 'unsupported';
        this.micErrorDetail = 'Web Audio エンジンの初期化に失敗しました。';
        this.onStateChange();
        return { ok: false, error: this.micError };
      }

      // 既存のマイクストリームとSYNTHタップを安全に解放・切断
      this._disconnectSynthTap();
      this._releaseMicStream();

      try {
        // 管楽器・声楽の倍音とダイナミクスを損なわないよう通話用音声処理をすべて無効化
        const stream = await mediaDevices.getUserMedia({
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 1
          }
        });

        this.micStream = stream;
        this.micSourceNode = this.ctx.createMediaStreamSource(stream);
        // 注意：ハウリング防止のため、micHighpass -> micGainNode -> analyser のみ接続し destination には繋がらない
        this.micSourceNode.connect(this.micHighpass || this.micGainNode);
        this.source = 'mic';
        this.micActive = true;
        this.micError = null;
        this.micErrorDetail = '';
        this.resetTracking();
        this.onStateChange();
        return { ok: true };
      } catch (err) {
        const name = (err && err.name) || '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          this.micError = 'permission_denied';
          this.micErrorDetail = 'マイクの使用が許可されませんでした。ブラウザのマイク権限を確認してください。';
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          this.micError = 'not_found';
          this.micErrorDetail = '接続されているマイクデバイスが見つかりません。';
        } else {
          this.micError = 'unsupported';
          this.micErrorDetail = `マイク初期化に失敗しました（${name || '不明なエラー'}）。`;
        }
        this.micActive = false;
        this.source = 'synth';
        this._ensureAnalyser();
        this.onStateChange();
        return { ok: false, error: this.micError };
      }
    }

    /**
     * マイク入力を停止し、トラックを完全に解放する
     * @param {boolean} [silent=false]
     */
    stopMic(silent = false) {
      this._releaseMicStream();
      this.micActive = false;
      if (!silent) {
        this.source = 'synth';
        if (this.audioEngine && this.audioEngine.ctx) {
          this._ensureAnalyser();
        }
        this.resetTracking();
        this.onStateChange();
      }
    }

    _disconnectSynthTap() {
      if (!this.synthTapConnected || !this.audioEngine || !this.analyser) return;
      try {
        if (this.audioEngine.analysisTap) {
          this.audioEngine.analysisTap.disconnect(this.analyser);
        }
      } catch (_) {
        // 無視
      }
      this.synthTapConnected = false;
    }

    _releaseMicStream() {
      if (this.micSourceNode) {
        try {
          this.micSourceNode.disconnect();
        } catch (_) {
          // 無視
        }
        this.micSourceNode = null;
      }
      if (this.micStream) {
        this.micStream.getTracks().forEach((track) => {
          try {
            track.stop();
          } catch (_) {
            // 無視
          }
        });
        this.micStream = null;
      }
    }

    /**
     * 時系列トラッキング履歴・ロック計測・ゲート状態をリセットする（録音バッファと再生出力は保持）
     */
    resetTracking() {
      this.history = [];
      this.inTuneHoldMs = 0;
      this.lastSampleTimeMs = null;
      this.smoothedCents = null;
      this.gateOpen = false;
      this.onsetStreak = 0;
      this.onsetMidi = null;
      this.silentMs = 0;
      this.heldTarget = null;
      this.heldHarmonics = null;
      this.heldMetrics = null;
      this.heldWaveform = this.silentWave;
    }

    /**
     * 現在の倍音・スペクトラムをフリーズ比較用ターゲットとして固定する
     * @returns {boolean}
     */
    freeze() {
      if (!this.lastFrame || !this.lastFrame.target || !this.lastFrame.harmonics) {
        return false;
      }
      this.frozenSnapshot = {
        noteLabel: this.lastFrame.target.writtenNote,
        freq: this.lastFrame.target.freq,
        harmonics: this.lastFrame.harmonics.map((h) => ({ ...h })),
        spectrumDb: new Float32Array(this.lastFrame.spectrumDb),
        sampleRate: this.lastFrame.sampleRate,
        fftSize: this.lastFrame.fftSize,
        metrics: { ...this.lastFrame.metrics }
      };
      this.onStateChange();
      return true;
    }

    /**
     * フリーズ比較ターゲットを解除する
     */
    clearFreeze() {
      this.frozenSnapshot = null;
      this.onStateChange();
    }

    /**
     * 現在の倍音スナップショットを localStorage 保存可能な軽量JSONオブジェクトとして書き出す
     * @returns {object|null}
     */
    exportCurrentSnapshot() {
      const src =
        this.lastFrame && this.lastFrame.target && this.lastFrame.harmonics
          ? {
              noteLabel: this.lastFrame.target.writtenNote,
              freq: this.lastFrame.target.freq,
              harmonics: this.lastFrame.harmonics
            }
          : this.frozenSnapshot;
      if (!src || !Array.isArray(src.harmonics)) return null;

      return {
        noteLabel: String(src.noteLabel || '—'),
        freq: Number.isFinite(src.freq) ? Math.round(src.freq * 10) / 10 : 0,
        harmonics: src.harmonics.slice(0, 16).map((h) => ({
          order: h.order,
          relLevel: Number.isFinite(h.relLevel) ? Math.round(h.relLevel * 1000) / 1000 : 0,
          relToFundDb: Number.isFinite(h.relToFundDb) ? Math.round(h.relToFundDb * 10) / 10 : -100,
          semitoneOffset: h.semitoneOffset || 0,
          theoreticalCents: Number.isFinite(h.theoreticalCents) ? h.theoreticalCents : 0
        }))
      };
    }

    /**
     * 保存済みマイ手本データをフリーズ比較ターゲットとして読み込む
     * @param {object|null} snapshot
     * @returns {boolean}
     */
    loadFrozenSnapshot(snapshot) {
      if (!snapshot || !Array.isArray(snapshot.harmonics) || snapshot.harmonics.length === 0) {
        return false;
      }
      this.frozenSnapshot = {
        noteLabel: String(snapshot.noteLabel || '手本'),
        freq: Number.isFinite(snapshot.freq) ? snapshot.freq : 0,
        harmonics: snapshot.harmonics.map((h, idx) => ({
          order: Number(h.order) || idx + 1,
          relLevel: clamp(h.relLevel, 0, 1, 0),
          relToFundDb: Number.isFinite(h.relToFundDb) ? h.relToFundDb : -100,
          semitoneOffset: Number(h.semitoneOffset) || 0,
          theoreticalCents: Number.isFinite(h.theoreticalCents) ? h.theoreticalCents : 0
        })),
        spectrumDb: snapshot.spectrumDb instanceof Float32Array ? snapshot.spectrumDb : null,
        sampleRate: snapshot.sampleRate || 48000,
        fftSize: snapshot.fftSize || FFT_SIZE
      };
      this.onStateChange();
      return true;
    }

    /**
     * ScriptProcessorNode（モノラルPCM取得用）と無音終端ノードを初期化する（未録音時は出力未接続で遊休コールバックを防ぐ）
     * @returns {boolean}
     */
    _ensureRecorderNode() {
      if (!this._ensureAnalyser() || !this.ctx) return false;
      if (!this.recorderNode) {
        this.recorderNode = this.ctx.createScriptProcessor(2048, 1, 1);
        this.recorderSilentSink = this.ctx.createGain();
        this.recorderSilentSink.gain.value = 0;
        this.recorderSilentSink.connect(this.ctx.destination);
        this.recorderNode.onaudioprocess = (ev) => {
          if (!this.recording.isRecording) return;
          const ch = ev.inputBuffer.getChannelData(0);
          const reachedLimit = this._appendRecordingSamples(new Float32Array(ch), this.ctx.sampleRate);
          if (reachedLimit) {
            this.stopRecording();
          }
        };
      }
      return true;
    }

    _detachRecorderOutput() {
      if (!this.recorderNode) return;
      try {
        this.recorderNode.disconnect();
      } catch (_) {
        // 無視
      }
    }

    _disconnectRecorderSource() {
      if (!this.recorderNode || !this.recSourceConnected) return;
      try {
        if (this.recSourceConnected === 'mic' && this.micGainNode) {
          this.micGainNode.disconnect(this.recorderNode);
        } else if (
          this.recSourceConnected === 'synth' &&
          this.audioEngine &&
          this.audioEngine.analysisTap
        ) {
          this.audioEngine.analysisTap.disconnect(this.recorderNode);
        }
      } catch (_) {
        // 無視
      }
      this.recSourceConnected = null;
    }

    /**
     * PCMチャンクを録音バッファへ追記する（最大20秒でクリップし true を返す）
     * @param {Float32Array} samples
     * @param {number} sampleRate
     * @returns {boolean} 上限到達時 true
     */
    _appendRecordingSamples(samples, sampleRate) {
      if (!samples || samples.length === 0 || !Number.isFinite(sampleRate) || sampleRate <= 0) {
        return false;
      }
      this.recording.sampleRate = sampleRate;
      const maxSamples = Math.round(MAX_RECORD_SEC * sampleRate);
      const remaining = maxSamples - this.recording.totalSamples;
      if (remaining <= 0) return true;

      if (samples.length <= remaining) {
        this.recording.chunks.push(samples);
        this.recording.totalSamples += samples.length;
        return this.recording.totalSamples >= maxSamples;
      }
      this.recording.chunks.push(samples.subarray(0, remaining));
      this.recording.totalSamples += remaining;
      return true;
    }

    /**
     * チャンクを連結してAudioBuffer（テスト環境時は互換オブジェクト）を確定する
     * @param {number} [fallbackRate=48000]
     */
    _finalizeRecording(fallbackRate = 48000) {
      const len = this.recording.totalSamples;
      if (len <= 0) {
        this.recording.buffer = null;
        return null;
      }
      const sr = this.recording.sampleRate || fallbackRate;
      const merged = new Float32Array(len);
      let pos = 0;
      for (let i = 0; i < this.recording.chunks.length; i += 1) {
        const c = this.recording.chunks[i];
        merged.set(c, pos);
        pos += c.length;
      }

      if (this.ctx && typeof this.ctx.createBuffer === 'function') {
        const buf = this.ctx.createBuffer(1, len, sr);
        buf.getChannelData(0).set(merged);
        this.recording.buffer = buf;
      } else {
        this.recording.buffer = {
          length: len,
          sampleRate: sr,
          duration: len / sr,
          getChannelData: () => merged
        };
      }
      this.recording.chunks = [];
      return this.recording.buffer;
    }

    /**
     * 最大20秒のPCM録音を開始する
     * @returns {boolean}
     */
    startRecording() {
      if (this.recording.isRecording) return true;
      this.stopPlayback(true);
      if (!this._ensureRecorderNode()) return false;

      if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
        this.ctx.resume().catch(() => {});
      }

      this._disconnectRecorderSource();
      this.recording.chunks = [];
      this.recording.totalSamples = 0;
      this.recording.buffer = null;
      if (this.recorderNode && this.recorderSilentSink) {
        try {
          this.recorderNode.connect(this.recorderSilentSink);
        } catch (_) {
          // 無視
        }
      }
      this.recording.isRecording = true;

      try {
        if (this.source === 'mic' && this.micActive && this.micGainNode) {
          this.micGainNode.connect(this.recorderNode);
          this.recSourceConnected = 'mic';
        } else if (this.audioEngine && this.audioEngine.analysisTap) {
          this.audioEngine.analysisTap.connect(this.recorderNode);
          this.recSourceConnected = 'synth';
        }
      } catch (_) {
        // 無視
      }
      this.recording.hpfHz =
        this.recSourceConnected === 'mic'
          ? (INSTRUMENT_PROFILES[this.instrument] || INSTRUMENT_PROFILES.standard).highpassHz
          : 0;
      this.onStateChange();
      return true;
    }

    /**
     * PCM録音を停止し再生用バッファを確定する
     * @returns {boolean}
     */
    stopRecording() {
      if (!this.recording.isRecording) return false;
      this.recording.isRecording = false;
      this._disconnectRecorderSource();
      this._detachRecorderOutput();
      this._finalizeRecording(this.ctx ? this.ctx.sampleRate : 48000);
      this.onStateChange();
      return Boolean(this.recording.buffer);
    }

    /**
     * 録音済みオーディオをループ再生しながらアナライザーで解析する
     * @param {number} [rate=this.recording.playbackRate]
     * @returns {boolean}
     */
    startPlayback(rate = this.recording.playbackRate) {
      if (!this.recording.buffer || !this.ctx || !this.analyser) return false;
      if (this.recording.isRecording) {
        this.stopRecording();
      }
      this.stopPlayback(true);

      if (this.ctx.state === 'suspended' || this.ctx.state === 'interrupted') {
        this.ctx.resume().catch(() => {});
      }

      // 再生中はマイクとSYNTHの解析接続を一時切断し混線・ハウリングを防止
      this._disconnectSynthTap();
      if (this.micGainNode) {
        try {
          this.micGainNode.disconnect(this.analyser);
        } catch (_) {
          // 無視
        }
      }

      const nextRate = rate === 0.75 ? 0.75 : 1.0;
      this.recording.playbackRate = nextRate;

      if (!this.playGainNode && this.ctx && typeof this.ctx.createGain === 'function') {
        this.playGainNode = this.ctx.createGain();
        this.playGainNode.gain.value = 0.95;
        this.playGainNode.connect(this.ctx.destination);
      }

      const src = this.ctx.createBufferSource();
      src.buffer = this.recording.buffer;
      src.loop = true;
      src.playbackRate.value = nextRate;
      src.connect(this.analyser);
      if (this.playGainNode) {
        src.connect(this.playGainNode);
      }

      this.resetTracking();
      src.start(0);
      this.recording.playSource = src;
      this.recording.playStartedAtCtx = this.ctx.currentTime;
      this.recording.playOffsetSec = 0;
      this.recording.isPlaying = true;
      this.onStateChange();
      return true;
    }

    /**
     * ループ再生を停止し元のMIC/SYNTH解析接続へ復帰する
     * @param {boolean} [silent=false]
     */
    stopPlayback(silent = false) {
      const wasPlaying = this.recording.isPlaying;
      if (this.recording.playSource) {
        try {
          this.recording.playSource.stop();
          this.recording.playSource.disconnect();
        } catch (_) {
          // 無視
        }
        this.recording.playSource = null;
      }
      this.recording.isPlaying = false;

      if (this.analyser) {
        if (this.source === 'mic' && this.micGainNode) {
          try {
            this.micGainNode.connect(this.analyser);
          } catch (_) {
            // 無視
          }
        } else if (this.source === 'synth') {
          this._ensureAnalyser();
        }
      }

      if (wasPlaying) {
        this.resetTracking();
      }
      if (!silent) {
        this.onStateChange();
      }
    }

    /**
     * 再生速度 (1.0 / 0.75) を切り替える
     * @param {number} rate
     * @returns {number}
     */
    setPlaybackRate(rate) {
      const nextRate = rate === 0.75 ? 0.75 : 1.0;
      this.recording.playbackRate = nextRate;
      if (this.recording.isPlaying && this.recording.playSource && this.ctx) {
        // 再生経過位置を更新してから速度切替して表示時刻の跳ねを防ぐ
        const nowCtx = this.ctx.currentTime;
        const dur = this.recording.buffer ? this.recording.buffer.duration : 0;
        if (dur > 0) {
          const elapsed = (nowCtx - this.recording.playStartedAtCtx) * this.recording.playSource.playbackRate.value;
          this.recording.playOffsetSec = (this.recording.playOffsetSec + elapsed) % dur;
          this.recording.playStartedAtCtx = nowCtx;
        }
        this.recording.playSource.playbackRate.setValueAtTime(nextRate, nowCtx);
      }
      this.onStateChange();
      return nextRate;
    }

    /**
     * 録音バッファと再生状態を完全に消去する
     */
    clearRecording() {
      this.stopPlayback(true);
      if (this.recording.isRecording) {
        this.recording.isRecording = false;
        this._disconnectRecorderSource();
        this._detachRecorderOutput();
      }
      this.recording.chunks = [];
      this.recording.totalSamples = 0;
      this.recording.buffer = null;
      this.recording.playOffsetSec = 0;
      this.recording.hpfHz = 0;
      this.onStateChange();
    }

    /**
     * 録音・再生ステータスを取得する
     * @returns {{ isRecording: boolean, isPlaying: boolean, hasRecording: boolean, durationSec: number, positionSec: number, playbackRate: number }}
     */
    getRecordingStatus() {
      const r = this.recording;
      const sr = r.sampleRate || 48000;
      const durationSec = r.isRecording
        ? r.totalSamples / sr
        : r.buffer
          ? r.buffer.duration
          : 0;
      let positionSec = 0;
      if (r.isPlaying && r.buffer && durationSec > 0 && this.ctx) {
        const elapsed = (this.ctx.currentTime - r.playStartedAtCtx) * r.playbackRate;
        positionSec = (r.playOffsetSec + Math.max(0, elapsed)) % durationSec;
      }
      return {
        isRecording: r.isRecording,
        isPlaying: r.isPlaying,
        hasRecording: Boolean(r.buffer),
        durationSec,
        positionSec,
        playbackRate: r.playbackRate
      };
    }

    /**
     * 1フレーム分の音声サンプリングと全DSP解析を実行する
     * @param {number} nowMs
     * @param {object} pitchContext
     * @param {number} [pitchContext.toleranceCents=5]
     * @returns {object}
     */
    sample(nowMs, pitchContext = {}) {
      if (this.source === 'synth' && this.audioEngine && this.audioEngine.ctx) {
        this._ensureAnalyser();
      }

      const tolerance = clamp(pitchContext.toleranceCents, 1, 20, 5);
      const canRead = Boolean(this.ctx && this.analyser && this.ctx.state === 'running');

      if (!canRead) {
        this.lastSampleTimeMs = nowMs;
        this.freqBuf.fill(-100);
        this.timeBuf.fill(0);
        const emptyHarmonics = extractHarmonics(this.freqBuf, 48000, FFT_SIZE, null, 16);
        const emptyMetrics = computeTimbreMetrics(emptyHarmonics, 0, this.history, nowMs);
        const idleDiagnosis = evaluateToneDiagnosis(null, emptyMetrics, tolerance, pitchContext);
        this.inTuneHoldMs = 0;
        const frame = {
          active: false,
          source: this.source,
          micActive: this.micActive,
          recordingStatus: this.getRecordingStatus(),
          rmsDb: -100,
          peakAmp: 0,
          isClipping: false,
          pitch: { freq: null, clarity: 0, rmsDb: -100, peakAmp: 0 },
          target: null,
          smoothedCents: null,
          harmonics: emptyHarmonics,
          spectrumDb: this.freqBuf,
          waveform: this.silentWave,
          metrics: emptyMetrics,
          diagnosis: idleDiagnosis,
          history: this.history,
          frozenSnapshot: this.frozenSnapshot,
          sampleRate: 48000,
          fftSize: FFT_SIZE,
          inTuneHoldMs: 0,
          isLocked: false
        };
        this.lastFrame = frame;
        return frame;
      }

      this.analyser.getFloatTimeDomainData(this.timeBuf);
      this.analyser.getFloatFrequencyData(this.freqBuf);
      return this._processBuffers(this.timeBuf, this.freqBuf, this.ctx.sampleRate, nowMs, pitchContext);
    }

    /**
     * バッファ入力からシュミットトリガー・アタック/リリースデバウンス・診断を実行する（単体テスト可能）
     * @param {Float32Array} timeData
     * @param {Float32Array} freqDataDb
     * @param {number} sampleRate
     * @param {number} nowMs
     * @param {object} [pitchContext]
     * @returns {object}
     */
    _processBuffers(timeData, freqDataDb, sampleRate, nowMs, pitchContext = {}) {
      const dtMs =
        this.lastSampleTimeMs !== null ? Math.max(0, Math.min(120, nowMs - this.lastSampleTimeMs)) : 16;
      this.lastSampleTimeMs = nowMs;

      const tolerance = clamp(pitchContext.toleranceCents, 1, 20, 5);
      const currentHpfHz = (INSTRUMENT_PROFILES[this.instrument] || INSTRUMENT_PROFILES.standard).highpassHz;
      const compHpfHz = this.recording.isPlaying
        ? this.recording.hpfHz || 0
        : this.source === 'mic'
          ? currentHpfHz
          : 0;
      const baseGateDb =
        this.recording.isPlaying
          ? Math.min(this.settings.noiseGateDb, -50)
          : this.source === 'synth'
            ? Math.min(this.settings.noiseGateDb, -56)
            : this.settings.noiseGateDb;
      // シュミットトリガー：一度音が立ち上がったら閉鎖閾値を5dB下げて途切れを防ぐ
      const effectiveGateDb = this.gateOpen ? baseGateDb - 5 : baseGateDb;

      const pitch = detectPitchYin(timeData, sampleRate, {
        noiseGateDb: effectiveGateDb
      });
      const isValidTone = Boolean(pitch.freq && pitch.clarity >= 0.80);
      const rawTarget = isValidTone ? evaluateTargetPitch(pitch.freq, pitchContext) : null;

      if (rawTarget) {
        if (!this.gateOpen) {
          if (this.onsetMidi !== null && Math.abs(rawTarget.concertMidi - this.onsetMidi) <= 1) {
            this.onsetStreak += 1;
          } else {
            this.onsetMidi = rawTarget.concertMidi;
            this.onsetStreak = 1;
          }
          // 3フレーム連続で安定した音高が検出された場合のみ表示を解放（単発雑音無視）
          if (this.onsetStreak >= 3) {
            this.gateOpen = true;
            this.silentMs = 0;
          }
        } else {
          this.silentMs = 0;
        }
      } else {
        this.onsetStreak = 0;
        this.onsetMidi = null;
        if (this.gateOpen) {
          this.silentMs += dtMs;
          // 160ms以上連続で無音／雑音のみになったら待機状態へ戻す
          if (this.silentMs >= 160) {
            this.gateOpen = false;
            this.heldTarget = null;
            this.heldHarmonics = null;
            this.heldMetrics = null;
            this.heldWaveform = this.silentWave;
            this.smoothedCents = null;
            this.inTuneHoldMs = 0;
          }
        }
      }

      let activeTarget = null;
      let activeHarmonics;
      let activeWaveform = this.silentWave;
      let activeSpectrum = freqDataDb;

      if (this.gateOpen && rawTarget) {
        activeTarget = rawTarget;
        activeHarmonics = extractHarmonics(freqDataDb, sampleRate, FFT_SIZE, pitch.freq, 16, {
          hpfHz: compHpfHz
        });
        activeWaveform = extractTriggeredWaveform(timeData, sampleRate, pitch.freq, 2.5);

        if (Math.abs(rawTarget.cents) <= tolerance) {
          this.inTuneHoldMs = Math.min(2000, this.inTuneHoldMs + dtMs);
        } else {
          this.inTuneHoldMs = Math.max(0, this.inTuneHoldMs - dtMs * 2);
        }

        if (this.smoothedCents === null || Math.abs(rawTarget.cents - this.smoothedCents) > 20) {
          this.smoothedCents = rawTarget.cents;
        } else {
          this.smoothedCents = this.smoothedCents * 0.72 + rawTarget.cents * 0.28;
        }

        this.heldTarget = activeTarget;
        this.heldHarmonics = activeHarmonics;
        this.heldWaveform = activeWaveform;
      } else if (this.gateOpen && this.heldTarget) {
        // リリース保持窓内のため直前の有効フレームを維持
        activeTarget = this.heldTarget;
        activeHarmonics = this.heldHarmonics || extractHarmonics(freqDataDb, sampleRate, FFT_SIZE, null, 16);
        activeWaveform = this.heldWaveform || this.silentWave;
      } else {
        // 待機状態：全表示を静かに静止させる
        activeTarget = null;
        activeHarmonics = extractHarmonics(this.emptySpecBuf, sampleRate, FFT_SIZE, null, 16);
        activeWaveform = this.silentWave;
        activeSpectrum = this.emptySpecBuf;
        this.inTuneHoldMs = 0;
        this.smoothedCents = null;
      }

      // 時系列履歴更新（16ms間隔で記録し短窓ビブラート検出と滑らかな推移表示を両立）
      const lastEntry = this.history.length > 0 ? this.history[this.history.length - 1] : null;
      if (!lastEntry || nowMs - lastEntry.t >= 16) {
        const displayRmsDb =
          this.gateOpen || pitch.rmsDb >= baseGateDb ? pitch.rmsDb : -100;
        this.history.push({
          t: nowMs,
          cents: activeTarget ? activeTarget.cents : null,
          rmsDb: displayRmsDb,
          valid: Boolean(activeTarget),
          concertMidi: activeTarget ? activeTarget.concertMidi : null,
          writtenNote: activeTarget ? activeTarget.writtenNote : null
        });
        const expireBefore = nowMs - HISTORY_WINDOW_MS;
        while (this.history.length > 0 && this.history[0].t < expireBefore) {
          this.history.shift();
        }
      }

      const metrics =
        this.gateOpen && !rawTarget && this.heldMetrics
          ? this.heldMetrics
          : computeTimbreMetrics(
              activeHarmonics,
              activeTarget ? pitch.clarity : 0,
              this.history,
              nowMs
            );
      if (this.gateOpen && rawTarget) {
        this.heldMetrics = metrics;
      }

      const diagnosis = evaluateToneDiagnosis(activeTarget, metrics, tolerance, pitchContext);
      const displayRmsDb = this.gateOpen ? pitch.rmsDb : -100;
      const micLinear = Math.pow(10, this.settings.micGainDb / 20);
      const clipThreshold =
        this.source === 'mic' && !this.recording.isPlaying
          ? 0.96 * Math.min(1, micLinear)
          : 0.96;
      const isClipping = Boolean(this.gateOpen && (pitch.peakAmp || 0) >= clipThreshold);

      const frame = {
        active: Boolean(activeTarget),
        source: this.source,
        micActive: this.micActive,
        recordingStatus: this.getRecordingStatus(),
        rmsDb: displayRmsDb,
        rawRmsDb: pitch.rmsDb,
        peakAmp: pitch.peakAmp || 0,
        isClipping,
        pitch,
        target: activeTarget,
        smoothedCents: this.smoothedCents,
        harmonics: activeHarmonics,
        spectrumDb: activeSpectrum,
        waveform: activeWaveform,
        metrics,
        diagnosis,
        history: this.history,
        frozenSnapshot: this.frozenSnapshot,
        sampleRate,
        fftSize: FFT_SIZE,
        inTuneHoldMs: this.inTuneHoldMs,
        isLocked: Boolean(activeTarget) && this.inTuneHoldMs >= 400
      };
      if (this.gateOpen && rawTarget) {
        this.lastFrame = frame;
      }
      return frame;
    }
  }

  AnalyzerEngine.DEFAULT_SETTINGS = DEFAULT_ANALYZER_SETTINGS;
  AnalyzerEngine.INSTRUMENT_PROFILES = INSTRUMENT_PROFILES;
  AnalyzerEngine.getProfileGuideLevels = getProfileGuideLevels;
  AnalyzerEngine.detectVibrato = detectVibrato;
  AnalyzerEngine.detectPitchYin = detectPitchYin;
  AnalyzerEngine.extractHarmonics = extractHarmonics;
  AnalyzerEngine.harmonicDbToDisplayLevel = harmonicDbToDisplayLevel;
  AnalyzerEngine.hpfCompensationDb = hpfCompensationDb;
  AnalyzerEngine.computeTimbreMetrics = computeTimbreMetrics;
  AnalyzerEngine.evaluateTargetPitch = evaluateTargetPitch;
  AnalyzerEngine.evaluateToneDiagnosis = evaluateToneDiagnosis;
  AnalyzerEngine.extractTriggeredWaveform = extractTriggeredWaveform;

  HD.AnalyzerEngine = AnalyzerEngine;
})(window);
