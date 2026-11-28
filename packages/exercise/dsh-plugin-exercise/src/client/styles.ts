// ============================================================
// client/styles.ts — 习题工作台样式
//
// **工作台骨架用 lecture 的同一份样式**（用户定案："前端有点丑，照抄 lecture 的前端就行"）：
//   · 同一套 --aem-* 设计 token（卡片圆角/阴影/玫粉强调色/light-dark 双主题）
//   · 同一套栏位骨架：.lec-top / .lec-wb / .lec-wb-nav / .lec-wb-main / .lec-wb-side
//   · 同一套控件：.lec-btn / .lec-input / .lec-select / .lec-empty / .lec-hint
// 早先是整份复制过来的；2026-11-28 起直接调 lecture 的 workbenchCss('aem-ex', 'fill')，
// 只换根类名（两个插件同时挂载时互不干扰）、形态改成铺满。
// 本文件只放习题专有的几块（题卡 / 判定 / 错题卡 / 导入弹层），也用同一批 --aem-* token。
//
// 从 lecture 继承来的关键工程细节（真机踩过，别删）：
//   ① 顶栏 padding-top: 40px —— Electron 壳 titleBarStyle:'hidden' 顶部占 40px
//   ② -webkit-app-region: drag / no-drag —— 顶栏可拖窗口，按钮必须显式豁免
//   ③ z-index 低于宿主拖拽层，用 2147482000/2147483000
//   ④ 颜色全部走 light-dark() + --dsw-alias-*，跟随宿主亮/暗主题
// ============================================================

import { LAUNCHER_CSS, workbenchCss } from '@aemeath/dsh-plugin-lecture/src/client/styles.ts';

const STYLE_ID = 'aemeath-exercise-style';

export const EX_CLASS = 'aem-ex';

/**
 * 习题专有的样式（题卡 / 判定 / 错题 / 导入弹层 / 精简布局…）。
 * 工作台公共部分（token、栏位骨架、按钮输入框等 170 条）不在这里：直接用 lecture 的同一份
 * （workbenchCss，见 injectExerciseStyles），只换根类名 —— 早先是整份复制过来、两边同步改。
 */
const EXERCISE_CSS = `
/* ============================================================
   习题专有：题卡 / 判定 / 错题 / 导入弹层
   全部复用上面的 --aem-* token，确保与 lecture 同一套观感。
   ============================================================ */

/* 中栏滚动容器：题卡很多时必须能一直滚到底（真机反馈："内容太长翻不下去"） */
.${EX_CLASS} .lec-wb-main { overflow: hidden; }
.${EX_CLASS} .lec-wb-scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }

/* 套题头（沿用 lecture 的 notehead 观感） */
.${EX_CLASS} .lec-sheethead { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; margin: 2px 0 10px; }
.${EX_CLASS} .lec-sheethead h1 { font-size: 16px; margin: 0; font-weight: 700; letter-spacing: 0.2px; }
.${EX_CLASS} .lec-sheethead .lec-hint { margin: 0; }
.${EX_CLASS} .lec-digest {
  margin: 8px 0 12px; padding: 10px 12px; border-radius: var(--aem-radius-card);
  background: var(--aem-accent-soft); border: 1px solid var(--aem-line);
  color: var(--aem-ink); font-size: 12px; line-height: 1.6; white-space: pre-wrap;
}
.${EX_CLASS} .lec-digest b { display: block; margin-bottom: 4px; font-size: 11px; color: var(--aem-accent); letter-spacing: 0.06em; }
.${EX_CLASS} .lec-nextstep {
  margin: 0 0 12px; padding: 8px 11px; border-radius: var(--aem-radius-ctl);
  background: light-dark(#fff6e6, rgba(240, 180, 90, 0.14));
  border: 1px solid light-dark(#f3dfb8, rgba(240, 180, 90, 0.3));
  color: light-dark(#7a5a12, #f0cd8a); font-size: 12px;
}

/* 题卡 */
.${EX_CLASS} .lec-problem {
  background: var(--aem-surface); border: 1px solid var(--aem-line);
  border-radius: var(--aem-radius-card); box-shadow: var(--aem-shadow-card);
  padding: 14px 16px; margin-bottom: 14px;
}
.${EX_CLASS} .lec-problem[data-state="needs_fix"] { border-color: light-dark(#f0c2b9, rgba(230, 120, 100, 0.42)); }
.${EX_CLASS} .lec-problem[data-state="checked"] { border-color: light-dark(#bfe3c8, rgba(110, 200, 140, 0.34)); }
.${EX_CLASS} .lec-problem-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
.${EX_CLASS} .lec-problem-no { font-weight: 700; color: var(--aem-accent); font-size: 13px; }
.${EX_CLASS} .lec-problem-title { color: var(--aem-ink-soft); font-size: 12px; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.${EX_CLASS} .lec-problem-actions { display: flex; gap: 6px; margin-left: auto; }

/* 题干：**自己滚**，避免一道长题把解答框顶到屏幕外 */
.${EX_CLASS} .lec-statement {
  max-height: 34vh; overflow-y: auto; overscroll-behavior: contain;
  margin: 4px 0 10px; padding: 2px 0 2px 10px;
  border-left: 2px solid var(--aem-line);
  color: var(--aem-ink-soft); font-size: 12.5px; line-height: 1.65;
}

/* 徽章 */
.${EX_CLASS} .lec-badge {
  display: inline-flex; align-items: center; height: 20px; padding: 0 8px; border-radius: var(--aem-radius-pill);
  font-size: 11px; font-weight: 600; border: 1px solid var(--aem-line);
  background: var(--aem-accent-soft); color: var(--aem-accent); white-space: nowrap;
}
.${EX_CLASS} .lec-badge[data-kind="points"] { background: light-dark(#fff6e6, rgba(240, 180, 90, 0.14)); color: light-dark(#8a6414, #f0cd8a); border-color: light-dark(#f3dfb8, rgba(240, 180, 90, 0.3)); }
.${EX_CLASS} .lec-badge[data-kind="todo"] { background: transparent; color: var(--aem-ink-dim); }
.${EX_CLASS} .lec-badge[data-kind="checked"] { background: light-dark(#eaf6ee, rgba(110, 200, 140, 0.16)); color: light-dark(#2f7d32, #6ccb6c); border-color: light-dark(#bfe3c8, rgba(110, 200, 140, 0.34)); }
.${EX_CLASS} .lec-badge[data-kind="needs_fix"] { background: light-dark(#fdecea, rgba(230, 120, 100, 0.16)); color: light-dark(#c2413a, #f1707a); border-color: light-dark(#f0c2b9, rgba(230, 120, 100, 0.42)); }

/* 答案区 */
.${EX_CLASS} .lec-answer-head { display: flex; align-items: center; gap: 8px; margin: 10px 0 6px; }
.${EX_CLASS} .lec-answer-head span { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; color: var(--aem-ink-dim); }
.${EX_CLASS} .lec-saved { font-weight: 500; letter-spacing: 0; color: var(--aem-ink-dim); font-size: 11px; }
.${EX_CLASS} .lec-textarea {
  width: 100%; min-height: 132px; resize: vertical; box-sizing: border-box;
  padding: 10px 12px; border-radius: var(--aem-radius-ctl);
  border: 1px solid var(--aem-line); background: var(--aem-surface);
  color: var(--aem-ink); font: 12.5px/1.6 "Cascadia Mono", Consolas, "Microsoft YaHei", monospace;
  outline: none;
}
.${EX_CLASS} .lec-textarea:focus { border-color: var(--aem-accent); box-shadow: 0 0 0 3px light-dark(rgba(224, 90, 133, 0.12), rgba(240, 139, 171, 0.16)); }
.${EX_CLASS} .lec-preview {
  margin-top: 8px; padding: 10px 12px; border-radius: var(--aem-radius-ctl);
  background: light-dark(#fdf7fa, rgba(255, 255, 255, 0.03));
  border: 1px dashed var(--aem-line); min-height: 20px;
}
.${EX_CLASS} .lec-preview:empty { display: none; }
.${EX_CLASS} .lec-toolrow { display: flex; align-items: center; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
.${EX_CLASS} .lec-toolrow .lec-grow { flex: 1; }

/* 判定面板 */
.${EX_CLASS} .lec-verdict { margin-top: 10px; padding: 10px 12px; border-radius: var(--aem-radius-ctl); background: light-dark(#fdf7fa, rgba(255, 255, 255, 0.03)); border: 1px solid var(--aem-line); }
.${EX_CLASS} .lec-verdict-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.${EX_CLASS} .lec-verdict[data-verdict="correct"] { border-color: light-dark(#bfe3c8, rgba(110, 200, 140, 0.34)); }
.${EX_CLASS} .lec-verdict[data-verdict="wrong"], .${EX_CLASS} .lec-verdict[data-verdict="partial"] { border-color: light-dark(#f0c2b9, rgba(230, 120, 100, 0.42)); }
.${EX_CLASS} .lec-issue { display: flex; gap: 6px; margin-top: 6px; font-size: 12px; }
.${EX_CLASS} .lec-issue .sev { flex: none; width: 38px; font-weight: 700; color: var(--aem-ink-dim); font-size: 11px; }
.${EX_CLASS} .lec-issue[data-sev="error"] .sev { color: light-dark(#c2413a, #f1707a); }
.${EX_CLASS} .lec-issue[data-sev="warn"] .sev { color: light-dark(#8a6414, #f0cd8a); }
.${EX_CLASS} .lec-stale { margin-top: 8px; padding: 6px 9px; border-radius: 6px; font-size: 11.5px; background: light-dark(#fff6e6, rgba(240, 180, 90, 0.14)); border: 1px solid light-dark(#f3dfb8, rgba(240, 180, 90, 0.3)); color: light-dark(#7a5a12, #f0cd8a); }

/* 答案附图（手画示意图）：预览区底部的缩略图条 */
.${EX_CLASS} .lec-figure-strip { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--aem-line); }
.${EX_CLASS} .lec-figure { position: relative; margin: 0; border: 1px solid var(--aem-line); border-radius: 8px; background: light-dark(#fff, rgba(255, 255, 255, 0.04)); padding: 4px; }
.${EX_CLASS} .lec-figure img { display: block; max-width: 220px; max-height: 160px; border-radius: 5px; }
.${EX_CLASS} .lec-figure figcaption { font-size: 10.5px; color: var(--aem-ink-dim); margin-top: 2px; max-width: 220px; }
.${EX_CLASS} .lec-figure-del { position: absolute; top: -6px; right: -6px; width: 18px; height: 18px; line-height: 1; border-radius: 50%; border: 1px solid var(--aem-line); background: var(--aem-surface); color: var(--aem-ink-dim); cursor: pointer; font-size: 12px; padding: 0; }
.${EX_CLASS} .lec-figure-del:hover { color: light-dark(#b03030, #ff8a80); border-color: currentColor; }

/* 公式解析失败：显示源码（等宽 + 虚线下划线），不是"红字塞进公式里" */
.${EX_CLASS} .ex-math-error, .${EX_CLASS} .ex-math-fallback { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.94em; color: var(--aem-ink); background: light-dark(#fdf6e3, rgba(240, 200, 120, 0.12)); border: 1px solid light-dark(#e8d9b0, rgba(240, 200, 120, 0.28)); border-radius: 4px; padding: 0 3px; white-space: pre-wrap; cursor: help; }
/* === 思路检查（临时提示，不长期占地方） === */
.${EX_CLASS} .lec-approach { margin-top: 10px; }
.${EX_CLASS} .lec-approach-box { margin-top: 6px; padding: 8px 10px; border-radius: 8px; border: 1px solid var(--aem-line); background: var(--aem-surface); font-size: 12.5px; }
.${EX_CLASS} .lec-approach-box[data-verdict="wrong"] { border-color: #b3453f66; }
.${EX_CLASS} .lec-approach-box[data-verdict="at_risk"] { border-color: #b08a2a66; }
.${EX_CLASS} .lec-approach-box[data-verdict="on_track"] { border-color: #3f7d4a66; }
/* === 极简模式（临时做题）：一个工作区，无课程/提交 === */
.${EX_CLASS} .lec-wb[data-minimal="1"] { display: block; overflow-y: auto; }
.${EX_CLASS} .lec-scratch { display: flex; flex-direction: column; min-height: 100%; }
.${EX_CLASS} .lec-scratch-head { display: flex; align-items: center; gap: 10px; padding: 8px 14px; border-bottom: 1px solid var(--aem-line); background: var(--aem-surface); position: sticky; top: 0; z-index: 2; }
.${EX_CLASS} .lec-scratch-title { font-weight: 600; font-size: 13px; }
.${EX_CLASS} .lec-scratch-body { display: flex; align-items: flex-start; gap: 0; }
.${EX_CLASS} .lec-scratch-main { flex: 1; min-width: 0; padding: 12px 16px 48px; }
.${EX_CLASS} .lec-scratch-side { width: 300px; flex: 0 0 300px; border-left: 1px solid var(--aem-line); padding: 10px; align-self: stretch; }
.${EX_CLASS} .lec-scratch-problem { margin-bottom: 12px; }
.${EX_CLASS} .lec-scratch-input { width: 100%; box-sizing: border-box; min-height: 96px; resize: vertical; }
.${EX_CLASS} .lec-btn-tiny[data-active="1"] { border-color: var(--aem-accent, #7b5aa6); color: var(--aem-accent, #7b5aa6); }
/* 答辩（学生 vs 批改）：我的原话靠右、爱弥斯的回复靠左 */
.${EX_CLASS} .lec-rebut-thread { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
.${EX_CLASS} .lec-rebut-turn { display: flex; flex-direction: column; gap: 4px; }
.${EX_CLASS} .lec-rebut-mine { align-self: flex-end; max-width: 92%; padding: 6px 9px; border-radius: 8px 8px 2px 8px; background: light-dark(#f2eef7, rgba(150, 130, 190, 0.16)); border: 1px solid var(--aem-line); font-size: 12px; color: var(--aem-ink); white-space: pre-wrap; }
.${EX_CLASS} .lec-rebut-ai { align-self: flex-start; max-width: 96%; padding: 7px 10px; border-radius: 8px 8px 8px 2px; background: light-dark(#fbf7ff, rgba(120, 96, 170, 0.12)); border: 1px solid light-dark(#e6dcf5, rgba(150, 130, 190, 0.28)); font-size: 12px; color: var(--aem-ink); }
.${EX_CLASS} .lec-rebut-ai[data-outcome="conceded"] { background: light-dark(#f1fbf3, rgba(90, 190, 120, 0.14)); border-color: light-dark(#cfeada, rgba(90, 190, 120, 0.32)); }
.${EX_CLASS} .lec-rebut-ai[data-outcome="upheld"] { background: light-dark(#fdf3f2, rgba(220, 120, 110, 0.12)); border-color: light-dark(#f0d6d2, rgba(220, 120, 110, 0.28)); }
.${EX_CLASS} .lec-rebut-who { display: block; font-size: 10.5px; letter-spacing: 0.02em; color: var(--aem-ink-dim); margin-bottom: 2px; }
.${EX_CLASS} .lec-rebut-input { width: 100%; box-sizing: border-box; margin-bottom: 6px; }

/* 错题卡 / 经验卡 */
.${EX_CLASS} .lec-mistake { border: 1px solid var(--aem-line); border-radius: var(--aem-radius-card); background: var(--aem-surface); padding: 10px 11px; margin-bottom: 8px; }
.${EX_CLASS} .lec-mistake[data-mastered="1"] { opacity: 0.62; }
.${EX_CLASS} .lec-mistake-path { font-size: 11px; color: var(--aem-ink-dim); }
.${EX_CLASS} .lec-mistake-issues { margin: 6px 0; padding-left: 16px; color: var(--aem-ink-soft); font-size: 11.5px; }
.${EX_CLASS} .lec-mistake-lesson { width: 100%; box-sizing: border-box; min-height: 54px; margin-top: 6px; resize: vertical; padding: 7px 9px; border-radius: 7px; border: 1px solid var(--aem-line); background: var(--aem-surface); color: var(--aem-ink); font: 12px/1.5 inherit; outline: none; }

/* 套题列表里的进度条（lecture 没有） */
.${EX_CLASS} .lec-progress { height: 4px; border-radius: 2px; background: light-dark(#f3e2ea, rgba(255, 255, 255, 0.1)); margin-top: 6px; overflow: hidden; }
.${EX_CLASS} .lec-progress > i { display: block; height: 100%; border-radius: 2px; background: linear-gradient(90deg, var(--aem-accent), var(--aem-accent-2)); }

/* 导入弹层 */
.${EX_CLASS} .lec-modal-mask { position: fixed; inset: 0; z-index: 2147483100; display: flex; align-items: center; justify-content: center; background: light-dark(rgba(40, 20, 30, 0.34), rgba(0, 0, 0, 0.56)); }
.${EX_CLASS} .lec-modal { width: min(540px, 92vw); max-height: 86vh; overflow: auto; padding: 18px 20px; background: var(--aem-surface); border: 1px solid var(--aem-line); border-radius: var(--aem-radius-card); box-shadow: var(--aem-shadow-pop); }
.${EX_CLASS} .lec-modal h2 { margin: 0 0 4px; font-size: 15px; }
.${EX_CLASS} .lec-modal p { margin: 0 0 12px; color: var(--aem-ink-dim); font-size: 12px; }
.${EX_CLASS} .lec-field { margin-bottom: 10px; }
.${EX_CLASS} .lec-drop { border: 1.5px dashed var(--aem-line); border-radius: var(--aem-radius-card); padding: 18px; text-align: center; color: var(--aem-ink-dim); font-size: 12px; cursor: pointer; background: light-dark(#fdf7fa, rgba(255, 255, 255, 0.03)); }
.${EX_CLASS} .lec-drop[data-hot="1"] { border-color: var(--aem-accent); background: var(--aem-accent-soft); color: var(--aem-accent); }
.${EX_CLASS} .lec-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.${EX_CLASS} .lec-warnbox { margin-top: 10px; padding: 8px 10px; border-radius: 8px; font-size: 11.5px; background: light-dark(#fff6e6, rgba(240, 180, 90, 0.14)); border: 1px solid light-dark(#f3dfb8, rgba(240, 180, 90, 0.3)); color: light-dark(#7a5a12, #f0cd8a); }


/* ---- 答案编辑器：分栏实时渲染（写的时候右边就是排好版的公式） ---- */
.${EX_CLASS} .lec-answer-head .lec-tab { white-space: nowrap; }
.${EX_CLASS} .lec-editor { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; align-items: start; }
.${EX_CLASS} .lec-editor[data-mode="write"] { grid-template-columns: 1fr; }
.${EX_CLASS} .lec-editor[data-mode="write"] .lec-preview-pane { display: none; }
.${EX_CLASS} .lec-editor[data-mode="render"] { grid-template-columns: 1fr; }
.${EX_CLASS} .lec-editor[data-mode="render"] .lec-textarea { display: none; }
.${EX_CLASS} .lec-preview-pane {
  max-height: 260px; overflow-y: auto; overscroll-behavior: contain;
  padding: 10px 12px; border-radius: var(--aem-radius-ctl);
  border: 1px solid var(--aem-line); background: var(--aem-surface);
  font-size: 12.5px; line-height: 1.75;
}
.${EX_CLASS} .lec-preview-pane:empty::before { content: "（排版预览）"; color: var(--aem-ink-dim); }
.${EX_CLASS} .lec-editor[data-mode="render"] .lec-preview-pane { max-height: 46vh; }
@media (max-width: 900px) { .${EX_CLASS} .lec-editor { grid-template-columns: 1fr; } }

/* ---- 原题截图（多模态渲染出来的原卷页面） ---- */
.${EX_CLASS} .lec-pagefig { margin: 8px 0 4px; }
/* 原图容器：限高 + 自己滚，展开时不会把解答框顶到屏幕外 */
/* ⚠️ 限高 / 限宽直接挂在 .lec-pageimg 上：早先挂在 .lec-pagefig 下面，
   精简布局时外层没了，原卷截图按 2 倍渲染的原尺寸铺开（约 1700×2400），冲出界面 */
.${EX_CLASS} .lec-pageimg {
  margin-top: 4px; max-height: 58vh; overflow: auto; overscroll-behavior: contain;
  border-radius: var(--aem-radius-ctl); border: 1px solid var(--aem-line); background: #fff;
}
.${EX_CLASS} .lec-pageimg img {
  display: block; width: 100%; max-width: 100%; height: auto; background: #fff;
}
.${EX_CLASS} .lec-pagefig-bar {
  display: flex; align-items: center; gap: 8px;
  font-size: 11.5px; color: var(--aem-ink-soft);
}
/* 收起后原地留的那一行：整行看得出是"可以点开" */
.${EX_CLASS} .lec-pagefig[data-open="0"] .lec-pagefig-bar {
  padding: 4px 8px; border: 1px dashed var(--aem-line); border-radius: var(--aem-radius-ctl);
}
.${EX_CLASS} .lec-pagefig-toggle { font-weight: 600; }
.${EX_CLASS} .lec-pagefig[data-figure="1"] { border-left: 3px solid var(--aem-accent); padding-left: 8px; }
.${EX_CLASS} .lec-fignote { font-size: 11.5px; color: var(--aem-ink-soft); margin-top: 4px; }
.${EX_CLASS} .lec-badge[data-kind="figure"] { background: var(--aem-accent-soft); color: var(--aem-accent); }
/* toast */
.${EX_CLASS} .lec-toast {
  position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%);
  max-width: min(760px, 90vw); padding: 9px 14px; border-radius: var(--aem-radius-pill);
  background: light-dark(rgba(48, 24, 34, 0.92), rgba(28, 28, 30, 0.94)); color: #fff;
  font-size: 12px; z-index: 2147483200; box-shadow: var(--aem-shadow-pop); white-space: pre-wrap;
}

/* ============================================================
   2026-11-20 精简布局：「⋯」菜单 / 原卷开关 / 一行操作栏 / 提问 / 大题
   ============================================================ */
.${EX_CLASS} .lec-menu { position: relative; display: inline-flex; flex: none; }
.${EX_CLASS} .lec-menu-btn {
  width: 28px; height: 26px; display: inline-flex; align-items: center; justify-content: center;
  border: 1px solid transparent; border-radius: var(--aem-radius-ctl);
  background: transparent; color: var(--aem-ink-soft);
  font: inherit; font-size: 15px; line-height: 1; cursor: pointer;
}
.${EX_CLASS} .lec-menu-btn:hover,
.${EX_CLASS} .lec-menu-btn[aria-expanded="true"] { border-color: var(--aem-line); color: var(--aem-accent); background: var(--aem-accent-soft); }
.${EX_CLASS} .lec-menu-list {
  position: absolute; top: calc(100% + 4px); right: 0; z-index: 30;
  min-width: 180px; padding: 4px;
  display: flex; flex-direction: column;
  background: var(--aem-surface); border: 1px solid var(--aem-line);
  border-radius: 10px; box-shadow: var(--aem-shadow-pop);
}
.${EX_CLASS} .lec-menu-list[data-align="left"] { right: auto; left: 0; }
.${EX_CLASS} .lec-menu-item {
  text-align: left; padding: 7px 10px; border: none; border-radius: 7px;
  background: transparent; color: var(--aem-ink); font: inherit; font-size: 12.5px;
  cursor: pointer; white-space: nowrap;
}
.${EX_CLASS} .lec-menu-item:hover:not(:disabled) { background: var(--aem-accent-soft); color: var(--aem-accent); }
.${EX_CLASS} .lec-menu-item:disabled { opacity: 0.45; cursor: default; }
.${EX_CLASS} .lec-menu-item[data-danger="1"] { color: light-dark(#c0453f, #f08080); }

.${EX_CLASS} .lec-chip {
  padding: 3px 9px; border: 1px solid var(--aem-line); border-radius: var(--aem-radius-pill);
  background: transparent; color: var(--aem-ink-soft); font: inherit; font-size: 11.5px; cursor: pointer;
}
.${EX_CLASS} .lec-chip:hover,
.${EX_CLASS} .lec-chip[data-open="1"] { border-color: var(--aem-accent-2); color: var(--aem-accent); }
.${EX_CLASS} .lec-problem-actions { align-items: center; }
.${EX_CLASS} .lec-problem-actions .lec-btn { padding: 5px 12px; font-size: 12px; box-shadow: none; }
.${EX_CLASS} .lec-sheethead .lec-menu { align-self: center; }

/* 一行操作栏：检查 · 思路 · 提问 */
.${EX_CLASS} .lec-tools { margin-top: 8px; }
.${EX_CLASS} .lec-actionbar { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.${EX_CLASS} .lec-actionbar .lec-btn { padding: 6px 14px; box-shadow: none; }
.${EX_CLASS} .lec-actionbar .lec-btn-ghost { padding: 6px 12px; }
.${EX_CLASS} .lec-actionbar .lec-btn-ghost[data-open="1"] { border-color: var(--aem-accent-2); color: var(--aem-accent); background: var(--aem-accent-soft); }
.${EX_CLASS} .lec-linkbtn {
  padding: 2px 4px; border: none; background: transparent; color: var(--aem-ink-soft);
  font: inherit; font-size: 12px; cursor: pointer;
}
.${EX_CLASS} .lec-linkbtn:hover:not(:disabled) { color: var(--aem-accent); }
.${EX_CLASS} .lec-approach { margin-top: 8px; }
.${EX_CLASS} .lec-approach-head { display: flex; align-items: center; gap: 8px; font-size: 12px; }

/* 「计算 =」：按钮在答案顶栏，结果框沿用思路检查的外框 */
.${EX_CLASS} .lec-answer-head .lec-compute-btn { flex: none; padding: 3px 10px; font-size: 11.5px; border-radius: 7px; white-space: nowrap; }
.${EX_CLASS} .lec-compute-box { display: flex; flex-direction: column; gap: 6px; }
.${EX_CLASS} .lec-compute-row { padding-bottom: 6px; border-bottom: 1px dashed var(--aem-line); }
.${EX_CLASS} .lec-compute-row:last-of-type { border-bottom: none; padding-bottom: 0; }
.${EX_CLASS} .lec-compute-main { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.${EX_CLASS} .lec-compute-tex { color: var(--aem-ink-soft); }
.${EX_CLASS} .lec-compute-result { font-weight: 600; color: var(--aem-ink); }
.${EX_CLASS} .lec-compute-badge { flex: none; font-size: 11px; padding: 1px 7px; border-radius: 999px; border: 1px solid var(--aem-line); color: var(--aem-ink-dim); }
.${EX_CLASS} .lec-compute-badge[data-verify="sympy"] { border-color: #3f7d4a66; color: light-dark(#2f6b3a, #8fd19e); }
.${EX_CLASS} .lec-compute-badge[data-verify="bad"] { border-color: #b3453f66; color: light-dark(#a33a35, #f0a29c); }
.${EX_CLASS} .lec-compute-detail { margin-top: 2px; font-size: 11.5px; color: var(--aem-ink-dim); }
.${EX_CLASS} .lec-compute-detail code { font-size: 11px; }
.${EX_CLASS} .lec-compute-why { color: light-dark(#8a5a1c, #e3b874); }
.${EX_CLASS} .lec-compute-row[data-status="mismatch"] .lec-compute-why,
.${EX_CLASS} .lec-compute-row[data-status="rejected"] .lec-compute-why { color: light-dark(#a33a35, #f0a29c); }
.${EX_CLASS} .lec-notes-input { flex: 1; min-width: 0; }
.${EX_CLASS} .lec-answer-head .lec-tab { flex: none; padding: 3px 9px; font-size: 11.5px; border-radius: 7px; }
.${EX_CLASS} .lec-answer-head .lec-toolrow { gap: 2px; }

/* 提问（苏格拉底式提示） */
.${EX_CLASS} .lec-ask {
  margin-top: 8px; padding: 8px 10px; border: 1px solid var(--aem-line);
  border-radius: 10px; background: light-dark(#fffafc, rgba(255, 255, 255, 0.02));
}
.${EX_CLASS} .lec-ask-title { font-weight: 600; color: var(--aem-accent); }
.${EX_CLASS} .lec-ask-list { max-height: 320px; overflow-y: auto; margin: 6px 0; display: flex; flex-direction: column; gap: 8px; }
.${EX_CLASS} .lec-ask-turn { display: flex; flex-direction: column; gap: 4px; font-size: 12.5px; }
.${EX_CLASS} .lec-ask-q {
  align-self: flex-end; max-width: 85%; padding: 6px 10px; border-radius: 10px 10px 2px 10px;
  background: var(--aem-accent-soft); color: var(--aem-ink); white-space: pre-wrap;
}
.${EX_CLASS} .lec-ask-a { align-self: flex-start; max-width: 92%; padding: 6px 10px; border-radius: 10px 10px 10px 2px; border: 1px solid var(--aem-line); }
.${EX_CLASS} .lec-ask-guides { margin: 4px 0 0; padding-left: 18px; }
.${EX_CLASS} .lec-ask-guides li { margin: 2px 0; }
.${EX_CLASS} .lec-ask-row { display: flex; gap: 6px; align-items: flex-end; margin-top: 6px; }
.${EX_CLASS} .lec-ask-input { flex: 1; min-height: 40px; }
.${EX_CLASS} .lec-ask-row .lec-btn { padding: 7px 14px; box-shadow: none; }

/* 大题：共用题干 + 一串小题（小题卡缩进、去掉外框阴影） */
.${EX_CLASS} .lec-group {
  background: var(--aem-surface); border: 1px solid var(--aem-line);
  border-radius: var(--aem-radius-card); box-shadow: var(--aem-shadow-card);
  padding: 14px 16px 6px; margin-bottom: 14px;
}
.${EX_CLASS} .lec-group[data-state="checked"] { border-color: light-dark(#bfe3c8, rgba(110, 200, 140, 0.34)); }
.${EX_CLASS} .lec-group-parts { margin-top: 10px; }
.${EX_CLASS} .lec-group .lec-problem[data-part="1"] {
  box-shadow: none; border-radius: 10px; padding: 10px 12px; margin: 0 0 10px;
  border-left: 3px solid var(--aem-line);
}
.${EX_CLASS} .lec-group .lec-problem[data-part="1"][data-state="checked"] { border-left-color: light-dark(#7cc48f, rgba(110, 200, 140, 0.6)); }
.${EX_CLASS} .lec-group .lec-problem[data-part="1"][data-state="needs_fix"] { border-left-color: light-dark(#e9958a, rgba(230, 120, 100, 0.7)); }
.${EX_CLASS} .lec-problem[data-part="1"] .lec-problem-no { font-size: 14px; }
.${EX_CLASS} .lec-problem[data-part="1"] .lec-statement { max-height: 22vh; }
`;

/** 注入（幂等：同 id 已存在则跳过）。 */
export function injectExerciseStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const el = document.createElement('style');
  el.id = STYLE_ID;
  // 顺序与早先整份复制时一致：公共骨架在前，习题专有的覆盖在后
  el.textContent = workbenchCss(EX_CLASS, 'fill') + EXERCISE_CSS + LAUNCHER_CSS;
  document.head.appendChild(el);
}
