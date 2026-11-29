// ============================================================
// T1/T2/T3/T5 · **真插件 apply() 路径** 集成测试
// 与 check9 的区别：check9 测的是"降级复刻的纯函数管线"，这里用**真 cordis Context**
// 加载 **lib/index.js 的真实 apply()**（storageDomain/commands/settings/credentials
// 以真实服务身份 provide 进容器），因此覆盖 saveMemory / supersedeMemory /
// closeSupersededClaims / 召回回写节流 / runConsolidation 的真实实现。
// 运行：npm test -w @aemeath/dsh-plugin-memory
// 注：零网络（llm.enabled=false，adminHttp.enabled=false）。
// ============================================================
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { apply } from '../lib/index.js';

let passed = 0;
const t = async (name, fn) => {
  await fn();
  passed++;
  console.log(`  ✓ ${name}`);
};

// ---------- 内存版 KvTable（与 dsh-storage-domain 语义对齐） ----------
class FakeTable {
  constructor() {
    this.map = new Map();
    this.puts = 0;
    this.updates = 0;
  }
  get(key) {
    return this.map.get(key);
  }
  entries() {
    return [...this.map.entries()][Symbol.iterator]();
  }
  keys() {
    return [...this.map.keys()][Symbol.iterator]();
  }
  get size() {
    return this.map.size;
  }
  async put(key, value) {
    this.puts++;
    this.map.set(key, value);
  }
  async delete(key) {
    return this.map.delete(key);
  }
  async update(key, fn) {
    this.updates++;
    const cur = this.map.get(key);
    if (cur === undefined) throw new Error('missing-key');
    const next = fn(cur);
    this.map.set(key, next);
    return next;
  }
  /** 记录级"落盘"计数（插件召回回写走 update，写入路径走 put）。 */
  get writes() {
    return this.puts + this.updates;
  }
  /** 全部记录（按插入序）。 */
  all() {
    return [...this.map.values()];
  }
}

/**
 * 真 cordis 宿主：root Context + 以服务身份 provide 的 storageDomain/commands/
 * settings/credentials；插件挂在 extend() 出的子 context 上（与 dsh 的插件 fiber 同构）。
 */
const makeHarness = () => {
  const root = new Context();
  const tables = {
    memories: new FakeTable(),
    audit: new FakeTable(),
    knowledge: new FakeTable(),
    l1: new FakeTable(),
    relationship: new FakeTable(),
    insights: new FakeTable(),
  };
  let profileValue = { facts: [] };
  const registeredCommands = [];
  const settingsSections = new Map();
  const settingsWatchers = [];

  root.reflect.provide('storageDomain', {
    open: async () => ({
      name: 'aemeath_memory',
      table: (name) => tables[name],
      global: {
        get: () => profileValue,
        set: async (v) => {
          profileValue = v;
        },
      },
      close: async () => undefined,
    }),
  });
  root.reflect.provide('commands', { register: (def) => registeredCommands.push(def) });
  root.reflect.provide('credentials', { resolve: async () => ({ value: '' }) });
  root.reflect.provide('settings', {
    // 对齐 installSettingsSection 用到的 register(ns, schema, { base }) 契约
    register: (ns, schema, opts) => {
      void schema;
      let current = opts?.base ?? { enabled: true };
      const scope = {
        get: () => current,
        watch: (fn) => {
          settingsWatchers.push(fn);
          return () => undefined;
        },
      };
      settingsSections.set(ns, scope);
      return scope;
    },
  });

  const ctx = root.extend();
  let pluginCtx;
  return {
    root,
    ctx,
    tables,
    registeredCommands,
    /** 插件挂载时拿到的（子）context：用来直接调它的监听器（cordis 事件无返回值）。 */
    pluginCtx: () => pluginCtx,
    /** 插件注册的 ctx.memory 服务（MemoryService 实例，用于直测服务层 API）。 */
    memoryService: () => pluginCtx?.memory,
    async start(config) {
      // 以真 cordis 上下文挂载（与 dsh 的插件 fiber 同构），并截获插件拿到的 context
      pluginCtx = ctx.extend();
      await apply(pluginCtx, config);
      return undefined;
    },
    /** 触发事件（cordis 事件从 root 派发会送达叶子 context 的监听器；只转发前两个参数）。 */
    async fire(event, ...args) {
      return root.emit(event, ...args);
    },
    /** 需要监听器返回值时走 events.serial（emit 不返回结果）。 */
    async fireSerial(event, ...args) {
      return root.events.serial(event, ...args);
    },
    async dispose() {
      await root.stop?.();
    },
  };
};

/** 走一次真实 agent/pre-step 拦截链（serial 返回插件改写后的决策）。 */
const preStep = (h, payload, text = '') =>
  h.fireSerial('agent/pre-step', payload, async () => ({
    kind: 'enter',
    messages: text ? [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }] : [],
  }));

const baseConfig = (extra = {}) => ({
  defaultPreset: 'aemeath',
  l2RecallTopK: 5,
  l3Capacity: 500,
  l2Capacity: 1000,
  l1Capacity: 40,
  l1Threshold: 0.8,
  l1MaxTokens: 3000,
  llm: { enabled: false, apiKey: '', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash', batchSize: 8, minBatch: 4 },
  knowledge: { enabled: false },
  worldbook: { enabled: false, libraries: {} },
  decayDays: 90,
  termTriggerPhrases: [],
  consolidate: { enabled: false, idleMinutes: 30, maxRecords: 80, minRecords: 5 },
  adminHttp: { enabled: false, port: 18995 },
  ...extra,
});

/**
 * 装配一个假 LLM 通道（总结层断言测试用）：替换 globalThis.fetch，按 prompt 内容返回
 * 预设的 summarize JSON。返回还原函数与调用计数。
 */
const installFakeLlm = (summarizePayload) => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body });
    if (String(url).includes('/chat/completions')) {
      const body = typeof init?.body === 'string' ? init.body : '{}';
      // 总结层：payload 里含"分层记忆的总结层"；其余（冲突/情绪）返回通用 JSON
      const isSummarize = body.includes('总结层');
      const content = isSummarize ? JSON.stringify(summarizePayload) : '{"type":"direct_conflict","reason":"fake"}';
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content } }] }),
      };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    },
  };
};

/**
 * 造一个 dsh 形状的 session（resolveSessionPreset 读 session.events / header.agentPreset）。
 * 真宿主的 session 还带更多字段，但插件只用这两处，故按契约最小化。
 */
const makeSession = (id, preset = 'aemeath') => ({ id, header: { agentPreset: preset }, events: [] });

/**
 * 一轮 (query, reply) 走真实 session/event → processTurn 管线。
 * 末尾的 waitSettleMs 模拟"真实会话的轮次节奏"：processTurn 是 fire-and-forget，同一轮内
 * 规则层直存与 L1 即时总结（总结层卸载）会并发落库；真实宿主里下一轮总要过一会儿才来，
 * 这里给一个极短等待让它们落定，避免测试在两次写入**中间**断言（不是掩盖问题：
 * 真实竞态窗口由 T1 的"写入前快照 + 时间单调性护栏"保证不会产生脏区间）。
 */
const runTurn = async (h, sid, query, reply, waitSettleMs = 30) => {
  const session = makeSession(sid);
  await h.fire('session/event', session, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: query }] } });
  await h.fire('session/event', session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: reply }] } } });
  // 真实宿主每轮以 turn/end 收尾；采集在 turn/end 才交出这一轮（见 turns.ts）
  await h.fire('session/event', session, { type: 'turn/end', data: { reason: 'completed' } });
  if (waitSettleMs > 0) await new Promise((r) => setTimeout(r, waitSettleMs));
};

// ——————————————————————————————————————————————
// 1) 插件装配与既有钩子不变
// ——————————————————————————————————————————————
await t('apply()：真 cordis 宿主下装配成功，域表打开且服务已注册（既有钩子数量不变）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  // 可观测断言：域表打开（size 可读）→ 说明 storageDomain.open 成功
  assert.equal(h.tables.memories.size, 0);
  assert.equal(h.tables.insights.size, 0); // T3 洞察表已建
  // 既有钩子仍在：跑一轮后记忆真的落库（说明 session/event 已挂）
  await runTurn(h, 's1', '记住，我叫林澈', '好的');
  assert.equal(h.tables.memories.size, 1);
  // /memory 命令已注册
  assert.equal(h.registeredCommands.length, 1);
  assert.equal(h.registeredCommands[0].name, 'memory');
});

// ——————————————————————————————————————————————
// 2) T1：真管线的"写北京 → 写上海"闭合
// ——————————————————————————————————————————————
await t('真管线 T1：第二轮「搬到上海」把第一轮记忆的 claim 闭合（valid_until = 新记录 created_at）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());

  // 第一轮：「记住，我住在北京」→ 规则层显式记忆命令 → save（user_fact, global）+ claim（所在地=北京）
  await runTurn(h, 's1', '记住，我住在北京', '好的，记住了');
  const first = h.tables.memories.all();
  assert.equal(first.length, 1, `首轮应写入 1 条记忆，实际 ${first.length}`);
  const m1 = first[0];
  assert.equal(m1.content, '我住在北京');
  assert.equal(m1.entity_claims?.[0]?.attribute, '所在地');
  assert.equal(m1.entity_claims?.[0]?.value, '北京');
  assert.equal(m1.entity_claims?.[0]?.valid_until, null);

  // 第二轮：「记住，我搬到上海了」→ 新值写入 + 时间轴闭合旧值（走 save/merge/supersede 任一分支）
  await runTurn(h, 's2', '记住，我搬到上海了', '好的');

  const rows = h.tables.memories.all();
  const claims = rows.flatMap((r) => r.entity_claims ?? []);
  const shanghai = claims.find((c) => c.value === '上海');
  const beijing = claims.find((c) => c.value === '北京');
  assert.ok(shanghai, '应写入「上海」claim');
  assert.ok(beijing, '「北京」claim 应仍在（时间轴是叠加，不是删除历史）');

  // 硬验收①：恰好产生一次闭合，且闭合时刻落在"承载新值的记录"的 created_at 刻度上
  //（写入顺序不变量：先落新记录 → 再闭合旧断言；允许毫秒边界 ±5ms 抖动）
  // 注意：闭合后旧记录上也会残留该值的历史断言，因此"承载新值的记录"要按**活跃**断言来定位
  const shanghaiHost = rows.find((r) => (r.entity_claims ?? []).some((c) => c.value === '上海' && c.valid_until === null));
  assert.ok(shanghaiHost, '应有承载「上海」活跃断言的记录');
  const closed = claims.filter((c) => c.valid_until !== null);
  assert.equal(closed.length, 1, `应恰好闭合 1 条断言，实际 ${closed.length}`);
  const skew = (closed[0].valid_until ?? 0) - shanghaiHost.created_at;
  assert.ok(Math.abs(skew) <= 5, `闭合时刻应等于新记录 created_at（允许 ≤5ms 抖动），实际偏移 ${skew}ms`);
  // 区间不得倒挂（闭合时刻必须 ≥ 其自身起点；毫秒边界上允许相等=零长，不会为负）
  assert.ok((closed[0].valid_until ?? 0) >= closed[0].valid_from, '闭合时刻不得早于断言起点（负区间）');
  // 新断言的起点不得晚于闭合时刻（写入顺序不变量：先落新记录 → 再闭合）
  assert.ok(shanghai.valid_from <= (closed[0].valid_until ?? 0) + 1, '新断言起点不得晚于闭合时刻');

  // 硬验收②：闭合的是"与新 claim 同键的旧活跃断言"（旧值），新断言保持活跃
  assert.equal(closed[0].attribute, shanghai.attribute);
  assert.notEqual(closed[0].value, shanghai.value);
  assert.equal(shanghai.valid_until, null, '新断言必须保持活跃');

  // 审计留痕
  const closedAudit = h.tables.audit.all().filter((a) => a.action === 'claim_closed');
  assert.equal(closedAudit.length, 1);
  assert.match(closedAudit[0].detail, /时间轴闭合/);
});

await t('真管线 T1：时间轴可回溯「现在住哪 / 以前住哪」（/memory timeline 输出区间）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我住在北京', '好的');
  await runTurn(h, 's2', '记住，我搬到上海了', '好的');
  const claims = h.tables.memories.all().flatMap((r) => r.entity_claims ?? []);
  const active = claims.filter((c) => c.valid_until === null).map((c) => c.value);
  const historical = claims.filter((c) => c.valid_until !== null).map((c) => c.value);
  assert.deepEqual(active, ['上海']); // 当前值唯一
  assert.deepEqual(historical, ['北京']); // 历史值可回溯
  const out = await h.registeredCommands[0].handler({ rawInput: 'timeline 用户 所在地' });
  assert.equal(out.kind, 'success');
  assert.match(out.text, /北京/);
  assert.match(out.text, /上海/);
  assert.match(out.text, /至今/); // 上海那段仍有效
});

await t('真管线 T1：重复写入完全相同的「我住在北京」不产生闭合（时间轴无噪音）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  // 走**手动写入路径**（ctx.memory.save → 无 L1 总结层并发），把"重述"的语义单独隔离出来：
  // 值相同的重述必须被记录层（consolidateTarget/内容去重）吸收，不得产生时间轴闭合。
  const svc = h.memoryService();
  const first = await svc.save({ content: '我住在北京', category: 'user_fact', importance: 90, preset: 'aemeath', scope: 'global', entityClaims: [{ entity: '用户', attribute: '所在地', value: '北京', valid_from: 1000, valid_until: null }] });
  await svc.save({ content: '我住在北京', category: 'user_fact', importance: 90, preset: 'aemeath', scope: 'global', entityClaims: [{ entity: '用户', attribute: '所在地', value: '北京', valid_from: 2000, valid_until: null }] });
  const rows = h.tables.memories.all();
  assert.equal(rows.length, 2);
  const closed = rows.flatMap((r) => (r.entity_claims ?? []).filter((c) => c.valid_until !== null));
  assert.deepEqual(closed, [], `重述不应产生闭合（save 路径不自行闭合），实际 ${JSON.stringify(closed)}`);
  assert.ok(h.tables.memories.get(first));
});

await t('真管线 T1：重述后时间轴仍只有一条活跃断言（值唯一，无噪音）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我住在北京', '好的');
  await runTurn(h, 's2', '记住，我住在北京', '好的');
  const claims = h.tables.memories.all().flatMap((r) => r.entity_claims ?? []);
  const activeValues = claims.filter((c) => c.valid_until === null).map((c) => c.value);
  assert.deepEqual(activeValues, ['北京'], `当前值应唯一，实际 ${JSON.stringify(activeValues)}`);
  // 任意闭合都必须是"正长度区间"，且闭合时刻晚于被闭断言起点（时间单调性护栏）
  for (const c of claims.filter((x) => x.valid_until !== null)) {
    assert.ok((c.valid_until ?? 0) >= c.valid_from, `闭合区间不得倒挂：${JSON.stringify(c)}`);
  }
});

// ——————————————————————————————————————————————
// 3) T2：演进 ≠ 矛盾（真管线 supersede 分支）
// ——————————————————————————————————————————————————————————————
await t('真管线 T2：显式冲突命中 supersede 分支时，同一属性值变化 → 判为 preference_evolution', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  // 先用"记住"关键字直存一条带时间证据的偏好型事实
  await runTurn(h, 's1', '记住，我住在北京', '好的');
  const before = h.tables.memories.all();
  assert.equal(before.length, 1);

  // 第二轮：足够相似 + 含时间证据（"现在"）→ 触发 conflictHit → supersede 路径
  await runTurn(h, 's2', '记住，我现在搬到上海了', '好的');

  const audits = h.tables.audit.all();
  const supersede = audits.filter((a) => a.action === 'supersede');
  const saved = h.tables.memories.all();
  if (supersede.length) {
    // 走了 supersede 分支：类型必须是"演进"（T2 短路），不能是 direct_conflict
    assert.match(supersede[0].detail, /preference_evolution/, `supersede 类型应为演进，实际：${supersede[0].detail}`);
    // 旧记录被取代 + 其 claim 被闭合
    const old = h.tables.memories.get(before[0].id);
    assert.ok(old.superseded_by, '旧记录应有 superseded_by');
    assert.notEqual(old.entity_claims[0].valid_until, null, '旧断言应被时间轴闭合');
  } else {
    // 未触发冲突分支也应各自成条：不能丢记忆、不能把演进写成矛盾
    assert.equal(saved.length, 2);
    assert.equal(audits.filter((a) => a.detail && a.detail.includes('direct_conflict')).length, 0);
  }
});

// ——————————————————————————————————————————————
// 4) T5：召回回写节流（真 pre-step 分支）
// ——————————————————————————————————————————————
await t('真管线 T5：pre-step 连续 5 次召回 → memories 只落盘 1 次（30 分钟节流）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我最喜欢量子力学', '好的');
  // 该轮经规则层直存为 user_fact（scope=global），必然进入召回池
  const target = h.tables.memories.all().find((r) => r.content.includes('量子力学'));
  assert.ok(target, '应有可召回的记忆');
  assert.equal(target.last_persist_at, undefined, '新记录的节流锚点应为空（首次召回必落盘）');

  const beforeWrites = h.tables.memories.writes;
  const decision = await preStep(h, { agent: { session: makeSession('s1') }, step: 1 }, '讲讲量子力学');
  assert.equal(decision.kind, 'enter');
  assert.match(JSON.stringify(decision.messages ?? []), /量子力学/);
  assert.equal(h.tables.memories.writes - beforeWrites, 1, '首次召回应落盘 1 次');
  for (let i = 1; i < 5; i++) {
    await preStep(h, { agent: { session: makeSession('s1') }, step: 1 }, '讲讲量子力学');
  }
  const writes = h.tables.memories.writes - beforeWrites;
  assert.equal(writes, 1, `5 次召回应只落盘 1 次，实际 ${writes} 次`);

  // 激活值被抬高 + last_persist_at 已写
  const rec = h.tables.memories.get(target.id);
  assert.ok(rec.activation >= 60, `召回后激活应 ≥60，实际 ${rec.activation}`);
  assert.ok(rec.last_persist_at > 0);
  assert.equal(rec.status, 'active');
});

await t('真管线 T5：跨过 30 分钟窗口后再召回 → 落盘计数 +1（节流不吞掉后续更新）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我最喜欢量子力学', '好的');
  const target = h.tables.memories.all().find((r) => r.content.includes('量子力学'));
  const beforeWrites = h.tables.memories.writes;
  await preStep(h, { agent: { session: makeSession('s1') }, step: 1 }, '讲讲量子力学');
  assert.equal(h.tables.memories.writes - beforeWrites, 1);
  // 把节流锚点拨回 40 分钟前（模拟时间流逝，无需真的等待）
  const cur = h.tables.memories.get(target.id);
  await h.tables.memories.put(target.id, { ...cur, last_persist_at: Date.now() - 40 * 60 * 1000, last_access: Date.now() - 40 * 60 * 1000 });
  const beforeSecond = h.tables.memories.writes;
  await preStep(h, { agent: { session: makeSession('s1') }, step: 1 }, '讲讲量子力学');
  assert.equal(h.tables.memories.writes - beforeSecond, 1, '跨过 30 分钟窗口应再次落盘');
});

await t('真管线 T5：pre-step 注入块照常产出（节流不影响注入内容）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我最喜欢量子力学', '好的');
  const decision = await preStep(h, { agent: { session: makeSession('s1') }, step: 1 });
  assert.equal(decision.kind, 'enter');
  const text = JSON.stringify(decision.messages ?? []);
  assert.match(text, /关于用户的记忆/);
  assert.match(text, /量子力学/);
});

await t('真管线 T5：step !== 1 不召回、不落盘（多 step 注入膨胀的既有保护仍在）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我最喜欢量子力学', '好的');
  const beforePuts = h.tables.memories.puts;
  const decision = await preStep(h, { agent: { session: makeSession('s1') }, step: 2 });
  assert.deepEqual(decision.messages ?? [], []); // 未注入
  assert.equal(h.tables.memories.puts, beforePuts); // 未落盘
});

await t('回合中途追问（steer，step > 1 且带用户新输入）→ 照样召回（审计文档 §3.2）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我最喜欢量子力学', '好的');
  const decision = await preStep(h, { agent: { session: makeSession('s1') }, step: 3 }, '对了，量子力学从哪本书开始？');
  const text = JSON.stringify(decision.messages ?? []);
  assert.match(text, /关于用户的记忆/);
  assert.match(text, /量子力学/);
});

await t('召回节流按回合计：同一回合里追问再多次，也不会把刚发过的记忆提前再发', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我最喜欢量子力学', '好的');
  const first = await preStep(h, { agent: { session: makeSession('s11') }, step: 1 }, '量子力学');
  assert.match(JSON.stringify(first.messages), /关于用户的记忆/);
  // 早先每次注入都把「轮次」+1：一回合里追问 20 次（= RECALL_REINJECT_TURNS），节流就到期了
  for (let step = 2; step <= 21; step++) {
    const steer = await preStep(h, { agent: { session: makeSession('s11') }, step }, '量子力学还有什么要注意的？');
    assert.doesNotMatch(JSON.stringify(steer.messages), /关于用户的记忆/, `第 ${step} 步的追问不该重发同一条记忆`);
  }
  const nextTurn = await preStep(h, { agent: { session: makeSession('s11') }, step: 1 }, '量子力学');
  assert.doesNotMatch(JSON.stringify(nextTurn.messages), /关于用户的记忆/, '下一回合才第 2 轮，远没到重发间隔');
});

// ——————————————————————————————————————————————
// 5) T3：真 runConsolidation（手动入口 + 配置闸门）
// ——————————————————————————————————————————————
await t('真管线 T3：config.consolidate.enabled=false → 手动 dream 明确回报"未执行"、无洞察', async () => {
  const h = makeHarness();
  await h.start(baseConfig({ consolidate: { enabled: false } }));
  await runTurn(h, 's1', '记住，我最喜欢量子力学', '好的');
  await h.fire('session/flush', { id: 's1', preset: 'aemeath' });
  assert.equal(h.tables.insights.size, 0);
  const out = await h.registeredCommands[0].handler({ rawInput: 'dream' });
  assert.equal(out.kind, 'success');
  assert.match(out.text, /未执行/);
});

await t('真管线 T3：enabled=true 但记忆不足 minRecords → 整合不写洞察（不花 token）', async () => {
  const h = makeHarness();
  await h.start(baseConfig({ consolidate: { enabled: true, idleMinutes: 30, maxRecords: 80, minRecords: 5 } }));
  await runTurn(h, 's1', '记住，我最喜欢量子力学', '好的'); // 仅 1 条
  await h.fire('session/flush', { id: 's1', preset: 'aemeath' });
  assert.equal(h.tables.insights.size, 0);
  const out = await h.registeredCommands[0].handler({ rawInput: 'dream' });
  assert.match(out.text, /未执行/); // 记忆条数不足
});

await t('真管线 T3：enabled=true + llm.enabled=false（无通道）→ 记忆够也不覆写旧洞察', async () => {
  const h = makeHarness();
  await h.start(baseConfig({ consolidate: { enabled: true, idleMinutes: 30, maxRecords: 80, minRecords: 2 } }));
  // 造 6 条同实体记忆（走真管线：每轮"记住"直存）
  const facts = [
    '记住，PHY-E1 的力学章节要复习完',
    '记住，PHY-E1 的习题第一章做完了',
    '记住，PHY-E1 的考试在二月',
    '记住，PHY-E1 的实验报告还没写',
    '记住，PHY-E1 的教授讲得很快',
    '记住，PHY-E1 的讲义第二章很难',
  ];
  let i = 0;
  for (const f of facts) await runTurn(h, `s${++i}`, f, '好的');
  assert.ok(h.tables.memories.size >= 2);
  const out = await h.registeredCommands[0].handler({ rawInput: 'dream' });
  // llm.enabled=false → askLlm 返回 null → 保留旧洞察（此处原本就是空的）
  assert.match(out.text, /未执行/);
  assert.equal(h.tables.insights.size, 0);
});

await t('真管线 T3/命令：/memory timeline 输出时间轴区间（含「至今」）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我住在北京', '好的');
  await runTurn(h, 's2', '记住，我搬到上海了', '好的');
  const out = await h.registeredCommands[0].handler({ rawInput: 'timeline 用户 所在地' });
  assert.equal(out.kind, 'success');
  assert.match(out.text, /北京/);
  assert.match(out.text, /上海/);
  assert.match(out.text, /至今/); // 上海那段仍有效
  const hint = h.registeredCommands[0].input.hint;
  assert.match(hint, /timeline/);
  assert.match(hint, /dream/);
});

await t('真管线：/memory stats 与 /memory list 正常（既有命令无回归）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我叫林澈', '好的');
  const stats = await h.registeredCommands[0].handler({ rawInput: 'stats' });
  assert.equal(stats.kind, 'success');
  assert.match(stats.text, /active=1/);
  const list = await h.registeredCommands[0].handler({ rawInput: 'list' });
  assert.match(list.text, /林澈/);
});

// ⚠️ 真机隐患：softDelete 曾删除"所有匹配前缀"的记忆且前缀不设下限 ——
// `/memory delete a` 一次软删约 1/16 的记忆，回复只有"已软删 a"。
await t('真管线：/memory delete 前缀太短 / 命中多条 → 报错且一条不删；唯一命中只删 1 条', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我叫林澈', '好的');
  const [realKey, rec] = [...h.tables.memories.map.entries()][0];
  // 造两条前 8 位相同的记录（真实 UUID 也可能碰撞，/memory list 只显示前 8 位）
  await h.tables.memories.put('abcd1234-0000-4000-8000-000000000001', { ...rec, id: 'abcd1234-0000-4000-8000-000000000001', content: '甲' });
  await h.tables.memories.put('abcd1234-0000-4000-8000-000000000002', { ...rec, id: 'abcd1234-0000-4000-8000-000000000002', content: '乙' });
  const cmd = h.registeredCommands[0];
  const alive = () => h.tables.memories.all().filter((r) => !r.deleted).length;

  const short = await cmd.handler({ rawInput: 'delete a' });
  assert.equal(short.kind, 'error');
  assert.match(short.text, /至少要 8 位/);
  assert.equal(alive(), 3, '前缀太短不能删任何一条');

  const ambiguous = await cmd.handler({ rawInput: 'delete abcd1234' });
  assert.equal(ambiguous.kind, 'error');
  assert.match(ambiguous.text, /命中 2 条/);
  assert.match(ambiguous.text, /abcd1234-0000-4000-8000-000000000001/);
  assert.equal(alive(), 3, '命中多条不能删');

  const one = await cmd.handler({ rawInput: 'delete abcd1234-0000-4000-8000-000000000002' });
  assert.equal(one.kind, 'success');
  assert.match(one.text, /已软删 1 条/);
  assert.equal(alive(), 2);
  assert.equal(h.tables.memories.get('abcd1234-0000-4000-8000-000000000002').deleted, true);

  const byListPrefix = await cmd.handler({ rawInput: `delete ${realKey.slice(0, 8)}` });
  assert.equal(byListPrefix.kind, 'success', '/memory list 给的 8 位前缀唯一时照常可删');
  assert.equal(alive(), 1);
});

// 日志会被贴进 bug 报告 / 截图：自动生成的管理 token 不能出现在日志里，改写进 DSH_HOME 的文件
await t('真管线：管理端点自动 token 只写文件、不进日志', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mem-admin-'));
  const prevHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const logged = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...a) => logged.push(a.join(' '));
  console.warn = (...a) => logged.push(a.join(' '));
  const h = makeHarness();
  try {
    await h.start(baseConfig({ adminHttp: { enabled: true, port: 0 } }));
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
  }
  const token = readFileSync(join(home, 'aemeath-memory-admin.token'), 'utf-8');
  assert.match(token, /^[0-9a-f-]{36}$/);
  assert.ok(!logged.some((l) => l.includes(token)), '日志里不能出现 token');
  assert.ok(logged.some((l) => l.includes('aemeath-memory-admin.token')), '日志应给出 token 文件路径');
  await h.dispose();
  rmSync(home, { recursive: true, force: true });
});

await t('真管线：/memory knowledge accept 前缀命中多条 → 报错不评审（原先取第一条）', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  const k = (id, created_at) => ({ id, preset: 'physicist', content: id, topic: 't', source_kind: 'user_query', source_session: 's', status: 'pending', created_at });
  await h.tables.knowledge.put('feed0000-0000-4000-8000-00000000000a', k('a', 1));
  await h.tables.knowledge.put('feed0000-0000-4000-8000-00000000000b', k('b', 2));
  const out = await h.registeredCommands[0].handler({ rawInput: 'knowledge accept feed0000' });
  assert.equal(out.kind, 'error');
  assert.ok(h.tables.knowledge.all().every((r) => r.status === 'pending'), '命中多条时不能改任何一条的状态');
  const ok = await h.registeredCommands[0].handler({ rawInput: 'knowledge accept feed0000-0000-4000-8000-00000000000b' });
  assert.equal(ok.kind, 'success');
  assert.equal(h.tables.knowledge.get('feed0000-0000-4000-8000-00000000000b').status, 'accepted');
  assert.equal(h.tables.knowledge.get('feed0000-0000-4000-8000-00000000000a').status, 'pending');
});

// ——————————————————————————————————————————————
// 6) 总结层 claims（LLM 层）：claims 作为第三个输出字段 → 时间轴
// ——————————————————————————————————————————————
await t('真管线 LLM claims：总结层产出的 claims 直接成为 entity_claims（规则层抽不到的表述）', async () => {
  const fake = installFakeLlm({
    memories: [
      {
        content: '我下周三有物理考试',
        category: 'study_log',
        importance: 70,
        scope: 'mode',
        // 规则层正则抽不到这句（没有 考试=… 的句式），只能靠 LLM claims
        claims: [{ attribute: '考试', value: '下周三' }],
      },
    ],
    knowledge: [],
  });
  try {
    const h = makeHarness();
    await h.start(baseConfig({ llm: { enabled: true, apiKey: 'test-key', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash', batchSize: 8, minBatch: 4 } }));
    // 一轮 pending（"我下周三有物理考试" 不命中身份/命令分支）→ 进 L1 → 触发动词 → 总结层 LLM
    await runTurn(h, 's1', '我下周三有物理考试', '好的，加油');
    await runTurn(h, 's2', '总结一下', '好的');

    const row = h.tables.memories.all().find((r) => r.content.includes('物理考试'));
    assert.ok(row, `应写入该记忆，实际行：${JSON.stringify(h.tables.memories.all().map((r) => r.content))}`);
    assert.equal(row.entity_claims?.[0]?.attribute, '考试');
    assert.equal(row.entity_claims?.[0]?.value, '下周三');
    assert.equal(row.entity_claims?.[0]?.valid_until, null);
    // 审计留痕（LLM claim 来源可追溯）
    const llmAudit = h.tables.audit.all().filter((a) => a.action === 'claim_llm');
    assert.equal(llmAudit.length, 1);
    assert.match(llmAudit[0].detail, /考试=下周三/);
    // 时间轴可查
    const out = await h.registeredCommands[0].handler({ rawInput: 'timeline 用户 考试' });
    assert.match(out.text, /下周三/);
  } finally {
    fake.restore();
  }
});

await t('真管线 LLM claims：白名单外的编造属性不进时间轴', async () => {
  const fake = installFakeLlm({
    memories: [
      {
        content: '用户喜欢在图书馆学习',
        category: 'preference',
        importance: 60,
        scope: 'mode',
        claims: [
          { attribute: '编造的属性', value: '图书馆' },
          { attribute: '偏好', value: '在图书馆学习' },
        ],
      },
    ],
    knowledge: [],
  });
  try {
    const h = makeHarness();
    await h.start(baseConfig({ llm: { enabled: true, apiKey: 'test-key', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash', batchSize: 8, minBatch: 4 } }));
    await runTurn(h, 's1', '我平时都在图书馆学习', '好的');
    await runTurn(h, 's2', '整理一下', '好的');
    const row = h.tables.memories.all().find((r) => (r.entity_claims ?? []).length > 0);
    assert.ok(row, '应有带 claim 的记忆');
    assert.deepEqual((row.entity_claims ?? []).map((c) => c.attribute), ['偏好']);
    assert.deepEqual((row.entity_claims ?? []).map((c) => c.value), ['在图书馆学习']);
  } finally {
    fake.restore();
  }
});

await t('真管线 LLM claims：LLM 输出被说明文字包裹时经抢救解析仍生效（旧实现会整批降级）', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [
        {
          message: {
            content: '好的，这是结果：\n```json\n{"memories":[{"content":"我搬到柏林了","category":"user_fact","importance":80,"scope":"global","claims":[{"attribute":"所在地","value":"柏林"}]}],"knowledge":[]}\n```\n以上。',
          },
        },
      ],
    }),
  });
  try {
    const h = makeHarness();
    await h.start(baseConfig({ llm: { enabled: true, apiKey: 'test-key', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash', batchSize: 8, minBatch: 4 } }));
    await runTurn(h, 's1', '我去年搬到了柏林', '好的');
    await runTurn(h, 's2', '总结一下', '好的');
    const row = h.tables.memories.all().find((r) => r.content.includes('柏林'));
    assert.ok(row, `应写入柏林记忆，实际：${JSON.stringify(h.tables.memories.all().map((r) => r.content))}`);
    assert.equal(row.entity_claims?.[0]?.value, '柏林');
  } finally {
    globalThis.fetch = original;
  }
});

// ——————————————————————————————————————————————
// 采集：用了工具的一轮，L1 只收用户输入 + 最终输出（真机反馈"思考链也进了 L1"）
// ——————————————————————————————————————————————
await t('真管线：工具步骤的过程话与推理块不进 L1，最终回答进', async () => {
  // 开 LLM 且 minBatch=4：这一轮攒在 L1 里等批次，才能检查「收进去的是什么」。
  // （纯规则模式下 turn/end 后台会立刻把 L1 规则卸载掉；早先这一步发生在下一个 session/flush。）
  const fake = installFakeLlm({ memories: [], knowledge: [] });
  const h = makeHarness();
  await h.start(baseConfig({ llm: { enabled: true, apiKey: 'k', baseUrl: 'http://fake', model: 'm', batchSize: 8, minBatch: 4 } }));
  const session = makeSession('tool-turn', 'physicist');
  const ev = (type, data) => h.fire('session/event', session, { type, data });
  const query = '我这学期在准备 Physik 1 的期末，力学的能量守恒还不太熟';
  await ev('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: query }] });
  await ev('assistant/message', {
    turn: 1,
    step: 0,
    message: {
      content: [
        { type: 'reasoning', text: '用户在备考，我应该先查课程再给建议' },
        { type: 'text', text: '我先查一下你的课程安排。' },
        { type: 'tool-call', id: 'c1', name: 'curriculum_query', input: {} },
      ],
    },
  });
  // 采集要等回合结束：中间步骤之后还没有任何东西进 L1
  assert.equal(h.memoryService().l1Count('tool-turn'), 0);
  await ev('assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'text', text: '能量守恒先抓住 Ek + Ep 不变，下面给你三道练习题。' }] } });
  await ev('turn/end', { turn: 1, reason: 'completed' });
  await new Promise((r) => setTimeout(r, 30));
  const turns = h.memoryService().l1Turns('tool-turn');
  assert.equal(turns.length, 1, `这一轮应进 L1 缓冲，实际：${JSON.stringify(turns)}`);
  assert.equal(turns[0].query, query);
  assert.equal(turns[0].reply, '能量守恒先抓住 Ek + Ep 不变，下面给你三道练习题。');
  assert.ok(!/先查一下|应该先查/.test(turns[0].reply), '工具前的过程话 / 推理不该进 L1');
  fake.restore();
});

// ——————————————————————————————————————————————
// 2026-11 审查修复：召回看问题相关度，不靠激活值自我强化；同会话不重复注入
// ——————————————————————————————————————————————
await t('召回：相关的记忆排在前面，只抬高相关项的激活值', async () => {
  const h = makeHarness();
  await h.start(baseConfig({ l2RecallTopK: 1 }));
  await runTurn(h, 's1', '记住，我最喜欢量子力学', '好的');
  await runTurn(h, 's1', '记住，我每天早上跑步', '好的');
  const all = h.tables.memories.all();
  const running = all.find((r) => r.content.includes('跑步'));
  const quantum = all.find((r) => r.content.includes('量子力学'));
  // 把"量子力学"的激活值压低：只按激活值排的话它上不来
  await h.tables.memories.put(quantum.id, { ...quantum, activation: 5 });
  await h.tables.memories.put(running.id, { ...running, activation: 95 });
  const decision = await preStep(h, { agent: { session: makeSession('s2') }, step: 1 }, '量子力学怎么入门');
  const text = JSON.stringify(decision.messages ?? []);
  assert.match(text, /量子力学/);
  assert.doesNotMatch(text, /跑步/, 'topK=1 时应该只注入相关的那条');
  assert.ok(h.tables.memories.get(quantum.id).activation > 5, '相关记忆的激活值要抬高');
  assert.equal(h.tables.memories.get(running.id).activation, 95, '没用到的不能抬高');
});

await t('召回：同一条在同一会话里不重复注入，换会话才再发', async () => {
  const h = makeHarness();
  await h.start(baseConfig());
  await runTurn(h, 's1', '记住，我最喜欢量子力学', '好的');
  const first = await preStep(h, { agent: { session: makeSession('s9') }, step: 1 }, '量子力学');
  assert.match(JSON.stringify(first.messages), /量子力学/);
  const second = await preStep(h, { agent: { session: makeSession('s9') }, step: 1 }, '再讲讲');
  assert.doesNotMatch(JSON.stringify(second.messages), /关于用户的记忆/);
  const other = await preStep(h, { agent: { session: makeSession('s10') }, step: 1 }, '量子力学');
  assert.match(JSON.stringify(other.messages), /量子力学/);
});

await t('总结层 LLM 输出不可信：非法类别回退、空内容丢弃、错类型知识不让整批失败', async () => {
  const llm = installFakeLlm({
    memories: [{ content: '  ', category: 'user_fact', importance: 10 }, { content: '用户在学分析力学', category: 'made_up', importance: 999, scope: 'mode' }],
    knowledge: [{ topic: '没有内容' }, 'oops', { content: 'L=T-V', topic: '力学' }],
  });
  try {
    const h = makeHarness();
    await h.start(baseConfig({ llm: { enabled: true, apiKey: 'k', baseUrl: 'http://fake', model: 'm', batchSize: 8, minBatch: 1 }, knowledge: { enabled: true } }));
    await runTurn(h, 's1', '我最近一直在看分析力学的书，总结一下', '不错');
    await new Promise((r) => setTimeout(r, 30));
    const saved = h.tables.memories.all();
    const rec = saved.find((r) => r.content.includes('分析力学'));
    assert.ok(rec, JSON.stringify(saved));
    assert.equal(rec.category, 'session_summary');
    assert.ok(rec.importance <= 100);
    assert.ok(!saved.some((r) => !r.content.trim()));
    assert.ok(h.tables.knowledge.all().some((k) => k.content === 'L=T-V'));
    assert.equal(h.tables.l1.all().length, 0, '总结成功后缓冲应清空');
  } finally {
    llm.restore();
  }
});

await t('总结层 LLM 失败：轮次留在缓冲，不走规则兜底丢弃', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  try {
    const h = makeHarness();
    await h.start(baseConfig({ llm: { enabled: true, apiKey: 'k', baseUrl: 'http://fake', model: 'm', batchSize: 8, minBatch: 1 } }));
    await runTurn(h, 's1', '我最近一直在看分析力学的书，总结一下', '不错');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.tables.l1.all().flat().length, 1, '缓冲不能丢');
  } finally {
    globalThis.fetch = original;
  }
});

await t('总结层 LLM 一直失败：缓冲满了改走规则兜底，不让最旧的轮次被静默挤掉', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('network down');
  };
  try {
    const h = makeHarness();
    await h.start(baseConfig({ l1Capacity: 8, llm: { enabled: true, apiKey: 'k', baseUrl: 'http://fake', model: 'm', batchSize: 8, minBatch: 1 } }));
    for (let i = 1; i <= 7; i++) {
      await runTurn(h, 's1', `我下周${i}号要去交第${i}次热学作业`, '好的');
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(h.tables.l1.all().flat().length, 7, '没满之前照旧留在缓冲等 LLM');
    await runTurn(h, 's1', '我下周8号要去交第8次热学作业', '好的');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.tables.l1.all().flat().length, 0, '满了就该规则兜底卸载，而不是等下一轮把最旧的挤掉');
    assert.ok(h.tables.audit.all().some((a) => a.action === 'l1_summarize' && /规则兜底/.test(JSON.stringify(a))), '兜底卸载要留审计');
  } finally {
    globalThis.fetch = original;
  }
});

// ——————————————————————————————————————————————
// dsh 0.2.x：session/flush 是模型请求 / 工具调用前被**等待**的检查点，不能在里面跑 LLM
// （docs/DSH_0.2.2_AGENT_LOOP_AUDIT.md §2.2）
// ——————————————————————————————————————————————
const llmOn = (minBatch) => ({ llm: { enabled: true, apiKey: 'k', baseUrl: 'http://fake', model: 'm', batchSize: 8, minBatch } });

await t('L1 攒批总结在 turn/end 后台完成：攒够 minBatch 不需要任何 flush', async () => {
  const fake = installFakeLlm({ memories: [{ content: '用户下周要交两次热学作业', category: 'preference', importance: 60, scope: 'mode' }], knowledge: [] });
  try {
    const h = makeHarness();
    await h.start(baseConfig(llmOn(2)));
    await runTurn(h, 's1', '我下周1号要去交第1次热学作业', '好的');
    assert.equal(h.tables.l1.all().flat().length, 1, '不足 minBatch 先攒着');
    assert.ok(!fake.calls.some((c) => String(c.body).includes('总结层')), '不足 minBatch 不调总结 LLM');
    await runTurn(h, 's1', '我下周2号要去交第2次热学作业', '好的');
    assert.ok(fake.calls.some((c) => String(c.body).includes('总结层')), '攒够 minBatch 应在 turn/end 后台触发总结');
    assert.equal(h.tables.l1.all().flat().length, 0, '总结成功后缓冲清空');
  } finally {
    fake.restore();
  }
});

await t('session/flush 不碰 LLM：缓冲已满批、LLM 永不返回时检查点仍立即结算', async () => {
  const original = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = () => {
    fetches++;
    return new Promise(() => {}); // 模拟卡住的总结请求
  };
  try {
    const h = makeHarness();
    await h.start(baseConfig(llmOn(1)));
    // 直接写缓冲（不走 turn/end），模拟「上次没总结完的轮次还在 L1 里」
    await h.memoryService().l1Append({ sessionId: 's1', query: '我下周三有物理考试', reply: '好的', preset: 'aemeath', ts: Date.now(), kind: 'fact' });
    const session = makeSession('s1');
    const settled = await Promise.race([
      h.pluginCtx().parallel('session/flush', session).then(() => 'settled'),
      new Promise((r) => setTimeout(() => r('blocked'), 300)),
    ]);
    assert.equal(settled, 'settled', 'flush 被总结 LLM 卡住了：用户的下一次模型请求会跟着等');
    assert.equal(fetches, 0, 'flush 里不应发起任何 LLM 请求');
  } finally {
    globalThis.fetch = original;
  }
});

console.log(`\n[memory-plugin-e2e] ${passed} 项断言全部通过`);