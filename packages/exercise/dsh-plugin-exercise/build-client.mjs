// ============================================================
// build-client.mjs — dsh-plugin-exercise 的 browser 半区构建
//
// 产出 lib/client.js（window.__ModuleLoader__.load 格式），与 dsh-plugin-ui /
// dsh-plugin-lecture 的 build.mjs 同款做法：esbuild + cjs + banner/footer 包装。
// 外部依赖（react / @deepseek-ai/*）由浏览器 module 表在运行时解析。
//
// KaTeX **不进** client.js（2026-11-28）：
//   主 agent 每次启动都要加载本插件的 client.js（侧栏入口在里面），早先 KaTeX 被静态
//   内联进来，占了 60% 的体积，而不打开习题界面根本用不到。现在：
//   · 前端构建里把 `katex` 重定向到 src/client/katex-runtime.ts（一个转发壳）；
//     host 侧代码（pdf-math / 检查）不受影响，仍用真正的 katex 包。
//   · KaTeX 本体另打一份 lib/katex.mjs（ESM、压缩），assets 路由提供，
//     打开工作台时原生 import() 一次（ModuleLoader 只认单文件 factory，所以不能拆 chunk）。
//   · 两份产物都 minify。
// ============================================================
import { build } from 'esbuild';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf-8'));
const ID = pkg.name;

const external = ['react', 'react/*', 'react-dom', 'react-dom/*', '@deepseek-ai/*'];
const outPath = join(here, 'lib/client.js');
const katexOutPath = join(here, 'lib/katex.mjs');

/** 前端构建里的 `katex` → 按需加载的转发壳（见 src/client/katex-runtime.ts）。 */
const katexRuntime = {
  name: 'katex-runtime',
  setup(b) {
    b.onResolve({ filter: /^katex$/ }, () => ({ path: join(here, 'src/client/katex-runtime.ts') }));
  },
};

try {
  await build({
    entryPoints: [join(here, 'src/client/index.tsx')],
    outfile: outPath,
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['es2022'],
    jsx: 'automatic',
    external,
    minify: true,
    plugins: [katexRuntime],
    banner: {
      js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(ID)}, factory: (require) => {
var module = { exports: {} };
var exports = module.exports;
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });`,
    },
    footer: {
      js: `return module.exports;
} });`,
    },
    sourcemap: false,
    logLevel: 'info',
  });
  console.log(`[dsh-plugin-exercise] client bundle 已产出: lib/client.js (${ID})`);
  // KaTeX 本体（浏览器按需 import；见 src/assets.ts 的 katex.mjs 路由）
  await build({
    stdin: { contents: "export { default } from 'katex';", resolveDir: here, loader: 'js', sourcefile: 'katex-entry.js' },
    outfile: katexOutPath,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'eof',
    sourcemap: false,
    logLevel: 'info',
  });
  console.log('[dsh-plugin-exercise] KaTeX 已产出: lib/katex.mjs');
} catch (e) {
  const msg = e && e.message ? String(e.message) : String(e);
  const isSandboxSpawnBlock = /(esbuild.*spawn|spawn.*(esbuild|EPERM|EACCES)|could not spawn)/i.test(msg);
  const strict = !!process.env.CI || process.env.AEMEATH_BUILD_STRICT === '1';
  if (existsSync(outPath) && isSandboxSpawnBlock && !strict) {
    console.warn(
      `[dsh-plugin-exercise] ⚠ esbuild 不可用（${msg.slice(0, 80)}…），保留既有 bundle。\n` +
        `[dsh-plugin-exercise] ⚠ 注意：lib/client.js **未更新**，前端改动不会生效。`,
    );
  } else {
    console.error('[dsh-plugin-exercise] esbuild 构建失败:');
    throw e;
  }
}
