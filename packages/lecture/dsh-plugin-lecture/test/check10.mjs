// ============================================================
// test/check10.mjs — 设置页的 `enabled` 开关真正控制 lecture_* 工具
//
// 早先 `enabled` 只打一行日志：设置页关掉后，工具照样挂在模型面前。
// 现在：关 → 从工具表拿掉；开 → 放回；启动时就是关的 → 一个都不挂。
// ============================================================
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/index.js';

let passed = 0;
const t = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
};

/** 假 ctx：register 返回的 dispose 会真的把工具从表里删掉，volatile 更新可手动派发。 */
function makeCtx() {
  const listeners = new Map();
  const tools = new Map();
  return {
    tools,
    listeners,
    fire: (event) => (listeners.get(event) ?? []).forEach((fn) => fn()),
    ctx: {
      on(event, fn) {
        listeners.set(event, [...(listeners.get(event) ?? []), fn]);
        return () => {};
      },
      tools: {
        register(def) {
          tools.set(def.name, def);
          return () => tools.delete(def.name);
        },
      },
      credentials: { resolve: async () => ({ value: '' }) },
    },
  };
}

const tmp = mkdtempSync(join(tmpdir(), 'lecture-test10-'));
try {
  await t('开着启动：全部 lecture_* 工具挂上；关 → 全部移除；再开 → 原样放回', async () => {
    const flag = { on: true };
    const a = makeCtx();
    await apply(a.ctx, { dataDir: join(tmp, 'a'), transcribe: false, llm: { apiKey: '' }, enabled: { get: () => flag.on } });
    const names = [...a.tools.keys()].sort();
    assert.ok(names.length >= 5, `工具太少：${names.join(',')}`);
    assert.ok(names.every((n) => n.startsWith('lecture_')));
    flag.on = false;
    a.fire('loader/volatile-update');
    assert.equal(a.tools.size, 0);
    a.fire('loader/volatile-update'); // 重复派发不出错
    assert.equal(a.tools.size, 0);
    flag.on = true;
    a.fire('loader/volatile-update');
    assert.deepEqual([...a.tools.keys()].sort(), names);
    a.fire('loader/volatile-update'); // 已挂上时再派发不会重复注册
    assert.deepEqual([...a.tools.keys()].sort(), names);
  });

  await t('关着启动：一个工具都不挂；打开后才出现', async () => {
    const flag = { on: false };
    const b = makeCtx();
    await apply(b.ctx, { dataDir: join(tmp, 'b'), transcribe: false, llm: { apiKey: '' }, enabled: { get: () => flag.on } });
    assert.equal(b.tools.size, 0);
    flag.on = true;
    b.fire('loader/volatile-update');
    assert.ok(b.tools.size >= 5);
  });

  await t('没有 enabled 配置（老配置 / 测试 ctx）= 默认开', async () => {
    const c = makeCtx();
    await apply(c.ctx, { dataDir: join(tmp, 'c'), transcribe: false, llm: { apiKey: '' } });
    assert.ok(c.tools.size >= 5);
  });

  // dsh 0.2.x 中止回合后会等已启动的工具结算（docs/DSH_0.2.2_AGENT_LOOP_AUDIT.md §2.3）
  await t('取消：复盘对照在等 LLM 时停止 → 立刻以「已取消」返回，停在 compare 可重试', async () => {
    const e = makeCtx();
    await apply(e.ctx, { dataDir: join(tmp, 'e'), transcribe: false, llm: { apiKey: 'k', baseUrl: 'http://fake', model: 'm' } });
    const mids = e.listeners.get('tools/execute') ?? [];
    assert.equal(mids.length, 1, '应挂一个 tools/execute 中间件');
    // 按 dsh 执行器的方式调用：中间件 → 工具体
    const viaLoop = (name, args, signal = new AbortController().signal) => {
      const exec = { name, arguments: args, agent: { session: { id: 's1' } }, signal };
      return mids.reduceRight((next, l) => () => l(exec, next), () => e.tools.get(name).execute(args, exec))();
    };
    const started = await viaLoop('lecture_session_start', { course_id: 'physik-1', title: '第1讲 力学' });
    assert.equal(started.ok, true, JSON.stringify(started));
    const captured = await viaLoop('lecture_capture', { raw: '牛顿第二定律 F = m a' });
    assert.equal(captured.ok, true, JSON.stringify(captured));
    const review = await viaLoop('lecture_review_start', { course_id: 'physik-1', unit_id: started.data.unit_id });
    assert.equal(review.ok, true, JSON.stringify(review));

    const realFetch = globalThis.fetch;
    let requested = 0;
    // 模拟一次很慢的高推理请求：只在中止时结束
    globalThis.fetch = (_url, init) => {
      requested++;
      return new Promise((_, reject) => {
        if (init.signal.aborted) reject(init.signal.reason);
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    };
    try {
      const turn = new AbortController();
      const running = viaLoop('lecture_review_submit', { text: '我记得是 F = ma' }, turn.signal);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(requested, 1, '对照请求已经发出');
      turn.abort(new Error('user stop'));
      const out = await Promise.race([running, new Promise((r) => setTimeout(() => r('still-running'), 2000))]);
      assert.notEqual(out, 'still-running', '停止后工具必须立刻结算（不能等 60s 超时）');
      assert.equal(out.data.step, 'compare');
      assert.match(out.data.note, /已取消|cancelled/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n[lecture-enabled] ${passed} 项断言通过`);
