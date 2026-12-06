/**
 * practice.js — 木琴辅助练习：动态泳道 + 瀑布流
 *
 * 和 abcjs 的关系：
 *   - 音频、时间轴仍由 score.js / ScorePlayer 负责；
 *   - 本模块只读 player.currentTime()，用它驱动 Canvas 下落。
 *
 * 麦克风/判定逻辑暂时关闭，相关代码保留但不在帧循环里执行。
 */

import { noteMidi } from './abc.js?v=20261128r';
import { PRACTICE_PRESETS, LANE_PALETTE, DEFAULT_THRESHOLDS } from './practice-presets.js?v=20261128r';

const LOOKAHEAD = 4.2;            // 默认提前显示多少秒，speed 会缩放它
const MIN_FREQ = 180;             // 木琴低音区
const MAX_FREQ = 1600;            // 滤掉高频泛音
const PITCH_CENTS = 60;           // 频率匹配容差
const RMS_THRESHOLD = 0.008;      // 麦克风能量阈值
const CALIBRATION_KEY = 'xylophone.practice.calibration';
const CALIBRATION_MAX = 300;
const PRESET_KEY = 'xylophone.practice.scheme';
const PRESET_CONFIG_PREFIX = 'xylophone.practice.config.';
const CUSTOM_SCHEMES_KEY = 'xylophone.practice.customSchemes';
const DEFAULT_LANE_WIDTH = 2.5;   // 15 键木琴单键宽 2.5cm
const SCREEN_WIDTH_KEY = 'xylophone.practice.screenWidth.v2';
const DEFAULT_SCREEN_WIDTH = 30.3;

const COLORS = {
  bgTop: '#0a0f19',
  bgBottom: '#05070c',
  laneA: 'rgba(120, 160, 220, 0.035)',
  laneB: 'rgba(120, 160, 220, 0.065)',
  laneLine: 'rgba(140, 180, 240, 0.14)',
  judge: '#7ee7ff',
  pending: '#f0a35e',
  active: '#ffd18a',
  perfect: '#ffd76a',
  good: '#62e08c',
  hit: '#62e08c',
  miss: '#ff6b6b',
  text: '#e9eef8',
  muted: '#8b98ab',
  unused: '#3b414c',
  unusedInk: '#727a87',
};

const MIDI_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];

function midiToFreq(midi) {
  return 440 * (2 ** ((midi - 69) / 12));
}

function midiName(midi) {
  return `${MIDI_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function roundedRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function hexToRgba(hex, alpha) {
  const value = String(hex || '#888888').replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value;
  const n = Number.parseInt(full, 16) || 0;
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function textOnColor(hex) {
  const value = String(hex || '#888888').replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value;
  const n = Number.parseInt(full, 16) || 0;
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 150 ? '#10151f' : '#ffffff';
}

/** YIN 基频检测；只返回 180–1600Hz 范围内的结果。 */
export class PitchDetector {
  constructor(analyser, sampleRate) {
    this.analyser = analyser;
    this.sampleRate = sampleRate;
    this.buffer = new Float32Array(analyser.fftSize);
    this.size = 2048;
    this.minLag = Math.max(2, Math.floor(sampleRate / MAX_FREQ));
    this.maxLag = Math.min(this.size - 2, Math.floor(sampleRate / MIN_FREQ));
    this.diff = new Float32Array(this.maxLag + 2);
    this.cmnd = new Float32Array(this.maxLag + 2);
  }

  read() {
    this.analyser.getFloatTimeDomainData(this.buffer);
    const offset = this.buffer.length - this.size;
    const x = this.buffer.subarray(offset);

    let square = 0;
    for (let i = 0; i < this.size; i += 1) square += x[i] * x[i];
    const rms = Math.sqrt(square / this.size);
    if (rms < RMS_THRESHOLD) return null;

    const { diff, cmnd } = this;
    for (let lag = 1; lag <= this.maxLag; lag += 1) {
      let sum = 0;
      const end = this.size - lag;
      for (let i = 0; i < end; i += 1) {
        const delta = x[i] - x[i + lag];
        sum += delta * delta;
      }
      diff[lag] = sum;
    }

    cmnd[0] = 1;
    let running = 0;
    for (let lag = 1; lag <= this.maxLag; lag += 1) {
      running += diff[lag];
      cmnd[lag] = running > 0 ? (diff[lag] * lag) / running : 1;
    }

    let tau = -1;
    for (let lag = this.minLag; lag <= this.maxLag; lag += 1) {
      if (cmnd[lag] < 0.18) {
        while (lag + 1 <= this.maxLag && cmnd[lag + 1] < cmnd[lag]) lag += 1;
        tau = lag;
        break;
      }
    }
    if (tau < 0) {
      let best = Infinity;
      for (let lag = this.minLag; lag <= this.maxLag; lag += 1) {
        if (cmnd[lag] < best) {
          best = cmnd[lag];
          tau = lag;
        }
      }
      if (best > 0.35) return null;
    }

    let refined = tau;
    if (tau > this.minLag && tau < this.maxLag) {
      const a = cmnd[tau - 1];
      const b = cmnd[tau];
      const c = cmnd[tau + 1];
      const denominator = 2 * (a - 2 * b + c);
      if (Math.abs(denominator) > 1e-9) {
        refined = tau + (a - c) / denominator;
      }
    }

    const frequency = this.sampleRate / refined;
    if (frequency < MIN_FREQ || frequency > MAX_FREQ) return null;

    const midiFloat = 69 + 12 * Math.log2(frequency / 440);
    const midi = Math.round(midiFloat);
    const cents = 1200 * Math.log2(frequency / midiToFreq(midi));
    const confidence = 1 - cmnd[tau];
    if (confidence < 0.4) return null;

    return { frequency, midi, cents, confidence };
  }
}

export class PracticeMode {
  constructor({ getParsed, getTimeline, getPlayer, getTitle, prepareLeadIn, resetLeadIn, onEnter, onExit } = {}) {
    this.getParsed = getParsed;
    this.getTimeline = getTimeline;
    this.getPlayer = getPlayer;
    this.getTitle = getTitle;
    this.prepareLeadIn = prepareLeadIn;
    this.resetLeadIn = resetLeadIn;
    this.onEnter = onEnter;
    this.onExit = onExit;

    this.overlay = document.getElementById('practice-overlay');
    this.canvas = document.getElementById('practice-canvas');
    this.ctx = this.canvas.getContext('2d');
    this.songEl = document.getElementById('practice-song');
    this.rangeEl = document.getElementById('practice-range');
    this.micBtn = document.getElementById('practice-mic');
    this.pauseBtn = document.getElementById('practice-pause');
    this.restartBtn = document.getElementById('practice-restart');
    this.closeBtn = document.getElementById('practice-close');
    this.perfectEl = document.getElementById('practice-perfect');
    this.goodEl = document.getElementById('practice-good');
    this.missesEl = document.getElementById('practice-misses');
    this.accuracyEl = document.getElementById('practice-accuracy');
    this.comboEl = document.getElementById('practice-combo');
    this.pitchEl = document.getElementById('practice-pitch');
    this.statusEl = document.getElementById('practice-status');
    this.calibrationInput = document.getElementById('practice-calibration');
    this.calibrationValue = document.getElementById('practice-calibration-value');
    this.launchBtn = document.getElementById('btn-practice');
    this.configBtn = document.getElementById('practice-config-btn');
    this.previewBtn = document.getElementById('practice-preview-btn');
    this.configPanel = document.getElementById('practice-config');
    this.configClose = document.getElementById('practice-config-close');
    this.configDone = document.getElementById('practice-config-done');
    this.configReset = document.getElementById('practice-config-reset');
    this.schemeSelect = document.getElementById('practice-scheme');
    this.schemeDesc = document.getElementById('practice-scheme-desc');
    this.schemeNameInput = document.getElementById('practice-scheme-name');
    this.schemeSave = document.getElementById('practice-scheme-save');
    this.schemeDelete = document.getElementById('practice-scheme-delete');
    this.speedInput = document.getElementById('practice-speed');
    this.speedValue = document.getElementById('practice-speed-value');
    this.screenWidthInput = document.getElementById('practice-screen-width');
    this.screenWidthValue = document.getElementById('practice-screen-width-value');
    this.perfectInput = document.getElementById('practice-perfect-threshold');
    this.goodInput = document.getElementById('practice-good-threshold');
    this.missInput = document.getElementById('practice-miss-threshold');
    this.laneList = document.getElementById('practice-lane-list');

    this.active = false;
    this.finished = false;
    this.data = null;
    this.lanes = [];
    this.time = 0;
    this.raf = 0;
    this.W = 0;
    this.H = 0;
    this.dpr = 1;

    this.perfect = 0;
    this.good = 0;
    this.hits = 0;
    this.misses = 0;
    this.combo = 0;
    this.bestCombo = 0;
    this.effects = [];
    this.sparks = [];
    this.judgeFlash = null;
    this.lastAccepted = null;
    this.lastPitchAt = 0;
    this.lastDetectAt = 0;
    this.audioBusy = false;
    this.leadIn = 3;

    this.preview = false;
    this.previewStart = 0;
    this.previewNotes = [];
    this.previewDuration = 4;
    this.dragIndex = -1;
    this.dragStartX = 0;
    this.dragWeights = [];
    this.scrollX = 0;
    this.panning = false;
    this.panStartX = 0;
    this.panStartScroll = 0;

    this.stream = null;
    this.micCtx = null;
    this.analyser = null;
    this.detector = null;
    this.micActive = false;

    this.customSchemes = this.loadCustomSchemes();
    this.presets = [...PRACTICE_PRESETS, ...this.customSchemes];
    this.presetId = this.loadPresetId();
    this.config = this.loadConfig(this.presetId);
    this.screenWidthCm = this.loadScreenWidth();

    this.calibration = this.loadCalibration();
    this.calibrationInput.value = String(this.calibration);
    this.updateCalibrationLabel();
    this.fillSchemeOptions();
    this.bindUi();
    this.updateConfigUi();
  }

  loadCustomSchemes() {
    try {
      const parsed = JSON.parse(localStorage.getItem(CUSTOM_SCHEMES_KEY) || '[]');
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item) => item && item.id && item.name && Array.isArray(item.lanes))
        .map((item) => ({ ...item, custom: true }));
    } catch (err) {
      return [];
    }
  }

  persistCustomSchemes() {
    try {
      localStorage.setItem(CUSTOM_SCHEMES_KEY, JSON.stringify(this.customSchemes));
    } catch (err) {
      // 隐私模式忽略
    }
  }

  findPreset(id) {
    return this.presets.find((preset) => preset.id === id) || this.presets[0];
  }

  loadPresetId() {
    try {
      const saved = localStorage.getItem(PRESET_KEY);
      if (saved && this.presets.some((preset) => preset.id === saved)) return saved;
    } catch (err) {
      // 忽略
    }
    return this.presets[0]?.id || 'auto';
  }

  normalizeThresholds(values = {}) {
    const perfect = clamp(Math.round(Number(values.perfect) || DEFAULT_THRESHOLDS.perfect), 10, 300);
    const good = clamp(Math.round(Number(values.good) || DEFAULT_THRESHOLDS.good), perfect, 400);
    const miss = clamp(Math.round(Number(values.miss) || DEFAULT_THRESHOLDS.miss), good, 600);
    return { perfect, good, miss };
  }

  loadConfig(id) {
    const preset = this.findPreset(id);
    let saved = {};
    try {
      saved = JSON.parse(localStorage.getItem(PRESET_CONFIG_PREFIX + preset.id) || '{}') || {};
    } catch (err) {
      saved = {};
    }

    const thresholds = this.normalizeThresholds({
      ...DEFAULT_THRESHOLDS,
      ...(preset.thresholds || {}),
      ...(saved.thresholds || {}),
    });

    const laneStyles = {};
    for (const [label, style] of Object.entries(preset.laneStyles || {})) {
      laneStyles[label] = { ...style };
    }
    for (const [label, style] of Object.entries(saved.laneStyles || {})) {
      laneStyles[label] = { ...(laneStyles[label] || {}), ...style };
    }

    return {
      id: preset.id,
      name: preset.name,
      description: preset.description,
      speed: clamp(Number(saved.speed) || preset.speed || 1, 0.5, 2),
      thresholds,
      lanes: (preset.lanes || []).map((lane) => ({ ...lane })),
      laneStyles,
    };
  }

  saveConfig() {
    try {
      localStorage.setItem(PRESET_KEY, this.config.id);
      localStorage.setItem(PRESET_CONFIG_PREFIX + this.config.id, JSON.stringify({
        speed: this.config.speed,
        thresholds: this.config.thresholds,
        laneStyles: this.config.laneStyles,
      }));
    } catch (err) {
      // 隐私模式忽略
    }
  }

  fillSchemeOptions() {
    if (!this.schemeSelect) return;
    this.schemeSelect.innerHTML = '';
    for (const preset of this.presets) {
      const option = document.createElement('option');
      option.value = preset.id;
      option.textContent = preset.custom ? `${preset.name}（本地）` : preset.name;
      this.schemeSelect.append(option);
    }
    this.schemeSelect.value = this.config.id;
  }

  updateConfigUi() {
    if (!this.schemeSelect) return;
    this.schemeSelect.value = this.config.id;
    if (this.schemeDesc) this.schemeDesc.textContent = this.config.description || '';
    if (this.schemeNameInput) this.schemeNameInput.value = this.config.name;
    const currentPreset = this.findPreset(this.config.id);
    if (this.schemeDelete) this.schemeDelete.hidden = !(currentPreset && currentPreset.custom);
    if (this.schemeSave) this.schemeSave.textContent = currentPreset && currentPreset.custom ? '保存当前方案' : '保存为新方案';
    if (this.speedInput) this.speedInput.value = String(this.config.speed);
    if (this.speedValue) this.speedValue.textContent = `×${this.config.speed.toFixed(1)}`;
    if (this.screenWidthInput) this.screenWidthInput.value = String(this.screenWidthCm);
    if (this.screenWidthValue) this.screenWidthValue.textContent = `${this.screenWidthCm.toFixed(1)} cm`;
    if (this.perfectInput) this.perfectInput.value = String(this.config.thresholds.perfect);
    if (this.goodInput) this.goodInput.value = String(this.config.thresholds.good);
    if (this.missInput) this.missInput.value = String(this.config.thresholds.miss);
    this.renderLaneEditor();
  }

  applyConfigToLanes() {
    this.lanes.forEach((lane, index) => {
      const style = this.config.laneStyles[lane.label] || {};
      lane.color = style.color || LANE_PALETTE[index % LANE_PALETTE.length];
      lane.weight = clamp(Number(style.width) || DEFAULT_LANE_WIDTH, 0.5, 5);
    });
  }

  updateLaneStyle(label, patch) {
    const lane = this.lanes.find((item) => item.label === label);
    if (!lane) return;
    const style = { ...(this.config.laneStyles[label] || {}), ...patch };
    this.config.laneStyles[label] = style;
    if (patch.color) lane.color = patch.color;
    if (patch.width) lane.weight = clamp(Number(patch.width) || DEFAULT_LANE_WIDTH, 0.5, 5);
    this.saveConfig();
    this.draw(this.time);
  }

  renderLaneEditor() {
    if (!this.laneList) return;
    this.laneList.innerHTML = '';
    if (!this.lanes.length) {
      const empty = document.createElement('p');
      empty.className = 'practice-hint';
      empty.textContent = '当前曲谱还没有可练习的音符。';
      this.laneList.append(empty);
      return;
    }

    for (const lane of this.lanes) {
      const row = document.createElement('div');
      row.className = 'practice-lane-row';

      const color = document.createElement('input');
      color.type = 'color';
      color.value = lane.color;
      color.setAttribute('aria-label', `${lane.label} 泳道颜色`);
      color.addEventListener('input', () => {
        lane.color = color.value;
        this.updateLaneStyle(lane.label, { color: color.value });
      });

      const label = document.createElement('span');
      label.className = 'practice-lane-label';
      label.textContent = lane.label;

      const width = document.createElement('input');
      width.type = 'range';
      width.min = '0.5';
      width.max = '5';
      width.step = '0.1';
      width.value = String(lane.weight);
      width.setAttribute('aria-label', `${lane.label} 泳道宽度`);
      width.addEventListener('input', () => {
        lane.weight = Number(width.value);
        this.updateLaneStyle(lane.label, { width: lane.weight });
      });

      const widthLabel = document.createElement('span');
      widthLabel.className = 'practice-lane-width';
      widthLabel.textContent = `${lane.weight.toFixed(1)} cm`;
      width.addEventListener('input', () => {
        widthLabel.textContent = `${lane.weight.toFixed(1)} cm`;
      });

      row.append(color, label, width, widthLabel);
      this.laneList.append(row);
    }
  }

  openConfig() {
    if (!this.active) return;
    this.configPanel.hidden = false;
    this.updateConfigUi();
    const player = this.getPlayer();
    if (player && player.state === 'playing') {
      player.pause();
      this.setStatus('配置中：改完点「完成」继续');
    }
    this.configClose.focus({ preventScroll: true });
  }

  closeConfig() {
    this.configPanel.hidden = true;
    this.draw(this.time);
  }

  resetConfig() {
    try {
      localStorage.removeItem(PRESET_CONFIG_PREFIX + this.config.id);
    } catch (err) {
      // 忽略
    }
    this.config = this.loadConfig(this.config.id);
    this.applyConfigToLanes();
    this.updateConfigUi();
    this.draw(this.time);
    this.setStatus('已恢复本方案的默认颜色、宽度和阈值');
  }

  saveScheme() {
    if (!this.active) return;
    const name = (this.schemeNameInput.value || '').trim() || '我的木琴方案';
    const lanes = this.lanes.map((lane) => ({
      label: lane.label,
      color: lane.color,
      width: lane.weight,
    }));
    const scheme = {
      id: `custom-${Date.now()}`,
      name,
      description: `保存在本机浏览器的自定义方案（${lanes.length} 键）。`,
      custom: true,
      speed: this.config.speed,
      thresholds: { ...this.config.thresholds },
      lanes,
      laneStyles: JSON.parse(JSON.stringify(this.config.laneStyles)),
    };

    const currentPreset = this.findPreset(this.config.id);
    if (currentPreset && currentPreset.custom && currentPreset.name === name) {
      // 改完当前本地方案再点保存：直接更新，不再多出一份
      Object.assign(currentPreset, {
        speed: scheme.speed,
        thresholds: scheme.thresholds,
        lanes: scheme.lanes,
        laneStyles: scheme.laneStyles,
        description: scheme.description,
      });
      this.persistCustomSchemes();
      try { localStorage.removeItem(PRESET_CONFIG_PREFIX + currentPreset.id); } catch (err) { /* 忽略 */ }
      this.config = this.loadConfig(currentPreset.id);
      this.applyConfigToLanes();
      this.fillSchemeOptions();
      this.schemeSelect.value = currentPreset.id;
      this.saveConfig();
      this.updateConfigUi();
      this.draw(this.time);
      this.setStatus(`方案「${name}」已更新到本机浏览器`);
      return;
    }

    this.customSchemes.push(scheme);
    this.persistCustomSchemes();
    this.presets = [...PRACTICE_PRESETS, ...this.customSchemes];
    this.config = this.loadConfig(scheme.id);
    this.applyConfigToLanes();
    this.fillSchemeOptions();
    this.schemeSelect.value = scheme.id;
    this.saveConfig();
    this.updateConfigUi();
    this.draw(this.time);
    this.setStatus(`方案「${name}」已保存到本机浏览器（${lanes.length} 键）`);
  }

  deleteScheme() {
    const preset = this.findPreset(this.config.id);
    if (!preset || !preset.custom) return;
    if (!window.confirm(`删除本地方案「${preset.name}」？`)) return;

    this.customSchemes = this.customSchemes.filter((item) => item.id !== preset.id);
    this.persistCustomSchemes();
    try {
      localStorage.removeItem(PRESET_CONFIG_PREFIX + preset.id);
    } catch (err) {
      // 忽略
    }
    this.presets = [...PRACTICE_PRESETS, ...this.customSchemes];
    this.fillSchemeOptions();
    this.onSchemeChange(PRACTICE_PRESETS[0].id);
    this.updateConfigUi();
    this.setStatus(`已删除本地方案「${preset.name}」`);
  }


  onSchemeChange(value) {
    const wasPreview = this.preview;
    this.config = this.loadConfig(value);
    try { localStorage.setItem(PRESET_KEY, value); } catch (err) { /* 忽略 */ }

    if (this.active && this.data) {
      const player = this.getPlayer();
      if (player && player.state === 'playing') {
        try { player.pause(); } catch (err) { /* 忽略 */ }
      }
      try {
        const data = this.buildData();
        this.data = data;
        this.lanes = data.lanes;
        this.updateRangeLabel();
        this.resize();
        this.scrollToUsed();
        this.resetRound();
        this.finished = false;
        this.preview = wasPreview;
        this.previewBtn.textContent = wasPreview ? '■ 结束预览' : '▶ 预览';
        if (wasPreview) {
          this.previewNotes = this.makePreviewNotes();
          this.previewStart = performance.now();
        }
      } catch (err) {
        console.error(err);
        this.setStatus(err.message, true);
        return;
      }
    }

    this.updateConfigUi();
    this.draw(this.time);
    this.setStatus(`已切换到「${this.config.name}」`);
    if (!wasPreview) this.startAudio();
  }

  onSpeedChange(value) {
    this.config.speed = clamp(Number(value) || 1, 0.5, 2);
    if (this.speedValue) this.speedValue.textContent = `×${this.config.speed.toFixed(1)}`;
    this.saveConfig();
    this.draw(this.time);
  }

  onThresholdChange() {
    this.config.thresholds = this.normalizeThresholds({
      perfect: this.perfectInput.value,
      good: this.goodInput.value,
      miss: this.missInput.value,
    });
    this.perfectInput.value = String(this.config.thresholds.perfect);
    this.goodInput.value = String(this.config.thresholds.good);
    this.missInput.value = String(this.config.thresholds.miss);
    this.saveConfig();
    this.setStatus(`判定：Perfect ${this.config.thresholds.perfect}ms / Good ${this.config.thresholds.good}ms / Miss ${this.config.thresholds.miss}ms`);
  }

  makePreviewNotes() {
    const notes = [];
    const used = this.lanes
      .map((lane, index) => ({ lane, index }))
      .filter((item) => item.lane.used)
      .map((item) => item.index);
    const targets = used.length ? used : this.lanes.map((lane, index) => index);
    const count = Math.max(1, targets.length);
    const step = 0.28;
    for (let cycle = 0; cycle < 2; cycle += 1) {
      for (let i = 0; i < count; i += 1) {
        const laneIndex = targets[i];
        const start = 0.35 + i * step + cycle * (count * step + 0.9);
        notes.push({
          lane: laneIndex,
          label: this.lanes[laneIndex].label,
          start,
          end: start + 0.35,
          state: 'pending',
          stateAt: 0,
          sparked: false,
        });
      }
    }
    this.previewDuration = notes.reduce((max, note) => Math.max(max, note.end), 0) + 1;
    return notes;
  }

  startPreview() {
    if (!this.active) return;
    this.configPanel.hidden = true;
    this.preview = true;
    this.previewStart = performance.now();
    this.previewNotes = this.makePreviewNotes();
    this.sparks = [];
    this.judgeFlash = null;
    this.previewBtn.textContent = '■ 结束预览';
    const player = this.getPlayer();
    if (player && player.state === 'playing') player.pause();
    this.setStatus('预览模式：左右滑动换琴键，拖动边界调宽');
    this.draw(0);
  }

  stopPreview() {
    if (!this.preview) return;
    this.preview = false;
    this.previewBtn.textContent = '▶ 预览';
    this.restart();
  }

  togglePreview() {
    if (this.preview) this.stopPreview();
    else this.startPreview();
  }

  getLaneGeometry() {
    const W = this.W || 1;
    const weights = this.lanes.map((lane) => Math.max(0.5, Number(lane.weight) || DEFAULT_LANE_WIDTH));
    const scrollable = (this.config.lanes || []).length > 0;
    let widths;

    if (scrollable) {
      // 按屏幕实际宽度把「2.5cm」换算成像素，总宽可以超过屏幕，左右滑动
      const pxPerCm = W / clamp(this.screenWidthCm || DEFAULT_SCREEN_WIDTH, 20, 80);
      widths = weights.map((weight) => Math.max(18, weight * pxPerCm));
    } else {
      // 自动方案仍然适配屏幕
      const total = weights.reduce((sum, value) => sum + value, 0) || 1;
      widths = weights.map((weight) => (W * weight) / total);
    }

    const contentWidth = widths.reduce((sum, value) => sum + value, 0);
    const offset = contentWidth < W ? (W - contentWidth) / 2 : 0;
    const edges = [offset];
    let x = offset;
    for (const width of widths) {
      x += width;
      edges.push(x);
    }
    return {
      widths,
      edges,
      contentWidth,
      offset,
      maxScroll: Math.max(0, contentWidth - W),
    };
  }

  visibleEdges() {
    const geometry = this.getLaneGeometry();
    return geometry.edges.map((edge) => edge - this.scrollX);
  }

  spawnSparks(laneIndex, y) {
    const lane = this.lanes[laneIndex];
    if (!lane) return;
    const edges = this.visibleEdges();
    const left = edges[laneIndex];
    const right = edges[laneIndex + 1];
    if (right < -20 || left > this.W + 20) return;

    const x = (left + right) / 2;
    const now = performance.now();
    const baseColor = lane.used ? lane.color : '#c9d6e4';
    const colors = [baseColor, '#ffe6a3', '#ffffff'];
    for (let i = 0; i < 18; i += 1) {
      const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.95;
      const speed = 90 + Math.random() * 230;
      this.sparks.push({
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        born: now,
        life: 0.32 + Math.random() * 0.38,
        size: 1.1 + Math.random() * 2.2,
        color: colors[i % colors.length],
      });
    }
    if (this.sparks.length > 220) this.sparks.splice(0, this.sparks.length - 220);
    this.judgeFlash = { at: now, x, color: baseColor };
  }

  drawSparks() {
    const now = performance.now();
    const ctx = this.ctx;

    if (this.judgeFlash) {
      const age = (now - this.judgeFlash.at) / 1000;
      if (age < 0.28) {
        const alpha = 1 - age / 0.28;
        const radius = 34 + age * 150;
        const gradient = ctx.createRadialGradient(
          this.judgeFlash.x, this.judgeY, 0,
          this.judgeFlash.x, this.judgeY, radius,
        );
        gradient.addColorStop(0, hexToRgba(this.judgeFlash.color, alpha * 0.55));
        gradient.addColorStop(1, hexToRgba(this.judgeFlash.color, 0));
        ctx.save();
        ctx.globalCompositeOperation = 'lighter';
        ctx.fillStyle = gradient;
        ctx.fillRect(this.judgeFlash.x - radius, this.judgeY - radius, radius * 2, radius * 2);
        ctx.restore();
      }
    }

    const alive = [];
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    for (const spark of this.sparks) {
      const age = (now - spark.born) / 1000;
      if (age >= spark.life) continue;
      const alpha = 1 - age / spark.life;
      const x = spark.x + spark.vx * age;
      const y = spark.y + spark.vy * age + 0.5 * 520 * age * age;
      const tail = 0.014;
      ctx.strokeStyle = hexToRgba(spark.color, alpha);
      ctx.lineWidth = spark.size;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(x - spark.vx * tail, y - (spark.vy + 520 * age) * tail);
      ctx.stroke();
      alive.push(spark);
    }
    ctx.restore();
    this.sparks = alive;
  }

  clampScroll() {
    const geometry = this.getLaneGeometry();
    this.scrollX = clamp(this.scrollX, 0, geometry.maxScroll);
  }

  scrollToUsed() {
    const geometry = this.getLaneGeometry();
    if (geometry.maxScroll <= 0) {
      this.scrollX = 0;
      return;
    }
    const used = this.lanes
      .map((lane, index) => ({ lane, index }))
      .filter((item) => item.lane.used);
    if (!used.length) {
      this.scrollX = 0;
      return;
    }
    const first = used[0].index;
    const last = used[used.length - 1].index;
    const start = geometry.edges[first] - geometry.offset;
    const end = geometry.edges[last + 1] - geometry.offset;
    this.scrollX = clamp((start + end) / 2 - this.W / 2, 0, geometry.maxScroll);
  }

  canResize() {
    if (!this.active) return false;
    const player = this.getPlayer();
    return this.preview || this.finished || !player || player.state !== 'playing';
  }

  boundaryAt(x) {
    if (!this.canResize()) return -1;
    const edges = this.visibleEdges();
    for (let i = 1; i < edges.length - 1; i += 1) {
      if (Math.abs(x - edges[i]) <= 14) return i;
    }
    return -1;
  }

  pointerX(event) {
    const rect = this.canvas.getBoundingClientRect();
    return event.clientX - rect.left;
  }

  onPointerDown(event) {
    const x = this.pointerX(event);
    const index = this.boundaryAt(x);
    if (index >= 0) {
      event.preventDefault();
      this.dragIndex = index;
      this.dragStartX = x;
      this.dragWeights = this.lanes.map((lane) => clamp(Number(lane.weight) || DEFAULT_LANE_WIDTH, 0.5, 5));
      try { this.canvas.setPointerCapture?.(event.pointerId); } catch (err) { /* 合成事件可能不支持 */ }
      this.canvas.style.cursor = 'col-resize';
      return;
    }

    const geometry = this.getLaneGeometry();
    if (geometry.maxScroll > 0) {
      event.preventDefault();
      this.panning = true;
      this.panStartX = x;
      this.panStartScroll = this.scrollX;
      try { this.canvas.setPointerCapture?.(event.pointerId); } catch (err) { /* 忽略 */ }
      this.canvas.style.cursor = 'grabbing';
    }
  }

  onPointerMove(event) {
    const x = this.pointerX(event);
    if (this.dragIndex >= 0) {
      event.preventDefault();
      const index = this.dragIndex;
      const scrollable = (this.config.lanes || []).length > 0;
      let delta;
      if (scrollable) {
        const pxPerCm = this.W / clamp(this.screenWidthCm || DEFAULT_SCREEN_WIDTH, 20, 80);
        delta = (x - this.dragStartX) / pxPerCm;
      } else {
        const total = this.dragWeights.reduce((sum, value) => sum + value, 0) || 1;
        delta = ((x - this.dragStartX) / Math.max(1, this.W)) * total;
      }
      const left = this.dragWeights[index - 1];
      const right = this.dragWeights[index];
      const min = 0.5;
      delta = clamp(delta, min - left, right - min);
      this.lanes[index - 1].weight = left + delta;
      this.lanes[index].weight = right - delta;
      this.clampScroll();
      this.draw(this.time);
      return;
    }

    if (this.panning) {
      event.preventDefault();
      const geometry = this.getLaneGeometry();
      this.scrollX = clamp(
        this.panStartScroll - (x - this.panStartX),
        0,
        geometry.maxScroll,
      );
      this.draw(this.time);
      return;
    }

    if (this.boundaryAt(x) >= 0) {
      this.canvas.style.cursor = 'col-resize';
    } else {
      const geometry = this.getLaneGeometry();
      this.canvas.style.cursor = geometry.maxScroll > 0 ? 'grab' : 'default';
    }
  }

  onPointerUp(event) {
    if (this.dragIndex >= 0) {
      const left = this.lanes[this.dragIndex - 1];
      const right = this.lanes[this.dragIndex];
      this.updateLaneStyle(left.label, { width: left.weight });
      this.updateLaneStyle(right.label, { width: right.weight });
      this.renderLaneEditor();
      this.dragIndex = -1;
      this.dragWeights = [];
      this.canvas.style.cursor = 'default';
    }
    if (this.panning) {
      this.panning = false;
      this.canvas.style.cursor = 'grab';
    }
    try { this.canvas.releasePointerCapture?.(event.pointerId); } catch (err) { /* 忽略 */ }
  }


  loadScreenWidth() {
    try {
      const raw = localStorage.getItem(SCREEN_WIDTH_KEY);
      if (raw !== null) {
        const saved = Number(raw);
        if (Number.isFinite(saved)) return clamp(saved, 20, 80);
      }
    } catch (err) {
      // 忽略
    }
    return DEFAULT_SCREEN_WIDTH;
  }

  saveScreenWidth() {
    try {
      localStorage.setItem(SCREEN_WIDTH_KEY, String(this.screenWidthCm));
    } catch (err) {
      // 忽略
    }
  }

  onScreenWidthChange(value) {
    this.screenWidthCm = clamp(Number(value) || DEFAULT_SCREEN_WIDTH, 20, 80);
    if (this.screenWidthValue) this.screenWidthValue.textContent = `${this.screenWidthCm.toFixed(1)} cm`;
    this.saveScreenWidth();
    this.clampScroll();
    this.draw(this.time);
  }

  loadCalibration() {
    try {
      const saved = Number(localStorage.getItem(CALIBRATION_KEY));
      if (Number.isFinite(saved)) return clamp(Math.round(saved), -CALIBRATION_MAX, CALIBRATION_MAX);
    } catch (err) {
      // 隐私模式下 localStorage 可能抛异常，忽略
    }
    return 0;
  }

  bindUi() {
    this.launchBtn.addEventListener('click', () => this.open());
    this.closeBtn.addEventListener('click', () => this.close());
    this.pauseBtn.addEventListener('click', () => this.togglePause());
    this.restartBtn.addEventListener('click', () => this.restart());
    this.micBtn.addEventListener('click', () => this.toggleMic());
    this.configBtn.addEventListener('click', () => this.openConfig());
    this.previewBtn.addEventListener('click', () => this.togglePreview());
    this.configClose.addEventListener('click', () => this.closeConfig());
    this.configDone.addEventListener('click', () => this.closeConfig());
    this.configReset.addEventListener('click', () => this.resetConfig());
    this.schemeSelect.addEventListener('change', () => this.onSchemeChange(this.schemeSelect.value));
    this.schemeSave.addEventListener('click', () => this.saveScheme());
    this.schemeDelete.addEventListener('click', () => this.deleteScheme());
    this.schemeNameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this.saveScheme();
      }
    });
    this.speedInput.addEventListener('input', () => this.onSpeedChange(this.speedInput.value));
    this.screenWidthInput.addEventListener('input', () => this.onScreenWidthChange(this.screenWidthInput.value));
    for (const input of [this.perfectInput, this.goodInput, this.missInput]) {
      input.addEventListener('change', () => this.onThresholdChange());
    }
    this.configPanel.addEventListener('click', (event) => {
      if (event.target === this.configPanel) this.closeConfig();
    });

    this.canvas.addEventListener('pointerdown', (event) => this.onPointerDown(event));
    this.canvas.addEventListener('pointermove', (event) => this.onPointerMove(event));
    this.canvas.addEventListener('pointerup', (event) => this.onPointerUp(event));
    this.canvas.addEventListener('pointercancel', (event) => this.onPointerUp(event));
    this.canvas.addEventListener('wheel', (event) => {
      const geometry = this.getLaneGeometry();
      if (geometry.maxScroll <= 0) return;
      event.preventDefault();
      this.scrollX = clamp(
        this.scrollX + (event.deltaX || event.deltaY),
        0,
        geometry.maxScroll,
      );
      this.draw(this.time);
    }, { passive: false });

    this.calibrationInput.addEventListener('input', () => {
      this.calibration = clamp(Number(this.calibrationInput.value) || 0, -CALIBRATION_MAX, CALIBRATION_MAX);
      this.updateCalibrationLabel();
      try {
        localStorage.setItem(CALIBRATION_KEY, String(this.calibration));
      } catch (err) {
        // 忽略
      }
    });

    this.canvas.addEventListener('click', () => this.canvas.focus());
    this.overlay.addEventListener('click', (event) => {
      if (event.target === this.overlay) this.close();
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.active) {
        event.preventDefault();
        event.stopPropagation();
        if (!this.configPanel.hidden) this.closeConfig();
        else if (this.preview) this.stopPreview();
        else this.close();
      }
    }, true);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.active) {
          this.resize();
          this.clampScroll();
          this.draw(this.time);
        }
      });
      this.resizeObserver.observe(this.canvas);
    } else {
      window.addEventListener('resize', () => {
        if (this.active) {
          this.resize();
          this.clampScroll();
          this.draw(this.time);
        }
      });
    }
  }

  updateCalibrationLabel() {
    const value = this.calibration;
    this.calibrationValue.textContent = `${value > 0 ? '+' : ''}${value} ms`;
    this.calibrationInput.title = '正值表示麦克风延迟补偿：判定时间提前';
  }

  setStatus(message, error = false) {
    this.statusEl.textContent = message;
    this.statusEl.classList.toggle('error', error);
  }

  buildData() {
    const parsed = this.getParsed();
    const timeline = this.getTimeline();
    if (!parsed || !parsed.notes || !parsed.notes.length) {
      throw new Error('当前还没有可练习的曲谱');
    }
    if (!timeline || !timeline.length) {
      throw new Error('时间轴还没准备好');
    }

    const key = parsed.key || 'C';
    const notes = [];

    for (let i = 0; i < parsed.notes.length; i += 1) {
      const note = parsed.notes[i];
      if (note.pitch === '0' || note.pitch === '-') continue;
      const midi = noteMidi(note, key);
      if (midi === null || !Number.isFinite(midi)) continue;
      const span = timeline[i];
      if (!span || !Number.isFinite(span.start)) continue;

      notes.push({
        index: i,
        note,
        midi,
        start: span.start + this.leadIn,
        end: span.end + this.leadIn,
        lane: 0,
        label: this.laneLabel(note),
        state: 'pending',
        stateAt: 0,
      });
    }

    if (!notes.length) throw new Error('谱面里没有可发声音符');
    notes.sort((a, b) => a.start - b.start);

    const configuredLanes = this.config.lanes || [];
    let lanes;

    if (configuredLanes.length) {
      // 型号方案：显示全部琴键，未用到的 lane 也保留，画布上灰显
      lanes = configuredLanes.map((lane) => ({
        ...lane,
        used: false,
        color: '',
        weight: DEFAULT_LANE_WIDTH,
      }));
      const laneByLabel = new Map(lanes.map((lane, index) => [lane.label, index]));
      const kept = [];
      for (const note of notes) {
        const laneIndex = laneByLabel.get(note.label);
        if (laneIndex === undefined) continue;
        note.lane = laneIndex;
        lanes[laneIndex].used = true;
        kept.push(note);
      }
      notes.length = 0;
      notes.push(...kept);
      if (!notes.length) {
        throw new Error('当前方案的琴键没有覆盖这首曲子的音');
      }
    } else {
      // 自动方案：只为曲谱实际用到的音建 lane
      const midis = [...new Set(notes.map((note) => note.midi))].sort((a, b) => a - b);
      const laneByMidi = new Map(midis.map((midi, index) => [midi, index]));
      const labelsByMidi = new Map();
      for (const note of notes) {
        note.lane = laneByMidi.get(note.midi);
        if (!labelsByMidi.has(note.midi)) labelsByMidi.set(note.midi, note.label);
      }
      lanes = midis.map((midi, index) => ({
        midi,
        label: labelsByMidi.get(midi) || midiName(midi),
        color: '',
        weight: DEFAULT_LANE_WIDTH,
        used: true,
      }));
    }

    this.lanes = lanes;
    this.applyConfigToLanes();
    const labels = lanes.map((lane) => lane.label);
    const endTime = notes.reduce((max, note) => Math.max(max, note.end), 0);
    return { notes, lanes, labels, key, endTime };
  }

  laneLabel(note) {
    const octave = Number(note.octave) || 0;
    const suffix = octave > 0 ? "'".repeat(Math.min(octave, 3)) : ','.repeat(Math.min(-octave, 3));
    const accidental = note.accidental === '#' ? '♯' : note.accidental === 'b' ? '♭' : '';
    return `${note.pitch}${accidental}${suffix}`;
  }

  updateRangeLabel() {
    if (!this.rangeEl || !this.lanes.length) return;
    const labels = this.lanes.map((lane) => lane.label);
    const used = this.lanes.filter((lane) => lane.used).length;
    this.rangeEl.textContent = `${labels[0]} – ${labels[labels.length - 1]} · ${labels.length} 键 / 用 ${used} 音`;
  }

  open() {
    if (this.active) return;

    this.leadIn = this.prepareLeadIn ? this.prepareLeadIn() : 3;
    let data;
    try {
      data = this.buildData();
    } catch (err) {
      console.error(err);
      if (this.resetLeadIn) this.resetLeadIn();
      this.setStatus(err.message, true);
      return;
    }

    this.data = data;
    this.lanes = data.lanes;
    this.active = true;
    this.finished = false;
    this.preview = false;
    this.previewBtn.textContent = '▶ 预览';
    this.configPanel.hidden = true;
    this.overlay.hidden = false;
    document.body.classList.add('practice-open');
    this.songEl.textContent = this.getTitle ? this.getTitle() : '';
    this.updateRangeLabel();
    this.updateConfigUi();
    this.resetRound();
    this.resize();
    this.scrollToUsed();
    this.draw(0);
    this.setStatus(`${this.leadIn.toFixed(1)} 秒倒计时：跟着方块落到判定线时敲击`);
    this.startLoop();

    // 让页面原有的进度高亮先停掉，避免它和练习共用播放器时互相收尾
    if (this.onEnter) {
      try { this.onEnter(); } catch (err) { console.warn('停止进度高亮失败', err); }
    }
    this.startAudio();
    this.closeBtn.focus({ preventScroll: true });
  }

  async startAudio() {
    if (!this.active || this.audioBusy) return;
    const player = this.getPlayer();
    if (!player) {
      this.setStatus('播放器还没准备好', true);
      return;
    }

    this.audioBusy = true;
    this.setStatus('正在准备音频…');
    try {
      player.stop();
      // 前导休止拍数变了，必须丢掉旧 visualObj / 已 prime 的合成器
      player.reload();
      const ok = await player.play();
      if (!this.active) {
        try { player.stop(); } catch (err) { /* 忽略 */ }
        return;
      }
      if (this.preview) {
        try { player.pause(); } catch (err) { /* 忽略 */ }
        this.setStatus('预览模式：左右滑动换琴键，拖动边界调宽');
        return;
      }
      if (ok) {
        this.setStatus('倒计时中：跟着方块落到判定线时敲击');
      } else {
        this.setStatus('音频启动失败，请先回到曲谱页重试', true);
      }
    } catch (err) {
      console.error(err);
      if (this.active) this.setStatus(`音频启动失败：${err.message}`, true);
    } finally {
      this.audioBusy = false;
    }
  }

  restart() {
    if (!this.active) return;
    this.preview = false;
    this.previewBtn.textContent = '▶ 预览';
    this.resetRound();
    this.finished = false;
    this.setStatus('重新开始…');
    this.startAudio();
  }

  togglePause() {
    const player = this.getPlayer();
    if (!player || !this.active) return;
    if (player.state === 'playing') {
      player.pause();
      this.setStatus('已暂停');
    } else if (player.state === 'paused') {
      player.play();
      this.setStatus('继续练习');
    } else {
      this.restart();
    }
    this.updateHud();
  }

  close() {
    if (!this.active) return;
    this.active = false;
    this.finished = false;
    this.preview = false;
    this.previewBtn.textContent = '▶ 预览';
    this.configPanel.hidden = true;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.stopMic();
    this.overlay.hidden = true;
    document.body.classList.remove('practice-open');
    const player = this.getPlayer();
    if (player) {
      try { player.stop(); } catch (err) { /* 忽略 */ }
    }
    if (this.resetLeadIn) {
      try { this.resetLeadIn(); } catch (err) { console.warn('清理练习前导失败', err); }
    }
    if (player) {
      try { player.reload(); } catch (err) { console.warn('重置练习音频失败', err); }
    }
    if (this.onExit) {
      try { this.onExit(); } catch (err) { console.warn('恢复进度高亮失败', err); }
    }
    if (this.launchBtn) this.launchBtn.focus({ preventScroll: true });
  }

  resetRound() {
    if (this.data) {
      for (const note of this.data.notes) {
        note.state = 'pending';
        note.stateAt = 0;
        note.sparked = false;
      }
    }
    this.perfect = 0;
    this.good = 0;
    this.hits = 0;
    this.misses = 0;
    this.combo = 0;
    this.bestCombo = 0;
    this.effects = [];
    this.sparks = [];
    this.judgeFlash = null;
    this.lastAccepted = null;
    this.lastPitchAt = 0;
    this.lastDetectAt = 0;
    this.time = 0;
    this.finished = false;
    this.pauseBtn.textContent = '⏸ 暂停';
    this.pitchEl.textContent = '—';
    this.updateHud();
  }

  startLoop() {
    cancelAnimationFrame(this.raf);
    const frame = () => {
      if (!this.active) return;
      const player = this.getPlayer();
      if (this.preview) {
        const time = ((performance.now() - this.previewStart) / 1000) % Math.max(1, this.previewDuration);
        this.time = time;
        this.draw(time);
        this.raf = requestAnimationFrame(frame);
        return;
      }

      const time = player ? player.currentTime() : 0;
      this.time = time;

      this.draw(time);

      if (!this.finished && this.data && time > this.data.endTime + 0.9) {
        this.finishRound();
      }
      this.raf = requestAnimationFrame(frame);
    };
    this.raf = requestAnimationFrame(frame);
  }

  updateMisses(time) {
    if (!this.data) return;
    const missSec = this.config.thresholds.miss / 1000;
    // 正延迟补偿意味着声音要晚一点才被识别，Miss 的截止时间也要相应放宽
    const grace = Math.max(0, this.calibration / 1000);
    for (const note of this.data.notes) {
      if (note.state !== 'pending') continue;
      if (time > note.start + missSec + grace) {
        note.state = 'miss';
        note.stateAt = time;
        this.misses += 1;
        this.combo = 0;
        this.effects.push({ text: 'MISS', lane: note.lane, at: time, kind: 'miss' });
      }
    }
  }

  sampleMic(time) {
    if (!this.micActive || !this.detector) return;
    const now = performance.now();
    if (now - this.lastDetectAt < 28) return;
    this.lastDetectAt = now;

    const result = this.detector.read();
    if (!result) {
      if (now - this.lastPitchAt > 600) this.pitchEl.textContent = '—';
      return;
    }

    this.lastPitchAt = now;
    this.pitchEl.textContent = `${midiName(result.midi)} · ${Math.round(result.frequency)}Hz`;
    if (Math.abs(result.cents) <= PITCH_CENTS) {
      this.tryHit(result, time);
    }
  }

  tryHit(result, time) {
    if (!this.data) return;
    const detectedAt = time - this.calibration / 1000;
    const { perfect, good, miss } = this.config.thresholds;
    if (this.lastAccepted
      && this.lastAccepted.midi === result.midi
      && time - this.lastAccepted.at < 0.16) {
      return;
    }

    let target = null;
    let bestDelta = Infinity;
    for (const note of this.data.notes) {
      if (note.state !== 'pending' || note.midi !== result.midi) continue;
      const delta = Math.abs(note.start - detectedAt);
      if (delta <= miss / 1000 && delta < bestDelta) {
        bestDelta = delta;
        target = note;
      }
    }
    if (!target) return;

    this.lastAccepted = { midi: result.midi, at: time };
    target.stateAt = time;
    if (bestDelta <= perfect / 1000) {
      target.state = 'perfect';
      this.perfect += 1;
      this.hits += 1;
      this.combo += 1;
      this.bestCombo = Math.max(this.bestCombo, this.combo);
      this.effects.push({ text: 'PERFECT', lane: target.lane, at: time, kind: 'perfect' });
    } else if (bestDelta <= good / 1000) {
      target.state = 'good';
      this.good += 1;
      this.hits += 1;
      this.combo += 1;
      this.bestCombo = Math.max(this.bestCombo, this.combo);
      this.effects.push({ text: 'GOOD', lane: target.lane, at: time, kind: 'good' });
    } else {
      target.state = 'miss';
      this.misses += 1;
      this.combo = 0;
      this.effects.push({ text: 'MISS', lane: target.lane, at: time, kind: 'miss' });
    }
  }

  finishRound() {
    if (!this.data) return;
    this.finished = true;
    this.pauseBtn.textContent = '✓ 已完成';
    this.setStatus('练习完成');
  }

  async toggleMic() {
    if (this.micActive) {
      this.stopMic();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      this.setStatus('这个浏览器不支持麦克风采集', true);
      return;
    }

    this.setStatus('正在请求麦克风权限…');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      if (!this.active) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      await ctx.resume();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0;
      source.connect(analyser);

      this.stream = stream;
      this.micCtx = ctx;
      this.micSource = source;
      this.analyser = analyser;
      this.detector = new PitchDetector(analyser, ctx.sampleRate);
      this.micActive = true;
      this.micBtn.textContent = '🎤 关闭麦克风';
      this.setStatus('麦克风已开启；戴耳机，敲一下对应琴键试试');
    } catch (err) {
      console.error(err);
      this.setStatus(`麦克风不可用：${err.message}`, true);
      this.stopMic();
    }
  }

  stopMic() {
    this.micActive = false;
    this.detector = null;
    if (this.micSource) {
      try { this.micSource.disconnect(); } catch (err) { /* 忽略 */ }
      this.micSource = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    if (this.micCtx) {
      try { this.micCtx.close(); } catch (err) { /* 忽略 */ }
      this.micCtx = null;
    }
    this.analyser = null;
    if (this.micBtn) this.micBtn.textContent = '🎤 开启麦克风';
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    this.W = rect.width;
    this.H = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
  }

  updateHud() {
    this.perfectEl.textContent = String(this.perfect);
    this.goodEl.textContent = String(this.good);
    this.missesEl.textContent = String(this.misses);
    const total = this.hits + this.misses;
    this.accuracyEl.textContent = total ? `${Math.round((this.hits / total) * 100)}%` : '—';
    this.comboEl.textContent = String(this.combo);

    const player = this.getPlayer();
    if (!this.finished && !this.preview) {
      this.pauseBtn.textContent = player && player.state === 'playing' ? '⏸ 暂停' : '▶ 继续';
    }
  }

  draw(time) {
    const { ctx, W, H } = this;
    if (!this.data || !W || !H || !this.lanes.length) return;

    const lanes = this.lanes;
    const count = lanes.length;
    const geometry = this.getLaneGeometry();
    const edges = geometry.edges.map((edge) => edge - this.scrollX);
    const top = 58;
    const judgeY = H - Math.max(92, H * 0.14);
    this.judgeY = judgeY;
    const speed = clamp(this.config.speed || 1, 0.5, 2);
    const viewAhead = LOOKAHEAD / speed;
    const pps = Math.max(40, (judgeY - top - 24) / viewAhead);
    const goodSec = this.config.thresholds.good / 1000;

    ctx.clearRect(0, 0, W, H);
    const bg = ctx.createLinearGradient(0, 0, 0, H);
    bg.addColorStop(0, COLORS.bgTop);
    bg.addColorStop(1, COLORS.bgBottom);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, W, H);

    for (let i = 0; i < count; i += 1) {
      const left = edges[i];
      const right = edges[i + 1];
      const laneColor = lanes[i].used ? lanes[i].color : COLORS.unused;
      ctx.fillStyle = hexToRgba(laneColor, lanes[i].used ? (i % 2 ? 0.09 : 0.05) : 0.035);
      ctx.fillRect(left, 0, right - left, H);
    }

    ctx.strokeStyle = COLORS.laneLine;
    ctx.lineWidth = 1;
    for (let i = 1; i < count; i += 1) {
      ctx.beginPath();
      ctx.moveTo(Math.round(edges[i]) + 0.5, 0);
      ctx.lineTo(Math.round(edges[i]) + 0.5, H);
      ctx.stroke();
    }

    // 判定线
    ctx.save();
    ctx.shadowColor = 'rgba(126, 231, 255, 0.55)';
    ctx.shadowBlur = 18;
    ctx.strokeStyle = COLORS.judge;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, judgeY);
    ctx.lineTo(W, judgeY);
    ctx.stroke();
    ctx.restore();
    ctx.fillStyle = 'rgba(126, 231, 255, 0.06)';
    ctx.fillRect(0, judgeY - 3, W, 6);

    // 音符
    const notes = this.preview ? this.previewNotes : this.data.notes;
    const blockH = 24;
    for (const note of notes) {
      if (time < note.start - 0.2) note.sparked = false;
      if (!note.sparked && time >= note.start) {
        note.sparked = true;
        if (note.start >= time - 0.6) this.spawnSparks(note.lane, judgeY);
      }
      if (note.start < time - 1.2 || note.start > time + viewAhead) continue;
      if (note.state === 'pending' && note.start < time - 0.4) continue;
      const age = time - note.stateAt;
      if ((note.state === 'perfect' || note.state === 'good' || note.state === 'hit') && age > 0.35) continue;
      if (note.state === 'miss' && age > 0.55) continue;

      const lane = lanes[note.lane];
      if (!lane) continue;
      const bottom = judgeY - (note.start - time) * pps;
      const topY = bottom - blockH;
      if (bottom < top - blockH || topY > H) continue;

      const laneLeft = edges[note.lane];
      const laneWidth = edges[note.lane + 1] - laneLeft;
      const x = laneLeft + laneWidth * 0.15;
      const width = laneWidth * 0.7;

      let color = lane.color;
      let alpha = 1;
      if (note.state === 'perfect' || note.state === 'hit') {
        color = COLORS.perfect;
        alpha = 1 - Math.max(0, age) / 0.35;
      } else if (note.state === 'good') {
        color = COLORS.good;
        alpha = 1 - Math.max(0, age) / 0.35;
      } else if (note.state === 'miss') {
        color = COLORS.miss;
        alpha = 1 - Math.max(0, age) / 0.55;
      } else if (Math.abs(note.start - time) <= goodSec) {
        color = COLORS.active;
      }

      ctx.save();
      ctx.globalAlpha = clamp(alpha, 0, 1);
      ctx.fillStyle = color;
      ctx.shadowColor = color;
      ctx.shadowBlur = note.state === 'pending' ? 8 : 16;
      roundedRect(ctx, x, topY, width, blockH, 7);
      ctx.fill();
      ctx.shadowBlur = 0;
      if (note.state === 'pending' && Math.abs(note.start - time) <= goodSec) {
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      ctx.fillStyle = textOnColor(color);
      ctx.font = '700 13px system-ui, -apple-system, "PingFang SC", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(note.label, x + width / 2, topY + blockH / 2 + 0.5);
      ctx.restore();
    }

    // 命中判定线的火花
    this.drawSparks();

    // 判定飘字
    for (const effect of this.effects) {
      const age = time - effect.at;
      if (age < 0 || age > 0.8) continue;
      const color = effect.kind === 'perfect'
        ? COLORS.perfect
        : effect.kind === 'good'
          ? COLORS.good
          : COLORS.miss;
      ctx.save();
      ctx.globalAlpha = 1 - age / 0.8;
      ctx.fillStyle = color;
      ctx.font = '700 17px system-ui, -apple-system, "PingFang SC", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      const left = edges[effect.lane] ?? 0;
      const right = edges[effect.lane + 1] ?? W;
      ctx.fillText(effect.text, (left + right) / 2, judgeY - 36 - age * 46);
      ctx.restore();
    }
    this.effects = this.effects.filter((effect) => time - effect.at <= 0.8);

    // 顶部音名栏
    ctx.fillStyle = 'rgba(6, 10, 16, 0.9)';
    ctx.fillRect(0, 0, W, top);
    ctx.strokeStyle = COLORS.laneLine;
    ctx.beginPath();
    ctx.moveTo(0, top + 0.5);
    ctx.lineTo(W, top + 0.5);
    ctx.stroke();
    ctx.font = '600 21px system-ui, -apple-system, "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < count; i += 1) {
      ctx.fillStyle = lanes[i].used ? lanes[i].color : COLORS.unusedInk;
      ctx.fillText(lanes[i].label, (edges[i] + edges[i + 1]) / 2, top / 2);
    }

    // 可拖拽边界提示
    if (this.canResize()) {
      ctx.save();
      ctx.strokeStyle = 'rgba(240, 163, 94, 0.75)';
      ctx.fillStyle = '#f0a35e';
      ctx.lineWidth = 2;
      for (let i = 1; i < count; i += 1) {
        const x = edges[i];
        if (x < -10 || x > W + 10) continue;
        ctx.beginPath();
        ctx.moveTo(x, top + 6);
        ctx.lineTo(x, H - 8);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x, H * 0.52, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    if (geometry.maxScroll > 0) {
      const trackY = H - 10;
      const trackH = 4;
      const thumbW = Math.max(28, (W * W) / geometry.contentWidth);
      const thumbX = (this.scrollX / geometry.maxScroll) * (W - thumbW);
      ctx.fillStyle = 'rgba(140, 180, 240, 0.18)';
      ctx.fillRect(0, trackY, W, trackH);
      ctx.fillStyle = 'rgba(126, 231, 255, 0.7)';
      ctx.fillRect(thumbX, trackY, thumbW, trackH);
      this.centerText('← 左右滑动换键 →', H - 26, COLORS.muted, 12);
    }

    // 状态字
    const player = this.getPlayer();
    const state = player ? player.state : 'idle';
    if (this.preview) {
      // 预览提示放在底部状态栏，避免挡住方块
    } else if (this.finished) {
      this.centerText('练习完成', H * 0.45, COLORS.hit);
      this.centerText('点「重来」再练一次', H * 0.45 + 38, COLORS.muted, 16);
    } else if (state === 'paused') {
      this.centerText('已暂停', H * 0.42, COLORS.text, 26);
    } else if (state === 'playing' && time < this.leadIn) {
      const countdown = Math.max(1, Math.ceil(this.leadIn - time));
      this.centerText(String(countdown), H * 0.43, COLORS.active, 64);
      this.centerText('准备…', H * 0.43 + 52, COLORS.muted, 18);
    } else if (state === 'idle') {
      this.centerText('准备中…', H * 0.42, COLORS.muted, 20);
    }
  }

  centerText(text, y, color, size = 28) {
    this.ctx.save();
    this.ctx.fillStyle = color;
    this.ctx.font = `700 ${size}px system-ui, -apple-system, "PingFang SC", sans-serif`;
    this.ctx.textAlign = 'center';
    this.ctx.textBaseline = 'middle';
    this.ctx.fillText(text, this.W / 2, y);
    this.ctx.restore();
  }
}
