/**
 * abc.js — 把解析好的简谱转成 abcjs 用的 ABC 谱
 *
 * 曲谱数据里只保留 notation（简谱）一份谱，播放用的 ABC 在这里运行时生成。
 * 好处是不会再出现「改了简谱忘了改 ABC」——两边本来就是同一份数据。
 *
 * 简谱是首调记谱（1 2 3 4 5 6 7 是音级），ABC 是固定音高，
 * 所以中间要按调性把音级翻译成音名，并处理调号与临时升降号。
 */

import { DEFAULT_BPM } from './notation.js?v=20261128s';

/** 大调音阶：音级 1..7 对应的音名（含该调号内的升降） */
const SCALE = {
  C: ['C', 'D', 'E', 'F', 'G', 'A', 'B'],
  G: ['G', 'A', 'B', 'C', 'D', 'E', 'F#'],
  D: ['D', 'E', 'F#', 'G', 'A', 'B', 'C#'],
  A: ['A', 'B', 'C#', 'D', 'E', 'F#', 'G#'],
  E: ['E', 'F#', 'G#', 'A', 'B', 'C#', 'D#'],
  B: ['B', 'C#', 'D#', 'E', 'F#', 'G#', 'A#'],
  'F#': ['F#', 'G#', 'A#', 'B', 'C#', 'D#', 'E#'],
  F: ['F', 'G', 'A', 'Bb', 'C', 'D', 'E'],
  Bb: ['Bb', 'C', 'D', 'Eb', 'F', 'G', 'A'],
  Eb: ['Eb', 'F', 'G', 'Ab', 'Bb', 'C', 'D'],
  Ab: ['Ab', 'Bb', 'C', 'Db', 'Eb', 'F', 'G'],
  Db: ['Db', 'Eb', 'F', 'Gb', 'Ab', 'Bb', 'C'],
  Gb: ['Gb', 'Ab', 'Bb', 'Cb', 'Db', 'Eb', 'F'],
};

/** 调号：哪些字母在调内带升降（用来决定要不要写临时记号） */
const KEY_SIGNATURE = {
  C: {},
  G: { F: 1 },
  D: { F: 1, C: 1 },
  A: { F: 1, C: 1, G: 1 },
  E: { F: 1, C: 1, G: 1, D: 1 },
  B: { F: 1, C: 1, G: 1, D: 1, A: 1 },
  'F#': { F: 1, C: 1, G: 1, D: 1, A: 1, E: 1 },
  F: { B: -1 },
  Bb: { B: -1, E: -1 },
  Eb: { B: -1, E: -1, A: -1 },
  Ab: { B: -1, E: -1, A: -1, D: -1 },
  Db: { B: -1, E: -1, A: -1, D: -1, G: -1 },
  Gb: { B: -1, E: -1, A: -1, D: -1, G: -1, C: -1 },
};

const ABC_LENGTH = '1/4';   // ABC 默认音符长度：四分音符 = 1 拍
const FALLBACK_METER = '4/4';

/** 把音名拆成字母与升降：'C#' -> { letter: 'C', alter: 1 } */
function parsePitchName(name) {
  const letter = name[0];
  let alter = 0;
  for (const ch of name.slice(1)) {
    if (ch === '#') alter += 1;
    else if (ch === 'b') alter -= 1;
  }
  return { letter, alter };
}

const LETTER_SEMITONE = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

/**
 * 简谱音符 → 实际发声音高的 MIDI 编号（60 = C4）。
 * 与 buildBody 的调性翻译保持一致：先按调号找音名，再叠加临时记号。
 * 练习模式的麦克风判定要用它，不能只看简谱数字。
 */
export function noteMidi(note, key = 'C') {
  const pitch = Number(note.pitch);
  if (!(pitch >= 1 && pitch <= 7)) return null;
  const scale = SCALE[key] || SCALE.C;
  const base = parsePitchName(scale[pitch - 1]);
  let alter = base.alter;
  for (const ch of note.accidental || '') {
    if (ch === '#') alter += 1;
    else if (ch === 'b') alter -= 1;
    else if (ch === 'n') alter = 0;
  }
  const octave = Number(note.octave) || 0;
  return 60 + LETTER_SEMITONE[base.letter] + alter + 12 * octave;
}

/** 以四分音符为单位的时值 → ABC 的长度后缀（1 -> ''，0.5 -> '/2'，1.5 -> '3/2'） */
function abcLength(beat) {
  for (const denominator of [1, 2, 4, 8, 16]) {
    const numerator = beat * denominator;
    if (Math.abs(numerator - Math.round(numerator)) < 1e-9) {
      const n = Math.round(numerator);
      if (denominator === 1) return n === 1 ? '' : String(n);
      return (n === 1 ? '' : String(n)) + '/' + denominator;
    }
  }
  return '';
}

/** 临时记号：与调号一致时留空，否则写 ^ / _ / = */
function accidentalMark(alter, signatureAlter) {
  if (alter === signatureAlter) return '';
  if (alter === 0) return '=';
  return alter > 0 ? '^'.repeat(alter) : '_'.repeat(-alter);
}

/**
 * 推断拍号：数每个小节有多少拍，取出现最多的那个。
 *
 * 简谱里没有拍号这个概念，所以只能这样反推。遇到弱起、变拍子这类谱面，
 * 反推会不准——那种情况请显式写 meter(3/4)。
 */
export function inferMeter(parsed, fallback = FALLBACK_METER) {
  if (parsed.meter) return parsed.meter;   // 谱面里显式写了 meter(3/4) 就以它为准

  const counts = new Map();
  for (const line of parsed.lines) {
    let beats = 0;
    for (const item of line.items) {
      if (item.kind === 'bar') {
        const whole = Math.round(beats);
        if (whole > 0) counts.set(whole, (counts.get(whole) || 0) + 1);
        beats = 0;
      } else if (item.kind === 'note') {
        beats += item.beat;
      }
    }
  }

  let best = 0;
  let bestCount = 0;
  for (const [beats, count] of counts) {
    if (count > bestCount || (count === bestCount && beats > best)) {
      best = beats;
      bestCount = count;
    }
  }
  return best > 0 ? `${best}/4` : fallback;
}

/**
 * 生成 ABC 的谱面正文（不含 X/T/M/L/Q/K 这些头部字段）。
 * 单独导出是为了让自检能对着它做校验。
 *
 * 简谱里的延音横杠（音高 '-'）在 ABC 里用 tie 表达，即 `C2- C2`。
 * abcjs 的合成器会把 tie 合并成一个长音（核对过它生成的 MIDI：
 * `C2-C2|` 与 `C4|` 的 MIDI 完全一致，而 `C2 C2|` 不同），所以听感与写成
 * 单个长音符等价。用 tie 而不是直接合并时值，是为了让 ABC 的音符数（以及小节
 * 里的拍数）与简谱保持一一对应。
 */
export function buildBody(parsed, key) {
  const scale = SCALE[key] || SCALE.C;
  const signature = KEY_SIGNATURE[key] || {};
  const lines = [];   // 每行的 ABC 片段；tie 要回头给上一个片段补 '-', 所以先攒着不 join

  // 延音要延续「上一个音」，所以记着上一次生成的音名和它在哪一行哪一项。
  // 简谱里一个音可以跨小节线延续，所以这里不因小节线或换行而重置。
  let prev = null;    // { line, part, token }；token 是不带长度的 ABC 主体，休止符为 'z'

  for (const line of parsed.lines) {
    const parts = [];
    lines.push(parts);

    for (const item of line.items) {
      if (item.kind === 'bar') {
        parts.push(item.style === '||' ? '||' : item.style === '|]' ? '|]' : '|');
        continue;
      }

      const length = abcLength(item.beat);

      if (item.pitch === '-') {
        // 谱面一开头就是 '-'：没有可延续的音，退化成等长休止（ABC 里没法凭空延音）。
        // 休止符不写 tie —— `z2- z2` 没有意义。
        const token = prev ? prev.token : 'z';
        if (prev && prev.token !== 'z') lines[prev.line][prev.part] += '-';
        parts.push(token + length);
        prev = { line: lines.length - 1, part: parts.length - 1, token };
        continue;
      }

      if (item.pitch === '0') {
        parts.push('z' + length);
        prev = { line: lines.length - 1, part: parts.length - 1, token: 'z' };
        continue;
      }

      const base = parsePitchName(scale[Number(item.pitch) - 1]);
      let alter = base.alter;
      for (const ch of item.accidental) {
        if (ch === '#') alter += 1;
        else if (ch === 'b') alter -= 1;
        else if (ch === 'n') alter = 0;
      }

      const mark = accidentalMark(alter, signature[base.letter] || 0);
      const octaveMarks = item.octave >= 1
        ? "'".repeat(item.octave - 1)
        : ','.repeat(-item.octave);
      const letter = item.octave >= 1 ? base.letter.toLowerCase() : base.letter;

      const token = mark + letter + octaveMarks;
      parts.push(token + length);
      prev = { line: lines.length - 1, part: parts.length - 1, token };
    }
  }

  return lines.map((parts) => parts.join(' ')).join('\n');
}

/**
 * 拼出完整的 ABC 谱。
 * @param {object} parsed parseNotation 的结果
 * @param {object} [meta] { title, program, bpm }，program 是 GM 音色编号，bpm 是界面上的速度
 */
export function toAbc(parsed, meta = {}) {
  const key = parsed.key || 'C';
  // 速度由界面上的速度控件给（谱面里不再写 bpm），没给就用默认
  const tempo = meta.bpm > 0 ? meta.bpm : DEFAULT_BPM;
  const program = meta.program === undefined ? 13 : meta.program;
  // 练习模式的 3 秒倒计时：在 ABC 最前面加一段等长休止，音频自然延后
  const leadInBeats = Number(meta.leadInBeats) > 0 ? Math.round(Number(meta.leadInBeats)) : 0;
  const leadIn = leadInBeats > 0 ? `z${abcLength(leadInBeats)}\n` : '';

  return [
    'X:1',
    `T:${meta.title || ''}`,
    `M:${inferMeter(parsed)}`,
    `L:${ABC_LENGTH}`,
    `Q:1/4=${tempo}`,
    `K:${key}`,
    `%%MIDI program ${program}`,
    leadIn + buildBody(parsed, key),
  ].join('\n');
}
