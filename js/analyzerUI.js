/* ==========================================================================
   analyzerUI.js - 硬派LEDターゲットメーター＆4ビュー高精細Canvas描画 (HD-W3 β)
   - スマイリー顔を使わないハードウェア計器調25セグメントLEDターゲットメーター
   - 倍音エネルギー棒グラフ（第1〜16倍音＋シアン色フリーズ比較）
   - 対数周波数FFTスペクトラム（50Hz〜10kHz＋基音/倍音マーカー）
   - ゼロクロス同期オシロスコープ＆スクロール式ピッチ/ダイナミクス推移グラフ
   - 90度回転時安全のため clientWidth/clientHeight ベースでHiDPI解像度を同期
   ========================================================================== */
(function (global) {
  'use strict';

  const HD = (global.HD = global.HD || {});

  const FONT_MONO = '"JetBrains Mono", "Cascadia Mono", Consolas, monospace';
  const FONT_UI = '"Inter", "Noto Sans JP", "Hiragino Sans", sans-serif';

  // 倍音ごとの平均律上での大まかな音程名目安（日本語・楽典準拠）
  const HARMONIC_INTERVAL_TAGS = {
    1: '基音',
    2: '+8va',
    3: '+12度',
    4: '+2oct',
    5: '+長3',
    6: '+5度',
    7: '自然7',
    8: '+3oct',
    9: '+長2',
    10: '+長3',
    11: '+増4',
    12: '+5度',
    13: '+短6',
    14: '自然7',
    15: '+長7',
    16: '+4oct'
  };

  /**
   * キャンバス解像度をCSS論理サイズ（clientWidth/clientHeight）とDPRに合わせて同期する
   * ※スマホ縦持ち90度回転時は getBoundingClientRect() の縦横が入れ替わるため必ず clientWidth/clientHeight を使用する
   * @param {HTMLCanvasElement|null} canvas
   * @returns {{ ctx: CanvasRenderingContext2D, w: number, h: number } | null}
   */
  function prepareCanvas(canvas) {
    if (!canvas) return null;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w <= 0 || h <= 0) return null;

    const dpr = Math.min(global.devicePixelRatio || 1, 2);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { ctx, w, h };
  }

  /**
   * セント値を符号付き文字列（例: ±0.0c, ▼-4.2c, ▲+3.1c）に整形する
   * @param {number|null} cents
   * @returns {string}
   */
  function formatCentDisplay(cents) {
    if (!Number.isFinite(cents)) return '—.— c';
    const rounded = Math.round(cents * 10) / 10;
    if (Math.abs(rounded) < 0.05) return '±0.0 c';
    return rounded > 0 ? `▲+${rounded.toFixed(1)} c` : `▼${rounded.toFixed(1)} c`;
  }

  /**
   * RMS音量(dBFS)を-60〜0 dBFSの知覚カーブ(0..1)へ変換する（通常演奏で頭打ちせず強弱を自然に表現）
   * @param {number} rmsDb
   * @returns {number}
   */
  function rmsDbToMeterNorm(rmsDb) {
    if (!Number.isFinite(rmsDb) || rmsDb <= -60) return 0;
    const linear = Math.max(0, Math.min(1, (rmsDb + 60) / 60));
    return Math.pow(linear, 1.9);
  }

  /**
   * 音色アナライザーUI描画コントローラ
   */
  class AnalyzerUI {
    /**
     * @param {object} engine - HD.AnalyzerEngine インスタンス
     * @param {object} domRefs - 関連DOM要素群
     * @param {() => object} getContext - 現在のviewMode / toleranceCents / pitch設定を返す関数
     */
    constructor(engine, domRefs, getContext) {
      this.engine = engine;
      this.dom = domRefs || {};
      this.getContext = getContext || function () { return {}; };

      this.rafId = null;
      this.running = false;
      this._lastDomSignature = '';
      this._lastDomUpdateMs = 0;
      this._lastActiveState = false;
      this._lastRecText = '';
      this._smoothedAmpScale = 0.72;
    }

    /**
     * 描画ループを開始する（分析タブ表示中のみ実行）
     */
    start() {
      if (this.running) return;
      this.running = true;
      const tick = (ts) => {
        if (!this.running) return;
        this.renderFrame(ts);
        this.rafId = global.requestAnimationFrame(tick);
      };
      this.rafId = global.requestAnimationFrame(tick);
    }

    /**
     * 描画ループを即座に停止する
     */
    stop() {
      this.running = false;
      if (this.rafId !== null) {
        global.cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    }

    /**
     * 1フレーム分の解析結果を取得して全ペインを再描画する
     * @param {number} [nowMs=performance.now()]
     */
    renderFrame(nowMs = performance.now()) {
      const appCtx = this.getContext();
      const frame = this.engine.sample(nowMs, appCtx);
      const viewMode = appCtx.viewMode || 'integrated';
      const tolerance = appCtx.toleranceCents || 5;

      this._updateLeftDom(frame, appCtx, nowMs);
      this._drawTargetMeter(frame, tolerance);

      if (viewMode === 'integrated') {
        this._drawHarmonics(frame, 10, false, appCtx);
        this._drawHistory(frame, tolerance, 6000);
      } else if (viewMode === 'harmonics') {
        this._drawHarmonics(frame, 16, true, appCtx);
      } else if (viewMode === 'spectrum') {
        this._drawSpectrum(frame);
      } else if (viewMode === 'waveform') {
        this._drawWaveform(frame);
        this._drawHistory(frame, tolerance, 8000);
      }
    }

    /**
     * 左ペインの音名・周波数・LOCK LED・○△× 3項目診断DOMを更新する（75ms間引き＋状態遷移時即反映）
     * @param {object} frame
     * @param {object} appCtx
     * @param {number} nowMs
     */
    _updateLeftDom(frame, appCtx, nowMs) {
      const dom = this.dom;
      const target = frame.target;
      const recSt = frame.recordingStatus || {};
      if (dom.recTimeReadout) {
        const curSec = recSt.isRecording
          ? recSt.durationSec || 0
          : recSt.isPlaying
            ? recSt.positionSec || 0
            : 0;
        const totalSec = recSt.isRecording ? 20.0 : recSt.durationSec || 0;
        const nextRecText = `${curSec.toFixed(1)} / ${totalSec.toFixed(1)}s`;
        if (nextRecText !== this._lastRecText) {
          this._lastRecText = nextRecText;
          dom.recTimeReadout.textContent = nextRecText;
        }
      }

      const diag = frame.diagnosis || {
        state: 'idle',
        summary: '音を鳴らすと自動で判定します',
        items: {
          pitch: { level: 'idle', mark: '—', text: '待機中' },
          stability: { level: 'idle', mark: '—', text: '待機中' },
          tone: { level: 'idle', mark: '—', text: '待機中' },
          vibrato: { level: 'idle', mark: '—', text: 'なし' }
        }
      };
      const vibItem = diag.items.vibrato || { level: 'idle', mark: '—', text: 'なし' };
      const tolerance = appCtx.toleranceCents || 5;
      const activeChanged = Boolean(frame.active) !== this._lastActiveState;

      // 発音中の数値テキスト更新は最低75ms間隔に間引き、目のちらつきを防止する
      if (!activeChanged && frame.active && nowMs - this._lastDomUpdateMs < 75) {
        return;
      }

      const sig = [
        target ? target.writtenNote : '-',
        target ? target.concertNote : '-',
        target ? target.cents.toFixed(1) : '-',
        target ? target.freq.toFixed(1) : '-',
        target ? target.modeLabel : '-',
        frame.isLocked ? 1 : 0,
        frame.isClipping ? 1 : 0,
        frame.source,
        frame.micActive ? 1 : 0,
        recSt.isRecording ? 1 : 0,
        recSt.isPlaying ? 1 : 0,
        diag.state,
        diag.summary,
        diag.items.pitch.text,
        diag.items.stability.text,
        diag.items.tone.text,
        vibItem.text,
        frame.frozenSnapshot ? frame.frozenSnapshot.noteLabel : '-'
      ].join('|');

      if (sig === this._lastDomSignature) return;
      this._lastDomSignature = sig;
      this._lastDomUpdateMs = nowMs;
      this._lastActiveState = Boolean(frame.active);

      if (dom.tunerNote) {
        dom.tunerNote.textContent = target ? target.writtenNote : '—';
        dom.tunerNote.classList.toggle('is-empty', !target);
        dom.tunerNote.classList.toggle(
          'is-in-tune',
          Boolean(target && Math.abs(target.cents) <= tolerance)
        );
      }

      if (dom.tunerConcert) {
        if (target && appCtx.transpose && appCtx.transpose !== 0) {
          dom.tunerConcert.textContent = `実音 ${target.concertNote}`;
          dom.tunerConcert.hidden = false;
        } else {
          dom.tunerConcert.textContent = '';
          dom.tunerConcert.hidden = true;
        }
      }

      if (dom.tunerCents) {
        dom.tunerCents.textContent = target ? formatCentDisplay(target.cents) : '—.— c';
        const absC = target ? Math.abs(target.cents) : 999;
        dom.tunerCents.classList.toggle('is-in-tune', Boolean(target && absC <= tolerance));
        dom.tunerCents.classList.toggle('is-near', Boolean(target && absC > tolerance && absC <= 15));
        dom.tunerCents.classList.toggle('is-off', Boolean(target && absC > 15));
      }

      if (dom.tunerFreq) {
        dom.tunerFreq.textContent = target ? `${target.freq.toFixed(1)} Hz` : '---.- Hz';
      }

      if (dom.tunerModeBadge) {
        dom.tunerModeBadge.classList.toggle('is-clipping', Boolean(frame.isClipping));
        if (frame.isClipping) {
          dom.tunerModeBadge.textContent = 'CLIP · 過大入力';
        } else if (recSt.isRecording) {
          dom.tunerModeBadge.textContent = target ? `REC中 · ${target.modeLabel}` : 'REC 待機中';
        } else if (recSt.isPlaying) {
          dom.tunerModeBadge.textContent = target ? `LOOP · ${target.modeLabel}` : 'LOOP 再生中';
        } else if (target) {
          dom.tunerModeBadge.textContent = target.modeLabel;
        } else {
          dom.tunerModeBadge.textContent =
            frame.source === 'mic'
              ? frame.micActive
                ? 'MIC 待機中'
                : 'MIC 停止'
              : 'SYNTH 待機中';
        }
      }

      if (dom.tunerLockLed) {
        dom.tunerLockLed.classList.toggle('is-locked', frame.isLocked);
        dom.tunerLockLed.classList.toggle(
          'is-locking',
          Boolean(!frame.isLocked && target && Math.abs(target.cents) <= tolerance)
        );
      }

      if (dom.freezeBadge) {
        if (frame.frozenSnapshot) {
          dom.freezeBadge.textContent = `手本: ${frame.frozenSnapshot.noteLabel} (${frame.frozenSnapshot.freq.toFixed(1)} Hz)`;
          dom.freezeBadge.hidden = false;
        } else {
          dom.freezeBadge.hidden = true;
        }
      }

      // 総合アドバイス＆3項目○△×診断更新
      if (dom.diagSummary) {
        dom.diagSummary.textContent = diag.summary;
        dom.diagSummary.classList.remove('is-idle', 'is-good', 'is-warn', 'is-bad');
        dom.diagSummary.classList.add(`is-${diag.state}`);
      }

      const applyDiagItem = (badgeEl, textEl, item) => {
        if (badgeEl) {
          badgeEl.textContent = item.mark;
          badgeEl.classList.remove('is-idle', 'is-good', 'is-warn', 'is-bad');
          badgeEl.classList.add(`is-${item.level}`);
        }
        if (textEl) {
          textEl.textContent = item.text;
        }
      };

      applyDiagItem(dom.diagPitchBadge, dom.diagPitchText, diag.items.pitch);
      applyDiagItem(dom.diagStabilityBadge, dom.diagStabilityText, diag.items.stability);
      applyDiagItem(dom.diagToneBadge, dom.diagToneText, diag.items.tone);
      applyDiagItem(dom.diagVibBadge, dom.diagVibText, vibItem);
    }

    /**
     * 硬派な25セグメント水平LEDターゲットメーター＋入力レベルメーターを描画する
     * @param {object} frame
     * @param {number} tolerance
     */
    _drawTargetMeter(frame, tolerance) {
      const prep = prepareCanvas(this.dom.canvasMeter);
      if (!prep) return;
      const { ctx, w, h } = prep;

      ctx.clearRect(0, 0, w, h);

      // 背景リセス
      ctx.fillStyle = '#0c0e0d';
      ctx.fillRect(0, 0, w, h);

      const padX = 8;
      const innerW = Math.max(40, w - padX * 2);
      const segCount = 25; // -12..0..+12（1セグメント ≈ 4.17c、±50cレンジ）
      const centerIdx = 12;
      const gap = 2;
      const segW = Math.max(2, (innerW - gap * (segCount - 1)) / segCount);

      // 上部目盛りラベル（♭ 低い / ◎ 0c / 高い ♯）
      ctx.font = `600 9px ${FONT_UI}`;
      ctx.fillStyle = '#7b847e';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText('♭ 低い', padX, 2);
      ctx.textAlign = 'center';
      ctx.fillStyle = '#4ade80';
      ctx.font = `700 9px ${FONT_MONO}`;
      ctx.fillText('◎ 0c', padX + innerW * 0.5, 2);
      ctx.textAlign = 'right';
      ctx.font = `600 9px ${FONT_UI}`;
      ctx.fillStyle = '#7b847e';
      ctx.fillText('高い ♯', padX + innerW, 2);

      // LEDバー領域
      const ledTop = 14;
      const meterRowH = Math.max(14, Math.min(24, h - 30));
      const target = frame.target;
      const cents = target && Number.isFinite(frame.smoothedCents) ? frame.smoothedCents : null;
      const clampedCents = cents !== null ? Math.max(-50, Math.min(50, cents)) : null;
      const activeFloatIdx =
        clampedCents !== null ? centerIdx + (clampedCents / 50) * centerIdx : null;
      const activeIdx = activeFloatIdx !== null ? Math.round(activeFloatIdx) : -1;

      const tolSpanSeg = (tolerance / 50) * centerIdx;

      for (let i = 0; i < segCount; i += 1) {
        const x = padX + i * (segW + gap);
        const distFromCenter = Math.abs(i - centerIdx);
        const isInToleranceBand = distFromCenter <= Math.max(1, Math.round(tolSpanSeg));
        const isCenter = i === centerIdx;

        // 消灯ベースLED
        let fill = isCenter ? '#162b1f' : isInToleranceBand ? '#14231b' : '#1b1d20';
        let ledH = isCenter ? meterRowH : isInToleranceBand ? meterRowH - 2 : meterRowH - 4;
        let ledY = ledTop + (meterRowH - ledH) * 0.5;

        if (activeFloatIdx !== null) {
          const absCents = Math.abs(cents);
          const isTargetColor =
            absCents <= tolerance ? '#22c55e' : absCents <= 15 ? '#f59e0b' : '#ef4444';

          // センターから現在偏差位置まで帯状に薄く点灯し、現在セグメントを強発光
          const betweenCenterAndActive =
            (i >= centerIdx && i <= activeIdx) || (i <= centerIdx && i >= activeIdx);

          if (i === activeIdx) {
            fill = isTargetColor;
            ledH = meterRowH;
            ledY = ledTop;
          } else if (betweenCenterAndActive) {
            fill =
              absCents <= tolerance
                ? 'rgba(34, 197, 94, 0.55)'
                : absCents <= 15
                  ? 'rgba(245, 158, 11, 0.45)'
                  : 'rgba(239, 68, 68, 0.45)';
          } else if (isCenter && absCents <= tolerance) {
            fill = '#4ade80';
          }
        }

        ctx.fillStyle = fill;
        ctx.fillRect(x, ledY, segW, ledH);
      }

      // 精密サブピクセルポインター三角（現在位置の正確な連続値表示）
      if (clampedCents !== null) {
        const ptrX = padX + ((clampedCents + 50) / 100) * innerW;
        const absC = Math.abs(cents);
        ctx.fillStyle = absC <= tolerance ? '#4ade80' : absC <= 15 ? '#fbbf24' : '#f87171';
        ctx.beginPath();
        ctx.moveTo(ptrX, ledTop + meterRowH + 1);
        ctx.lineTo(ptrX - 4, ledTop + meterRowH + 6);
        ctx.lineTo(ptrX + 4, ledTop + meterRowH + 6);
        ctx.closePath();
        ctx.fill();
      }

      // 最下部：ロック進行度バー＆入力レベル(dBFS)バー（待機中は消灯）
      const bottomY = Math.min(h - 6, ledTop + meterRowH + 8);
      const levelNorm = frame.active ? rmsDbToMeterNorm(frame.rmsDb) : 0;
      const lockNorm = frame.active ? Math.max(0, Math.min(1, frame.inTuneHoldMs / 400)) : 0;

      ctx.fillStyle = '#181a1d';
      ctx.fillRect(padX, bottomY, innerW, 4);

      if (levelNorm > 0) {
        ctx.fillStyle = frame.isClipping || frame.rmsDb > -3 ? '#ef4444' : '#38bdf8';
        ctx.fillRect(padX, bottomY, innerW * levelNorm, 2);
      }
      if (lockNorm > 0) {
        ctx.fillStyle = frame.isLocked ? '#4ade80' : 'rgba(74, 222, 128, 0.55)';
        ctx.fillRect(padX, bottomY + 2, innerW * lockNorm, 2);
      }
    }

    /**
     * 倍音エネルギー棒グラフを描画する（第1〜12/16倍音＋フリーズシアンゴースト）
     * @param {object} frame
     * @param {number} maxOrder
     * @param {boolean} detailed
     */
    _drawHarmonics(frame, maxOrder, detailed, appCtx = {}) {
      const prep = prepareCanvas(this.dom.canvasHarmonics);
      if (!prep) return;
      const { ctx, w, h } = prep;

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0c0e0d';
      ctx.fillRect(0, 0, w, h);

      const padL = detailed ? 38 : 30;
      const padR = 10;
      const padT = detailed ? 24 : 18;
      const padB = detailed ? 32 : 22;
      const plotW = Math.max(40, w - padL - padR);
      const plotH = Math.max(30, h - padT - padB);

      // ヘッダータイトルと選択楽器のお手本凡例
      const instrumentKey = appCtx.instrument || 'standard';
      const profiles = HD.AnalyzerEngine && HD.AnalyzerEngine.INSTRUMENT_PROFILES;
      const profLabel =
        profiles && profiles[instrumentKey] ? profiles[instrumentKey].label : '標準';

      ctx.font = `700 10px ${FONT_UI}`;
      ctx.fillStyle = '#9ca3af';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText(
        detailed ? `倍音バランス詳細 (第1〜${maxOrder}倍音)` : `倍音バランス (1〜${maxOrder}倍音)`,
        padL,
        4
      );

      const frozen = frame.frozenSnapshot ? frame.frozenSnapshot.harmonics : null;
      ctx.font = `600 9px ${FONT_UI}`;
      ctx.textAlign = 'right';
      ctx.fillStyle = '#4ade80';
      ctx.fillText(
        frozen ? `緑線:${profLabel}目安 / 青枠:手本` : `緑線:${profLabel}目安`,
        padL + plotW,
        4
      );

      // 音量連動スケール（小音量で天井に貼り付かないよう全体の高さを強弱に追従させる）
      const targetAmpScale = frame.active ? 0.28 + 0.66 * rmsDbToMeterNorm(frame.rmsDb) : 0.72;
      const smoothAlpha = frame.active
        ? targetAmpScale > this._smoothedAmpScale
          ? 0.28
          : 0.12
        : 0.15;
      this._smoothedAmpScale += (targetAmpScale - this._smoothedAmpScale) * smoothAlpha;
      const ampScale = this._smoothedAmpScale;

      // 補助グリッド線（音量連動スケール下でもチラつかないよう固定割合で薄く描画）
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
      ctx.lineWidth = 1;
      [0.25, 0.5, 0.75, 1.0].forEach((ratio) => {
        const y = padT + plotH * (1 - ratio);
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
      });

      const live = frame.harmonics || [];
      const slotW = plotW / maxOrder;
      const barGap = Math.max(2, slotW * 0.24);
      const barW = Math.max(4, slotW - barGap);

      // 選択楽器のお手本倍音ガイド曲線（緑破線・ライブピーク高さと1:1で連動）
      const guideLevels =
        HD.AnalyzerEngine && typeof HD.AnalyzerEngine.getProfileGuideLevels === 'function'
          ? HD.AnalyzerEngine.getProfileGuideLevels(instrumentKey, maxOrder)
          : [];
      const guidePts = [];
      for (let idx = 0; idx < maxOrder; idx += 1) {
        const order = idx + 1;
        const xCenter = padL + idx * slotW + slotW * 0.5;
        const idealRaw =
          idx < guideLevels.length
            ? guideLevels[idx]
            : Math.max(0.05, Math.pow(Math.pow(order, -0.85), 0.55));
        const idealNorm = idealRaw * ampScale;
        guidePts.push({ x: xCenter, y: padT + plotH * (1 - idealNorm) });
      }
      if (guidePts.length >= 2) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(guidePts[0].x, guidePts[0].y);
        for (let i = 1; i < guidePts.length; i += 1) {
          ctx.lineTo(guidePts[i].x, guidePts[i].y);
        }
        ctx.strokeStyle = 'rgba(74, 222, 128, 0.5)';
        ctx.lineWidth = 1.4;
        ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.restore();
      }

      for (let idx = 0; idx < maxOrder; idx += 1) {
        const order = idx + 1;
        const hLive = live[idx];
        const hFrozen = frozen ? frozen[idx] : null;
        const x = padL + idx * slotW + barGap * 0.5;
        const centerX = x + barW * 0.5;

        // 1. フリーズ比較ゴーストバー（シアン半透明＋上端枠線）
        if (hFrozen && hFrozen.relLevel > 0) {
          const fH = plotH * (hFrozen.relLevel * ampScale);
          const fY = padT + plotH - fH;
          ctx.fillStyle = 'rgba(56, 189, 248, 0.24)';
          ctx.fillRect(x, fY, barW, fH);
          ctx.strokeStyle = '#38bdf8';
          ctx.lineWidth = 1.5;
          ctx.strokeRect(x + 0.5, fY + 0.5, Math.max(1, barW - 1), Math.max(1, fH - 1));
        }

        // 2. ライブ倍音バー
        const level = frame.active && hLive ? hLive.relLevel * ampScale : 0;
        if (level > 0) {
          const bH = plotH * level;
          const bY = padT + plotH - bH;

          // 基音＝アンバー、奇数倍音＝ライトアンバー、偶数倍音＝エメラルド系で音色の性質を視覚識別
          let barColor = order === 1 ? '#f59e0b' : order % 2 === 1 ? '#eab308' : '#22c55e';
          if (order >= 9) {
            barColor = '#fb923c';
          }
          ctx.fillStyle = barColor;
          ctx.fillRect(x + (hFrozen ? 2 : 0), bY, Math.max(2, barW - (hFrozen ? 4 : 0)), bH);

          // 詳細モード時はピーク上に基音比(dB)を表示
          if (detailed && order > 1 && bH > 14 && Number.isFinite(hLive.relToFundDb) && hLive.relToFundDb > -80) {
            ctx.font = `600 9px ${FONT_MONO}`;
            ctx.fillStyle = '#d4d4d8';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'bottom';
            ctx.fillText(`${Math.round(hLive.relToFundDb)}`, centerX, Math.max(padT + 9, bY - 2));
          }
        } else {
          // 待機時の極小ベースライン
          ctx.fillStyle = '#1d201e';
          ctx.fillRect(x, padT + plotH - 2, barW, 2);
        }

        // 下部ラベル（倍音番号 ＋ 詳細時は音程目安/理論セント差）
        ctx.font = `700 9px ${FONT_MONO}`;
        ctx.fillStyle = order === 1 ? '#f59e0b' : '#a1a1aa';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(String(order), centerX, padT + plotH + 3);

        if (detailed) {
          ctx.font = `500 8px ${FONT_MONO}`;
          const cDiff = hLive ? hLive.theoreticalCents : 0;
          const tag =
            order <= 8 && Math.abs(cDiff) >= 0.5
              ? `${cDiff > 0 ? '+' : ''}${Math.round(cDiff)}c`
              : HARMONIC_INTERVAL_TAGS[order] || '';
          ctx.fillStyle = Math.abs(cDiff) > 10 ? '#f59e0b' : '#6f7771';
          ctx.fillText(tag, centerX, padT + plotH + 15);
        }
      }

      if (!frame.active && !frozen) {
        ctx.font = `600 11px ${FONT_UI}`;
        ctx.fillStyle = '#5c645e';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(
          frame.source === 'mic'
            ? 'マイクへ楽器音または声を入力してください'
            : '鍵盤を鳴らすと倍音構成が表示されます',
          padL + plotW * 0.5,
          padT + plotH * 0.5
        );
      }
    }

    /**
     * 対数周波数軸 FFT スペクトラムアナライザーを描画する（50Hz〜10,000Hz）
     * @param {object} frame
     */
    _drawSpectrum(frame) {
      const prep = prepareCanvas(this.dom.canvasSpectrum);
      if (!prep) return;
      const { ctx, w, h } = prep;

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0c0e0d';
      ctx.fillRect(0, 0, w, h);

      const padL = 36;
      const padR = 14;
      const padT = 22;
      const padB = 22;
      const plotW = Math.max(60, w - padL - padR);
      const plotH = Math.max(40, h - padT - padB);

      const fMin = 50;
      const fMax = 10000;
      const logMin = Math.log10(fMin);
      const logSpan = Math.log10(fMax) - logMin;
      const freqToX = (hz) => padL + ((Math.log10(Math.max(fMin, Math.min(fMax, hz))) - logMin) / logSpan) * plotW;

      ctx.font = `700 10px ${FONT_UI}`;
      ctx.fillStyle = '#9ca3af';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText('FFT 周波数スペクトラム (50 Hz – 10 kHz 対数表示)', padL, 4);

      // 周波数グリッドとラベル
      const gridFreqs = [60, 100, 200, 440, 1000, 2000, 5000, 10000];
      ctx.lineWidth = 1;
      ctx.font = `500 9px ${FONT_MONO}`;
      ctx.textBaseline = 'top';
      ctx.textAlign = 'center';
      gridFreqs.forEach((hz) => {
        const x = freqToX(hz);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
        ctx.beginPath();
        ctx.moveTo(x, padT);
        ctx.lineTo(x, padT + plotH);
        ctx.stroke();
        ctx.fillStyle = '#6f7771';
        ctx.fillText(hz >= 1000 ? `${hz / 1000}k` : String(hz), x, padT + plotH + 4);
      });

      // dB水平グリッド（0 dBFSまでフルヘッドルーム表示）
      [0, -20, -40, -60, -80].forEach((db) => {
        const norm = (db + 96) / 96;
        const y = padT + plotH * (1 - norm);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
        ctx.fillStyle = '#5c645e';
        ctx.textAlign = 'right';
        ctx.textBaseline = 'middle';
        ctx.fillText(`${db}`, padL - 4, y);
      });

      // 基音・倍音縦マーカー
      if (frame.target && Number.isFinite(frame.target.freq)) {
        const f0 = frame.target.freq;
        for (let k = 1; k <= 6; k += 1) {
          const hk = f0 * k;
          if (hk < fMin || hk > fMax) continue;
          const x = freqToX(hk);
          ctx.strokeStyle = k === 1 ? 'rgba(245, 158, 11, 0.8)' : 'rgba(74, 222, 128, 0.25)';
          ctx.lineWidth = k === 1 ? 1.5 : 1;
          ctx.beginPath();
          ctx.moveTo(x, padT);
          ctx.lineTo(x, padT + plotH);
          ctx.stroke();
          if (k === 1) {
            ctx.font = `700 9px ${FONT_MONO}`;
            ctx.fillStyle = '#f59e0b';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            ctx.fillText(`f₀ ${f0.toFixed(1)}Hz`, Math.min(padL + plotW - 65, x + 4), padT + 2);
          }
        }
      }

      const drawSpecCurve = (specDb, sr, fftSize, strokeColor, fillColor) => {
        if (!specDb || specDb.length === 0) return;
        const binHz = sr / fftSize;
        ctx.beginPath();
        const steps = Math.max(120, Math.floor(plotW));
        let started = false;
        for (let s = 0; s <= steps; s += 1) {
          const ratio = s / steps;
          const hz = fMin * Math.pow(fMax / fMin, ratio);
          const binFloat = hz / binHz;
          const b0 = Math.max(1, Math.min(specDb.length - 2, Math.floor(binFloat)));
          const b1 = Math.min(specDb.length - 1, Math.max(b0, Math.ceil(hz * 1.025 / binHz)));
          let maxDb = -100;
          for (let b = b0; b <= b1; b += 1) {
            const v = Number.isFinite(specDb[b]) ? specDb[b] : -100;
            if (v > maxDb) maxDb = v;
          }
          const norm = Math.max(0, Math.min(1, (maxDb + 96) / 96));
          const x = padL + ratio * plotW;
          const y = padT + plotH * (1 - norm);
          if (!started) {
            ctx.moveTo(x, y);
            started = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = 1.6;
        ctx.stroke();

        if (fillColor) {
          ctx.lineTo(padL + plotW, padT + plotH);
          ctx.lineTo(padL, padT + plotH);
          ctx.closePath();
          ctx.fillStyle = fillColor;
          ctx.fill();
        }
      };

      // フリーズスペクトラム（シアン輪郭線）
      if (frame.frozenSnapshot && frame.frozenSnapshot.spectrumDb) {
        drawSpecCurve(
          frame.frozenSnapshot.spectrumDb,
          frame.frozenSnapshot.sampleRate,
          frame.frozenSnapshot.fftSize,
          '#38bdf8',
          null
        );
      }

      // ライブスペクトラム（アンバー〜グリーン）
      drawSpecCurve(
        frame.spectrumDb,
        frame.sampleRate,
        frame.fftSize,
        '#4ade80',
        'rgba(74, 222, 128, 0.16)'
      );
    }

    /**
     * ゼロクロス同期オシロスコープを描画する
     * @param {object} frame
     */
    _drawWaveform(frame) {
      const prep = prepareCanvas(this.dom.canvasWaveform);
      if (!prep) return;
      const { ctx, w, h } = prep;

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0c0e0d';
      ctx.fillRect(0, 0, w, h);

      const padX = 8;
      const padT = 18;
      const padB = 6;
      const plotW = Math.max(30, w - padX * 2);
      const plotH = Math.max(20, h - padT - padB);
      const midY = padT + plotH * 0.5;

      ctx.font = `700 10px ${FONT_UI}`;
      ctx.fillStyle = '#9ca3af';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText('リアルタイム波形 (同期)', padX, 4);

      // センターライン
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(padX, midY);
      ctx.lineTo(padX + plotW, midY);
      ctx.stroke();

      const wave = frame.waveform;
      if (!frame.active || !wave || wave.length < 2) return;

      // 自動スケーリング（微小音でも見やすく、過大音はクリップ防止）
      let peak = 0;
      for (let i = 0; i < wave.length; i += 1) {
        const a = Math.abs(wave[i]);
        if (a > peak) peak = a;
      }
      const scale = peak > 0.002 ? Math.min(8, 0.84 / peak) : 1;

      ctx.beginPath();
      for (let i = 0; i < wave.length; i += 1) {
        const x = padX + (i / (wave.length - 1)) * plotW;
        const clampedVal = Math.max(-1, Math.min(1, wave[i] * scale));
        const y = midY - clampedVal * (plotH * 0.46);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = frame.active ? '#38bdf8' : '#334155';
      ctx.lineWidth = 1.7;
      ctx.stroke();
    }

    /**
     * スクロール式 ピッチ安定性＆音量（ダイナミクス）推移グラフを描画する
     * @param {object} frame
     * @param {number} tolerance
     * @param {number} windowMs
     */
    _drawHistory(frame, tolerance, windowMs) {
      const prep = prepareCanvas(this.dom.canvasHistory);
      if (!prep) return;
      const { ctx, w, h } = prep;

      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = '#0c0e0d';
      ctx.fillRect(0, 0, w, h);

      const padL = 32;
      const padR = 8;
      const padT = 18;
      const padB = 10;
      const plotW = Math.max(40, w - padL - padR);
      const plotH = Math.max(24, h - padT - padB);
      const midY = padT + plotH * 0.5;
      const maxCents = 50;

      ctx.font = `700 10px ${FONT_UI}`;
      ctx.fillStyle = '#9ca3af';
      ctx.textBaseline = 'top';
      ctx.textAlign = 'left';
      ctx.fillText('ピッチ安定推移（緑帯の中をまっすぐ保つ）', padL, 4);

      if (frame.active && frame.target && frame.target.writtenNote) {
        const absNow = Math.abs(frame.target.cents);
        ctx.font = `700 10px ${FONT_MONO}`;
        ctx.textAlign = 'right';
        ctx.fillStyle = absNow <= tolerance ? '#4ade80' : '#fbbf24';
        ctx.fillText(`現在: ${frame.target.writtenNote}`, padL + plotW, 4);
      }

      // 許容幅（±tolerance）のグリーン安全帯 ＋ OKゾーン表示
      const tolHalfH = (Math.min(maxCents, tolerance) / maxCents) * (plotH * 0.5);
      ctx.fillStyle = 'rgba(34, 197, 94, 0.1)';
      ctx.fillRect(padL, midY - tolHalfH, plotW, tolHalfH * 2);

      ctx.font = `600 8px ${FONT_UI}`;
      ctx.fillStyle = 'rgba(74, 222, 128, 0.72)';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText('OKゾーン', padL + plotW - 4, midY - 7);

      ctx.fillStyle = '#6f7771';
      ctx.textBaseline = 'top';
      ctx.fillText('▲高め', padL + plotW - 4, padT + 1);
      ctx.textBaseline = 'bottom';
      ctx.fillText('▼低め', padL + plotW - 4, padT + plotH - 1);

      // グリッド（+25, 0, -25c）
      ctx.font = `500 8px ${FONT_MONO}`;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      [25, 0, -25].forEach((c) => {
        const y = midY - (c / maxCents) * (plotH * 0.5);
        ctx.strokeStyle = c === 0 ? 'rgba(74, 222, 128, 0.35)' : 'rgba(255, 255, 255, 0.06)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(padL + plotW, y);
        ctx.stroke();
        ctx.fillStyle = c === 0 ? '#4ade80' : '#5c645e';
        ctx.fillText(c === 0 ? '0' : `${c > 0 ? '+' : ''}${c}`, padL - 4, y);
      });

      const history = frame.history || [];
      if (history.length < 2) return;

      const latestT = history[history.length - 1].t;
      const startT = latestT - windowMs;

      // 1. ダイナミクス（音量帯：青色エンベロープを上下対称に薄く敷く）
      ctx.beginPath();
      const upperPts = [];
      const lowerPts = [];
      for (let i = 0; i < history.length; i += 1) {
        const pt = history[i];
        if (pt.t < startT) continue;
        const x = padL + ((pt.t - startT) / windowMs) * plotW;
        const level = rmsDbToMeterNorm(pt.rmsDb);
        const halfAmp = level * (plotH * 0.44);
        upperPts.push({ x, y: midY - halfAmp });
        lowerPts.push({ x, y: midY + halfAmp });
      }
      if (upperPts.length >= 2) {
        ctx.moveTo(upperPts[0].x, upperPts[0].y);
        for (let i = 1; i < upperPts.length; i += 1) {
          ctx.lineTo(upperPts[i].x, upperPts[i].y);
        }
        for (let i = lowerPts.length - 1; i >= 0; i -= 1) {
          ctx.lineTo(lowerPts[i].x, lowerPts[i].y);
        }
        ctx.closePath();
        ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
        ctx.fill();
      }

      // 2. ピッチ軌跡（許容内＝緑 / 準適正＝アンバー / 外れ＝赤を色別に一括パス描画）と音名セグメント収集
      const paths = {
        good: new Path2D(),
        warn: new Path2D(),
        bad: new Path2D()
      };
      let prevPt = null;
      const segments = [];
      let curSeg = null;

      for (let i = 0; i < history.length; i += 1) {
        const pt = history[i];
        if (pt.t < startT) continue;
        if (!pt.valid || !Number.isFinite(pt.cents)) {
          prevPt = null;
          if (curSeg) {
            segments.push(curSeg);
            curSeg = null;
          }
          continue;
        }
        const x = padL + ((pt.t - startT) / windowMs) * plotW;
        const clampedC = Math.max(-maxCents, Math.min(maxCents, pt.cents));
        const y = midY - (clampedC / maxCents) * (plotH * 0.5);

        const isContinuous =
          prevPt && pt.concertMidi === prevPt.concertMidi && pt.t - prevPt.t < 220;

        if (isContinuous) {
          const absC = Math.abs(pt.cents);
          const key = absC <= tolerance ? 'good' : absC <= 15 ? 'warn' : 'bad';
          paths[key].moveTo(prevPt.x, prevPt.y);
          paths[key].lineTo(x, y);

          if (curSeg) {
            curSeg.endX = x;
          }
        } else {
          if (curSeg) segments.push(curSeg);
          curSeg = pt.writtenNote
            ? { label: pt.writtenNote, startX: x, endX: x }
            : null;
        }
        prevPt = { x, y, t: pt.t, concertMidi: pt.concertMidi };
      }
      if (curSeg) segments.push(curSeg);

      ctx.lineWidth = 2;
      ctx.strokeStyle = '#4ade80';
      ctx.stroke(paths.good);
      ctx.strokeStyle = '#f59e0b';
      ctx.stroke(paths.warn);
      ctx.strokeStyle = '#ef4444';
      ctx.stroke(paths.bad);

      // 3. 各発音セグメントの先頭へ音名ラベルを描画（重なり＆右端▲高め回避）
      if (segments.length > 0) {
        ctx.font = `700 9px ${FONT_MONO}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        let nextAllowedX = padL + 2;
        const maxRightX = padL + plotW - 38;
        const tagY = padT + 2;
        const tagH = 13;

        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i];
          const textW = ctx.measureText(seg.label).width;
          const boxW = textW + 8;
          const labelX = Math.max(padL + 2, seg.startX);

          // あまりに短いノイズ的断片や他ラベル・右端表示と被る箇所はスキップ
          if (labelX < nextAllowedX || labelX + boxW > maxRightX) {
            continue;
          }

          ctx.fillStyle = 'rgba(12, 14, 13, 0.85)';
          ctx.fillRect(labelX, tagY, boxW, tagH);
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
          ctx.lineWidth = 1;
          ctx.strokeRect(labelX + 0.5, tagY + 0.5, boxW - 1, tagH - 1);

          ctx.fillStyle = '#e4e4e7';
          ctx.fillText(seg.label, labelX + 4, tagY + tagH * 0.5 + 0.5);
          nextAllowedX = labelX + boxW + 6;
        }
      }
    }
  }

  HD.AnalyzerUI = AnalyzerUI;
})(window);
