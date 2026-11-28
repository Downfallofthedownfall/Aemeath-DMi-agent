// ============================================================
// mathlive-compat.ts — MathLive 方言 → KaTeX（渲染期兼容层）
//
// 背景（真机 bug，2026-10-21）：
//   讲义（lecture）用 MathLive 渲染，它有一批**专有宏**：
//     `\differentialD` `\exponentialE` `\imaginaryI` `\imaginaryJ` `\placeholder{}`
//   习题用 KaTeX，没有这些宏。用户从讲义复制 `$…$` 源码粘进答案框后：
//     KaTeX 报 "Undefined control sequence" → `throwOnError:false` 把它画成**红字内联**，
//     而 \frac 的分母里塞了红字 → 分数结构塌掉，看起来像"排版坏了"，还不知道哪条命令错。
//
// 修法（只做渲染期归一化，**绝不改写存储的文本**）：
//   ① 渲染前把已知 MathLive 宏换成通用写法（\mathrm{d} 之类）
//   ② 归一化之后仍然解析失败的，把错误**以文字形式**报出来（命令名 + 位置 + 建议）
//
// 为什么不在切分/存储层做：
//   · 用户原文要能原样撤销/检索/进 md 导出；
//   · 粘贴、存量笔记、LLM 输出都不经过符号面板，兼容层必须挂在渲染入口。
//
// 注意：不做"大小写不敏感"的模糊匹配（`\differentialD` 是 MathLive 的宏，
// 小写 `\differentiald` MathLive 自己也不认）。小写这里**显式**按 d 处理并在
// 界面上提示"非标准写法"，属于一张显式映射表，而不是猜测规则。
// ============================================================

import katex from 'katex';
import { splitMathSegments } from './math-parse.js';

type Lang = 'zh' | 'en';
const pick = (lang: Lang, zh: string, en: string): string => (lang === 'en' ? en : zh);

export interface MacroReplacement {
  from: string;
  to: string;
  /** 需要额外提示的（例如大小写写错） */
  note?: string;
}

/** MathLive 专有宏 → KaTeX 通用写法（长模式在前）。 */
export const MATHLIVE_MACROS: ReadonlyArray<{ from: string; to: string }> = [
  { from: '\\placeholder{}', to: '{}' },
  { from: '\\placeholder', to: '{}' },
  { from: '\\differentialD', to: '\\mathrm{d}' },
  { from: '\\differentiald', to: '\\mathrm{d}' },
  { from: '\\exponentialE', to: '\\mathrm{e}' },
  { from: '\\imaginaryI', to: '\\mathrm{i}' },
  { from: '\\imaginaryJ', to: '\\mathrm{j}' },
];

/** 某个被替换的宏是否需要额外提示（提示随 UI 语言变化）。 */
function macroNote(from: string, lang: Lang): string | undefined {
  switch (from) {
    case '\\placeholder':
      return pick(lang, '\\placeholder 是 MathLive 的占位框，通用写法是 {}', '\\placeholder is MathLive’s placeholder box; the standard form is {}');
    case '\\differentiald':
      return pick(
        lang,
        '\\differentiald 不是 MathLive 的宏（正确写法是 \\differentialD），已按 \\mathrm{d} 渲染',
        '\\differentiald is not a MathLive macro (the correct spelling is \\differentialD); rendered as \\mathrm{d}',
      );
    default:
      return undefined;
  }
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 每个宏的替换正则只编一次（答案框每次按键都会对每个公式跑一遍归一化）。 */
const MACRO_RES = new Map(MATHLIVE_MACROS.map((m) => [m.from, new RegExp(`${escapeRe(m.from)}(?![A-Za-z])`, 'g')]));
/** 快速预判：所有宏都以这几个前缀开头。 */
const MACRO_HINT_RE = /\\(?:placeholder|differential|exponentialE|imaginary)/;

/**
 * KaTeX 渲染缓存（按 displayMode + 源码，LRU）。
 *
 * 答案框每次按键都要把整段答案里的公式检查一遍（collectMathIssuesInText），预览又要再渲染一遍；
 * 早先每次都是真渲染，50 个公式的答案一次按键 ~7ms。缓存后只有正在改的那个公式会真的解析。
 * 渲染结果只取决于源码和 displayMode（选项是固定的），所以可以安全复用。
 */
const RENDER_CACHE_MAX = 400;
const renderCache = new Map<string, { html: string; error: string | null }>();

/** 用固定选项渲染一段 TeX；失败时 `error` 是 KaTeX 的原始报错、`html` 为空。 */
export function renderKatexCached(src: string, display: boolean): { html: string; error: string | null } {
  const key = (display ? 'D' : 'I') + src;
  const hit = renderCache.get(key);
  if (hit) {
    // 刷新 LRU 次序
    renderCache.delete(key);
    renderCache.set(key, hit);
    return hit;
  }
  let out: { html: string; error: string | null };
  try {
    out = {
      html: katex.renderToString(src, { displayMode: display, throwOnError: true, strict: 'ignore', trust: false }),
      error: null,
    };
  } catch (e) {
    out = { html: '', error: (e as Error).message ?? String(e) };
    // 浏览器里 KaTeX 还没加载完（client/katex-runtime.ts）：不是公式的错，不缓存
    if ((e as { transient?: boolean }).transient) return out;
  }
  renderCache.set(key, out);
  if (renderCache.size > RENDER_CACHE_MAX) {
    const oldest = renderCache.keys().next().value;
    if (oldest !== undefined) renderCache.delete(oldest);
  }
  return out;
}

/**
 * 把 MathLive 方言归一成 KaTeX 能吃的写法。
 *
 * @returns `tex` 归一化后的文本（**只在渲染用**，不要写回用户数据）；
 *          `replaced` 实际发生的替换（界面据此给"已按 X 渲染"的提示）。
 */
export function normalizeMathLive(tex: string, lang: Lang = 'zh'): { tex: string; replaced: MacroReplacement[] } {
  let out = tex ?? '';
  const replaced: MacroReplacement[] = [];
  // 绝大多数公式里根本没有 MathLive 宏：省掉逐个正则
  if (!MACRO_HINT_RE.test(out)) return { tex: out.replace(/\{\{\}\}/g, '{}'), replaced };
  for (const macro of MATHLIVE_MACROS) {
    const re = MACRO_RES.get(macro.from)!;
    const before = out;
    out = out.replace(re, macro.to);
    if (out !== before) replaced.push({ from: macro.from, to: macro.to, note: macroNote(macro.from, lang) });
  }
  // `\sum_{\placeholder{}}^{…}` → `\sum_{{}}^{{}}`：把多余的一层包裹收掉
  out = out.replace(/\{\{\}\}/g, '{}');
  return { tex: out, replaced };
}

export interface MathIssue {
  /** 出错的命令（含反斜杠），例如 `\foo` */
  command: string;
  /** KaTeX 报错里的字符串位置（1 基；找不到就是 -1） */
  position: number;
  /** KaTeX 原始报错（可能很长，界面只展示 command/建议） */
  message: string;
  /** 给用户的可读建议 */
  hint: string;
}

/** 给某个未定义命令的建议（已知 MathLive 宏 → 明确写法；其余 → 检查拼写）。 */
export function hintForCommand(command: string, lang: Lang = 'zh'): string {
  const known: Record<string, string> = {
    '\\differentialD': pick(lang, '讲义（MathLive）专有宏，通用写法是 \\mathrm{d}', 'MathLive-specific macro from the lecture; the standard form is \\mathrm{d}'),
    '\\differentiald': pick(
      lang,
      '大小写写错了：MathLive 的宏是 \\differentialD，通用写法 \\mathrm{d}',
      'Wrong capitalisation: the MathLive macro is \\differentialD; standard form \\mathrm{d}',
    ),
    '\\exponentialE': pick(lang, '讲义（MathLive）专有宏，通用写法是 \\mathrm{e}', 'MathLive-specific macro from the lecture; the standard form is \\mathrm{e}'),
    '\\imaginaryI': pick(lang, '讲义（MathLive）专有宏，通用写法是 \\mathrm{i}', 'MathLive-specific macro from the lecture; the standard form is \\mathrm{i}'),
    '\\imaginaryJ': pick(lang, '讲义（MathLive）专有宏，通用写法是 \\mathrm{j}', 'MathLive-specific macro from the lecture; the standard form is \\mathrm{j}'),
    '\\placeholder': pick(lang, 'MathLive 的占位框语法，通用写法是 {}', 'MathLive placeholder syntax; the standard form is {}'),
  };
  return (
    known[command] ??
    pick(lang, 'KaTeX 没有这个命令：检查拼写，或改用标准 LaTeX', 'KaTeX does not recognise this command: check the spelling or use standard LaTeX')
  );
}

const UNDEFINED_RE = /Undefined control sequence:\s*(\\[A-Za-z]+)/;
const POSITION_RE = /at position (\d+)/;

/**
 * 找出一段 TeX 里 KaTeX 解析不了的命令（**渲染前**调用，用于文字提示）。
 *
 * 做法：先跑一次 `throwOnError:true`，从报错里抠出命令名；再把该命令替换成
 * 无关紧要的 `\mathrm{x}` 重试，直到没有新错误（最多 `max` 次，防止死循环）。
 */
export function collectMathIssues(tex: string, opts: { max?: number; lang?: Lang } = {}): MathIssue[] {
  const max = opts.max ?? 5;
  let src = (tex ?? '').trim();
  if (!src) return [];
  const issues: MathIssue[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < max; i++) {
    const message = renderKatexCached(src, false).error;
    if (message === null) return issues;
    const cmd = UNDEFINED_RE.exec(message)?.[1];
    if (!cmd || seen.has(cmd)) return issues;
    seen.add(cmd);
    issues.push({
      command: cmd,
      position: Number(POSITION_RE.exec(message)?.[1] ?? -1),
      message,
      hint: hintForCommand(cmd, opts.lang ?? 'zh'),
    });
    src = src.replace(new RegExp(`${escapeRe(cmd)}(?![A-Za-z])`), '\\mathrm{x}');
  }
  return issues;
}

/**
 * 扫一段"markdown + 公式"文本：返回里面所有**真正会渲染的公式**里的未知命令。
 *
 * 给答案编辑器的提示用（`MathText` 渲染的是同一批公式，所以提示和渲染不会错位）。
 */
export function collectMathIssuesInText(text: string, lang: Lang = 'zh'): MathIssue[] {
  const issues: MathIssue[] = [];
  const seen = new Set<string>();
  for (const seg of splitMathSegments(text ?? '')) {
    if (seg.kind !== 'math') continue;
    for (const issue of collectMathIssues(normalizeMathLive(seg.tex, lang).tex, { lang })) {
      if (seen.has(issue.command)) continue;
      seen.add(issue.command);
      issues.push(issue);
    }
  }
  return issues;
}

/** 一段文本里有哪些 MathLive 宏被兼容层"翻译"过（用于提示"已按 X 渲染"）。 */
export function collectMathLiveReplacements(text: string, lang: Lang = 'zh'): MacroReplacement[] {
  const out: MacroReplacement[] = [];
  const seen = new Set<string>();
  for (const seg of splitMathSegments(text ?? '')) {
    if (seg.kind !== 'math') continue;
    for (const r of normalizeMathLive(seg.tex, lang).replaced) {
      if (seen.has(r.from)) continue;
      seen.add(r.from);
      out.push(r);
    }
  }
  return out;
}
