/* ==========================================================================
   keyboardUI.js - レスポンシブ鍵盤の描画・マルチタッチ・PCキーボード制御
   ========================================================================== */
(function (global) {
  'use strict';

  const HD = (global.HD = global.HD || {});

  // 吹奏楽で標準的に用いるフラット系優先の音名表記
  const NOTE_NAMES_FLAT = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];
  const BLACK_SEMITONES = new Set([1, 3, 6, 8, 10]);

  // PC物理キーボードのキーコード（e.code）と半音オフセットの対応表
  const KEYBOARD_MAP = [
    { code: 'KeyA', offset: 0, label: 'A' },
    { code: 'KeyW', offset: 1, label: 'W' },
    { code: 'KeyS', offset: 2, label: 'S' },
    { code: 'KeyE', offset: 3, label: 'E' },
    { code: 'KeyD', offset: 4, label: 'D' },
    { code: 'KeyF', offset: 5, label: 'F' },
    { code: 'KeyT', offset: 6, label: 'T' },
    { code: 'KeyG', offset: 7, label: 'G' },
    { code: 'KeyY', offset: 8, label: 'Y' },
    { code: 'KeyH', offset: 9, label: 'H' },
    { code: 'KeyU', offset: 10, label: 'U' },
    { code: 'KeyJ', offset: 11, label: 'J' },
    { code: 'KeyK', offset: 12, label: 'K' },
    { code: 'KeyO', offset: 13, label: 'O' },
    { code: 'KeyL', offset: 14, label: 'L' },
    { code: 'KeyP', offset: 15, label: 'P' },
    { code: 'Semicolon', offset: 16, label: ';' },
    { code: 'Quote', offset: 17, label: ':' }
  ];

  const CODE_TO_OFFSET = new Map(KEYBOARD_MAP.map((item) => [item.code, item.offset]));
  const OFFSET_TO_SHORTCUT = new Map(KEYBOARD_MAP.map((item) => [item.offset, item.label]));

  /**
   * MIDIノート番号を「音名＋オクターブ」文字列（例: C4, B♭3）に変換する
   * @param {number} midi
   * @returns {string}
   */
  function midiToNoteName(midi) {
    const semitone = ((midi % 12) + 12) % 12;
    const octave = Math.floor(midi / 12) - 1;
    return `${NOTE_NAMES_FLAT[semitone]}${octave}`;
  }

  /**
   * 鍵盤UIを管理するクラス
   */
  class KeyboardUI {
    /**
     * @param {HTMLElement} container - 鍵盤を描画するDOM要素
     * @param {object} options
     * @param {number} options.startMidi - 左端のMIDIノート番号（例: 48 = C3）
     * @param {number} options.octaves - 表示オクターブ数（1 または 2）
     * @param {(midi: number) => void} options.onKeyDown - 鍵盤押下時のコールバック
     * @param {(midi: number) => void} options.onKeyUp - 鍵盤解放時のコールバック
     * @param {(isWarning: boolean) => void} [options.onImeWarning] - IMEオン検知通知コールバック
     * @param {'c_only'|'all_white'|'with_shortcut'} [options.labelMode='c_only'] - 鍵盤ラベル表示モード
     */
    constructor(container, options) {
      this.container = container;
      this.startMidi = options.startMidi ?? 48;
      this.octaves = options.octaves ?? 2;
      this.onKeyDown = options.onKeyDown || function () {};
      this.onKeyUp = options.onKeyUp || function () {};
      this.onImeWarning = options.onImeWarning || function () {};
      this.labelMode = options.labelMode || 'c_only';

      // MIDI番号 -> 鍵盤DOM要素のマップ
      this.keyElements = new Map();
      // 現在押下中のポインターID -> MIDI番号（マウス／ペン入力）
      this.activePointers = new Map();
      // 現在押下中のタッチ識別子 -> MIDI番号（スマホ・タブレット複数指同時押し用）
      this.activeTouches = new Map();
      // 現在押下中の物理キーボードコード -> MIDI番号
      this.activePhysicalKeys = new Map();
      // タッチ対応端末ではタッチ入力をネイティブ Touch Events で一元管理し pointercancel 誤解除を防ぐ
      this.useTouchEvents =
        'ontouchstart' in global || Boolean(global.navigator && global.navigator.maxTouchPoints > 0);
      // モーダル表示中などに物理キー入力を一時抑止するフラグ
      this.inputEnabled = true;
      // 指スライドによる隣接鍵盤への切替（グリッサンド演奏）の有効／無効
      this.glissandoEnabled = options.glissandoEnabled !== false;

      this._bindEvents();
      this.render(this.startMidi, this.octaves);
    }

    /**
     * 指定した開始MIDI番号・オクターブ数で鍵盤を再描画する
     * @param {number} startMidi
     * @param {number} octaves
     */
    render(startMidi, octaves) {
      // 範囲切替時は既存のポインター／物理キー入力を安全に解放する
      this.releaseAllInputs();

      this.startMidi = startMidi;
      this.octaves = octaves;
      this.keyElements.clear();
      this.container.innerHTML = '';

      const totalKeys = octaves * 12 + 1; // 上端のCを含む
      const keysData = [];
      let whiteCount = 0;

      for (let i = 0; i < totalKeys; i += 1) {
        const midi = startMidi + i;
        const semitone = ((midi % 12) + 12) % 12;
        const isBlack = BLACK_SEMITONES.has(semitone);
        if (!isBlack) {
          whiteCount += 1;
        }
        keysData.push({
          midi,
          offset: i,
          semitone,
          isBlack,
          whiteIndexBefore: whiteCount // 黒鍵の配置基準（直前までの白鍵数）
        });
      }

      // 白鍵を先にDOMへ追加（Flexboxで均等幅に配置）
      keysData.forEach((keyInfo) => {
        if (keyInfo.isBlack) return;
        const keyEl = this._createKeyElement(keyInfo);
        this.container.appendChild(keyEl);
        this.keyElements.set(keyInfo.midi, keyEl);
      });

      // 黒鍵を白鍵境界の正確なパーセンテージ位置に絶対配置（padding: 0 のためそのまま%指定）
      const blackWidthPct = (0.56 / whiteCount) * 100;
      keysData.forEach((keyInfo) => {
        if (!keyInfo.isBlack) return;
        const keyEl = this._createKeyElement(keyInfo);
        const boundaryPct = (keyInfo.whiteIndexBefore / whiteCount) * 100;
        keyEl.style.left = `${boundaryPct}%`;
        keyEl.style.width = `${blackWidthPct}%`;
        this.container.appendChild(keyEl);
        this.keyElements.set(keyInfo.midi, keyEl);
      });
    }

    /**
     * 1鍵分のボタン要素を生成する
     * @param {object} keyInfo
     * @returns {HTMLButtonElement}
     */
    _createKeyElement(keyInfo) {
      const btn = document.createElement('button');
      btn.type = 'button';
      // クリック後に鍵盤へフォーカスが残りSpace/Enterと干渉するのを防ぐ
      btn.tabIndex = -1;
      btn.className = `key ${keyInfo.isBlack ? 'black-key' : 'white-key'}`;
      btn.dataset.midi = String(keyInfo.midi);

      const noteName = midiToNoteName(keyInfo.midi);
      btn.setAttribute('aria-label', noteName);

      // ラベル表示モードに応じてC音のみ／全白鍵／ショートカット付を切り替える
      const showLabel =
        !keyInfo.isBlack && (keyInfo.semitone === 0 || this.labelMode !== 'c_only');
      if (showLabel) {
        const labelSpan = document.createElement('span');
        labelSpan.className = keyInfo.semitone === 0 ? 'key-label is-c' : 'key-label';
        labelSpan.textContent = keyInfo.semitone === 0 ? noteName : NOTE_NAMES_FLAT[keyInfo.semitone];
        btn.appendChild(labelSpan);
      }

      if (this.labelMode === 'with_shortcut') {
        const shortcut = OFFSET_TO_SHORTCUT.get(keyInfo.offset);
        if (shortcut) {
          const shortcutSpan = document.createElement('span');
          shortcutSpan.className = 'key-shortcut';
          shortcutSpan.textContent = shortcut;
          btn.appendChild(shortcutSpan);
        }
      }

      return btn;
    }

    /**
     * 鍵盤のラベル表示モードを変更し、再描画する
     * @param {'c_only'|'all_white'|'with_shortcut'} mode
     */
    setLabelMode(mode) {
      const normalized =
        mode === 'all_white' || mode === 'with_shortcut' ? mode : 'c_only';
      if (this.labelMode === normalized) return;
      this.labelMode = normalized;
      this.render(this.startMidi, this.octaves);
    }

    /**
     * グリッサンド（スライド演奏）の有効／無効を切り替える
     * @param {boolean} enabled
     */
    setGlissandoEnabled(enabled) {
      this.glissandoEnabled = Boolean(enabled);
    }

    /**
     * 物理キーボード入力の有効／無効を切り替える（設定モーダル開口中の貫通防止）
     * @param {boolean} enabled
     */
    setInputEnabled(enabled) {
      this.inputEnabled = Boolean(enabled);
      if (!this.inputEnabled) {
        const physicalMidis = Array.from(this.activePhysicalKeys.values());
        this.activePhysicalKeys.clear();
        physicalMidis.forEach((midi) => {
          if (!this._isMidiCurrentlyPressed(midi)) {
            this.onKeyUp(midi);
          }
        });
      }
    }

    /**
     * 外部の状態（押下中／HOLD保持中）に合わせて鍵盤のハイライトを更新する
     * @param {Set<number>} pressedSet
     * @param {Set<number>} heldSet
     */
    renderActiveState(pressedSet, heldSet) {
      this.keyElements.forEach((el, midi) => {
        el.classList.toggle('is-active', pressedSet.has(midi));
        el.classList.toggle('is-held', heldSet.has(midi));
      });
    }

    /**
     * 現在の全入力（ポインター・物理キー）を解放する
     */
    releaseAllInputs() {
      const pressedBefore = this._collectPressedMidis();
      this.activePointers.clear();
      this.activeTouches.clear();
      this.activePhysicalKeys.clear();
      pressedBefore.forEach((midi) => this.onKeyUp(midi));
    }

    /**
     * 現在押されている一意なMIDIノート集合を返す
     * @returns {Set<number>}
     */
    _collectPressedMidis() {
      const set = new Set();
      this.activePointers.forEach((midi) => set.add(midi));
      this.activeTouches.forEach((midi) => set.add(midi));
      this.activePhysicalKeys.forEach((midi) => set.add(midi));
      return set;
    }

    /**
     * 指定のMIDIノートが他入力で押されていなければ onKeyDown を通知する
     * @param {number} midi
     * @param {() => void} registerFn
     */
    _pressMidi(midi, registerFn) {
      const wasPressed = this._isMidiCurrentlyPressed(midi);
      registerFn();
      if (!wasPressed) {
        this.onKeyDown(midi);
      }
    }

    /**
     * 入力解除後に他入力が残っていなければ onKeyUp を通知する
     * @param {number} midi
     * @param {() => void} unregisterFn
     */
    _releaseMidi(midi, unregisterFn) {
      unregisterFn();
      if (!this._isMidiCurrentlyPressed(midi)) {
        this.onKeyUp(midi);
      }
    }

    /**
     * @param {number} midi
     * @returns {boolean}
     */
    _isMidiCurrentlyPressed(midi) {
      for (const m of this.activePointers.values()) {
        if (m === midi) return true;
      }
      for (const m of this.activeTouches.values()) {
        if (m === midi) return true;
      }
      for (const m of this.activePhysicalKeys.values()) {
        if (m === midi) return true;
      }
      return false;
    }

    /**
     * イベント対象要素から鍵盤MIDIを判定し、取得できない場合のみ座標から検索する
     * @param {EventTarget|null} target
     * @param {number} clientX
     * @param {number} clientY
     * @returns {number|null}
     */
    _findMidiFromTargetOrPoint(target, clientX, clientY) {
      const directKeyEl = target && target.closest ? target.closest('.key') : null;
      if (directKeyEl && this.container.contains(directKeyEl)) {
        const parsed = Number(directKeyEl.dataset.midi);
        if (Number.isFinite(parsed)) return parsed;
      }
      return this._findMidiAtPoint(clientX, clientY);
    }

    /**
     * 座標位置にある鍵盤のMIDIノート番号を取得する
     * @param {number} clientX
     * @param {number} clientY
     * @returns {number|null}
     */
    _findMidiAtPoint(clientX, clientY) {
      const el = document.elementFromPoint(clientX, clientY);
      const keyEl = el ? el.closest('.key') : null;
      if (!keyEl || !this.container.contains(keyEl)) {
        return null;
      }
      const midi = Number(keyEl.dataset.midi);
      return Number.isFinite(midi) ? midi : null;
    }

    /**
     * Pointer Events と物理キーボードイベントを登録する
     */
    _bindEvents() {
      // マウス・ペン操作（タッチ端末では Touch Events 側で一元管理し pointercancel 誤解除を回避）
      this.container.addEventListener('pointerdown', (e) => {
        if (this.useTouchEvents && e.pointerType === 'touch') {
          e.preventDefault();
          return;
        }
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        e.preventDefault();

        const midi = this._findMidiFromTargetOrPoint(e.target, e.clientX, e.clientY);
        if (midi === null) return;

        if (e.pointerType !== 'touch') {
          try {
            this.container.setPointerCapture(e.pointerId);
          } catch (_) {
            // 一部環境で失敗しても動作を継続する
          }
        }

        this._pressMidi(midi, () => {
          this.activePointers.set(e.pointerId, midi);
        });
      });

      // 指・マウスを押したまま横に滑らせるグリッサンド操作に対応
      this.container.addEventListener('pointermove', (e) => {
        if (this.useTouchEvents && e.pointerType === 'touch') return;
        if (!this.activePointers.has(e.pointerId)) return;

        // マウスボタンが離されていた場合（画面外で離した場合の取りこぼし対策）は即座に解放する
        if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
          const releasedMidi = this.activePointers.get(e.pointerId);
          this._releaseMidi(releasedMidi, () => {
            this.activePointers.delete(e.pointerId);
          });
          return;
        }
        if (!this.glissandoEnabled) return;

        const prevMidi = this.activePointers.get(e.pointerId);
        const nextMidi = this._findMidiAtPoint(e.clientX, e.clientY);
        if (prevMidi === nextMidi) return;

        this._releaseMidi(prevMidi, () => {
          this.activePointers.delete(e.pointerId);
        });

        if (nextMidi !== null) {
          this._pressMidi(nextMidi, () => {
            this.activePointers.set(e.pointerId, nextMidi);
          });
        }
      });

      const handlePointerEnd = (e) => {
        if (this.useTouchEvents && e.pointerType === 'touch') return;
        if (!this.activePointers.has(e.pointerId)) return;
        const midi = this.activePointers.get(e.pointerId);
        this._releaseMidi(midi, () => {
          this.activePointers.delete(e.pointerId);
        });
      };

      // 画面外で指やマウスを離しても取りこぼさないようwindow側でも監視する
      window.addEventListener('pointerup', handlePointerEnd);
      window.addEventListener('pointercancel', handlePointerEnd);

      // コンテキストメニュー（スマホ長押しメニュー等）を抑止
      this.container.addEventListener('contextmenu', (e) => e.preventDefault());

      // スマホ・タブレット複数指同時押し（ネイティブ Touch Events）
      this.container.addEventListener(
        'touchstart',
        (e) => {
          e.preventDefault();
          const changed = e.changedTouches || [];
          for (let i = 0; i < changed.length; i += 1) {
            const touch = changed[i];
            const midi = this._findMidiFromTargetOrPoint(
              touch.target,
              touch.clientX,
              touch.clientY
            );
            if (midi === null) continue;
            this._pressMidi(midi, () => {
              this.activeTouches.set(touch.identifier, midi);
            });
          }
        },
        { passive: false }
      );

      this.container.addEventListener(
        'touchmove',
        (e) => {
          e.preventDefault();
          if (!this.glissandoEnabled) return;
          const changed = e.changedTouches || [];
          for (let i = 0; i < changed.length; i += 1) {
            const touch = changed[i];
            if (!this.activeTouches.has(touch.identifier)) continue;
            const prevMidi = this.activeTouches.get(touch.identifier);
            const nextMidi = this._findMidiAtPoint(touch.clientX, touch.clientY);
            if (prevMidi === nextMidi) continue;

            this._releaseMidi(prevMidi, () => {
              this.activeTouches.delete(touch.identifier);
            });
            if (nextMidi !== null) {
              this._pressMidi(nextMidi, () => {
                this.activeTouches.set(touch.identifier, nextMidi);
              });
            }
          }
        },
        { passive: false }
      );

      const handleTouchEnd = (e) => {
        e.preventDefault();
        const changed = e.changedTouches || [];
        for (let i = 0; i < changed.length; i += 1) {
          const touch = changed[i];
          if (!this.activeTouches.has(touch.identifier)) continue;
          const midi = this.activeTouches.get(touch.identifier);
          this._releaseMidi(midi, () => {
            this.activeTouches.delete(touch.identifier);
          });
        }
        // OS側で取りこぼされたタッチ識別子が残っていれば e.touches と照合して安全に解放する
        if (e.touches) {
          const remainingIds = new Set();
          for (let i = 0; i < e.touches.length; i += 1) {
            remainingIds.add(e.touches[i].identifier);
          }
          Array.from(this.activeTouches.entries()).forEach(([id, midi]) => {
            if (!remainingIds.has(id)) {
              this._releaseMidi(midi, () => {
                this.activeTouches.delete(id);
              });
            }
          });
        }
      };

      this.container.addEventListener('touchend', handleTouchEnd, { passive: false });
      this.container.addEventListener('touchcancel', handleTouchEnd, { passive: false });

      // iOS/iPadOS Safari の2本指ピンチズームジェスチャーが和音押下を奪うのを抑止
      ['gesturestart', 'gesturechange', 'gestureend'].forEach((evtName) => {
        this.container.addEventListener(evtName, (e) => e.preventDefault(), { passive: false });
      });

      // PC物理キーボード入力（日本語IMEオン時はProcessキーになるため警告を出して安全に無視する）
      window.addEventListener('keydown', (e) => {
        if (!this.inputEnabled) return;
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        const target = e.target;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

        if (e.isComposing || e.key === 'Process' || e.keyCode === 229) {
          this.onImeWarning(true);
          return;
        }

        if (e.repeat) return;

        const offset = CODE_TO_OFFSET.get(e.code);
        if (offset === undefined) return;

        // 正常にキーを認識できたらIME警告を解除する
        this.onImeWarning(false);

        if (offset > this.octaves * 12) return;

        e.preventDefault();
        const midi = this.startMidi + offset;
        if (this.activePhysicalKeys.has(e.code)) return;

        this._pressMidi(midi, () => {
          this.activePhysicalKeys.set(e.code, midi);
        });
      });

      window.addEventListener('keyup', (e) => {
        if (!this.activePhysicalKeys.has(e.code)) return;
        const midi = this.activePhysicalKeys.get(e.code);
        this._releaseMidi(midi, () => {
          this.activePhysicalKeys.delete(e.code);
        });
      });

      // 日本語入力確定後に物理キー状態が残らないよう安全にクリアする
      window.addEventListener('compositionend', () => {
        const physicalMidis = Array.from(this.activePhysicalKeys.values());
        this.activePhysicalKeys.clear();
        physicalMidis.forEach((midi) => {
          if (!this._isMidiCurrentlyPressed(midi)) {
            this.onKeyUp(midi);
          }
        });
      });

      // タブ切り替えやウィンドウ非アクティブ化時に押しっぱなしを防ぐ
      window.addEventListener('blur', () => {
        this.releaseAllInputs();
      });
    }
  }

  HD.KeyboardUI = KeyboardUI;
  HD.NoteUtil = {
    midiToNoteName,
    NOTE_NAMES_FLAT
  };
})(window);
