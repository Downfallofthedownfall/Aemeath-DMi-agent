// ============================================================
// client/katex-runtime.ts — 浏览器里的 KaTeX：按需加载，不进 client.js
//
// 为什么：主 agent 的每次启动都会加载本插件的 client.js（侧栏入口在里面）；
//   早先 KaTeX 被静态打进去，占 bundle 的 60%（~480KB 未压缩），
//   而没打开习题界面的人一行公式都用不到。
// 现在：
//   · build-client.mjs 把 `import katex from 'katex'` **重定向到本文件**（只在前端构建里）；
//     host 侧（pdf-math / 检查）照旧用真正的 katex 包。
//   · KaTeX 本体另外打成 lib/katex.mjs（ESM、压缩过），由 assets 路由提供，
//     打开工作台时用原生 import() 取一次，之后浏览器缓存。
//   · 工作台在 KaTeX 就绪之前显示"加载中"（见 workbench.tsx 的首屏加载），
//     所以渲染时它一定已经在了；万一加载失败，渲染退回显示源码（renderTex 的兜底）。
// ============================================================

/** 与 host 的 assets 路由一致（src/assets.ts）。 */
const KATEX_URL = '/aemeath/api/exercise/assets/katex.mjs';

interface KatexLike {
  renderToString(tex: string, options?: Record<string, unknown>): string;
}

let impl: KatexLike | null = null;
let loading: Promise<boolean> | null = null;

/** 加载 KaTeX（只加载一次；失败返回 false，不重试——渲染会退回显示源码）。 */
export function loadKatex(): Promise<boolean> {
  if (impl) return Promise.resolve(true);
  loading ??= import(/* 运行时 URL，esbuild 不打包 */ KATEX_URL).then(
    (mod: { default?: KatexLike } & Partial<KatexLike>) => {
      const k = mod.default ?? (mod as KatexLike);
      if (typeof k?.renderToString !== 'function') throw new Error('KaTeX module has no renderToString');
      impl = k;
      return true;
    },
    (e: unknown) => {
      console.warn('[aemeath-exercise] KaTeX 加载失败，公式将显示为源码：', e);
      return false;
    },
  );
  return loading;
}

export function katexReady(): boolean {
  return impl !== null;
}

/** 代替 `katex` 包的默认导出（只有 renderToString 一个方法被用到）。 */
const katexShim: KatexLike = {
  renderToString(tex, options) {
    // transient：渲染缓存不记这种错（KaTeX 加载完之后同一个公式要能渲染出来）
    if (!impl) throw Object.assign(new Error('KaTeX is not loaded'), { transient: true });
    return impl.renderToString(tex, options);
  },
};

export default katexShim;
