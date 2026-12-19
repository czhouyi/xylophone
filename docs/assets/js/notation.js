/**
 * notation.js — 简谱解析与渲染（自研实现）
 *
 * 谱面格式沿用 jianpu.space 的写法，好处是可以直接把现成曲谱粘进来：
 *
 *   1 2 3 4 5 6 7      音高；0 为休止符
 *   #1  b2  n3        升 / 降 / 还原（前缀，可叠写，如 ##1）
 *   1'  1,            高八度 / 低八度（后缀，可叠写，如 1''）
 *   1_  1=            八分音符 / 十六分音符（后缀）
 *   1-                增时线：延长一拍（每多一个 - 再多一拍）
 *   -   -_   -=       延音：'-' 独立成音符，延续前一个音，可带自己的时值后缀
 *   1.                附点（最多两个）
 *   |  ||  |]         小节线 / 双纵线 / 终止线
 *   L:歌词            歌词行；中文一个中文字对一个音符，英文一个单词对一个音符
 *                     （带 - 的单词按 - 分成多个音）；{多个字} / "多个字" 可以
 *                     作为一个歌词位对应同一个音，标点随前一个字显示、不占音符位
 *   /key(D)           调性，只能写在谱面开头
 *   ｂｐｍ70           速度，只能写在谱面开头
 *   meter(3/4)        拍号，可选；不写则由小节拍数反推
 *
 * 渲染结果按容器宽度折行，每行一个 <svg>（一行放整数个小节，与源文件的换行无关）。
 * 每个音符是一个 <g class="nt-note" data-i="序号">，内部含一个透明的
 * <rect class="nt-mark">；播放进度高亮（startProgress）就是给它加 class。
 * 一个音连同紧跟它的延音共用一个 mark（见 unitMarkRanges），所以 `6 - - -` 整段一起亮。
 */

/* 排版常量 */
const DIGIT_SIZE = 21;   // 数字字号
const LYRIC_SIZE = 14;   // 歌词字号
const DIGIT_W = 14;      // 数字占位宽度
const TIE_W = 22;        // 每个延音横杠的宽度
const DOT_GAP = 5;       // 附点距数字右边缘
const DOT_W = 6;         // 附点之间的间距
const DOT_R = 1.8;       // 附点半径
const MARK_PAD = 3;      // 高亮块相对内容的外扩
const UNDERLINE_GAP = 3; // 减时线不与邻音相连时的缩进
const MIN_NOTE_W = 22;   // 单音符最小宽度
const BAR_W = 14;        // 小节线占位宽度
const BASE_Y = 44;       // 数字基线（自 svg 顶部起算）
const LINE_H = 96;       // 单行高度

/** 全屏看谱的放大倍数：数字 60px、歌词 40px（21 × 20/7 = 60，14 × 20/7 = 40） */
export const FULLSCREEN_SCALE = 60 / DIGIT_SIZE;

/* ---------- 解析 ---------- */

/**
 * 从 text[start] 起读一个音符记号。
 * 解析顺序：升降号 → 音高 → 八度 → 时值 → 附点
 *
 * 音高除 0-7 外还接受 '-'：它和数字一样是个音高，表示「延续前一个音」。
 * 所以 `5 -`、`-_`（半拍延音）、`-=`（四分之一拍延音）都成立——见文件头。
 *
 * @returns {{note: object, end: number}|null}
 */
function readNote(text, start) {
  let i = start;

  let accidental = '';
  while (i < text.length && '#bn'.includes(text[i])) accidental += text[i++];

  const digit = text[i];
  // 数字 0-7 是音高，'-' 也是（延续前一个音），其余一律不认
  if (digit === undefined || ((digit < '0' || digit > '7') && digit !== '-')) return null;
  i += 1;

  let octave = 0;
  while (text[i] === "'" || text[i] === ',') octave += text[i++] === "'" ? 1 : -1;

  // 音高后面紧跟的 '-' 是增时线（每多一个多一拍），'=' / '_' 是减时线，两者互斥，
  // 都不写就是四分音符。对延音音符（音高 '-'）这里读的是它自己的时值后缀。
  let type = 0;
  let mul = 1;
  if (text[i] === '-') {
    while (text[i] === '-') { mul += 1; i += 1; }
  } else {
    while (text[i] === '=') { type += 2; i += 1; }
    if (text[i] === '_') { type += 1; i += 1; }
  }

  let dots = 0;
  while (text[i] === '.' && dots < 2) { dots += 1; i += 1; }

  // 时值以四分音符为 1 拍
  const beat = Math.pow(0.5, type) * mul * (2 - Math.pow(0.5, dots));

  return {
    end: i,
    note: {
      kind: 'note',
      pitch: digit,
      accidental,
      octave,
      type,
      mul,
      dots,
      beat,
      lyric: '',
      index: -1,
    },
  };
}

/** 读一个小节线记号 */
function readBar(text, start) {
  if (text[start] !== '|') return null;
  let i = start + 1;
  let kind = '|';
  if (text[i] === '|' || text[i] === ']') {
    kind += text[i];
    i += 1;
  }
  return { item: { kind: 'bar', style: kind }, end: i };
}

/**
 * 解析一行音符。
 *
 * 认不出来的字符是「跳过」而不是报错，这样粘进来的谱面不会因为一两个怪字符就整行作废。
 * 但跳过是静默的，时值会悄悄少掉，所以这里把跳过的字符记下来一并返回，交给编辑器提示。
 *
 * @returns {{items: Array, skipped: string}} skipped 是这一行里没认出来的字符
 */
function readMusicLine(text) {
  const items = [];
  let skipped = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t') { i += 1; continue; }

    const bar = readBar(text, i);
    if (bar) { items.push(bar.item); i = bar.end; continue; }

    const read = readNote(text, i);
    if (read) { items.push(read.note); i = read.end; continue; }

    skipped += ch;
    i += 1; // 无法识别：跳过，但记下来
  }
  return { items, skipped };
}

/**
 * 摘掉行内的 key(X) / bpmNN 标记。
 * 必须真摘掉而不是只跳过：否则 “bpm88” 里的 8 会被当成音符。
 */
function stripDirectives(line, state) {
  let out = line;

  const keyMatch = /\/?key\(\s*([A-Ga-g])([#b]?)\s*\)/.exec(out);
  if (keyMatch) {
    if (!state.key) state.key = keyMatch[1].toUpperCase() + keyMatch[2];
    out = out.replace(keyMatch[0], ' ');
  }

  const bpmMatch = /[ｂb][ｐp][ｍm]\s*([0-9.]+)/.exec(out);
  if (bpmMatch) {
    const value = Number.parseFloat(bpmMatch[1]);
    if (value >= 20 && value <= 500) state.bpm = value;
    out = out.replace(bpmMatch[0], ' ');
  }

  // 拍号：必须真摘掉——否则 3/4 里的数字会被当成音符
  const meterMatch = /meter\(\s*(\d+)\s*\/\s*(\d+)\s*\)/.exec(out);
  if (meterMatch) {
    if (!state.meter) state.meter = `${meterMatch[1]}/${meterMatch[2]}`;
    out = out.replace(meterMatch[0], ' ');
  }

  return out;
}

/** 歌词里的标点：跟着前一个字一起显示，但不单独占一个音符位 */
const LYRIC_PUNCT = /[，。、；：！？…—～·「」『』（）〔〕《》〈〉“”‘’"'(),.;:!?]/;

/**
 * 把一行歌词切成与音符一一对应的槽位。
 * 规则：空白分隔；`*` 表示"这个音符不唱词"；中文按字切；
 * 英文按单词切（一个单词对应一个音），带 - 的单词按 - 拆成多个音节；
 * 标点并入前一个字，不占音符位；引号 / 方括号 / 花括号包起来的一整段算一个槽
 * （不拆字，可以多个字对应同一个音）。
 */
function splitLyric(text) {
  const slots = [];
  // 引号/方括号/花括号段先单独抽出来：既能让 "(間奏)" 只占一个歌词位，
  // 也能让 {我们} 这种多个字对应一个音，不用改变原有的逐字写法。
  const parts = text.split(/\s*("(?:[^"]|"")*"|\[[^\]]*\]|\{[^}]*\})\s*/);
  for (const part of parts) {
    if (!part) continue;
    if (part.length >= 2 && part[0] === '"' && part[part.length - 1] === '"') {
      slots.push(part.slice(1, -1).replace(/""/g, '"'));
      continue;
    }
    if (
      part.length >= 2
      && ((part[0] === '[' && part[part.length - 1] === ']')
        || (part[0] === '{' && part[part.length - 1] === '}'))
    ) {
      slots.push(part.slice(1, -1).trim());
      continue;
    }
    for (const chunk of part.split(/\s+/)) {
      if (!chunk) continue;
      if (/^[_*]+$/.test(chunk)) {
        // 连续的 * / _ 仍然逐字符占位，和旧的逐字写法保持一致
        for (let i = 0; i < chunk.length; i += 1) slots.push('');
        continue;
      }
      if (/^[\x20-\x7F]+$/.test(chunk)) {
        // 英文：一个单词默认占一个音；只有带连字符时才按 - 拆成多个音节。
        // 单独的标点仍然并入前一个歌词位；连字符末尾/连续的 - 不产生空歌词位。
        if ([...chunk].every((ch) => LYRIC_PUNCT.test(ch))) {
          if (slots.length) slots[slots.length - 1] += chunk;
          continue;
        }
        const pieces = chunk.includes('-')
          ? chunk.split('-').filter((piece) => piece !== '')
          : [chunk];
        if (!pieces.length) slots.push('');
        else slots.push(...pieces);
        continue;
      }
      // 中文等非 ASCII 文本仍按字拆分；'_' 和 '*' 表示「这个音符不填词」
      for (const ch of chunk) {
        if (LYRIC_PUNCT.test(ch)) {
          if (slots.length) slots[slots.length - 1] += ch;
          continue;
        }
        slots.push(ch === '_' || ch === '*' ? '' : ch);
      }
    }
  }
  return slots;
}

/**
 * 解析整份谱面。
 * @returns {{key: string|null, bpm: number|null, meter: string|null, lines: Array, notes: Array,
 *            skipped: Array<{line: number, text: string}>}}
 *   skipped 是认不出来、被静默跳过的字符（带行号），供编辑器提示；正常谱面为空数组。
 */
export function parseNotation(text) {
  const lines = [];
  const skippedChars = [];
  const state = { key: null, bpm: null, meter: null };
  let pendingMusic = null; // 等待配对歌词的音乐行

  const rawLines = text.split(/\r?\n/);
  for (const [index, raw] of rawLines.entries()) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('L:')) {
      if (pendingMusic) {
        pendingMusic.lyric = splitLyric(trimmed.slice(2));
        pendingMusic = null;
      }
      continue;
    }

    const line = stripDirectives(trimmed, state);
    const { items, skipped } = readMusicLine(line);
    if (skipped) skippedChars.push({ line: index + 1, text: skipped });
    if (items.length) {
      const entry = { items, lyric: [] };
      lines.push(entry);
      pendingMusic = entry;
    }
  }

  // 歌词按出现顺序全局铺到能唱的音符上，不按 L: 行重置 —— 跟 jianpu.space 一致。
  // 好处是写歌词不必精确到行：某行多出的字会顺延到下一行的音，少了就留空。
  const lyricSlots = [];
  for (const line of lines) lyricSlots.push(...line.lyric);

  const notes = [];
  let slot = 0;
  for (const line of lines) {
    for (const item of line.items) {
      if (item.kind !== 'note') continue;
      if (item.pitch !== '0' && item.pitch !== '-') {
        item.lyric = lyricSlots[slot] || '';
        slot += 1;
      }
      item.index = notes.length;
      notes.push(item);
    }
  }

  return {
    key: state.key,
    bpm: state.bpm,
    meter: state.meter,
    lines,
    notes,
    skipped: skippedChars,
  };
}

/**
 * 把「被跳过的字符」整理成一句给用户看的提示（详情页的临时改谱面板用）。
 * 这类字符不报错但会让那一处白白少掉时值，光看谱面看不出来，所以要说清楚在哪一行。
 *
 * @param {Array<{line: number, text: string}>} skipped parseNotation 产出的 skipped
 * @returns {string} 没有跳过的字符时返回空串
 */
export function describeSkipped(skipped) {
  if (!skipped || !skipped.length) return '';
  const shown = skipped.slice(0, 3).map((s) => `第 ${s.line} 行「${s.text}」`).join('、');
  const more = skipped.length > 3 ? ' …' : '';
  return `${skipped.length} 处符号没认出来、会被忽略：${shown}${more}`;
}

/* ---------- 时间轴 ---------- */

/**
 * 默认速度（每分钟四分音符数）。
 * 速度已经不在谱面里写，改由界面上的速度控件决定，这里是没给值时的兜底。
 */
export const DEFAULT_BPM = 120;

/**
 * 按速度把拍数换算成秒，得到每个音符的 [start, end)。
 *
 * 一个音连同紧跟它的那串延音（`6 - - -`）算一个「高亮单元」：单元里的几个字符
 * 共享同一个时间段，播放时会一起亮、一起变成已播放——简谱里那本来就是一个音。
 *
 * @param {Array} notes parseNotation 产出的音符数组
 * @param {number} bpm 每分钟四分音符数
 */
export function buildTimeline(notes, bpm) {
  const secondsPerBeat = 60 / (bpm > 0 ? bpm : DEFAULT_BPM);
  const spans = notes.map(() => null);

  let cursor = 0;      // 已经排到的时间点（秒）
  let unitStart = 0;   // 当前单元的起始时间
  let unit = [];       // 当前单元里的音符下标

  const flush = () => {
    for (const i of unit) spans[i] = { start: unitStart, end: cursor };
    unit = [];
  };

  for (let i = 0; i < notes.length; i += 1) {
    // 延音音符延续的是前一个音，所以并进当前单元；其它音符一律另起一段
    const tieToPrev = notes[i].pitch === '-' && unit.length > 0;
    if (!tieToPrev) {
      flush();
      unitStart = cursor;
    }
    unit.push(i);
    cursor += notes[i].beat * secondsPerBeat;
  }
  flush();

  return spans;
}

/* ---------- 播放进度 ---------- */

/** 清掉所有高亮，回到三态里的“未播放” */
export function resetProgress(noteEls, state) {
  for (const node of noteEls) {
    if (node) node.classList.remove('past', 'current');
  }
  state.prevFrom = -1;
  state.prevTo = -1;
}

/**
 * 画一帧：把播放位置 time 映射成 已播放 past / 正在播放 current / 未播放（无类）。
 *
 * 不碰定时器——跨帧状态放在 state 里由调用方持有，
 * 所以测试可以逐帧确定性驱动，不用等真实的动画帧。
 *
 * 高亮以「单元」为单位而不是单个音符：同一段延音共享一个 start（见 buildTimeline），
 * 所以 `6 - - -` 的四个字符会一起亮、一起变成已播放，而不是挨个走一遍。
 *
 * @param {Array<Element>} noteEls renderNotation 产出的音符 <g>
 * @param {Array<{start:number,end:number}>} timeline buildTimeline 产出的时间轴
 * @param {number|null} time 播放位置（秒）；null 表示当前没有进度（未播放 / 已停止）
 * @param {{prevTime:number, prevFrom:number, prevTo:number}} state 跨帧状态，原地更新
 */
export function paintProgress(noteEls, timeline, time, state) {
  if (time == null) {
    // 三态里的“未播放”：不留任何高亮
    if (state.prevFrom !== -1) resetProgress(noteEls, state);
    state.prevTime = -1;
    return;
  }
  if (!timeline.length) return;

  if (time + 0.05 < state.prevTime) resetProgress(noteEls, state); // 时间回退：停止或重新播放
  state.prevTime = time;

  // 当前落在哪一段；同单元共享 start，所以往两边扩齐就是整个单元
  let index = timeline.length;
  for (let i = Math.max(state.prevFrom, 0); i < timeline.length; i += 1) {
    if (time < timeline[i].end) { index = i; break; }
  }

  let from = index;
  let to = index;
  if (index < timeline.length) {
    const { start } = timeline[index];
    while (from > 0 && timeline[from - 1].start === start) from -= 1;
    while (to + 1 < timeline.length && timeline[to + 1].start === start) to += 1;
  }

  if (from === state.prevFrom && to === state.prevTo) return;

  // 从上一个单元到当前单元之间的，统统记为已播放
  for (let i = Math.max(state.prevFrom, 0); i < from && i < timeline.length; i += 1) {
    const node = noteEls[i];
    if (!node) continue;
    node.classList.remove('current');
    node.classList.add('past');
  }
  // 当前单元整段一起亮
  for (let i = from; i <= to && i < timeline.length; i += 1) {
    const node = noteEls[i];
    if (!node) continue;
    node.classList.remove('past');
    node.classList.add('current');
  }
  state.prevFrom = from;
  state.prevTo = to;
}

/**
 * 用动画帧持续把播放位置画成三态高亮。
 * 时间来源由 getTime() 注入，而不是直接抓播放器对象：
 * 这样换播放器不用改这里，测试也能喂假时间。
 *
 * @param {() => number|null} getTime 取当前播放位置（秒）；null 表示未播放 / 已停止
 * @returns {() => void} 停止函数（取消动画帧）
 */
export function startProgress(noteEls, timeline, getTime) {
  const state = { prevTime: -1, prevFrom: -1, prevTo: -1 };
  let raf = 0;

  resetProgress(noteEls, state);

  const tick = () => {
    raf = requestAnimationFrame(tick);
    paintProgress(noteEls, timeline, getTime(), state);
  };
  tick();

  return () => cancelAnimationFrame(raf);
}

/* ---------- 渲染 ---------- */

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(name, attrs) {
  const node = document.createElementNS(SVG_NS, name);
  if (attrs) {
    for (const key of Object.keys(attrs)) node.setAttribute(key, attrs[key]);
  }
  return node;
}

function text(content, attrs) {
  const node = el('text', attrs);
  node.textContent = content;
  return node;
}

/** 粗略估算文本宽度：CJK 按全宽、其余按半宽 */
export function estimateTextWidth(value, fontSize) {
  let width = 0;
  for (const ch of String(value)) {
    width += /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch) ? fontSize : fontSize * 0.56;
  }
  return width;
}

const ACCIDENTAL_GLYPH = { '#': '\u266F', b: '\u266D', n: '\u266E' };

function accidentalGlyphs(accidental) {
  return [...accidental].map((ch) => ACCIDENTAL_GLYPH[ch] || ch).join('');
}

/**
 * 一个音符的横向排版。
 *
 * 渲染和播放高亮共用这一份计算，避免两边各算一套导致高亮块和数字对不齐。
 * 内容（升降号 + 数字 + 延音杠/附点）在槽位里居中，槽位宽度就代表这个音占的版面。
 */
function layoutNote(note) {
  const accidental = accidentalGlyphs(note.accidental);
  const accidentalW = accidental ? estimateTextWidth(accidental, DIGIT_SIZE * 0.62) : 0;
  const tieCount = Math.max(0, note.mul - 1);
  const dotW = note.dots ? DOT_GAP + (note.dots - 1) * DOT_W + DOT_R * 2 : 0;
  const contentW = accidentalW + DIGIT_W + Math.max(tieCount * TIE_W, dotW);
  const lyricW = note.lyric ? estimateTextWidth(note.lyric, LYRIC_SIZE) : 0;
  const slotW = Math.max(MIN_NOTE_W, contentW, lyricW);
  return { accidental, accidentalW, tieCount, contentW, slotW };
}

function measureNote(note) {
  return layoutNote(note).slotW;
}

function drawNote(note, x, links, markRange) {
  const group = el('g', { class: 'nt-note', 'data-i': note.index });
  const { accidental, accidentalW, tieCount, contentW, slotW } = layoutNote(note);

  const contentX = x + (slotW - contentW) / 2;   // 内容在槽位里居中
  const digitX = contentX + accidentalW + DIGIT_W / 2;

  // 高亮块（播放三态的背景）罩住整段内容：数字连同它的升降号、延音杠、附点。
  // 一段延音只在它的「头」上画这一块（见 unitMarkRanges）：组内其它字符拿到的
  // markRange 是 null，不画——它们的块和头的完全重合，而这个 <g> 画在后面，
  // 上色后会盖住前面那个数字（`6_--` 里的 `6` 就是这么不见的）。
  // 宽度不超过这一段占的版面，免得和邻居的块挤在一起。（默认透明，播放时由 CSS 上色）
  if (markRange) {
    const markW = Math.min((markRange.right - markRange.left) + MARK_PAD * 2,
      markRange.slotRight - markRange.slotLeft);
    group.appendChild(el('rect', {
      x: (markRange.left + markRange.right) / 2 - markW / 2,
      y: BASE_Y - DIGIT_SIZE - 12,
      width: markW,
      height: DIGIT_SIZE + 26,
      rx: 3,
      class: 'nt-mark',
    }));
  }

  const isRest = note.pitch === '0';

  if (accidental) {
    group.appendChild(text(accidental, {
      x: contentX,
      y: BASE_Y - 1,
      class: 'nt-accidental',
      'font-size': DIGIT_SIZE * 0.62,
    }));
  }

  group.appendChild(text(note.pitch, {
    x: digitX,
    y: BASE_Y,
    // 延音音符画出来就是一根横杠，跟增时线（5-- 里那些）用同一套样式
    class: isRest ? 'nt-digit nt-rest' : (note.pitch === '-' ? 'nt-tie' : 'nt-digit'),
    'font-size': DIGIT_SIZE,
    'text-anchor': 'middle',
  }));

  // 八度点：高八度在上方叠加，低八度在减时线之下
  for (let i = 0; i < note.octave; i += 1) {
    group.appendChild(el('circle', {
      cx: digitX,
      cy: BASE_Y - DIGIT_SIZE - 7 - i * 6,
      r: 1.7,
      class: 'nt-dot',
    }));
  }
  const lowDotBase = BASE_Y + 8 + note.type * 5;
  for (let i = 0; i < -note.octave; i += 1) {
    group.appendChild(el('circle', {
      cx: digitX,
      cy: lowDotBase + i * 6,
      r: 1.7,
      class: 'nt-dot',
    }));
  }

  // 减时线（下划线）：同一拍内的音符共用一条线（links 说明左右是否与邻音相接），
  // 跨拍、跨小节都断开
  for (let i = 0; i < note.type; i += 1) {
    const y = BASE_Y + 7 + i * 5;
    group.appendChild(el('line', {
      x1: x + (links.left ? 0 : UNDERLINE_GAP),
      y1: y,
      x2: x + slotW - (links.right ? 0 : UNDERLINE_GAP),
      y2: y,
      class: 'nt-underline',
    }));
  }

  // 附点
  for (let i = 0; i < note.dots; i += 1) {
    group.appendChild(el('circle', {
      cx: digitX + DIGIT_W / 2 + DOT_GAP + i * DOT_W,
      cy: BASE_Y - DIGIT_SIZE * 0.32,
      r: DOT_R,
      class: 'nt-dot',
    }));
  }

  // 延音横杠
  for (let i = 0; i < tieCount; i += 1) {
    const dashX = contentX + accidentalW + DIGIT_W + i * TIE_W;
    group.appendChild(text('-', {
      x: dashX + TIE_W / 2,
      y: BASE_Y,
      class: 'nt-tie',
      'font-size': DIGIT_SIZE,
      'text-anchor': 'middle',
    }));
  }

  // 歌词：对准它唱的那个数字，而不是槽位正中。
  // `6---` 这种一个音拖三条延音杠的，词要跟 `6` 竖着对齐。
  if (note.lyric) {
    group.appendChild(text(note.lyric, {
      x: digitX,
      y: BASE_Y + 34,
      class: 'nt-lyric',
      'font-size': LYRIC_SIZE,
      'text-anchor': 'middle',
    }));
  }

  return group;
}

/**
 * 算出每个音符该用哪一块高亮块。
 *
 * 一个音连同紧跟在它后面的延音（`6 - - -`）算一个单元，共用一块：播放时整段一起亮，
 * 简谱里那本来就是一个音。
 *
 * 块只给单元的「头」——组内其它字符返回 null。这不是省事：块是矩形的，而组内每个
 * 字符都在各自的 <g> 里、按先后顺序绘制，如果大家都画一块重叠的，后画的就会盖住
 * 前面的数字（`6_--` 里的 `6` 会消失）。
 *
 * @param {Array} measured 一行里的条目（需已填好 x / contentX / contentW / width）
 * @returns {Array<object|null>} 与 measured 一一对应；只有单元头有值，其余为 null
 */
function unitMarkRanges(measured) {
  const head = new Array(measured.length).fill(-1);  // 每一项所属单元的起点下标
  let from = -1;
  for (let i = 0; i < measured.length; i += 1) {
    const item = measured[i].item;
    if (item.kind !== 'note') { from = -1; continue; }
    if (item.pitch === '-' && from >= 0) head[i] = from;
    else { from = i; head[i] = i; }
  }

  const ranges = new Array(measured.length).fill(null);
  for (let i = 0; i < measured.length; i += 1) {
    if (head[i] !== i) continue;   // 只算单元头；组内其它字符的块由头代表
    const r = {
      left: Infinity, right: -Infinity, slotLeft: Infinity, slotRight: -Infinity,
    };
    for (let j = i; j < measured.length && head[j] === i; j += 1) {
      const m = measured[j];
      r.left = Math.min(r.left, m.contentX);
      r.right = Math.max(r.right, m.contentX + m.contentW);
      r.slotLeft = Math.min(r.slotLeft, m.x);
      r.slotRight = Math.max(r.slotRight, m.x + m.width);
    }
    ranges[i] = r;
  }
  return ranges;
}

function drawBar(style, x) {
  const group = el('g', { class: 'nt-bar' });
  const top = BASE_Y - DIGIT_SIZE - 8;
  const bottom = BASE_Y + 10;
  const line = (offset) => el('line', {
    x1: x + offset,
    y1: top,
    x2: x + offset,
    y2: bottom,
    class: 'nt-barline',
  });
  const count = style === '||' || style === '|]' ? 2 : 1;
  if (style === '|]') {
    group.appendChild(line(0));
    group.appendChild(el('rect', {
      x: x + 4,
      y: top,
      width: 2.5,
      height: bottom - top,
      class: 'nt-barfill',
    }));
  } else {
    for (let i = 0; i < count; i += 1) group.appendChild(line(i * 5));
  }
  return group;
}

/**
 * 两个相邻音符是否共用一条减时线。
 *
 * 简谱的减时线按“拍”分组：同一拍内的音符连成一条，跨拍就断开。
 * 所以 5_6_5_4_ 应该是 “56” “54” 两段，而不是四个连成一长条。
 * 中间夹着小节线时也不会相连（它不是音符，直接判为不相接）。
 */
function sameBeat(a, b) {
  return Boolean(a) && Boolean(b)
    && a.item.kind === 'note' && b.item.kind === 'note'
    && a.item.type > 0 && b.item.type > 0
    && Math.floor(a.startBeat + 1e-9) === Math.floor(b.startBeat + 1e-9);
}

/* ---------- 自动折行 ---------- */

/**
 * 把解析结果按「小节」切平，不再按源文件的换行。
 *
 * 源文件里的换行只是写谱时给人看的；谱面怎么断行应该由屏幕宽度决定。
 * 一个小节 = 一串音符 + 结尾那条小节线（末尾没写小节线的那截也算一节）。
 *
 * @param {Array} lines parseNotation 产出的 lines
 * @returns {Array<{items: Array, width: number}>}
 */
function splitBars(lines) {
  const bars = [];
  for (const line of lines) {
    let items = [];
    let width = 0;
    const flush = () => {
      if (items.length) bars.push({ items, width });
      items = [];
      width = 0;
    };
    for (const item of line.items) {
      items.push(item);
      width += item.kind === 'note' ? measureNote(item) : BAR_W;
      if (item.kind === 'bar') flush();
    }
    flush();
  }
  return bars;
}

/**
 * 按可用宽度把小节贪心地装进每一行。
 * 一行至少放一个小节——单个小节比屏幕还宽时让它自己一行（会横向溢出，
 * 但总比把一小节劈成两半好）。
 */
function packBars(bars, available) {
  const rows = [];
  let row = [];
  let width = 0;
  for (const bar of bars) {
    if (row.length && width + bar.width > available) {
      rows.push(row);
      row = [];
      width = 0;
    }
    row.push(bar);
    width += bar.width;
  }
  if (row.length) rows.push(row);
  return rows;
}

/**
 * 一行排版能用的宽度（CSS 像素）。
 *
 * clientWidth 是含 padding 的：卡片为了好看留了内边距，如果直接拿 clientWidth
 * 当可用宽度，排出来的 SVG 会比内容区还宽，卡片就永远有一条横向滚动条。
 * 所以这里把左右 padding 一起扣掉（Node 里的校验桩没有 getComputedStyle，
 * 退回原来「左右各 4」的假设）。
 */
function availableWidth(container) {
  const width = container.clientWidth > 0 ? container.clientWidth : 800;
  let padding = 8;
  if (typeof getComputedStyle === 'function') {
    const style = getComputedStyle(container);
    padding += (Number.parseFloat(style.paddingLeft) || 0)
      + (Number.parseFloat(style.paddingRight) || 0);
  }
  return Math.max(width - padding, 80);
}

/**
 * 把解析结果渲染进容器。
 *
 * 断行由容器宽度决定：把所有小节按宽度装行，每行放整数个小节，
 * 所以同一份谱面在手机和桌面上会排出不同的行数。源文件的换行不参与排版。
 *
 * options.scale 是「整行放大倍数」（全屏看谱用）：排版仍按放大前的可用宽度算，
 * 再把 svg 的 width/height 乘以倍数、viewBox 保持逻辑坐标。这样字号、延音杠、
 * 高亮块会一起等比放大，而不会因为容器变宽把更多小节塞进一行。
 *
 * @param {{scale?: number}} [options]
 * @returns {{noteEls: Array<Element>, lineEls: Array<Element>}}
 */
export function renderNotation(container, parsed, options = {}) {
  container.textContent = '';
  const noteEls = new Array(parsed.notes.length);
  const lineEls = [];

  const scale = Number.isFinite(options.scale) && options.scale > 0 ? options.scale : 1;
  const rows = packBars(splitBars(parsed.lines), availableWidth(container) / scale);

  for (const row of rows) {
    const items = [];
    for (const bar of row) items.push(...bar.items);

    const measured = [];
    let width = 0;

    for (const item of items) {
      const itemWidth = item.kind === 'note' ? measureNote(item) : BAR_W;
      measured.push({ item, width: itemWidth, startBeat: 0, linkLeft: false, linkRight: false });
      width += itemWidth;
    }
    if (!measured.length) continue;

    // 记下每个音符在小节内的起拍位置，供减时线分组用。
    // 必须在小节线处归零：sameBeat() 是拿 Math.floor(startBeat) 判「同一拍」的，
    // 如果一路累加下去，拍号就是全行的绝对拍位，上一小节末尾的音符会和
    // 下一小节开头的音符被误判成同一拍（连成一条线），而小节内的音符反而
    // 可能被判成不同拍（断开）。
    let beat = 0;
    for (const entry of measured) {
      if (entry.item.kind === 'bar') { beat = 0; continue; }
      if (entry.item.kind !== 'note') continue;
      entry.startBeat = beat;
      beat += entry.item.beat;
    }
    for (let i = 0; i < measured.length; i += 1) {
      const cur = measured[i];
      if (cur.item.kind !== 'note') continue;
      cur.linkLeft = sameBeat(measured[i - 1], cur);
      cur.linkRight = sameBeat(cur, measured[i + 1]);
    }

    // 逻辑宽度按 scale=1 排版；width/height 乘 scale，viewBox 保持逻辑坐标，
    // 于是 SVG 把整行等比放大，字号、延音杠、高亮块一起变大且不会糊。
    const lineW = Math.max(width + 8, 40);
    const svg = el('svg', {
      class: 'nt-line',
      width: lineW * scale,
      height: LINE_H * scale,
      viewBox: `0 0 ${lineW} ${LINE_H}`,
    });

    // 落位：每个条目在行内的 x，以及内容（数字 + 升降号 + 延音杠 + 附点）在槽位里的位置
    let x = 4;
    for (const entry of measured) {
      entry.x = x;
      if (entry.item.kind === 'note') {
        const { contentW, slotW } = layoutNote(entry.item);
        entry.contentX = x + (slotW - contentW) / 2;
        entry.contentW = contentW;
      }
      x += entry.width;
    }
    // 高亮块：一个音连同紧跟它的延音共用一块，整段一起亮
    const marks = unitMarkRanges(measured);

    for (let i = 0; i < measured.length; i += 1) {
      const entry = measured[i];
      if (entry.item.kind === 'note') {
        const group = drawNote(entry.item, entry.x, {
          left: entry.linkLeft,
          right: entry.linkRight,
        }, marks[i]);
        svg.appendChild(group);
        noteEls[entry.item.index] = group;
      } else {
        svg.appendChild(drawBar(entry.item.style, entry.x));
      }
    }

    container.appendChild(svg);
    lineEls.push(svg);
  }

  return { noteEls, lineEls };
}
