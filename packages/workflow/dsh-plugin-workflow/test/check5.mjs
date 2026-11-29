// ============================================================
// check5.mjs — 解题规范每回合只发一次：回合中途追问（steer）不重复注入、不清计划
//
// shouldInjectForStep 让回合中途的用户新输入也走 pre-step 注入。早先命中 plan 就
// 清空 plan scratch：模型还在按原计划做，下一次 compute_verify 就收到「缺计划」提示。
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

// plan scratch 用假的 ctx.memory（workflow 经 reflect.get('memory') 读写）
const scratch = new Map();
const memory = {
  getScratch: (sid, key) => scratch.get(`${sid}|${key}`),
  setScratch: (sid, key, value) => scratch.set(`${sid}|${key}`, value),
};
const handlers = new Map();
const ctx = {
  on: (ev, h) => {
    handlers.set(ev, [...(handlers.get(ev) ?? []), h]);
    return () => {};
  },
  tools: { register: () => () => {} },
  agents: { list: () => [] },
  effect: () => {},
  reflect: { get: (n) => (n === 'memory' ? memory : undefined) },
};
await apply(ctx, { defaultPreset: 'physicist' });
const [preStep] = handlers.get('agent/pre-step');

const session = { id: 's1', header: { agentPreset: 'physicist' } };
const user = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
const run = (turn, step, text) => {
  const messages = text ? [user(text)] : [];
  return preStep({ agent: { session }, turn, step, messages }, async () => ({ kind: 'enter', messages }));
};
const solverSent = (decision) => decision.messages.some((m) => m.source?.kind === 'aemeath-workflow');
const plan = () => JSON.parse(scratch.get('s1|workflow.plan') ?? '[]');
const writePlan = (steps) => scratch.set('s1|workflow.plan', JSON.stringify(steps));

await t('回合第一步命中解题：发规范、清掉上一题的计划', async () => {
  writePlan(['上一题的步骤']);
  assert.ok(solverSent(await run(1, 1, '求解 x^2 = 4')));
  assert.deepEqual(plan(), []);
});

await t('同一回合中途追问又命中解题：不重复发规范，也不清正在用的计划', async () => {
  writePlan(['写出方程', '回代验证']);
  assert.equal(solverSent(await run(1, 3, '注意 m = 2 kg，再计算一下')), false);
  assert.deepEqual(plan(), ['写出方程', '回代验证']);
});

await t('下一回合第一步：照常发规范、清计划', async () => {
  assert.ok(solverSent(await run(2, 1, '证明能量守恒')));
  assert.deepEqual(plan(), []);
});

await t('这一回合本来是闲聊，中途追问才变成解题：这时要发规范', async () => {
  assert.equal(solverSent(await run(3, 1, '今天有点累')), false);
  writePlan(['上一回合留下的步骤']);
  assert.ok(solverSent(await run(3, 2, '帮我求解 x + 1 = 2')));
  assert.deepEqual(plan(), []);
});

console.log(`\n[workflow-solver-once] ${passed} 项断言通过`);
