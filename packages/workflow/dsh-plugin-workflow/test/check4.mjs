// ============================================================
// check4.mjs — codeMode 在 dsh 0.2.2 上只是一条提示，不再碰 agent
//
// dsh 0.2.1-rc.3 起 tools.presentAs 被移除，PTC 呈现改由 profile 里 physicist preset
// 挂 tool-executor-ptc 决定。项目钉在 0.2.2 后，兼容老版本的 presentAs 分支已删除
// （docs/DSH_0.2.2_AGENT_LOOP_AUDIT.md §4.2）。这里守住两件事：
//   ① codeMode=true 不抛、不挂 agent/created、不去读 agent.ctx.tools
//     （早先探测挪到 try 之外时，agent.ctx.tools 为 undefined 会直接 TypeError）；
//   ② 用户能在日志里看到「不生效、去 profile 配」的提示，而不是悄悄失效。
// 运行：npm test -w @aemeath/dsh-plugin-workflow
// ============================================================
import assert from 'node:assert/strict';
import { apply } from '../lib/index.js';

let passed = 0;
const t = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
};

/** 最小宿主：只够 apply 走完装配；agents.list 返回给定的 agent。 */
function host(agents) {
  const handlers = new Map();
  return {
    handlers,
    ctx: {
      on: (ev, h) => {
        handlers.set(ev, [...(handlers.get(ev) ?? []), h]);
        return () => {};
      },
      tools: { register: () => () => {} },
      agents: { list: () => agents },
      effect: () => {},
      reflect: { get: () => undefined },
    },
  };
}

/** 读 agent.ctx.tools 就抛：证明 codeMode 不再碰 agent 的 tools。 */
const untouchable = {
  id: 'a1',
  session: { header: { agentPreset: 'physicist' } },
  ctx: {
    effect: () => {},
    get tools() {
      throw new Error('codeMode 不应再读 agent.ctx.tools');
    },
  },
};

const captureWarnings = async (fn) => {
  const original = console.warn;
  const lines = [];
  console.warn = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return lines;
};

await t('codeMode=true：apply 不抛、不挂 agent/created、不读 agent.ctx.tools', async () => {
  const h = host([untouchable]);
  await captureWarnings(() => apply(h.ctx, { codeMode: true, defaultPreset: 'physicist' }));
  assert.equal(h.handlers.get('agent/created'), undefined);
});

await t('codeMode=true：日志明确说不生效、要去 profile 给 physicist preset 挂 tool-executor-ptc', async () => {
  const h = host([]);
  const warnings = await captureWarnings(() => apply(h.ctx, { codeMode: true, defaultPreset: 'physicist' }));
  assert.ok(warnings.some((w) => /codeMode/.test(w) && /tool-executor-ptc/.test(w)), warnings.join('\n'));
});

await t('codeMode 缺省 / false：没有任何 codeMode 提示', async () => {
  const h = host([]);
  const warnings = await captureWarnings(() => apply(h.ctx, { defaultPreset: 'physicist' }));
  assert.ok(!warnings.some((w) => /codeMode/.test(w)), warnings.join('\n'));
});

console.log(`\n[workflow-codemode] ${passed} 项断言通过`);
