// ============================================================
// OOC 规则层检查脚本（M0 验收：规则分支全覆盖）
// 运行：npm test -w @aemeath/dsh-plugin-common
// 注：用 node 直接执行（node:test 的子进程 spawn 在沙箱下不可用）
// ============================================================
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { checkOoc, extractText, executionDirective, relationshipCueFor, resolveRole, rejectUnauthenticated, describeToolArgs, registerVolatileSettings, readSetting, fetchWithSsrfGuard, sessionPresetOf, AEMEATH_HIDDEN_TOOLS, installOocRules, lastAssistantText, markOncePerTurn, oocCorrectionMessage, toolSignal, shouldInjectForStep, userTextOf, installedDshVersion, resolveCredential, apply as applyCommon } from '../lib/index.js';

let passed = 0;
const t = (name, fn) => {
  fn();
  passed++;
  console.log(`  ✓ ${name}`);
};

t('命中禁止模式 → 返回 {pattern, matched}', () => {
  const v = checkOoc('科学表明，这不对', ['根据研究', '科学表明']);
  assert.ok(v);
  assert.equal(v.pattern, '科学表明');
  assert.equal(v.matched, '科学表明');
});

t('大小写不敏感', () => {
  const v = checkOoc('Ciallo world', ['ciallo']);
  assert.ok(v);
  assert.equal(v.matched, 'Ciallo');
});

t('多条规则按模式列表顺序取首个命中', () => {
  const v = checkOoc('喵~ 然后 人家', ['人家', '喵~']);
  assert.ok(v);
  assert.equal(v.pattern, '人家');
});

t('无命中 → null', () => {
  assert.equal(checkOoc('严谨推导：F = ma', ['嘤嘤嘤', 'Ciallo']), null);
});

t('非法正则跳过不抛错', () => {
  assert.doesNotThrow(() => checkOoc('任意文本', ['[bad(']));
  assert.equal(checkOoc('任意文本', ['[bad(']), null);
});

t('空文本/空规则 → null', () => {
  assert.equal(checkOoc('', ['x']), null);
  assert.equal(checkOoc('abc', []), null);
});

t('extractText 只取 text 块', () => {
  const blocks = [
    { type: 'text', text: '结论：' },
    { type: 'tool_use', text: '不应出现' },
    { type: 'text', text: 'F=ma' },
  ];
  assert.equal(extractText(blocks), '结论：F=ma');
});

t('extractText 容忍 undefined', () => {
  assert.equal(extractText(undefined), '');
});

t('executionDirective 非空且为执行指令', () => {
  const d = executionDirective();
  assert.ok(d.length > 0);
  assert.match(d, /任务正确/);
  assert.match(d, /工具/);
});

// —— relationshipCueFor：记忆插件缺失/异常时安全回退 ''（绝不抛错） ——
t('relationshipCueFor：无 memory 服务 → 空串', () => {
  assert.equal(relationshipCueFor({}, 'physicist'), '');
  assert.equal(relationshipCueFor({ reflect: {} }, 'aemeath'), '');
});

t('relationshipCueFor：memory 提供 recallRelationshipCue → 返回 cue', () => {
  const ctx = {
    reflect: {
      get: () => ({ recallRelationshipCue: (preset) => (preset === 'physicist' ? '【近期关系线索】ok' : '') }),
    },
  };
  assert.equal(relationshipCueFor(ctx, 'physicist'), '【近期关系线索】ok');
  assert.equal(relationshipCueFor(ctx, 'other'), '');
});

t('relationshipCueFor：reflect.get 抛错 → 回退空串（不抛给调用方）', () => {
  const ctx = {
    reflect: {
      get: () => {
        throw new Error('boom');
      },
    },
  };
  assert.doesNotThrow(() => relationshipCueFor(ctx, 'physicist'));
  assert.equal(relationshipCueFor(ctx, 'physicist'), '');
});

// 角色解析：会话 → 全局默认 → fallback（全局默认排前面会短路会话级）
const roleCtx = (defaultId) => ({
  sessionProjections: { stateOf: (s, k) => (k === 'agentPreset' ? (s.preset ?? null) : null) },
  agentPresets: { defaultId },
});

t('resolveRole：会话选了 preset → 用会话的，不被全局默认短路', () => {
  assert.equal(resolveRole(roleCtx('aemeath'), { preset: 'physicist' }, 'aemeath'), 'physicist');
  assert.equal(resolveRole(roleCtx('physicist'), { preset: 'aemeath' }, 'physicist'), 'aemeath');
});

t('resolveRole：projection 为空 → 读 header.agentPreset', () => {
  assert.equal(resolveRole(roleCtx('aemeath'), { header: { agentPreset: 'physicist' } }), 'physicist');
});

t('resolveRole：会话没选 → 回退全局默认', () => {
  assert.equal(resolveRole(roleCtx('aemeath'), { preset: null }, 'physicist'), 'aemeath');
});

t('resolveRole：没会话也没 registry 服务 → 回退 fallback', () => {
  assert.equal(resolveRole({}, undefined, 'physicist'), 'physicist');
  assert.equal(resolveRole(undefined, undefined), undefined);
});

// /aemeath/api/* 鉴权：复用 dsh connection.requestRejection（与 /api 同一道门）
const fakeRes = () => {
  const r = { status: undefined, body: undefined };
  r.writeHead = (s) => { r.status = s; return r; };
  r.end = (b) => { r.body = b; };
  return r;
};
const connCtx = (verdict) => ({ reflect: { get: (name) => (name === 'connection' ? { requestRejection: () => verdict } : undefined) } });
const req = { headers: { host: '127.0.0.1:3081' } };

t('rejectUnauthenticated：已登录 → 放行，不写响应', () => {
  const res = fakeRes();
  assert.equal(rejectUnauthenticated(connCtx(undefined), req, res), false);
  assert.equal(res.status, undefined);
});

t('rejectUnauthenticated：无 cookie / Host 不受信 → 401 / 403 并结束响应', () => {
  for (const code of [401, 403]) {
    const res = fakeRes();
    assert.equal(rejectUnauthenticated(connCtx(code), req, res), true);
    assert.equal(res.status, code);
    assert.equal(JSON.parse(res.body).ok, false);
  }
});

t('rejectUnauthenticated：取不到 connection 服务 → fail closed（503）', () => {
  for (const ctx of [{}, undefined, { reflect: { get: () => { throw new Error('no inject'); } } }]) {
    const res = fakeRes();
    assert.equal(rejectUnauthenticated(ctx, req, res), true);
    assert.equal(res.status, 503);
  }
});

// 键鼠/程序控制审批：参数必须让用户看到（早先只显示工具名 = 盲批）
t('describeToolArgs：参数原样 JSON 化，超长截断，空参数为空串', () => {
  assert.equal(describeToolArgs({ program: 'C:\\x\\payload.exe' }), '{"program":"C:\\\\x\\\\payload.exe"}');
  const long = describeToolArgs({ text: 'a'.repeat(500) });
  assert.equal(long.length, 201);
  assert.ok(long.endsWith('…'));
  assert.equal(describeToolArgs({}), '');
  assert.equal(describeToolArgs(undefined), '');
  const circular = {};
  circular.self = circular;
  assert.doesNotThrow(() => describeToolArgs(circular));
});

t('ask-notify.ps1：参数摘要进 toast（XML 转义）与气泡', () => {
  const ps = readFileSync(new URL('../scripts/ask-notify.ps1', import.meta.url), 'utf-8');
  assert.match(ps, /\$detail = \$env:AEMEATH_ASK_DETAIL/);
  assert.match(ps, /\$detailEsc = Esc-Xml \$detail/);
  assert.match(ps, /<text id="3">\$detailEsc<\/text>/);
  assert.doesNotMatch(ps, />\$detail</, 'toast 里不能放未转义的 $detail');
  assert.match(ps, /\$balloon = "\$balloon`n\$detail"/);
});

// —— 2026-11 审查修复的回归护栏 ——
const pluginIndexes = () => {
  const root = new URL('../../../', import.meta.url);
  const out = [];
  for (const group of readdirSync(root, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    for (const pkg of readdirSync(new URL(group.name + '/', root), { withFileTypes: true })) {
      if (!pkg.isDirectory() || !pkg.name.startsWith('dsh-plugin-')) continue;
      const file = new URL(group.name + '/' + pkg.name + '/src/index.ts', root);
      if (existsSync(file)) out.push({ name: pkg.name, src: readFileSync(file, 'utf-8') });
    }
  }
  return out;
};

t('registerVolatileSettings：取值函数每次读都是最新值', () => {
  let on = true;
  registerVolatileSettings('check-live', { enabled: () => on });
  assert.equal(readSetting({}, 'check-live').enabled, true);
  on = false;
  assert.equal(readSetting({}, 'check-live').enabled, false);
});

/**
 * 取出源码里每个 registerVolatileSettings(...) 调用的完整文本（按括号配对找结尾）。
 * ⚠️ 不能用 /registerVolatileSettings\([^)]*\)/：取值函数 `() =>` 的右括号就把匹配截断了，
 *   第一个字段之后的内容根本没被检查。
 */
const volatileSettingsCalls = (src) => {
  const calls = [];
  const marker = 'registerVolatileSettings(';
  for (let at = src.indexOf(marker); at !== -1; at = src.indexOf(marker, at + marker.length)) {
    let depth = 0;
    let end = at + marker.length - 1;
    for (; end < src.length; end++) {
      if (src[end] === '(') depth++;
      else if (src[end] === ')' && --depth === 0) break;
    }
    calls.push(src.slice(at, end + 1));
  }
  return calls;
};
const SNAPSHOT_FIELD = /:\s*runtime\.\w+/;

t('所有插件登记开关时都传取值函数（传 runtime.x 是启动时快照，开关会弹回去）', () => {
  // 先确认扫描本身能看到后面的字段
  const sample = "registerVolatileSettings('x', { a: () => runtime.a, b: runtime.b });";
  assert.equal(volatileSettingsCalls(sample).length, 1);
  assert.match(volatileSettingsCalls(sample)[0], SNAPSHOT_FIELD, '扫描漏掉了第二个字段');
  assert.doesNotMatch(volatileSettingsCalls("registerVolatileSettings('x', { a: () => runtime.a, b: () => runtime.b });")[0], SNAPSHOT_FIELD);
  let seen = 0;
  for (const { name, src } of pluginIndexes()) {
    for (const call of volatileSettingsCalls(src)) {
      seen++;
      assert.doesNotMatch(call, SNAPSHOT_FIELD, name + ' 把快照传给了 registerVolatileSettings: ' + call);
    }
  }
  assert.ok(seen >= 8, '扫描到的调用太少，可能没扫到插件源码');
});

t('sessionPresetOf：调用方没 inject 也能读到会话中途选的角色（走 reflect）', () => {
  const session = { header: { agentPreset: 'aemeath' } };
  const ctx = new Proxy(
    { reflect: { get: (n) => (n === 'sessionProjections' ? { stateOf: () => 'physicist' } : undefined) } },
    {
      get(target, prop) {
        if (prop === 'sessionProjections') throw new Error('cannot get property without inject');
        return target[prop];
      },
    },
  );
  assert.equal(sessionPresetOf(ctx, session), 'physicist');
  assert.equal(resolveRole(ctx, session, 'aemeath'), 'physicist');
});

t('sessionPresetOf：dsh 0.2.2 优先 agentPresets.presetForSession；注册表 stateOf 只作兜底', () => {
  const session = { header: { agentPreset: 'aemeath' } };
  const services = {
    agentPresets: {
      presetForSession(s) {
        assert.equal(this, services.agentPresets, '要按方法调用（远程服务代理读 this）');
        return s === session ? 'physicist' : null;
      },
    },
    sessionProjections: { stateOf: () => 'aemeath' },
  };
  assert.equal(sessionPresetOf({ reflect: { get: (n) => services[n] } }, session), 'physicist');
  // 注册表还没选（null）→ 落到 projection 兜底
  assert.equal(sessionPresetOf({ reflect: { get: (n) => services[n] } }, { header: {} }), 'aemeath');
  // 注册表抛错（还没激活）→ 同样兜底，不冒泡
  const broken = { agentPresets: { presetForSession: () => { throw new Error('not ready'); } }, sessionProjections: { stateOf: () => 'aemeath' } };
  assert.equal(sessionPresetOf({ reflect: { get: (n) => broken[n] } }, session), 'aemeath');
});

t('AEMEATH_HIDDEN_TOOLS 覆盖所有学习类工具（新增工具要加进去）', () => {
  const names = new Set();
  for (const { src } of pluginIndexes()) {
    for (const m of src.matchAll(/name:\s*'((?:lecture|exercise|curriculum)_[a-z_]+|compute_verify|check_dimensions|plan_step|plan_status)'/g)) {
      names.add(m[1]);
    }
  }
  assert.ok(names.size > 20, '扫描到的工具太少，正则可能失效了');
  for (const n of names) assert.ok(AEMEATH_HIDDEN_TOOLS.includes(n), n + ' 没有加入 AEMEATH_HIDDEN_TOOLS');
});

// —— OOC 纠偏（dsh 0.2.2 agent loop 适配，见 docs/DSH_0.2.2_AGENT_LOOP_AUDIT.md §2.1） ——
t('oocCorrectionMessage：完整 UserMessage（loop 领取时会读 id / role / source.kind）', () => {
  const m = oocCorrectionMessage('重答', 'OOC 纠偏：人家');
  assert.equal(typeof m.id, 'string');
  assert.ok(m.id.length > 0);
  assert.equal(m.role, 'user');
  assert.equal(m.source.kind, 'aemeath-common');
  assert.equal(m.source.form, 'notice');
  assert.equal(m.source.summary, 'OOC 纠偏：人家');
  assert.deepEqual(m.content, [{ type: 'text', text: '重答' }]);
  assert.notEqual(oocCorrectionMessage('a', 'b').id, oocCorrectionMessage('a', 'b').id, '每条消息 id 唯一（inbox 拒收重复 id）');
});

t('lastAssistantText：取最后一条 assistant 的文本', () => {
  assert.equal(lastAssistantText([]), '');
  assert.equal(
    lastAssistantText([
      { role: 'assistant', content: [{ type: 'text', text: '旧回答' }] },
      { role: 'user', content: [{ type: 'text', text: '问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '新' }, { type: 'tool-call' }, { type: 'text', text: '回答' }] },
      { role: 'tool', content: [] },
    ]),
    '新回答',
  );
});

t('markOncePerTurn：同 key 只登记一次，超上限淘汰最旧', () => {
  const seen = new Map();
  assert.equal(markOncePerTurn(seen, 'a', 2), true);
  assert.equal(markOncePerTurn(seen, 'a', 2), false);
  markOncePerTurn(seen, 'b', 2);
  markOncePerTurn(seen, 'c', 2);
  assert.deepEqual([...seen.keys()], ['b', 'c']);
});

{
  // 用假 ctx / agent 驱动真实监听器
  const listeners = {};
  const ctx = { on: (name, fn) => { listeners[name] = fn; } };
  let enabled = true;
  let reply = '人家觉得这道题很简单';
  const steered = new Map();
  installOocRules(ctx, {
    enabled: () => enabled,
    rulesFor: () => ({ preset: 'physicist', forbidPatterns: ['人家', '嘤嘤嘤'] }),
    steered,
  });
  const sent = [];
  const agent = {
    id: 's1',
    session: { deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: '问' }] }, { role: 'assistant', content: [{ type: 'text', text: reply }] }] },
    steer: (m) => sent.push(m),
  };

  t('OOC 规则层挂在 agent/turn-stopping，不再挂 agent/pre-step', () => {
    assert.equal(typeof listeners['agent/turn-stopping'], 'function');
    assert.equal(listeners['agent/pre-step'], undefined);
  });

  t('OOC 命中 → 同回合 steer 一条完整消息', () => {
    listeners['agent/turn-stopping']({ agent, turn: 3 });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].role, 'user');
    assert.equal(sent[0].source.kind, 'aemeath-common');
    assert.match(sent[0].content[0].text, /人家/);
    assert.ok(steered.has('s1:3'));
  });

  t('OOC 每回合只纠偏一次：重答后再次 turn-stopping 直接放行（不死循环）', () => {
    listeners['agent/turn-stopping']({ agent, turn: 3 });
    assert.equal(sent.length, 1);
  });

  t('OOC 未命中 / 开关关闭 → 不 steer', () => {
    reply = '严谨推导：F = ma';
    listeners['agent/turn-stopping']({ agent, turn: 4 });
    reply = '嘤嘤嘤';
    enabled = false;
    listeners['agent/turn-stopping']({ agent, turn: 5 });
    assert.equal(sent.length, 1);
    enabled = true;
    listeners['agent/turn-stopping']({ agent, turn: 5 });
    assert.equal(sent.length, 2);
  });

  t('OOC 读历史抛错 → 静默放行（不能让回合失败）', () => {
    const broken = { ...agent, session: { deriveMessages: () => { throw new Error('detached'); } } };
    assert.doesNotThrow(() => listeners['agent/turn-stopping']({ agent: broken, turn: 6 }));
    assert.equal(sent.length, 2);
  });
}

// LLM 判定层：和规则层一起挂在 turn-stopping，判本回合最终回答（异步，单独跑）
{
  const listeners = {};
  const ctx = { on: (name, fn) => { listeners[name] = fn; } };
  let reply = '我来给你推导一下';
  let verdict = { reason: '语气不像学霸' };
  let judgeOn = true;
  const calls = [];
  const steered = new Map();
  installOocRules(ctx, {
    enabled: () => true,
    rulesFor: () => ({ preset: 'physicist', forbidPatterns: ['人家'] }),
    steered,
    judge: {
      enabled: () => judgeOn,
      check: async (input) => {
        calls.push(input);
        return typeof verdict === 'function' ? verdict(input) : verdict;
      },
    },
  });
  const sent = [];
  const agent = {
    id: 's1',
    session: { deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: reply }] }] },
    steer: (m) => sent.push(m),
  };
  const stop = (turn, signal = new AbortController().signal) => listeners['agent/turn-stopping']({ agent, turn, signal });

  // ① 规则层没命中 → 判定层判同一条最终回答，越界就在回合关闭前同回合 steer
  await stop(1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reply, '我来给你推导一下');
  assert.equal(calls[0].preset, 'physicist');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].source.summary, 'OOC 纠偏（LLM 判定）');
  assert.ok(steered.has('s1:1'));

  // ② 重答后再进 turn-stopping：本回合已纠偏 → 不再判（不扣费）、不再 steer
  await stop(1);
  assert.equal(calls.length, 1);
  assert.equal(sent.length, 1);

  // ③ 规则层命中 → 规则层纠偏，判定层不调用
  reply = '人家算好啦';
  await stop(2);
  assert.equal(calls.length, 1);
  assert.equal(sent.length, 2);
  assert.match(sent[1].source.summary, /OOC 纠偏：人家/);

  // ④ 判定期间用户点了停止 → 不 steer（否则会变成下一回合的输入）
  reply = '我来给你推导一下';
  const ctl = new AbortController();
  verdict = (input) => {
    ctl.abort({ kind: 'user' });
    assert.equal(input.signal.aborted, true, '判定拿到的是回合的中止信号');
    return { reason: '越界' };
  };
  await stop(3, ctl.signal);
  assert.equal(sent.length, 2);

  // ⑤ 判不越界 / 判定抛错 → 放行；同一回合别的原因再进 turn-stopping 也不重复判
  verdict = null;
  await stop(4);
  await stop(4);
  assert.equal(calls.length, 3, '回合 1、3 各判一次，回合 4 进了两次 turn-stopping 也只判一次');
  verdict = () => { throw new Error('network'); };
  await stop(5);
  assert.equal(sent.length, 2);
  assert.equal(calls.length, 4);

  // ⑥ 判定层开关关闭 → 不调用
  judgeOn = false;
  verdict = { reason: '越界' };
  await stop(6);
  assert.equal(sent.length, 2);
  assert.equal(calls.length, 4);
  passed++;
  console.log('  ✓ OOC LLM 判定层：turn-stopping 里判最终回答、同回合重答；停止 / 已纠偏 / 判过 / 关闭时不再 steer');
}

{
  // 真 apply() + 假宿主：人格槽位名、关系线索走运行时上下文（审计文档 §3.1 / §3.5）
  const listeners = {};
  let cue = '【近期关系线索】最近有点累';
  /** 一个假 agent：section() 像 dsh 一样返回撤销函数；agentPreset 可改（模拟会话改选预设）。 */
  const makeAgent = (id, preset) => {
    const a = {
      id,
      sections: [],
      contexts: [],
      session: { header: { agentPreset: preset } },
      ctx: {
        tools: { restrict: () => () => {} },
        systemPrompt: {
          section: (s) => {
            a.sections.push(s);
            return () => a.sections.splice(a.sections.indexOf(s), 1);
          },
          context: (c) => a.contexts.push(c),
        },
        reflect: { get: (n) => (n === 'memory' ? { recallRelationshipCue: () => cue } : undefined) },
      },
    };
    return a;
  };
  const agent = makeAgent('a1', 'physicist');
  // web-app 自带的 standard 预设：人格来自预设里的 dsh-persona 行（预设作用域），config.personas 里没有它
  const coder = makeAgent('a2', 'standard');
  const byId = { a1: agent, a2: coder };
  const sections = agent.sections;
  const contexts = agent.contexts;
  const host = {
    on: (n, fn) => { (listeners[n] ??= []).push(fn); },
    tools: { register: () => () => {} },
    agents: { list: () => [agent, coder], get: (id) => byId[id] },
    reflect: { get: () => undefined },
  };
  applyCommon(host, { defaultPreset: 'physicist', personas: { physicist: { text: '我是学霸' } }, oocRules: {}, systemApproval: false });
  const personaOf = (a) => a.sections.find((s) => s.name === 'deployment:persona-prefix');
  const selectPreset = (a, preset) => {
    a.session.header.agentPreset = preset;
    for (const fn of listeners['agent-preset/selected'] ?? []) fn(a.id, preset);
  };

  t('人格段用 dsh 官方槽位 deployment:persona-prefix（遮蔽全局 personaPrefix，不再两段并存）', () => {
    const persona = personaOf(agent);
    assert.ok(persona, sections.map((s) => s.name).join(','));
    assert.equal(persona.text(), '我是学霸');
    assert.ok(!sections.some((s) => s.name === 'deployment:persona'));
  });

  t('没有 Aemeath 人格的预设（standard / ptc / minimal / cordis）不占人格槽：不能用空文本遮掉预设自己的人格', () => {
    assert.equal(personaOf(coder), undefined);
    assert.ok(coder.sections.some((s) => s.name === 'aemeath:language'), '语言 / craft 等段照常挂');
  });

  t('会话改选预设（dsh 原地重组、不重建 agent）：人格槽随角色让出 / 重新占上', () => {
    selectPreset(agent, 'standard');
    assert.equal(personaOf(agent), undefined, '切到 standard 后让出槽位');
    selectPreset(agent, 'physicist');
    assert.equal(personaOf(agent)?.text(), '我是学霸', '切回 physicist 后重新占上');
    selectPreset(coder, 'physicist');
    assert.equal(personaOf(coder)?.text(), '我是学霸');
  });

  t('槽位已被同作用域占用（子代理带 persona 覆盖）：保留它，语言 / 关系线索等段照常挂', () => {
    const child = makeAgent('a3', 'physicist');
    const register = child.ctx.systemPrompt.section;
    child.ctx.systemPrompt.section = (s) => {
      if (s.name === 'deployment:persona-prefix') throw new Error('duplicate section "deployment:persona-prefix"');
      return register(s);
    };
    for (const fn of listeners['agent/created'] ?? []) fn({ agent: child });
    assert.equal(personaOf(child), undefined);
    assert.ok(child.sections.some((s) => s.name === 'aemeath:language'));
    assert.ok(child.contexts.some((c) => c.name === 'aemeath:relationship'));
  });

  t('关系线索走 systemPrompt.context（loop 负责去重、压缩后补发），不再手动 pre-step 注入', () => {
    const rel = contexts.find((c) => c.name === 'aemeath:relationship');
    assert.ok(rel);
    assert.equal(rel.interpolate, false, '自由文本里的 {{ 不能让组装失败');
    assert.equal(rel.text(), '【近期关系线索】最近有点累');
    cue = '{{不是变量}} 心情变好了';
    assert.equal(rel.text(), '{{不是变量}} 心情变好了', '每次组装读最新线索');
    assert.equal(listeners['agent/pre-step'], undefined, 'common 不再挂任何 agent/pre-step');
    assert.equal(listeners['agent/turn-stopping']?.length, 1);
  });
}

t('shouldInjectForStep：第一步 / 回合中途有用户新输入才注入；工具循环后续步骤不注入', () => {
  const user = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '那角动量呢？' }] };
  const injected = { role: 'user', source: { kind: 'aemeath-memory' }, content: [{ type: 'text', text: '召回' }] };
  assert.equal(shouldInjectForStep(1, []), true, '第一步照旧（不看有没有用户消息）');
  assert.equal(shouldInjectForStep(3, []), false, '工具循环后续步骤');
  assert.equal(shouldInjectForStep(3, [injected]), false, '插件注入的消息不算用户输入');
  assert.equal(shouldInjectForStep(3, [user]), true, '用户回合中途追问（steer）');
  assert.equal(userTextOf([user, injected]), '那角动量呢？');
});

t('installedDshVersion：报实际装的 dsh 版本（不再写死 0.2.0-rc.2）', () => {
  assert.match(installedDshVersion(), /^\d+\.\d+\.\d+/);
  assert.equal(readSetting({ settings: { get: () => ({ x: 1 }) } }, 'nobody-registered-this'), undefined, '0.1.1 的 ctx.settings.get 兜底已删');
});

t('toolSignal：工具调用被取消 → 请求信号立刻中止；没有取消信号时只按超时', () => {
  const turn = new AbortController();
  const s = toolSignal(turn.signal, 10_000);
  assert.equal(s.aborted, false);
  turn.abort(new Error('user stop'));
  assert.equal(s.aborted, true);
  assert.equal(s.reason.message, 'user stop');
  assert.equal(toolSignal(undefined, 10_000).aborted, false);
});

t('源码里不再有绕过类型检查的裸 steer（as never 会把缺 id/source 的消息送进 loop）', () => {
  for (const { name, src } of pluginIndexes()) {
    assert.doesNotMatch(src, /\.steer\(\{[\s\S]{0,400}?\}\s*as never\)/, name + ' 仍有 steer({...} as never)');
  }
});

t('没有插件把 credentials 写进 inject（headless bundle 禁用了它，写进去整个插件永不激活）', () => {
  let seen = 0;
  for (const { name, src } of pluginIndexes()) {
    const m = src.match(/export const inject = (\[[^\]]*\]|\{[^}]*\})/);
    if (!m) continue;
    seen++;
    assert.doesNotMatch(m[1], /'credentials'/, `${name} 的 inject 含 'credentials'：改用 common 的 resolveCredential 懒取`);
  }
  assert.ok(seen >= 8, '扫描到的 inject 太少');
});

// resolveCredential 是异步的，单独跑
{
  const saved = process.env.AEMEATH_TEST_KEY;
  try {
    delete process.env.AEMEATH_TEST_KEY;
    // 服务在、有值 → 用服务的
    const viaReflect = { reflect: { get: (n) => (n === 'credentials' ? { resolve: async (ref) => ({ value: `stored:${ref.name ?? ref.key ?? 'k'}` }) } : undefined) } };
    assert.match(await resolveCredential(viaReflect, 'AEMEATH_TEST_KEY'), /^stored:/);
    // 服务缺失（headless）→ 环境变量
    process.env.AEMEATH_TEST_KEY = 'from-env';
    assert.equal(await resolveCredential({ reflect: { get: () => undefined } }, 'AEMEATH_TEST_KEY'), 'from-env');
    // 服务在但没存 / 抛错 → 环境变量
    assert.equal(await resolveCredential({ credentials: { resolve: async () => undefined } }, 'AEMEATH_TEST_KEY'), 'from-env');
    assert.equal(await resolveCredential({ credentials: { resolve: async () => { throw new Error('store locked'); } } }, 'AEMEATH_TEST_KEY'), 'from-env');
    // 读服务本身抛（没 inject 的 cordis 属性访问）→ 不冒泡
    const throwing = new Proxy({}, { get() { throw new Error('cannot get property without inject'); } });
    assert.equal(await resolveCredential(throwing, 'AEMEATH_TEST_KEY'), 'from-env');
    delete process.env.AEMEATH_TEST_KEY;
    assert.equal(await resolveCredential({}, 'AEMEATH_TEST_KEY'), '');
  } finally {
    if (saved === undefined) delete process.env.AEMEATH_TEST_KEY;
    else process.env.AEMEATH_TEST_KEY = saved;
  }
  passed++;
  console.log('  ✓ resolveCredential：服务优先，缺失 / 未存 / 抛错时退回环境变量，绝不抛');
}

// fetchWithSsrfGuard 是异步的，单独跑（IP 字面量不需要 DNS，不依赖网络）
{
  const hops = [];
  const fakeFetch = async (url) => {
    hops.push(url);
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:3081/aemeath/api/memory' } });
  };
  const blocked = await fetchWithSsrfGuard('http://93.184.216.34/start', {}, fakeFetch);
  assert.equal(blocked, null, '重定向到回环地址必须被拦下');
  assert.deepEqual(hops, ['http://93.184.216.34/start'], '回环地址不能被真正请求');
  const ok = await fetchWithSsrfGuard('http://93.184.216.34/page', {}, async () => new Response('hi', { status: 200 }));
  assert.equal(await ok.text(), 'hi');
  assert.equal(await fetchWithSsrfGuard('http://127.0.0.1/x', {}, fakeFetch), null);
  passed++;
  console.log('  ✓ web_scraper：重定向的每一跳都校验私网地址');
}

console.log(`\n[ooc-check] ${passed} 项断言全部通过`);
