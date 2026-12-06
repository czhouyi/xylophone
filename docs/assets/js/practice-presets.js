/**
 * practice-presets.js — 木琴练习的内置方案
 *
 * 新增/修改型号方案时只改这个文件：
 *   - laneStyles 以「简谱音级 + 八度」为键，例如 1 / 1' / 5, / 3'；
 *   - color 是泳道和方块的颜色；
 *   - width 是相对宽度（默认 1，屏幕宽时会自动归一化）。
 *
 * 15 键示例按「低音 5 → 高音 5′」排列；如果你的琴键排列/颜色不同，
 * 直接改 labels、颜色和 width 即可。
 */

export const LANE_PALETTE = [
  '#c22322',
  '#cd391e',
  '#d3a815',
  '#4ec230',
  '#2aaec9',
  '#1a4a9f',
  '#980d6f',
];

export const DEFAULT_THRESHOLDS = {
  perfect: 50,
  good: 100,
  miss: 150,
};

function makeLaneStyles(labels, widths = {}) {
  const styles = {};
  labels.forEach((label, index) => {
    styles[label] = {
      color: LANE_PALETTE[index % LANE_PALETTE.length],
      width: widths[label] ?? 2.5,
    };
  });
  return styles;
}

const FIFTEEN_KEYS = [
  '5,', '6,', '7,', '1', '2', '3', '4',
  '5', '6', '7', "1'", "2'", "3'", "4'", "5'",
];

const FIFTEEN_LANES = FIFTEEN_KEYS.map((label, index) => ({
  label,
  color: LANE_PALETTE[index % LANE_PALETTE.length],
  width: 2.5,
}));

export const PRACTICE_PRESETS = [
  {
    id: 'auto',
    name: '自动 · 按曲谱音高',
    description: '只看当前曲谱实际用到的音，颜色按顺序循环；适合还没建型号方案时先练。',
    speed: 1,
    thresholds: { ...DEFAULT_THRESHOLDS },
    lanes: [],
    laneStyles: {},
  },
  {
    id: 'xylophone-15-5',
    name: '15 键木琴 · 低 5 到高 5′',
    description: '内置示例：15 根琴键从低音 5 到高音 5′。未用到的琴键会在画布上灰色显示；颜色/宽度可以继续改。',
    speed: 1,
    thresholds: { ...DEFAULT_THRESHOLDS },
    lanes: FIFTEEN_LANES,
    laneStyles: makeLaneStyles(FIFTEEN_KEYS),
  },
];

export function getPreset(id) {
  return PRACTICE_PRESETS.find((preset) => preset.id === id) || PRACTICE_PRESETS[0];
}
