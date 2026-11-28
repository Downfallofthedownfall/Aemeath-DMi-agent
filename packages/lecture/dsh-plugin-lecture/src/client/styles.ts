// ============================================================
// client/styles.ts — 课堂模式样式（**复用记忆工作区的设计语言**）
//
// 与记忆工作区（memory-tokens.ts）同源，但形态不同：
//   · 记忆工作区：全屏层（inset:0）
//   · 课堂模式：**右侧停靠面板**（不遮死对话，可折叠）
//
// 从 memory-tokens.ts 抄来的**关键工程细节**（这些是真机踩过坑的）：
//   ① 顶栏 padding-top: 40px —— Electron 壳 titleBarStyle:'hidden' 在顶部占 40px，
//      不避开的话关闭按钮会被原生窗口按钮盖住（截图里正踩到这个）
//   ② -webkit-app-region: drag / no-drag —— 顶栏可拖窗口，但按钮必须显式豁免
//   ③ z-index 低于 2147483647（宿主拖拽层），用 2147482000
//   ④ 全部颜色走 --dsw-alias-* + light-dark()，跟随宿主主题
// ============================================================

const STYLE_ID = 'aemeath-lecture-style';

export const LECTURE_CLASS = 'aem-lec';

/** 停靠形态：课堂是右侧停靠面板；exercise 的工作台铺满（见 workbenchCss）。 */
const DOCK_RIGHT = 'top: 0; right: 0; bottom: 0;\n  width: min(420px, 92vw);';
const DOCK_FILL = 'inset: 0;\n  width: 100%;\n  height: 100%;';

const CSS = `
.${LECTURE_CLASS} {
  /* —— 质感层（与记忆工作区同一套数值，保证观感一致） —— */
  --aem-radius-card: 14px;
  --aem-radius-ctl: 9px;
  --aem-radius-pill: 999px;
  --aem-shadow-card: 0 3px 14px light-dark(rgba(224, 90, 133, 0.07), rgba(0, 0, 0, 0.35));
  --aem-shadow-pop: 0 10px 34px light-dark(rgba(224, 90, 133, 0.16), rgba(0, 0, 0, 0.5));
  --aem-line: light-dark(#f6dce6, var(--dsw-alias-border-l2));
  --aem-accent: light-dark(#e05a85, #f08bab);
  --aem-accent-2: light-dark(#f08bab, #e05a85);
  --aem-accent-soft: light-dark(#fdeef4, rgba(240, 139, 171, 0.16));
  --aem-surface: light-dark(#ffffff, var(--dsw-alias-bg-layer-1));
  /* 工作台栏底色：**必须实色**（半透明会让底层主 agent 透出来，真机截图见过） */
  --aem-nav-bg: light-dark(#fdf4f8, #1f1f21);
  --aem-ink: var(--dsw-alias-label-primary);
  --aem-ink-soft: var(--dsw-alias-label-secondary);
  --aem-ink-dim: var(--dsw-alias-label-tertiary);
  /* ⚠️ 面板必须**不透明**。
     曾经写成 color-mix(... var(--dsw-alias-bg-base) ...)，看起来"跟随主题"，
     但宿主的 bg-base 在某些主题下带透明度 → color-mix 的结果也半透明 →
     底下的对话内容透出来（真机截图能看到"探索未至之境"穿透面板）。
     所以暗色分支用一个**明确的实色**，并在最外层再兜一层不透明底。
     （要跟随主题的只有"强调色"，底色必须是实色。）
     ⚠️ light-dark() 只接受**颜色**：曾写成 light-dark(linear-gradient(...), #1b1b1c)，
     整条声明在计算期失效 → background 退成 transparent，亮暗两种主题下对话都会透出来
     （Chrome 152 / Electron 43 实测）。所以 light-dark() 放进每个色标里。 */
  --aem-bg: linear-gradient(
    175deg,
    light-dark(#fff8fb, #1b1b1c) 0%,
    light-dark(#fdeef5, #1b1b1c) 55%,
    light-dark(#fbe3ee, #1b1b1c) 100%
  );
  /* 独立窗口的不透明底色（同样必须是实色，理由见上面的 --aem-bg）；
     也作为面板 background-color 兜底层，渐变万一失效也不透明 */
  --aem-standalone-bg: light-dark(#fdeef5, #1b1b1c);

  /* —— 形态：右侧停靠面板（不是全屏层） —— */
  position: fixed;
  ${DOCK_RIGHT}
  z-index: 2147482000;
  display: flex;
  flex-direction: column;
  background: var(--aem-bg);
  background-color: var(--aem-standalone-bg);
  color: var(--aem-ink);
  font-family: "Microsoft YaHei", "PingFang SC", system-ui, sans-serif;
  border-left: 1px solid var(--aem-line);
  box-shadow: var(--aem-shadow-pop);
  animation: aem-lec-in 0.18s ease-out;
}
@keyframes aem-lec-in { from { opacity: 0; transform: translateX(16px); } to { opacity: 1; transform: none; } }
.${LECTURE_CLASS} * { box-sizing: border-box; }

/* —— 收起态：只留一条窄边（不遮挡对话，随时点开） —— */
.${LECTURE_CLASS}[data-collapsed="1"] { width: 44px; }

/* —— 独立窗口模式（Electron 壳开的第二个 BrowserWindow）——
   此时它是**整个窗口**，不该有"停靠面板"的投影，
   宽度也不该被 420px 限制（用户可以自由拉宽）。

   ⚠️ 真机踩过：早先这里写成 position:static，以为"整窗"就是不要定位。
   结果 .aem-lec 成了普通文档流元素，而宿主 shell 的内容还在它**前面**，
   于是主界面（对话、输入框）从上方透出来；且 z-index 对 static 元素**无效**，
   压不住宿主。截图表现为"课堂界面和主界面叠在一起"。
   正确做法：**保持 fixed + inset:0 + 不透明背景**，真正盖住整个视口。

   注意：本文件是 JS 模板字符串，注释里**不能出现反引号**（会提前结束字符串）。 */
.${LECTURE_CLASS}[data-standalone="1"] {
  /* 独立界面模式：铺满整窗。
     输入框由工作台**自己的中栏**提供（见 workbench.tsx 的 Composer），
     不依赖 dsh 的 shell —— 所以这里可以放心铺满。 */
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  z-index: 2147483000;
  border-left: none;
  box-shadow: none;
  animation: none;
  overflow: hidden;
}
/* 独立窗口用原生标题栏（未设 titleBarOverlay），顶部无需 40px 让位 */
.${LECTURE_CLASS}[data-standalone="1"] .lec-top { padding: 10px 14px 8px; }

/* —— 顶栏（⚠️ 40px 顶部让位见文件头 ①；顶栏是拖拽区） —— */
.${LECTURE_CLASS} .lec-top {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 40px 12px 8px;
  border-bottom: 1px solid var(--aem-line);
  background: light-dark(rgba(255, 255, 255, 0.72), var(--dsw-alias-bg-layer-2));
  backdrop-filter: blur(8px);
  -webkit-app-region: drag;
}
.${LECTURE_CLASS}[data-collapsed="1"] .lec-top { padding: 40px 0 8px; justify-content: center; }
.${LECTURE_CLASS} .lec-title {
  font-size: 14px; font-weight: 700; letter-spacing: 0.5px;
  background: linear-gradient(90deg, var(--aem-accent), var(--aem-accent-2));
  -webkit-background-clip: text; background-clip: text; color: transparent;
  white-space: nowrap;
}
.${LECTURE_CLASS} .lec-sub {
  font-size: 10.5px; color: var(--aem-ink-dim);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0;
}
.${LECTURE_CLASS} .lec-grow { flex: 1; min-width: 0; }
.${LECTURE_CLASS} .lec-icon-btn {
  width: 28px; height: 28px; flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  border: none; border-radius: var(--aem-radius-ctl);
  background: transparent; color: var(--aem-ink-soft);
  cursor: pointer; font-size: 13px; font-family: inherit;
  transition: background 0.15s, color 0.15s;
  -webkit-app-region: no-drag;
}
.${LECTURE_CLASS} .lec-icon-btn:hover { background: var(--aem-accent-soft); color: var(--aem-accent); }

/* —— 页签（独立一行，不再与标题叠在一起） —— */
.${LECTURE_CLASS} .lec-tabs {
  flex: none;
  display: flex;
  gap: 4px;
  padding: 8px 12px 0;
}
.${LECTURE_CLASS} .lec-tab {
  flex: 1;
  padding: 7px 10px;
  border: none; border-radius: 10px;
  background: transparent; color: var(--aem-ink-soft);
  font-size: 12px; font-family: inherit; font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.${LECTURE_CLASS} .lec-tab:hover { background: light-dark(rgba(255,255,255,0.9), var(--dsw-alias-interactive-bg-hover)); color: var(--aem-accent); }
.${LECTURE_CLASS} .lec-tab[data-active="1"] {
  background: linear-gradient(135deg, var(--aem-accent), var(--aem-accent-2));
  color: #fff;
  box-shadow: 0 3px 10px light-dark(rgba(224, 90, 133, 0.28), rgba(0, 0, 0, 0.4));
}
.${LECTURE_CLASS} .lec-tab:disabled { opacity: 0.4; cursor: default; }

/* —— 主体：单列滚动（面板窄，不做三栏） —— */
.${LECTURE_CLASS} .lec-body {
  flex: 1; min-height: 0;
  display: flex; flex-direction: column;
  padding: 10px 12px 14px;
  overflow-y: auto;
}

/* —— 课程 / 单元选择：紧凑下拉 —— */
.${LECTURE_CLASS} .lec-select {
  width: 100%;
  font-family: inherit; font-size: 12.5px;
  color: var(--aem-ink);
  padding: 8px 11px;
  border: 1px solid var(--aem-line);
  border-radius: var(--aem-radius-ctl);
  background: var(--aem-surface);
  outline: none;
  margin-bottom: 10px;
}
.${LECTURE_CLASS} .lec-select:focus { border-color: var(--aem-accent-2); box-shadow: 0 0 0 3px var(--aem-accent-soft); }

/* —— 区块标题（粉点装饰，同记忆工作区 h2） —— */
.${LECTURE_CLASS} .lec-label {
  display: flex; align-items: center; gap: 6px;
  margin: 12px 0 6px;
  font-size: 11px; font-weight: 600; letter-spacing: 1.5px; color: var(--aem-ink-soft);
}
.${LECTURE_CLASS} .lec-label::before {
  content: ""; width: 5px; height: 5px; border-radius: 50%;
  background: linear-gradient(135deg, var(--aem-accent), var(--aem-accent-2));
  flex: none;
}
.${LECTURE_CLASS} .lec-label .lec-req { color: #d9534f; font-weight: 700; }
.${LECTURE_CLASS} .lec-hint { font-size: 11px; line-height: 1.6; color: var(--aem-ink-dim); margin: 0 0 8px; }

/* —— 输入 —— */
.${LECTURE_CLASS} textarea.lec-input,
.${LECTURE_CLASS} input.lec-input {
  width: 100%;
  font-family: inherit; font-size: 13px;
  color: var(--aem-ink);
  padding: 9px 11px;
  border: 1px solid var(--aem-line);
  border-radius: var(--aem-radius-ctl);
  background: var(--aem-surface);
  outline: none;
  resize: vertical;
  line-height: 1.6;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.${LECTURE_CLASS} textarea.lec-input:focus,
.${LECTURE_CLASS} input.lec-input:focus { border-color: var(--aem-accent-2); box-shadow: 0 0 0 3px var(--aem-accent-soft); }
.${LECTURE_CLASS} textarea.lec-shorthand {
  min-height: 120px;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12.5px;
}
.${LECTURE_CLASS} .lec-row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 8px; }
.${LECTURE_CLASS} textarea.lec-small { min-height: 62px; }

/* —— 符号输入辅助行（∑ 按钮 + 标记提示） —— */
.${LECTURE_CLASS} .lec-toolbar {
  display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
  margin: 8px 0 0;
}
.${LECTURE_CLASS} .lec-chip {
  font-size: 10.5px; padding: 2px 7px; border-radius: 6px;
  background: light-dark(#f4eef2, var(--dsw-alias-bg-layer-3));
  color: var(--aem-ink-dim);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.${LECTURE_CLASS} .lec-symbtn {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 5px 11px; border-radius: var(--aem-radius-pill);
  border: 1px solid var(--aem-line);
  background: var(--aem-surface);
  color: var(--aem-accent);
  font-family: inherit; font-size: 12px; font-weight: 600; cursor: pointer;
}
.${LECTURE_CLASS} .lec-symbtn:hover { border-color: var(--aem-accent-2); background: var(--aem-accent-soft); }
.${LECTURE_CLASS} .lec-symbtn[data-open="1"] {
  background: linear-gradient(135deg, var(--aem-accent), var(--aem-accent-2));
  color: #fff; border-color: transparent;
}

/* —— 符号面板（**折叠**：默认收起，点 ∑ 才展开） —— */
.${LECTURE_CLASS} .lec-sympanel {
  margin-top: 8px;
  border: 1px solid var(--aem-line);
  border-radius: var(--aem-radius-card);
  background: var(--aem-surface);
  box-shadow: var(--aem-shadow-card);
  overflow: hidden;
}
.${LECTURE_CLASS} .lec-sympanel-head {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--aem-line);
}
.${LECTURE_CLASS} .lec-sympanel-body { max-height: 260px; overflow-y: auto; padding: 8px 10px; }
.${LECTURE_CLASS} .lec-symgroup { margin-bottom: 10px; }
.${LECTURE_CLASS} .lec-symgroup-name {
  font-size: 10.5px; font-weight: 700; letter-spacing: 0.8px;
  color: var(--aem-ink-dim); margin: 0 0 5px 1px;
  cursor: pointer; user-select: none;
  display: flex; align-items: center; gap: 4px;
}
.${LECTURE_CLASS} .lec-symgroup-name:hover { color: var(--aem-accent); }
.${LECTURE_CLASS} .lec-symgrid { display: flex; flex-wrap: wrap; gap: 4px; }
.${LECTURE_CLASS} .lec-sym {
  min-width: 30px; height: 27px; padding: 0 7px;
  border-radius: 7px;
  border: 1px solid var(--aem-line);
  background: light-dark(#fff, var(--dsw-alias-bg-layer-2));
  color: var(--aem-ink);
  font-family: inherit; font-size: 12.5px; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  transition: background 0.12s, border-color 0.12s;
}
.${LECTURE_CLASS} .lec-sym:hover { background: var(--aem-accent-soft); border-color: var(--aem-accent-2); }
.${LECTURE_CLASS} .lec-sym[data-structured="1"] { border-color: var(--aem-accent-2); font-weight: 600; }
/* 刚复制过的符号：短暂高亮，给"点了有反应"的反馈 */
.${LECTURE_CLASS} .lec-sym[data-copied="1"] {
  background: linear-gradient(135deg, var(--aem-accent), var(--aem-accent-2));
  color: #fff; border-color: transparent;
}
/* 插入成功的额外提示：加一圈外发光（和"已复制"叠加，都能看出来） */
.${LECTURE_CLASS} .lec-sym[data-inserted="1"] {
  box-shadow: 0 0 0 2px var(--aem-accent-2);
}

/* —— 课程折叠（真机反馈："几十上百节课都列出来了"）—— */
.${LECTURE_CLASS} .lec-course-toggle {
  flex: none;
  width: 16px; height: 16px;
  padding: 0; margin-right: 2px;
  border: none; background: none;
  color: var(--aem-ink);
  opacity: 0.6;
  font-size: 10px; line-height: 1;
  cursor: pointer;
}
.${LECTURE_CLASS} .lec-course-toggle:hover { opacity: 1; }
.${LECTURE_CLASS} .lec-course-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  cursor: pointer;
}
/* 收起时显示"里面有几节"，免得完全看不出内容量 */
.${LECTURE_CLASS} .lec-course-count {
  margin-left: 6px;
  padding: 0 5px;
  border-radius: 8px;
  font-size: 10px;
  background: color-mix(in srgb, var(--aem-accent) 22%, transparent);
}

/* —— 可编辑留白（我的理解 / 我的疑问）—— */
.${LECTURE_CLASS} .lec-blank-edit {
  display: block;
  position: relative;
}
.${LECTURE_CLASS} .lec-blank-input {
  width: 100%;
  box-sizing: border-box;
  margin-top: 3px;
  padding: 5px 8px;
  resize: none;
  min-height: 26px; max-height: 160px;
  border-radius: 6px;
  border: 1px dashed var(--aem-line);
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  line-height: 1.5;
  outline: none;
}
.${LECTURE_CLASS} .lec-blank-input:focus {
  border-style: solid;
  border-color: var(--aem-accent);
  background: var(--dsw-alias-bg-base, #fff);
}
.${LECTURE_CLASS} .lec-blank-state {
  position: absolute;
  right: 4px; bottom: 3px;
  font-size: 10px;
  opacity: 0.7;
  pointer-events: none;
}
.${LECTURE_CLASS} .lec-blank-state[data-tone="saved"] { color: #3fa96a; opacity: 1; }
.${LECTURE_CLASS} .lec-blank-state[data-tone="err"] { color: #d9534f; opacity: 1; }

/* —— 按钮 —— */
.${LECTURE_CLASS} .lec-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  padding: 9px 16px;
  border: none; border-radius: var(--aem-radius-ctl);
  background: linear-gradient(135deg, var(--aem-accent), var(--aem-accent-2));
  color: #fff; font-family: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer;
  box-shadow: 0 3px 10px light-dark(rgba(224, 90, 133, 0.24), rgba(0, 0, 0, 0.4));
}
.${LECTURE_CLASS} .lec-btn:disabled { opacity: 0.55; cursor: default; box-shadow: none; }
.${LECTURE_CLASS} .lec-btn-ghost {
  padding: 9px 14px; border-radius: var(--aem-radius-ctl);
  border: 1px solid var(--aem-line); background: transparent;
  color: var(--aem-ink-soft); font-family: inherit; font-size: 12.5px; cursor: pointer;
}
.${LECTURE_CLASS} .lec-btn-ghost:hover { border-color: var(--aem-accent-2); color: var(--aem-accent); }
.${LECTURE_CLASS} .lec-actions { display: flex; gap: 8px; align-items: center; margin-top: 10px; flex-wrap: wrap; }

/* —— 卡片 / 提示 —— */
.${LECTURE_CLASS} .lec-card {
  background: var(--aem-surface);
  border: 1px solid var(--aem-line);
  border-radius: var(--aem-radius-card);
  box-shadow: var(--aem-shadow-card);
  padding: 9px 12px;
  margin-bottom: 7px;
}
.${LECTURE_CLASS} .lec-notice {
  padding: 9px 12px; border-radius: var(--aem-radius-ctl);
  background: light-dark(#fff8fb, var(--dsw-alias-bg-layer-2));
  border: 1px solid var(--aem-line);
  font-size: 11.5px; line-height: 1.6; color: var(--aem-ink-soft);
  margin: 8px 0;
}
.${LECTURE_CLASS} .lec-warn {
  padding: 8px 12px; border-radius: var(--aem-radius-ctl); font-size: 11.5px; line-height: 1.55;
  background: light-dark(#fdecec, rgba(217, 83, 79, 0.14)); color: #a01a1a;
  border: 1px solid light-dark(#f5c2c2, rgba(217, 83, 79, 0.3));
  margin-top: 8px;
}
.${LECTURE_CLASS} .lec-ok {
  padding: 8px 12px; border-radius: var(--aem-radius-ctl); font-size: 11.5px; line-height: 1.55;
  background: light-dark(#e6f6ec, rgba(28, 107, 63, 0.16)); color: #1c6b3f;
  border: 1px solid light-dark(#bfe6cd, rgba(28, 107, 63, 0.3));
  margin-top: 8px;
}
.${LECTURE_CLASS} .lec-empty { color: var(--aem-ink-dim); font-size: 12px; padding: 14px 2px; line-height: 1.7; }

/* —— 块列表 —— */
.${LECTURE_CLASS} .lec-pre {
  margin: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px; line-height: 1.6;
  white-space: pre-wrap; word-break: break-word;
  color: var(--aem-ink);
}
.${LECTURE_CLASS} .lec-blank { margin-top: 6px; font-size: 12px; line-height: 1.55; }
.${LECTURE_CLASS} .lec-blank b { color: var(--aem-ink-soft); font-weight: 700; }
.${LECTURE_CLASS} .lec-meta {
  display: flex; align-items: center; gap: 7px; flex-wrap: wrap;
  font-size: 10.5px; color: var(--aem-ink-dim); margin-top: 5px;
}

/* —— 复盘：步骤徽章 —— */
.${LECTURE_CLASS} .lec-step {
  display: inline-flex; align-items: center; gap: 5px;
  padding: 3px 10px; border-radius: var(--aem-radius-pill);
  font-size: 10.5px; font-weight: 700;
  background: light-dark(#f4eef2, var(--dsw-alias-bg-layer-3));
  color: var(--aem-ink-soft);
  margin-bottom: 8px;
}
.${LECTURE_CLASS} .lec-step[data-step="recall"] { background: #ffe9f2; color: #a01a5a; }
.${LECTURE_CLASS} .lec-step[data-step="compare"] { background: #e8f1fe; color: #1a4f8a; }
.${LECTURE_CLASS} .lec-step[data-step="repair"] { background: #fff3d6; color: #8a5a0b; }
.${LECTURE_CLASS} .lec-step[data-step="candidates"],
.${LECTURE_CLASS} .lec-step[data-step="commit"] { background: #e6f6ec; color: #1c6b3f; }

/* —— 复盘：三栏对照（面板窄，改纵向堆叠） —— */
.${LECTURE_CLASS} .lec-col3 { display: flex; flex-direction: column; gap: 6px; margin: 8px 0; }
.${LECTURE_CLASS} .lec-col {
  border-radius: var(--aem-radius-ctl); padding: 8px 11px; margin-bottom: 6px;
  font-size: 12px; line-height: 1.6;
  border: 1px solid var(--aem-line); background: var(--aem-surface);
}
.${LECTURE_CLASS} .lec-col h4 { margin: 0 0 5px; font-size: 11.5px; }
.${LECTURE_CLASS} .lec-col[data-kind="remembered"] h4 { color: #1c6b3f; }
.${LECTURE_CLASS} .lec-col[data-kind="missed"] h4 { color: #8a5a0b; }
.${LECTURE_CLASS} .lec-col[data-kind="wrong"] h4 { color: #a01a1a; }
.${LECTURE_CLASS} .lec-col ul { margin: 0; padding-left: 17px; }

/* —— 候选条目勾选 —— */
.${LECTURE_CLASS} .lec-check {
  display: flex; gap: 7px; align-items: flex-start;
  font-size: 12px; line-height: 1.55; margin-top: 5px;
}
.${LECTURE_CLASS} .lec-check input { margin-top: 3px; flex: none; }

/* —— 复盘容器 —— */
.${LECTURE_CLASS} .lec-review { display: flex; flex-direction: column; }
.${LECTURE_CLASS} .lec-unit-title { font-size: 12.5px; font-weight: 600; color: var(--aem-ink); }

/* —— 滚动条 —— */
.${LECTURE_CLASS} ::-webkit-scrollbar { width: 9px; height: 9px; }
.${LECTURE_CLASS} ::-webkit-scrollbar-track { background: transparent; }
.${LECTURE_CLASS} ::-webkit-scrollbar-thumb {
  background: var(--aem-line); border-radius: 999px;
  border: 2px solid transparent; background-clip: content-box;
}
.${LECTURE_CLASS} ::-webkit-scrollbar-thumb:hover { background: var(--aem-accent-2); background-clip: content-box; }

/* —— 收起态：竖排文字提示 —— */
.${LECTURE_CLASS} .lec-collapsed-hint {
  writing-mode: vertical-rl;
  font-size: 11.5px; letter-spacing: 2px;
  color: var(--aem-ink-soft);
  margin: 12px auto 0;
  cursor: pointer;
  user-select: none;
}
.${LECTURE_CLASS} .lec-collapsed-hint:hover { color: var(--aem-accent); }

@media (prefers-reduced-motion: reduce) {
  .${LECTURE_CLASS} { animation: none; }
}

/* ============================================================
   学习工作台（三栏）—— [data-workbench="1"] 时启用
   ============================================================
   布局：左栏课程导航（可收起） / 中栏笔记主体 / 右栏符号+复盘。
   独立窗口模式下三栏铺满整窗；嵌在主 agent 里时也尽量给宽（见上面对 width 的覆盖）。
*/

/* 工作台是一个**独立工作区**，不是"右侧边栏"。
   ⚠️ 真机截图发现：早先嵌在主 agent 里时只覆盖了一部分，
   左边还露着会话列表/插件/工作区，右边露着输入框 ——
   用户的原话是"这和主 agent 前端一模一样不行啊，只保留 lecture 里面需要的东西"。
   一个三栏工作台挤在侧栏里既放不下、也仍然"长得像主 agent"。
   所以：**两种模式都铺满**，只是一个在独立窗口里、一个做全屏浮层。 */
.${LECTURE_CLASS}[data-workbench="1"] {
  /* 两种模式都铺满整窗：
       · 嵌入主 agent 时 —— 全屏浮层（盖住主界面）
       · standalone（mac）—— 固定定位铺满（就是课堂窗本身）
     输入框由工作台中栏自己提供，两种模式都不依赖 dsh 的 composer。 */
  position: fixed;
  inset: 0;
  width: 100%;
  height: 100%;
  max-width: none;
  border-left: none;
  box-shadow: none;
  animation: aem-lec-in 0.16s ease-out;
  z-index: 2147482500;
}
.${LECTURE_CLASS}[data-workbench="1"][data-standalone="1"] { z-index: 2147483000; }

.${LECTURE_CLASS} .lec-wb {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  align-items: stretch;
  gap: 0;
}

/* —— 左栏：课程 / 单元 ——
   ⚠️ 背景必须**不透明**（半透明的 color-mix 会让底层主 agent 透出来 ——
   真机截图看到左栏左上角露出"插件/工作区"，就是这里漏了实色底）。 */
.${LECTURE_CLASS} .lec-wb-nav {
  flex: 0 0 232px;
  min-width: 0;
  overflow-y: auto;
  border-right: 1px solid var(--aem-line);
  padding: 6px 0 14px;
  background: var(--aem-nav-bg);
}
.${LECTURE_CLASS} .lec-wb-navhead {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  opacity: 0.55;
  padding: 6px 12px 8px;
}
.${LECTURE_CLASS} .lec-course { margin-bottom: 10px; }
.${LECTURE_CLASS} .lec-course-name {
  font-size: 12.5px;
  font-weight: 700;
  padding: 4px 12px;
  color: var(--aem-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.${LECTURE_CLASS} .lec-course-sem {
  font-weight: 400;
  opacity: 0.5;
  margin-left: 6px;
  font-size: 11px;
}
.${LECTURE_CLASS} .lec-unit {
  display: flex;
  align-items: baseline;
  gap: 6px;
  width: calc(100% - 12px);
  margin: 1px 6px;
  padding: 6px 8px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--aem-ink);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}
.${LECTURE_CLASS} .lec-unit:hover { background: color-mix(in srgb, var(--aem-accent) 12%, transparent); }
.${LECTURE_CLASS} .lec-unit[data-active="1"] {
  background: color-mix(in srgb, var(--aem-accent) 20%, transparent);
  font-weight: 600;
}
.${LECTURE_CLASS} .lec-unit-title { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.${LECTURE_CLASS} .lec-unit-meta { flex: none; font-size: 10.5px; opacity: 0.5; }

/* —— 删除按钮 ——
   平时几乎不可见（避免误点），悬停该行才显形并变红。
   真机反馈：早先**完全没有删除入口**，测试笔记只能手改文件。 */
.${LECTURE_CLASS} .lec-unit-row {
  display: flex;
  align-items: center;
  gap: 2px;
}
.${LECTURE_CLASS} .lec-unit-row .lec-unit { flex: 1 1 auto; }
.${LECTURE_CLASS} .lec-del {
  flex: none;
  width: 20px;
  height: 20px;
  padding: 0;
  margin-right: 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--aem-ink);
  opacity: 0;
  font: inherit;
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
  transition: opacity 0.12s ease-out;
}
.${LECTURE_CLASS} .lec-unit-row:hover .lec-del,
.${LECTURE_CLASS} .lec-course-name:hover .lec-del { opacity: 0.5; }
.${LECTURE_CLASS} .lec-del:hover { opacity: 1; background: #e05a85; color: #fff; }
.${LECTURE_CLASS} .lec-del:disabled { opacity: 0.25; cursor: default; }
/* 课程级的删除按钮浮在课程名右侧 */
.${LECTURE_CLASS} .lec-del-course { float: right; margin-right: 8px; margin-top: -2px; }

/* —— 中栏：笔记主体 —— */
.${LECTURE_CLASS} .lec-wb-main {
  flex: 1 1 auto;
  min-width: 0;
  /* ⚠️ 改成纵向 flex：笔记区自己滚，输入框**钉在底部**。
     早先是整栏 overflow-y:auto —— 那样输入框会跟着内容滚走，
     上课时又要滚回底部才能打字。 */
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 0;
}
/* 笔记区：吃掉剩余高度并自己滚动 */
.${LECTURE_CLASS} .lec-wb-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 16px 20px;
}

/* —— 速记输入框（中栏底部）——
   用户要的就是"中间那片空闲放一个输入框"，所以做得朴素：
   一条分隔线 + 一个自动长高的 textarea + 右下角一个"记下"。 */
.${LECTURE_CLASS} .lec-composer {
  flex: none;
  border-top: 1px solid var(--aem-line);
  padding: 8px 16px 10px;
  background: var(--aem-nav-bg);
}
.${LECTURE_CLASS} .lec-composer-input {
  width: 100%;
  box-sizing: border-box;
  resize: none;
  min-height: 44px;
  max-height: 220px;
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid var(--aem-line);
  background: var(--dsw-alias-bg-base, #fff);
  color: inherit;
  font: inherit;
  line-height: 1.5;
  outline: none;
}
.${LECTURE_CLASS} .lec-composer-input:focus {
  border-color: var(--aem-accent);
}
.${LECTURE_CLASS} .lec-composer-input:disabled { opacity: 0.6; }
.${LECTURE_CLASS} .lec-composer-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}
.${LECTURE_CLASS} .lec-composer-hint {
  flex: 1 1 auto;
  font-size: 11px;
  opacity: 0.6;
  min-height: 14px;
}
.${LECTURE_CLASS} .lec-composer-hint[data-tone="err"] { color: #d9534f; opacity: 1; }
.${LECTURE_CLASS} .lec-composer-send {
  flex: none;
  padding: 5px 14px;
  border-radius: 7px;
  border: 1px solid var(--aem-accent);
  background: var(--aem-accent);
  color: #fff;
  font-weight: 600;
  cursor: pointer;
}
.${LECTURE_CLASS} .lec-composer-send:disabled {
  opacity: 0.45;
  cursor: default;
}

/* —— 输入框的模式切换（文字 / 公式）——
   用户反馈："那现在是不是整个输入框都是公式文字了？正常文本怎么办呢"。
   所以默认文字模式，公式是显式选项。 */
.${LECTURE_CLASS} .lec-composer-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-bottom: 6px;
}
.${LECTURE_CLASS} .lec-composer-tab {
  padding: 2px 10px;
  border-radius: 6px 6px 0 0;
  border: 1px solid var(--aem-line);
  border-bottom: none;
  background: transparent;
  color: var(--aem-ink);
  font-size: 11.5px;
  cursor: pointer;
  opacity: 0.7;
}
.${LECTURE_CLASS} .lec-composer-tab[data-active="1"] {
  opacity: 1;
  font-weight: 600;
  background: var(--dsw-alias-bg-base, #fff);
  border-color: var(--aem-accent);
}
.${LECTURE_CLASS} .lec-composer-modelabel {
  margin-left: auto;
  font-size: 10.5px;
  opacity: 0.55;
}
.${LECTURE_CLASS} .lec-composer-loading {
  padding: 10px 4px;
  font-size: 12px;
  opacity: 0.6;
}
/* markdown 单框模式下的说明文字（不再是"文字/公式"两个按钮） */
.${LECTURE_CLASS} .lec-composer-mode-static {
  margin-left: 0;
  margin-right: auto;
  opacity: 0.55;
  font-size: 11px;
}
.${LECTURE_CLASS} .lec-composer-mode-static code {
  padding: 0 3px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--aem-accent) 16%, transparent);
  font-size: 10.5px;
}

/* —— 预览区 ——
   写的时候就能看到公式渲染得对不对（提交后笔记区也会渲染，
   但写错了当场发现比事后翻笔记便宜）。 */
.${LECTURE_CLASS} .lec-composer-preview {
  flex: none;
  max-height: 180px;
  overflow-y: auto;
  margin-top: 6px;
  padding: 6px 10px;
  border-radius: 7px;
  border: 1px dashed var(--aem-line);
  background: color-mix(in srgb, var(--aem-accent) 5%, transparent);
  font-size: 13px;
}
.${LECTURE_CLASS} .lec-composer-previewhead {
  font-size: 10px;
  letter-spacing: 0.06em;
  opacity: 0.45;
  margin-bottom: 3px;
}

/* ============================================================
   笔记渲染（markdown + 行内公式）
   —— 由 math-markup.tsx 的 MathMarkup 产出
   ============================================================ */
.${LECTURE_CLASS} .lec-md {
  font-size: 13px;
  line-height: 1.65;
  word-break: break-word;
}
.${LECTURE_CLASS} .lec-md h3,
.${LECTURE_CLASS} .lec-md h4,
.${LECTURE_CLASS} .lec-md h5,
.${LECTURE_CLASS} .lec-md h6 {
  margin: 10px 0 6px;
  font-weight: 600;
  line-height: 1.35;
}
.${LECTURE_CLASS} .lec-md h3 { font-size: 16px; }
.${LECTURE_CLASS} .lec-md h4 { font-size: 15px; }
.${LECTURE_CLASS} .lec-md h5 { font-size: 14px; }
.${LECTURE_CLASS} .lec-md h6 { font-size: 13px; }
.${LECTURE_CLASS} .lec-md-p { margin: 2px 0; }
.${LECTURE_CLASS} .lec-md-gap { height: 8px; }
.${LECTURE_CLASS} .lec-md-li {
  display: flex;
  gap: 6px;
  margin: 1px 0 1px 2px;
}
.${LECTURE_CLASS} .lec-md-dot { opacity: 0.5; flex: none; }
.${LECTURE_CLASS} .lec-md-code {
  margin: 6px 0;
  padding: 7px 10px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--aem-line) 40%, transparent);
  font-size: 12px;
  overflow-x: auto;
  white-space: pre-wrap;
}
/* 行内公式：不要把行高顶开 */
.${LECTURE_CLASS} .lec-math-inline {
  display: inline-block;
  vertical-align: middle;
  margin: 0 1px;
  /* 长公式不撑破中栏：超宽时自己横向滚动（见下面的 overflow） */
  max-width: 100%;
  overflow-x: auto;
  overflow-y: hidden;
  /* 滚动条别把行高顶开 */
  scrollbar-width: thin;
}
.${LECTURE_CLASS} .lec-math-inline .ML__latex {
  font-size: 1.05em;
}

/* ⚠️ 恢复公式的**可选中性**（真机反馈："速记块里的公式无法复制"）。
 *
 *   MathLive 的 mathlive-static.css 给 .ML__latex 设了 user-select: none
 *   —— 那是给**编辑器**用的（编辑时不想让用户乱选内部节点）。
 *   我们这里是**静态展示**，禁选会导致：
 *     · 选中整段笔记时，公式位置变成空白（复制出去公式全丢了）
 *
 *   公式里的字符是真实 Unicode（a+b 就是 U+61 U+2B U+62，不是 PUA），
 *   所以放开选中就能正常复制出 a+b。
 *
 *   必须 !important：mathlive-static.css 是运行时用 link 注入的，
 *   与本样式表的先后顺序不受我们控制。
 *
 *   注：本文件是 TS 模板字符串，注释里**不能出现反引号**
 *   （会把模板字符串提前结束，编译时报 CSS 语法错）。
 */
.${LECTURE_CLASS} .lec-math-inline .ML__latex,
.${LECTURE_CLASS} .lec-math-inline .ML__latex * {
  user-select: text !important;
  -webkit-user-select: text !important;
}

/* 过长的公式：整段落允许横向滚动兜底
   （单行里塞不下的极长公式，至少不会把中栏顶宽） */
.${LECTURE_CLASS} .lec-md-p,
.${LECTURE_CLASS} .lec-md-li {
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: thin;
}
/* 渲染器不可用时的源码回退 */
.${LECTURE_CLASS} .lec-math-src {
  padding: 0 3px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--lec-accent, var(--aem-accent)) 14%, transparent);
  font-size: 0.92em;
  opacity: 0.8;
}
.${LECTURE_CLASS} .lec-notehead {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--aem-line);
  margin-bottom: 12px;
}
.${LECTURE_CLASS} .lec-notehead-t { font-size: 15px; font-weight: 700; }
.${LECTURE_CLASS} .lec-notehead-d { font-size: 12px; opacity: 0.55; }
.${LECTURE_CLASS} .lec-notechunks { display: flex; flex-direction: column; gap: 12px; }
.${LECTURE_CLASS} .lec-note {
  border: 1px solid var(--aem-line);
  border-radius: 10px;
  padding: 10px 12px;
  background: color-mix(in srgb, var(--aem-ink) 2%, transparent);
}
.${LECTURE_CLASS} .lec-note-num { font-size: 10.5px; opacity: 0.45; margin-bottom: 4px; }
.${LECTURE_CLASS} .lec-note-blanks { margin-top: 8px; display: flex; flex-direction: column; gap: 4px; }
.${LECTURE_CLASS} .lec-blank {
  display: flex;
  gap: 8px;
  font-size: 12.5px;
  line-height: 1.55;
}
.${LECTURE_CLASS} .lec-blank > b { flex: none; width: 60px; opacity: 0.75; font-weight: 700; }
.${LECTURE_CLASS} .lec-blank > span { flex: 1 1 auto; min-width: 0; }
/* 留白未填：明显但不刺眼（提示用户回对话里补） */
.${LECTURE_CLASS} .lec-blank[data-empty="1"] > span { opacity: 0.42; font-style: italic; }

/* 开课卡片（中栏） */
.${LECTURE_CLASS} .lec-startbox {
  max-width: 460px;
  margin: 24px auto 0;
  padding: 18px;
  border: 1px solid var(--aem-line);
  border-radius: 12px;
  background: color-mix(in srgb, var(--aem-accent) 6%, transparent);
}
.${LECTURE_CLASS} .lec-wb-h { font-size: 15px; font-weight: 700; margin-bottom: 12px; }

/* 空状态（中栏大字版） */
.${LECTURE_CLASS} .lec-empty-big {
  max-width: 520px;
  margin: 60px auto 0;
  text-align: center;
  line-height: 1.9;
}
.${LECTURE_CLASS} .lec-empty-h { font-size: 22px; font-weight: 700; margin-bottom: 14px; opacity: 0.9; }
.${LECTURE_CLASS} .lec-empty-big p { margin: 8px 0; font-size: 13.5px; }

/* —— 右栏：符号键盘 / 复盘 —— */
.${LECTURE_CLASS} .lec-wb-side {
  flex: 0 0 300px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border-left: 1px solid var(--aem-line);
  background: var(--aem-nav-bg);
}
.${LECTURE_CLASS} .lec-sidetabs {
  flex: none;
  display: flex;
  gap: 4px;
  padding: 8px 10px 0;
}
.${LECTURE_CLASS} .lec-sidetab {
  flex: 1 1 0;
  padding: 6px 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--aem-ink);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  opacity: 0.65;
}
.${LECTURE_CLASS} .lec-sidetab:hover { opacity: 0.95; }
.${LECTURE_CLASS} .lec-sidetab[data-active="1"] {
  opacity: 1;
  font-weight: 700;
  background: color-mix(in srgb, var(--aem-accent) 18%, transparent);
  border-color: color-mix(in srgb, var(--aem-accent) 35%, transparent);
}
.${LECTURE_CLASS} .lec-sidetab:disabled { opacity: 0.3; cursor: default; }
.${LECTURE_CLASS} .lec-sidebody {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
}

/* 顶栏小按钮 */
.${LECTURE_CLASS} .lec-btn-tiny {
  flex: none;
  padding: 4px 10px;
  border: 1px solid var(--aem-line);
  border-radius: 999px;
  background: transparent;
  color: var(--aem-ink);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.${LECTURE_CLASS} .lec-btn-tiny:hover {
  border-color: var(--aem-accent);
  color: var(--aem-accent);
}

`;

/**
 * 侧栏入口按钮（全局类，不在工作台根类下）。exercise 插件复用同一份（见 workbenchCss 的注释）。
 */
export const LAUNCHER_CSS = `
/* —— 侧栏入口按钮（不在工作台根类下：它挂在宿主侧栏底部）——
   与 ui 插件 de-dsh.ts §7.4 的同名规则一字不差（exercise 直接复用本常量）：三个入口外观一致，
   且本插件单独运行（没有 ui 插件）时按钮仍有样式。 */
.aem-launcher {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  flex: 1 1 auto; min-width: 0; height: 30px; padding: 0 8px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2, transparent);
  color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12px; font-weight: 600; line-height: 1;
  white-space: nowrap; cursor: pointer;
}
.aem-launcher:hover {
  border-color: var(--dsw-alias-state-business-primary);
  background: var(--dsw-alias-state-business-tertiary);
}
.aem-launcher[data-open] { border-color: var(--dsw-alias-state-business-primary); }
.aem-launcher__dot { flex: none; width: 7px; height: 7px; border-radius: 50%; }
.aem-launcher__label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
`;

/**
 * 工作台的整套样式，换一个根类名给别的插件用（exercise：`workbenchCss('aem-ex', 'fill')`）。
 *
 * 为什么由 lecture 提供：exercise 的工作台当初是"整份照抄 lecture"（用户定案），
 * 抄过去的 170 条规则此后一直一字不差，两份要同步改 —— 现在只留这一份。
 * 根类名和入场动画名都由 `aem-lec` 派生（.aem-lec / aem-lec-in），整体替换即可；
 * 课堂专有的几条（MathLive 公式）挂在 .lec-math-inline / .lec-md-p / .lec-md-li 下，
 * exercise 不用这些类名（它的公式是 .ex-math-* / .ex-md-*），带着无害。
 * 改这份样式时两个插件都要看一眼。
 */
export function workbenchCss(rootClass: string, dock: 'right' | 'fill' = 'right'): string {
  const css = CSS.split(LECTURE_CLASS).join(rootClass);
  return dock === 'fill' ? css.replace(DOCK_RIGHT, DOCK_FILL) : css;
}

/** 注入（幂等：同 id 已存在则跳过）。 */
export function injectLectureStyles(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(STYLE_ID)) return;
  const el = document.createElement('style');
  el.id = STYLE_ID;
  el.textContent = CSS + LAUNCHER_CSS;
  document.head.appendChild(el);
}
