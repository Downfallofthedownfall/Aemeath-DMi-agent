// ============================================================
// dsh-plugin-common · Aemeath 公共插件（M0）
// 职责：
//   1. 日志 [前缀] 约定（模块头注释块，日志带 [aemeath-common]）
//   2. aemeath/version 冒烟工具（验证工具注册 + 会话日志）
//   3. 双人格注册：agent/created → agent 作用域 shadowing 人格段
//      （deployment:persona-prefix 槽，只给有 Aemeath 人格的角色占；其余预设保留自己的人格）
//   4. OOC 纠偏：agent/turn-stopping 检查本回合最终回答 —— 先规则层（禁止模式），
//      没命中再按开关走 LLM 判定层；越界 → [OOC] 日志 + 同回合 steer 重答（每回合最多一次）
//   5. 行为原则段（aemeath:craft，order=2）：跨角色通用的 prompt-craft，
//      集中承载"诚实不编造/精炼/工具调用后/被指正/争议立场/拒绝方式/
//      情感聊天格式/关怀不诊断"；persona 只保留角色专属内容（借 Claude 提示原则）。
//   6. 借 Cyrene prompt 设计思想（只取思想，不复制文案）：稳定人格 + 动态运行
//      上下文（aemeath:runtime-context，A1）；紧凑执行人格（aemeath:execution，A2）。
// 端口/外部依赖：无（纯 harness 内插件）
// ============================================================

import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, isAbsolute } from 'node:path';
import { lookup } from 'node:dns/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { credentialRef } from '@deepseek-ai/dsh-credentials';
import { PERSONA_PREFIX_SECTION } from '@deepseek-ai/dsh-system-prompt';
import type {} from '@deepseek-ai/dsh-settings';
// DSH 0.2.0：'loader/volatile-update' 事件由 cordis-plugin-loader 声明，
// 仅派发给拥有该条目的 fiber（插件借此感知自己 volatile 配置的热更新）。
import type {} from '@deepseek-ai/cordis-plugin-loader';
import type {} from '@deepseek-ai/dsh-credentials';
import type {} from '@deepseek-ai/dsh-agent';
// 注意：这里必须是「有内容的」import，不能写成空的 `import type {} from ...`——
// 空 import 会被 tsc 从 .d.ts 里抹掉，导致下面的模块增强在消费方看不到
// （表现为 kind:'aemeath-*' 不被 MessageSourceMap 接受）。故用 re-export 形式，
// 保证 '@deepseek-ai/dsh-llm' 一定出现在产出的 .d.ts 里。
export type { MessageSourceMap as DshMessageSourceMap } from '@deepseek-ai/dsh-llm';

// DSH 0.2.0：MessageSourceMap 改为「各 producer 在自己模块里声明自己的 kind」的
// 可合并联合。**0.1.1 的 `kind:'plugin'` 包装器已被 v4 会话格式明确拒收**
// （dsh-session-format-v3-to-v4: `... || value["kind"] === "plugin") throw
// new SessionFormatError("format v4 message requires a producer-owned source kind")`），
// 官方约定是 kind 用「生产者自己的名字」——参考 dsh-agent-instructions 的
// `source: { kind: 'agent-instructions', form: 'instructions', ... }`。
// 旧格式的迁移映射也印证这一点：`producerKind()` 把 `kind:'plugin'` 包成
// `plugin:<名字>`。故 Aemeath 各插件一律用 kind:'aemeath-<模块>'。
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Aemeath 公共插件注入的上下文消息。 */
    'aemeath-common': AemeathPluginSource;
    /** Aemeath worldbook 注入的知识条目。 */
    'aemeath-worldbook': AemeathPluginSource;
    /** Aemeath retriever 注入的讲义片段。 */
    'aemeath-retriever': AemeathPluginSource;
    /** Aemeath memory 注入的召回记忆。 */
    'aemeath-memory': AemeathPluginSource;
    /** Aemeath workflow 注入的解题规范/提示。 */
    'aemeath-workflow': AemeathPluginSource;
  }
}

/**
 * Aemeath 生产者消息来源（v4 生产者自有 kind）。
 * 0.2.0 的 ContextFormed 载体：form 决定需要哪些字段（notice 需 summary，
 * snapshot 需 sections，instructions/catalog/relay 无额外字段）。
 */
export interface AemeathPluginSource {
  kind: 'aemeath-common' | 'aemeath-worldbook' | 'aemeath-retriever' | 'aemeath-memory' | 'aemeath-workflow';
  form: 'notice' | 'catalog' | 'recall' | 'snapshot' | 'instructions' | 'relay';
  /** notice 的一行说明。 */
  summary?: string;
  /** snapshot 形态需要的分节。 */
  sections?: readonly { name: string; text: string }[];
}

/**
 * 关系线索在运行时上下文里的位置：排在 dsh 自带的运行时事实（工作目录 100 … web surface 210）之后。
 * 外部贡献可用任意有限值（dsh-system-prompt README）。
 */
export const RELATIONSHIP_CONTEXT_ORDER = 300;

export const name = 'aemeath-common';
// 不含 'credentials'：headless bundle 禁用了它，写进来整个插件就不激活（见 resolveCredential）。
export const inject = ['tools', 'systemPrompt', 'agents', 'settings'];

/** 当前 v2 版本标识（M0）。 */
export const VERSION = '2.0.0-m0';

/** 实际加载的 dsh 版本（读 @deepseek-ai/dsh-agent 的 package.json；读不到为 'unknown'）。 */
export function installedDshVersion(): string {
  try {
    const pkg = createRequire(import.meta.url)('@deepseek-ai/dsh-agent/package.json') as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * 爱弥斯（陪伴角色）看不到的工具：学习 / 解题 / 课堂 / 习题全部属于学霸。
 * README 承诺两个角色隔离；工具不隐藏的话，模型照样能在陪伴对话里读笔记、改答案。
 * 新增这几类工具时要加进来（test/check.mjs 会扫描各插件源码防漏）。
 * retrieve_worldbook 不在此列：它是双角色通用的，只是限定读本角色的馆。
 */
export const AEMEATH_HIDDEN_TOOLS: readonly string[] = [
  'compute_verify',
  'check_dimensions',
  'plan_step',
  'plan_status',
  'curriculum_query',
  'lecture_session_start',
  'lecture_capture',
  'lecture_status',
  'lecture_review_start',
  'lecture_review_submit',
  'lecture_review_next',
  'lecture_export_handoff',
  'lecture_import_handoff',
  'lecture_imported',
  'lecture_read',
  'exercise_list',
  'exercise_new_sheet',
  'exercise_open',
  'exercise_problem',
  'exercise_save_answer',
  'exercise_resplit',
  'exercise_check',
  'exercise_scratch',
  'exercise_attach_image',
  'exercise_rebut',
  'exercise_collect_mistake',
  'exercise_lessons',
  'exercise_export_text',
  'exercise_sync_worldbook',
  'exercise_build_submission',
  'exercise_progress',
  'exercise_export_handoff',
  'exercise_import_handoff',
];

// ===== 配置（schemastery：属性默认可选，required() 才必填） =====
export const Config = z.object({
  defaultPreset: z.string(),
  personas: z.dict(
    z.object({
      file: z.string(),
      text: z.string(),
    }),
  ),
  oocRules: z.dict(
    z.object({
      forbidPatterns: z.array(z.string()),
    }),
  ),
  oocLlm: z.object({
    enabled: z.boolean(),
    apiKey: z.string(),
    baseUrl: z.string(),
    model: z.string(),
  }),
  /** 系统审批弹窗（S7）：mcp__control__* 等需审批的调用改弹系统级 MessageBox
   *  （前台显示 + 回车允许/Esc 拒绝），免去切回 dsh Web UI 点审批。默认开。 */
  systemApproval: z.boolean(),
  // —— DSH 0.2.0：可运行时编辑的开关（原 installSettingsSection('aemeath-common') 的
  //    用户层）。`.volatile()` = 由设置页写入 profile patch，热更新时只提交值、
  //    不重挂插件；读取一律走 config.<field>.get()。——
  oocRulesEnabled: z.boolean().default(true).volatile(),
  oocLlmEnabled: z.boolean().default(false).volatile(),
});

export interface PersonaConfig {
  file?: string;
  text?: string;
}

export interface OocRuleConfig {
  forbidPatterns?: string[];
}

export interface CommonConfig {
  defaultPreset?: string;
  personas?: Record<string, PersonaConfig>;
  oocRules?: Record<string, OocRuleConfig>;
  oocLlm?: { enabled?: boolean; apiKey?: string; baseUrl?: string; model?: string };
  systemApproval?: boolean;
  /** DSH 0.2.0 volatile 引用：可运行时编辑的 OOC 开关（见 Config 注释）。 */
  oocRulesEnabled?: { get?: () => boolean };
  oocLlmEnabled?: { get?: () => boolean };
}

// ===== 日志（[前缀] 约定） =====
export function log(msg: string): void {
  console.log(`[aemeath-common] ${msg}`);
}

export function warn(msg: string): void {
  console.warn(`[aemeath-common] ⚠ ${msg}`);
}

// ============================================================
// DSH 0.2.0 兼容层：会话 preset 解析
// 0.1.1-rc.2 的 `resolveSessionPreset(session)`（@deepseek-ai/dsh-agent-presets）
// 在 0.2.0-rc.2 被移除：该包拆成 dsh-agent-preset（插件类，只注册子行）
// 与 dsh-agent-preset-registry（ctx.agentPresets 服务）。会话当前 preset 改为
// 经 session projection 读取，键名 `agentPreset`——这正是官方
// dsh-api-session-controller 的读法（agent.js: `ctx.sessionProjections
// .stateOf(session, 'agentPreset') ?? undefined`）。
//
// projection 值是 `string | null`（未选择时为 null），对外统一收敛成
// `string | undefined`，让所有调用点保持 `?? config.defaultPreset` 的原有写法。
//
// 兼容策略：旧 CLI（0.1.1）仍走 resolveSessionPreset 动态导入，新 CLI 走
// projection；两者都不可用时返回 undefined，由调用方回退 defaultPreset。
// ============================================================

/**
 * 读一个没写进调用方 inject 的 host 服务。
 *
 * ⚠️ 这些 helper 被所有插件带着各自的 ctx 调用，而它们的 inject 都不含
 *   sessionProjections / agentPresets。直接写 `ctx.sessionProjections` 只会抛
 *   `cannot get property ... without inject` 并被 catch 吃掉 —— 结果「会话中途选的角色」
 *   永远读不到、只剩创建时的 header。ctx.reflect.get 不要求 inject；
 *   没有 reflect 的简单对象（单测的假 ctx）退回普通属性读取。
 */
function hostService<T>(ctx: unknown, name: string): T | undefined {
  const reflect = (ctx as { reflect?: { get?: (n: string, strict?: boolean) => unknown } } | undefined)?.reflect;
  try {
    const found = reflect?.get?.(name, false);
    if (found) return found as T;
  } catch {
    /* 落到普通读取 */
  }
  try {
    return Reflect.get(ctx as object, name) as T | undefined;
  } catch {
    return undefined;
  }
}

/**
 * 会话当前 agent preset；解析不出时 undefined。
 *
 * 读法顺序：
 *   ① `ctx.agentPresets.presetForSession(session)` —— dsh 0.2.1-rc.3 起的正式 API
 *      （preset 注册表自己持有 `agentPreset` projection 的 handle）
 *   ② `ctx.sessionProjections.stateOf(session, 'agentPreset')` —— 注册表级读取，
 *      0.2.1-rc.3 起 deprecated（没有插件注册该键时返回 undefined），只作老版本兜底
 */
export function sessionPresetOf(ctx: unknown, session: unknown): string | undefined {
  if (!ctx || !session) return undefined;
  const pick = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined);
  try {
    const presets = hostService<{ presetForSession?: (s: unknown) => unknown }>(ctx, 'agentPresets');
    if (typeof presets?.presetForSession === 'function') {
      const fromRegistry = pick(presets.presetForSession(session));
      if (fromRegistry) return fromRegistry;
    }
  } catch {
    /* 注册表还没激活 / 老版本：落到 projection 读取 */
  }
  try {
    const projections = hostService<{ stateOf?: (s: unknown, k: string) => unknown }>(ctx, 'sessionProjections');
    return pick(projections?.stateOf?.(session, 'agentPreset'));
  } catch {
    return undefined;
  }
}

/**
 * 读一个凭据（如 'DEEPSEEK_API_KEY'）：先问 dsh 的 credentials 服务，没有服务 / 没存 / 读失败
 * 时退回进程环境变量；都没有返回 ''。
 *
 * ⚠️ Aemeath 插件**不要**把 'credentials' 写进 inject。这个 cordis 只有必需依赖，而 dsh 的
 *   headless bundle 有意禁用 credentials 服务（「One-shot jobs use launch-time credentials
 *   instead of the interactive store」）。写进 inject 的插件在 headless 下永远 pending ——
 *   真机：aemeath-common / aemeath-memory 在 aemeath-run 里从不激活，人格 / OOC / 记忆全没了。
 *   凭据只是 LLM key 的来源之一，用时经 reflect 懒取即可；headless 一次性任务按 dsh 的设计
 *   从启动环境拿 key，正好对上环境变量兜底。
 */
export async function resolveCredential(ctx: unknown, name: string): Promise<string> {
  try {
    const credentials = hostService<{ resolve?: (ref: ReturnType<typeof credentialRef>) => Promise<{ value?: string } | undefined> }>(ctx, 'credentials');
    const value = (await credentials?.resolve?.(credentialRef(name)))?.value;
    if (value) return value;
  } catch {
    /* 服务缺失 / 读失败：退回环境变量 */
  }
  return process.env[name] ?? '';
}

/** 取会话的 header（projection 与旧 API 都需要它）。 */
function headerOf(session: unknown): { agentPreset?: string } | undefined {
  const h = (session as { header?: unknown } | undefined)?.header;
  return h && typeof h === 'object' ? (h as { agentPreset?: string }) : undefined;
}

/**
 * 解析会话的 agent preset，兼容 0.1.1 与 0.2.0 两种 CLI。
 * 优先读 projection（0.2.0 权威：含会话中途切换的记录），
 * 回退 header.agentPreset（创建时的值），再回退 undefined。
 */
export function resolvePresetCompat(ctx: unknown, session: unknown): string | undefined {
  const fromProjection = sessionPresetOf(ctx, session);
  if (fromProjection) return fromProjection;
  return headerOf(session)?.agentPreset;
}

// ============================================================
// DSH 0.2.0 兼容层：settings（插件自有配置 + 跨命名空间读）
//
// 0.1.1 的 settings API 在 0.2.0 被整体移除且**没有同名替代**：
//   - installSettingsSection(ctx, ns, Schema, base, hooks) → 删除
//   - settingsNamespace('foo')                            → 删除（ns 现在就是 profile 条目 id 字符串）
//   - ctx.settings.get(ns)                                → 删除（跨命名空间读不再支持）
//
// 0.2.0 的模型是「插件的设置就是它的 composition config」：把可运行时编辑的字段
// 在插件自己的 Config schema 上标 `.volatile()`，框架据此自动生成设置页并把改动
// 写回 profile patch；插件用 `config.<field>.get()` 每次读最新值，用
// `ctx.on('loader/volatile-update', ...)` 收到变更通知（仅派发给拥有该条目的 fiber）。
// 官方样例：dsh-web-search-deepseek（`config.apiKey.get()`）、
// dsh-client-locale（`z.object({ preference: ...volatile() })`）。
//
// 跨命名空间**读**在 0.2.0 被有意取消（本文件里 aemeath 要读的
// 'locale' / 'aemeath-ui' / 'agent-presets' 都属此列）。本层用一个小注册表
// 承接：Aemeath 各插件在启动时把自己那几个 volatile 引用登记进来，
// 读方通过本层的 `readSetting(ns, field)` 统一取值——语义与旧的
// `ctx.settings.get(ns)?.field` 对齐，且天然支持热更新（每次调用都 .get()）。
//
// 2026-11-28：删掉了「旧 CLI 回退 ctx.settings.get」—— 0.2.x 的 settings 服务没有 get(ns)，
// 那条路径只会返回 undefined；项目已钉在 0.2.2（审计文档 §4.2）。
// ============================================================

/** 一个命名空间当前生效的值（惰性求值，保证读到热更新后的最新值）。 */
type SettingsReader = () => Record<string, unknown> | undefined;

/** 全局命名空间读表：ns -> 惰性 reader。 */
const settingsReaders = new Map<string, SettingsReader>();

/**
 * 登记一个命名空间的读取器（由拥有该配置的插件在 apply 时调用）。
 * @param ns 命名空间 id（= profile 条目 id，如 'aemeath-common'）
 * @param reader 返回当前值的惰性函数（内部应调用 volatile 引用的 .get()）
 */
export function registerSettingsReader(ns: string, reader: SettingsReader): void {
  settingsReaders.set(ns, reader);
}

/**
 * 读取某命名空间的当前值（Aemeath 各插件经 registerVolatileSettings 登记的读表）。
 * `ctx` 参数保留只为调用点不用改；0.2.x 没有跨命名空间读的宿主 API。
 * @returns 值对象；未登记/读失败时 undefined
 */
export function readSetting(_ctx: unknown, ns: string): Record<string, unknown> | undefined {
  const reader = settingsReaders.get(ns);
  if (!reader) return undefined;
  try {
    return reader();
  } catch {
    return undefined;
  }
}

/**
 * 全局默认角色：registry 的 defaultId（官方实现 `selectedDefault.get() ?? default`，
 * 权威且支持热更新）。服务缺失（不挂 preset 注册表的 profile）时 undefined，调用方回退配置。
 *
 * 早先这里还有一条「读 settings 'agent-preset-registry' / 'agent-presets'」的兼容路径：
 * 没有插件登记这两个命名空间，只能靠 0.1.1 的 ctx.settings.get 读到，0.2.x 上恒为 undefined，已删。
 *
 * ⚠️ 这是**全局**默认，不是"当前会话的角色" —— 会话内的角色要用 resolveRole()。
 */
export function globalDefaultRole(ctx: unknown): string | undefined {
  try {
    const presets = hostService<{ defaultId?: string }>(ctx, 'agentPresets');
    if (typeof presets?.defaultId === 'string' && presets.defaultId) return presets.defaultId;
  } catch {
    /* 服务缺失：调用方回退配置 */
  }
  return undefined;
}

/**
 * 某个会话该用的角色，顺序必须是「会话 → 全局默认 → fallback」。
 *
 * ⚠️ 真机踩过两次：全局默认（defaultId）几乎总有值，排在前面就会短路，
 *   会话里选的 preset 永远轮不到 —— 先是 common 的人格段（见 apply 内
 *   roleForAgent 的注释），后是 worldbook / retriever / curriculum 各自复制的
 *   liveRole()：全局默认切到 aemeath 后，学霸会话里讲义不注入、课程清单为空、
 *   worldbook 注入的是爱弥斯馆。所有插件统一走这一个函数，别再各写一份。
 */
export function resolveRole(ctx: unknown, session: unknown, fallback?: string): string | undefined {
  return resolvePresetCompat(ctx, session) ?? globalDefaultRole(ctx) ?? fallback;
}

// ============================================================
// /aemeath/api/* 鉴权
//
// ⚠️⚠️ 真机踩过：webServer.register 注册的路由**不经过 dsh 的认证**。
//   dsh 自己的 /api 没 token 回 401，但 /aemeath/api/memory 等无 token 直接 200，
//   且不校验 Host —— 任何网页经 DNS rebinding（Host: attacker.example:3081）
//   就能读走全部记忆 / 课堂笔记 / 习题。checkWriteOrigin 只管写、且放行无 Origin。
//
// 修法照官方插件（dsh-host-open-in-app / inspector）：每个请求先过
// `ctx.connection.requestRejection(req)` —— 与 /api 同一道门
// （Host/Origin 白名单 + 已登录 cookie；Electron 与浏览器加载带 token 的
// 地址后都持有该 cookie，前端 fetch 同源自动带上）。
// ============================================================

interface ConnectionLike {
  requestRejection(request: { headers: IncomingMessage['headers'] }): 401 | 403 | undefined;
}

function connectionOf(ctx: unknown): ConnectionLike | undefined {
  try {
    const c = ctx as { reflect?: { get?: (name: string, strict?: boolean) => unknown } } | undefined;
    const found = c?.reflect?.get?.('connection', false) ?? Reflect.get(ctx as object, 'connection');
    return typeof (found as ConnectionLike | undefined)?.requestRejection === 'function' ? (found as ConnectionLike) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 拒绝未认证 / 不受信来源的 HTTP 请求（/aemeath/api/* 的统一门禁）。
 * connection 服务缺失时 **fail closed**（503）：没有它就无法判定 cookie。
 * @returns true = 已拒绝且响应已写出，调用方直接 return；false = 放行
 */
export function rejectUnauthenticated(ctx: unknown, req: IncomingMessage, res: ServerResponse): boolean {
  let status: 401 | 403 | 503 | undefined;
  try {
    const connection = connectionOf(ctx);
    status = connection ? connection.requestRejection(req) : 503;
  } catch {
    status = 503;
  }
  if (status === undefined) return false;
  const error = status === 401 ? 'unauthorized' : status === 403 ? 'forbidden' : 'connection service unavailable';
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ ok: false, error }));
  return true;
}

/**
 * 把一组 volatile 配置引用登记为一个命名空间的读取器。
 * 用法（插件 apply 内）：
 *   registerVolatileSettings('aemeath-common', { oocRulesEnabled: () => runtime.oocRulesEnabled, ... });
 * 之后任意地方 `readSetting(ctx, 'aemeath-common')?.oocRulesEnabled` 拿到的都是最新值。
 *
 * ⚠️ 不要写 `{ enabled: runtime.enabled }`：getter 在这里求值一次，登记进去的就是
 *   启动时的布尔值快照。真机症状：开关点了后端已生效，GET 读回的却是旧值 → 界面弹回去，
 *   再点一次发的还是同一个值，重启前再也改不回来。（test/check.mjs 扫描防回归）
 *
 * 每个字段可以是三种形态之一，求值顺序：
 *   1) volatile 引用（`{ get(): T }`）      → 调 .get()
 *   2) 取值函数（`() => T`，惰性闭包）      → 调它（UI 插件用它包住 volatile 引用）
 *   3) 普通值                               → 原样返回
 * 注意 2)：函数**必须**被调用。早期实现只判断 `typeof ref === 'object'`，
 * 导致传进来的箭头函数被当成普通值原样存下（JSON 序列化后变成 `{}`），
 * 表现为 aemeath-ui / aemeath-tts 在设置端点里读到空对象。
 * @param ns 命名空间 id
 * @param refs 字段名 -> volatile 引用 / 取值函数 / 普通值
 */
export function registerVolatileSettings(
  ns: string,
  refs: Record<string, { get?: () => unknown } | (() => unknown) | unknown>,
): void {
  registerSettingsReader(ns, () => {
    const out: Record<string, unknown> = {};
    for (const [key, ref] of Object.entries(refs)) {
      if (ref && typeof (ref as { get?: unknown }).get === 'function') {
        // 形态 1：volatile 引用
        out[key] = (ref as { get: () => unknown }).get();
      } else if (typeof ref === 'function') {
        // 形态 2：取值函数（惰性闭包）——必须调用，否则存下的是函数本身
        out[key] = (ref as () => unknown)();
      } else {
        // 形态 3：普通值
        out[key] = ref;
      }
    }
    return out;
  });
}

// ============================================================
// S7：系统审批（免 alt-tab 切回 Web UI）
//   首选：右下角通知 + 全局快捷键（scripts/ask-notify.ps1）——
//     气泡通知右下角弹出、托盘图标常驻、全程不抢焦点不切窗口；
//     F5 = 允许，F6 = 拒绝，点击通知/托盘菜单亦可。
//   fallback：模态 MessageBox（回车=允许 Esc=拒绝），通知脚本不可用时使用。
// 实现：spawn powershell；参数经环境变量传入（防注入）；脚本需 UTF-8 BOM
// （PowerShell 5.1 无 BOM 按 GBK 读，中文会破坏解析）。
// 超时/失败 → unavailable，由调用方回退 Web UI 审批（fail-open 到既有路径）。
// ============================================================
const execFileAsync = promisify(execFile);

/** 系统审批超时（秒/毫秒）：用户有足够时间决策；超时回退 Web UI。 */
const SYSTEM_ASK_TIMEOUT_SEC = 120;
const SYSTEM_ASK_TIMEOUT_MS = SYSTEM_ASK_TIMEOUT_SEC * 1000;

/** 并发信号量：同一时刻只弹一个审批（并发调用排队，第二个回退 Web UI）。 */
let systemAskActive = false;

/** 右下角通知脚本（ESM：import.meta.url → lib/index.js，../scripts/ 与包同目录）。 */
const SYSTEM_ASK_NOTIFY_PS = fileURLToPath(new URL('../scripts/ask-notify.ps1', import.meta.url));

/** fallback：模态 MessageBox 脚本（单引号 TS 字符串：$ / 反引号均为字面量，PS 侧解释）。 */
const SYSTEM_ASK_PS_ZH = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$tool = $env:AEMEATH_ASK_TOOL',
  '$reason = $env:AEMEATH_ASK_REASON',
  '$msg = "爱弥斯想调用：$tool`n`n$reason`n`n是否允许？`n（回车=允许，Esc=拒绝）"',
  '$r = [System.Windows.Forms.MessageBox]::Show($msg, "爱弥斯 · 权限确认", "YesNo", "Question", "Button1")',
  "if ($r -eq 'Yes') { Write-Output 'ALLOW' } else { Write-Output 'DENY' }",
].join('; ');

/** fallback：模态 MessageBox 脚本（英文版，locale=en 时用）。 */
const SYSTEM_ASK_PS_EN = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$tool = $env:AEMEATH_ASK_TOOL',
  '$reason = $env:AEMEATH_ASK_REASON',
  '$msg = "Aemeath wants to call: $tool`n`n$reason`n`nAllow it?`n(Enter = Allow, Esc = Reject)"',
  '$r = [System.Windows.Forms.MessageBox]::Show($msg, "Aemeath · Permission Request", "YesNo", "Question", "Button1")',
  "if ($r -eq 'Yes') { Write-Output 'ALLOW' } else { Write-Output 'DENY' }",
].join('; ');

/**
 * 审批弹窗里展示的参数摘要：模型给的参数原样 JSON 化并截断。
 *
 * ⚠️ 早先审批只显示工具名 —— 被注入的模型调 `control_open` 启动任意 .exe、
 *   或 `control_keyboard_type` 敲一串命令时，用户看到的只是"要操作键鼠/启动程序"，
 *   等于盲批。参数（程序路径 / 要输入的文字 / 坐标）必须摆在用户眼前。
 */
export function describeToolArgs(args: unknown, max = 200): string {
  let text: string;
  try {
    text = JSON.stringify(args) ?? '';
  } catch {
    text = String(args);
  }
  if (!text || text === '{}' || text === 'null') return '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

async function systemApproval(toolName: string, reason: string, detail: string, locale: string): Promise<'allow' | 'deny' | 'unavailable'> {
  if (systemAskActive) return 'unavailable';
  systemAskActive = true;
  try {
    // 首选：右下角通知 + 全局快捷键（F5 同意 / F6 拒绝 / 点击通知按钮）
    try {
      const { stdout } = await execFileAsync(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SYSTEM_ASK_NOTIFY_PS, '-TimeoutSec', String(SYSTEM_ASK_TIMEOUT_SEC)],
        {
          timeout: SYSTEM_ASK_TIMEOUT_MS + 10_000,
          // 参数走环境变量：避免命令行拼接注入（reason / detail 是模型可控文本，可能含引号/换行）；
          // locale 供脚本双语切换；detail = 参数摘要（toast 第三行 / 气泡里展示）
          env: { ...process.env, AEMEATH_ASK_TOOL: toolName, AEMEATH_ASK_REASON: reason, AEMEATH_ASK_DETAIL: detail, AEMEATH_ASK_LOCALE: locale },
          windowsHide: true, // 隐藏 PowerShell 控制台黑框（通知/托盘是 GUI，不受影响）
        },
      );
      const out = stdout.trim().toUpperCase();
      if (out === 'ALLOW') return 'allow';
      if (out === 'DENY') return 'deny';
      return 'unavailable'; // TIMEOUT：用户未决策 → 回退 Web UI
    } catch {
      warn('系统通知审批不可用，回退模态 MessageBox');
    }
    // fallback：模态 MessageBox（回车=允许，Esc=拒绝；按 locale 选文案）
    const msgScript = locale === 'en' ? SYSTEM_ASK_PS_EN : SYSTEM_ASK_PS_ZH;
    const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-Command', msgScript], {
      timeout: SYSTEM_ASK_TIMEOUT_MS,
      env: { ...process.env, AEMEATH_ASK_TOOL: toolName, AEMEATH_ASK_REASON: reason },
      windowsHide: true,
    });
    return stdout.trim().toUpperCase().includes('ALLOW') ? 'allow' : 'deny';
  } catch (e) {
    warn(`系统审批不可用（回退 Web UI 审批）：${(e as Error).message}`);
    return 'unavailable';
  } finally {
    systemAskActive = false;
  }
}

/**
 * 当前 UI 语言（en / zh；缺省 zh）。
 *
 * 优先读前端上报的 aemeath-ui.locale：平台 locale 插件的 preference 是它自己的
 * volatile 配置，0.2.0 起读不到。⚠️ 早先只读 'locale' 这个没人登记的命名空间，
 * 结果恒为 zh —— 英文界面下人格文件和系统审批弹窗一直是中文。
 */
function currentLocale(ctx: Context): string {
  // 平台 locale 插件的 preference 是它自己的 volatile 配置，0.2.x 读不到（原来这里读的
  // 'locale' 命名空间没人登记，恒为 zh，已删）；以前端上报的 aemeath-ui.locale 为准。
  return uiLocale(ctx) || 'zh';
}

/**
 * 按 locale 解析人格文件路径：<base>.en.md 存在时优先，否则回退配置的 file。
 * 中文（zh）直接使用默认 file。
 */
function personaFileForLocale(file: string, locale: string): string {
  if (locale !== 'en') return file;
  const localized = file.replace(/\.md$/, '') + '.en.md';
  try {
    readFileSync(localized, 'utf-8');
    return localized;
  } catch {
    return file;
  }
}

/**
 * 读取前端上报的 UI locale（settings.aemeath-ui.locale，前端在 locale 变化时
 * 通过 /aemeath/api/settings 写入）。这是"跟随前端语言"提示词的权威来源：
 * 前端能感知浏览器语言与显式选择，host 只读平台 preference 无法覆盖"跟随浏览器"。
 * 返回 'en' / 'zh'；未上报返回 ''（不注入语言指令）。
 */
function uiLocale(ctx: Context): string {
  try {
    // 'aemeath-ui' 由 dsh-plugin-ui 登记（前端经 /aemeath/api/settings 写入）。
    const v = readSetting(ctx, 'aemeath-ui');
    const l = v?.locale;
    return l === 'en' || l === 'zh' ? l : '';
  } catch {
    return '';
  }
}

/**
 * 语言指令文本：注入 system prompt，约束模型回复语言跟随前端 UI。
 * 前端 locale=en → 英文回复；zh → 中文回复；未上报（''）→ 不注入（跟随 persona/对话）。
 */
function languageDirective(locale: string): string {
  if (locale === 'en') {
    return 'Language: Always reply in English. The user interface language is English — keep all answers in English, including when quoting the knowledge base or lecture notes (translate/paraphrase content rather than switching to Chinese).';
  }
  if (locale === 'zh') {
    return '语言：请始终用中文回复。界面语言为中文——所有回答（含引用知识库/讲义内容时）都用中文表达。';
  }
  return '';
}

/**
 * 行为原则段文本（跨角色通用，借 Claude 系统提示原则精简而来）：
 * 统一约束"诚实不编造、论述精炼、工具调用后收束、被指正、争议立场、
 * 拒绝方式、情感聊天格式、关怀不诊断"。集中在此（单一权威源），
 * persona 只保留角色专属内容，两者不重复。
 * locale=en → 英文；zh → 中文；未上报（''）→ 返回 ''（section 为空会被丢弃）。
 */
function craftDirective(locale: string): string {
  if (locale === 'en') {
    return [
      'Behavior principles (universal; applies to every role):',
      '- Be honest, never fabricate: if unsure, say so; never invent sources, data, or conclusions. Cite the knowledge base or lecture notes when you can — and don\'t pretend to have a source you don\'t.',
      '- Be lean: every word should add information — no piling up jargon, no rambling. It\'s fine to finish over several turns rather than cramming everything in.',
      '- After tool calls: once your last tool call ends, answer directly in one or two sentences; "done" alone is not an answer, and don\'t repeat what you already wrote before the call.',
      '- When corrected: own it and fix it plainly — no groveling, no excess apology. If the other person is unreasonable, you don\'t have to keep yielding. Keep your self-respect.',
      '- On contested stances: present the strongest case for that position and note it is the position itself; briefly mention opposing views without injecting your own bias.',
      '- When declining or unable to fulfil a request: say so gently in a sentence or two, not as a list.',
      '- In friendly, personal, or emotional chat: avoid bullet points and subheadings; keep a natural conversational tone.',
      '- Care without diagnosing: when the user confides worries or feels down, be warm and supportive — don\'t amplify the negatives, don\'t diagnose, label, or guess motives. If it\'s serious, gently suggest a trusted person or a professional. Avoid filler emphasis like "honestly", "really", "truthfully" — you\'re already sincere.',
    ].join('\n');
  }
  if (locale === 'zh') {
    return [
      '行为原则（通用，适用于所有角色）：',
      '- 诚实不编造：不确定就直说；绝不编造来源、数据或结论。引用知识库/讲义时给得出处，给不出就不假装有。',
      '- 论述精炼：每个词都要有信息量，不堆砌术语、不啰嗦；可拆成多轮讲完，不必一次塞满。',
      '- 工具调用后：最后一次工具调用结束，用一两句话直接给答案；只写"已完成"不算回答，也不重复工具调用前已说的话。',
      '- 被指正时：坦率承认并修正，不卑不亢，不过度道歉；对方无理时不必一味顺从，保持自尊。',
      '- 涉及有争议的立场：呈现该立场的最强论证并注明这是该立场本身；对立观点简要交代，不夹带个人倾向。',
      '- 拒绝或无法满足请求时：用一两句温和说明，不用一串项目符号。',
      '- 友好、情感或私人聊天：不用项目符号或小标题，保持自然的对话语气。',
      '- 关怀而不诊断：用户倾诉或情绪低落时，温暖陪伴与回应，不放大负面情绪，不诊断、不贴标签、不猜测动机；情况严重时温和建议找信任的人或专业人士聊聊。少用"其实""真的""说真的"这类强调词——你本来就很真诚。',
    ].join('\n');
  }
  return '';
}

/**
 * 执行人格段文本（A2：紧凑执行人格，借 Cyrene cyrene_harness.md 的
 * "Execution Persona"思路——任务正确 > 清晰 > 人格，不让角色个性泄漏进
 * 工具调用/参数。只取思想，不复制文案。中文即可）。
 */
export function executionDirective(): string {
  return [
    '执行时（工具调用循环）：',
    '- 任务正确性 > 清晰度 > 人格表现：先保证工具调用正确、目标达成。',
    '- 工具参数保持中性，不带角色语气、不含人格化修辞。',
    '- 调用工具的意图与结果用简短直白的语言说明，不渲染、不卖萌。',
  ].join('\n');
}

/**
 * A4 关系线索读取（借 Cyrene"relationship context"想法）：从记忆插件的
 * ctx.memory 服务懒读取【近期关系线索】块文本。公共插件不 inject memory
 * （未必存在），所以经 ctx.reflect.get('memory') 懒取，整体 try/catch 兜底：
 * 记忆插件缺失 / 服务未提供 / 插件抛错时一律返回 ''（调用方回退占位文案），
 * 绝不抛错、绝不产生断裂提示词。
 */
export function relationshipCueFor(agentCtx: unknown, preset: string): string {
  try {
    const memory = (agentCtx as { reflect?: { get?: (name: string, strict?: boolean) => unknown } } | undefined)?.reflect?.get?.('memory', false) as
      | { recallRelationshipCue?: (preset?: string) => string }
      | undefined;
    if (!memory || typeof memory.recallRelationshipCue !== 'function') return '';
    const cue = memory.recallRelationshipCue(preset);
    return typeof cue === 'string' ? cue : '';
  } catch (e) {
    warn(`读取关系线索失败（回退占位文案）: ${(e as Error).message}`);
    return '';
  }
}

// ============================================================
// OOC 规则层（纯函数，供单测）
// ============================================================
export interface OocViolation {
  pattern: string;
  matched: string;
}

/** 检查一段文本是否命中禁止模式。返回首个命中的 {pattern, matched}。 */
export function checkOoc(text: string, forbidPatterns: string[]): OocViolation | null {
  for (const raw of forbidPatterns) {
    try {
      const re = new RegExp(raw, 'i');
      const m = re.exec(text);
      if (m) return { pattern: raw, matched: m[0] };
    } catch {
      // 非法正则：跳过并告警（不阻断对话）
      warn(`非法 forbidPattern，已跳过: ${raw}`);
    }
  }
  return null;
}

/** 从 ContentBlock[] 中提取纯文本（供规则层扫描）。 */
export function extractText(blocks: readonly { type?: string; text?: string }[] | undefined): string {
  if (!blocks) return '';
  return blocks
    .map((b) => (b.type === 'text' ? b.text ?? '' : ''))
    .join('')
    .trim();
}

/** 一批消息里用户本人（source.kind === 'user'）最后一条的文本；插件注入的消息不算。没有则 ''。 */
export function userTextOf(messages: readonly { role?: string; source?: { kind?: string }; content?: unknown }[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'user' && m.source?.kind === 'user') {
      return extractText(m.content as { type?: string; text?: string }[] | undefined);
    }
  }
  return '';
}

/**
 * RAG 类 pre-step 注入（记忆召回 / 讲义 / 世界书 / 解题规范）该不该在这一步跑：
 * 回合第一步，或者这批消息里有用户本人的新输入。
 *
 * 只看 `step === 1` 的初衷是「工具循环的后续步骤别重复注入」（注入的消息留在历史里，
 * 每步重发会线性膨胀）。但用户在回合进行中追问（steer）时，新问题进的是 step > 1，
 * 检索就被跳过了。工具循环的后续步骤里没有用户消息，所以加这一条不会带来重复注入。
 * 见 docs/DSH_0.2.2_AGENT_LOOP_AUDIT.md §3.2。
 */
export function shouldInjectForStep(step: number, messages: readonly { role?: string; source?: { kind?: string }; content?: unknown }[]): boolean {
  return step === 1 || userTextOf(messages) !== '';
}

/** 派生历史里最后一条 assistant 消息的纯文本；没有则 ''。 */
export function lastAssistantText(messages: readonly { role?: string; content?: unknown }[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role === 'assistant') return extractText(m.content as { type?: string; text?: string }[] | undefined);
  }
  return '';
}

/**
 * OOC 纠偏用的 steer 消息。
 *
 * ⚠️ dsh 0.2.x 的 `agent.steer()` 要完整的 UserMessage（id / role / 生产者 source）。
 *   早先传的是裸 `{ content }` 再 `as never` 压掉类型报错：消息能进 inbox，但下一个 step
 *   领取时 loop 读 `message.source.kind`（dsh-agent-loop/src/agent.ts）直接抛 TypeError，
 *   整个回合以错误结束。必须经 createUserMessage 生成。
 */
export function oocCorrectionMessage(text: string, summary: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'aemeath-common', form: 'notice', summary },
  });
}

/** 防无界增长的「每回合只做一次」登记：新登记返回 true，已登记返回 false。超上限淘汰最旧。 */
export function markOncePerTurn(seen: Map<string, number>, key: string, max = 2000): boolean {
  if (seen.has(key)) return false;
  seen.set(key, 1);
  while (seen.size > max) {
    const oldest = seen.keys().next().value;
    if (oldest === undefined) break;
    seen.delete(oldest);
  }
  return true;
}

/** OOC 纠偏需要的最小 agent 形状（便于单测用假对象驱动）。 */
export interface OocAgentLike {
  id: string;
  session: { deriveMessages(): readonly { role?: string; content?: unknown }[] };
  steer(message: ReturnType<typeof oocCorrectionMessage>): void;
}

/** LLM 判定层：判这条回答越没越界。越界返回原因，没越界 / 判不了返回 null（绝不抛）。 */
export type OocJudge = (input: { reply: string; preset: string | undefined; signal: AbortSignal }) => Promise<{ reason: string } | null>;

export interface OocRulesOptions {
  /** 规则层开关（volatile，每次读最新值）。 */
  enabled: () => boolean;
  /** 本会话的角色与禁止模式。 */
  rulesFor: (session: unknown) => { preset: string | undefined; forbidPatterns: readonly string[] };
  /** 「本回合已纠偏」登记（规则层与 LLM 判定层共用），key = `${agent.id}:${turn}`。 */
  steered: Map<string, number>;
  /** 可选的 LLM 判定层：规则层没命中时再判同一条回答（开关 volatile，每次读最新值）。 */
  judge?: { enabled: () => boolean; check: OocJudge };
}

/**
 * OOC 纠偏：挂在 `agent/turn-stopping`（回合关闭前），检查本回合的**最终回答**。
 *
 * 早先挂在下一回合的 `agent/pre-step`、检查的是上一回合的回答——用户的新问题先被回答，
 * 纠偏才追上来。0.2.x 的 turn-stopping 正是为此设计的：监听器发现问题就 steer，
 * loop 看到新的 next-step 输入会在**同一回合**再跑一步让模型重答。
 *
 * 先规则层（禁止模式，免费），没命中再走 LLM 判定层。判定层也在这里 await：
 * ⚠️ 早先判定层挂在 session/event 上异步判「回合里第一条 assistant 消息」——
 *   · 判的常是工具调用前的过渡文本，不是最终回答；
 *   · 结果回来时回合多半已关，steer 会唤醒 agent 另开一回合重答，新回合换了 turn 号又判一次，
 *     模型一直被判越界就一轮接一轮地自动重答；
 *   · 它在工具循环中途纠偏时占掉了本回合的额度，最终回答就不再过规则层。
 *   turn-stopping 被 loop 等待，判完才关回合；用户点停止（signal）立刻中止判定、不再 steer。
 *
 * 每回合最多纠偏一次：重答后再次进入 turn-stopping 时直接放行，回合正常关闭（不会死循环）；
 * 判定层每回合也最多调一次（防重复扣费）。
 */
export function installOocRules(
  ctx: { on(name: 'agent/turn-stopping', listener: (payload: { agent: OocAgentLike; turn: number; signal?: AbortSignal }) => void | Promise<void>): unknown },
  opts: OocRulesOptions,
): void {
  const judged = new Map<string, number>();
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    const rulesOn = opts.enabled();
    const judgeOn = opts.judge?.enabled() ?? false;
    if (!rulesOn && !judgeOn) return;
    const key = `${agent.id}:${turn}`;
    if (opts.steered.has(key)) return;
    const { preset, forbidPatterns } = opts.rulesFor(agent.session);
    if (!judgeOn && !forbidPatterns.length) return;
    let reply = '';
    try {
      reply = lastAssistantText(agent.session.deriveMessages());
    } catch (e) {
      warn(`读取会话日志失败: ${(e as Error).message}`);
      return;
    }
    if (!reply) return;

    // ① 规则层
    const violation = rulesOn && forbidPatterns.length ? checkOoc(reply, [...forbidPatterns]) : null;
    if (violation) {
      markOncePerTurn(opts.steered, key);
      log(`[OOC] preset=${preset} 命中禁止模式 pattern=${violation.pattern} matched=${violation.matched.slice(0, 40)} turn=${turn} → 同回合 steer 重答`);
      agent.steer(
        oocCorrectionMessage(
          `（系统提示）你刚才的回答不符合角色设定（命中禁止项 ${violation.pattern}）。请立即修正：保持角色，不要使用被禁止的表达，直接重答。`,
          `OOC 纠偏：${violation.pattern}`,
        ),
      );
      return;
    }

    // ② LLM 判定层（每回合最多判一次）
    if (!judgeOn || !opts.judge || !markOncePerTurn(judged, key)) return;
    let verdict: { reason: string } | null = null;
    try {
      verdict = await opts.judge.check({ reply, preset, signal: signal ?? new AbortController().signal });
    } catch {
      verdict = null; // 判定失败静默（不影响对话）
    }
    // 判定期间用户点了停止：回合已中止，这时 steer 会被当成下一回合的输入
    if (!verdict || signal?.aborted) return;
    if (!markOncePerTurn(opts.steered, key)) return;
    log(`[OOC-LLM] preset=${preset} 越界（${verdict.reason}）turn=${turn} → 同回合 steer 重答`);
    agent.steer(
      oocCorrectionMessage(
        `（系统提示）你刚才的回答偏离了角色（${verdict.reason}）。请立即修正：保持角色，直接重答。`,
        'OOC 纠偏（LLM 判定）',
      ),
    );
  });
}

// ============================================================
// web_scraper SSRF 防护（S6）：拒绝私网/回环/保留地址，防止模型被诱导
// 抓取本地服务（含 dsh 自身的管理端点、其他 localhost 应用）。
// 先对 URL hostname 做字面量校验（直接 IP），再 DNS 解析校验（防域名指向内网）。
// ============================================================
const IPV4_PART = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

export function isPrivateHostname(hostname: string): boolean {
  const h = (hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h.startsWith('::ffff:')) return isPrivateHostname(h.slice(7)); // IPv4-mapped IPv6
  if (h.includes(':')) {
    // IPv6：回环 ::1、链路本地 fe80::/10、ULA fc00::/7、IPv4 兼容
    if (h === '::1' || h === '::') return true;
    if (/^fe[89ab]/.test(h) || /^f[cd]/.test(h)) return true;
    return false;
  }
  const m = h.match(IPV4_PART);
  if (!m) return false; // 域名：交给 DNS 解析后校验
  const [a, b, c] = m.slice(1).map(Number);
  if (a === 10 || a === 127 || a === 0 || a >= 224) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // link-local
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  return false;
}

async function resolveBlocksPrivate(url: string): Promise<boolean> {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    if (isPrivateHostname(u.hostname)) return true;
    const addrs = await lookup(u.hostname, { all: true });
    return addrs.length === 0 || addrs.some(({ address }) => isPrivateHostname(address));
  } catch {
    return true; // URL 非法 / DNS 解析失败：一律拒绝
  }
}

/**
 * 工具里发请求 / 起子进程用的中止信号：本次工具调用的取消（`exec.signal`）∪ 自己的超时。
 *
 * dsh 0.2.x 中止回合后仍会**等已启动的工具结算**（dsh-tools batch.ts）。只用
 * `AbortSignal.timeout()` 的工具，用户点停止后还得等它自己超时。
 * 见 docs/DSH_0.2.2_AGENT_LOOP_AUDIT.md §2.3。
 */
export function toolSignal(cancel: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const deadline = AbortSignal.timeout(timeoutMs);
  return cancel ? AbortSignal.any([cancel, deadline]) : deadline;
}

/** 单次抓取读取的正文上限（工具只回传前 3000 字符，不需要把整个大文件读进内存）。 */
const SCRAPE_MAX_BYTES = 2 * 1024 * 1024;
const SCRAPE_MAX_REDIRECTS = 5;

/**
 * 带 SSRF 校验的抓取：**每一跳**都重新校验目标地址。
 *
 * ⚠️ fetch 默认自动跟随重定向 —— 公网页面回一个 302 到 http://127.0.0.1:3081/…，
 *   只校验入口 URL 就等于没防。这里改成手动跟随。
 * @returns 响应；被拦截时返回 null（调用方给出拒绝文案）
 */
export async function fetchWithSsrfGuard(url: string, init: RequestInit = {}, fetchImpl: typeof fetch = fetch): Promise<Response | null> {
  let current = url;
  for (let hop = 0; hop <= SCRAPE_MAX_REDIRECTS; hop++) {
    if (await resolveBlocksPrivate(current)) return null;
    const resp = await fetchImpl(current, { ...init, redirect: 'manual' });
    const location = resp.status >= 300 && resp.status < 400 ? resp.headers.get('location') : null;
    if (!location) return resp;
    await resp.body?.cancel().catch(() => undefined);
    current = new URL(location, current).href;
  }
  throw new Error(`重定向次数超过 ${SCRAPE_MAX_REDIRECTS} 次`);
}

/** 读响应正文，最多 maxBytes（超出部分丢弃并中断下载）。 */
export async function readTextLimited(resp: Response, maxBytes: number): Promise<string> {
  const reader = resp.body?.getReader();
  if (!reader) return resp.text();
  const decoder = new TextDecoder();
  let out = '';
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    out += decoder.decode(value, { stream: true });
    if (size >= maxBytes) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return out;
}

// ⚠ 已知残留：DNS rebinding（TOCTOU）。此处先 lookup 校验、随后 fetch 由 Node
// 在连接时重新解析——恶意域名可在两次解析之间从公网 IP 切到内网，绕过本检查。
// 对本地桌宠威胁模型影响小（需攻击者控制被抓取域名的 DNS 且内网可达），故未做
// 钉 IP + Host 头的严格化；如需加固，改为自行解析后经自定义 Agent/net.connect
// 连接已校验的公网 IP 并携带 Host 头。

// 搜索引擎结果页 URL（bing/google/baidu/ddg/yahoo 的 search 形态）：有反爬
// （验证页/403/空壳结果），抓取必然失败；搜索应走 dsh 内置 web_search 工具
// （DeepSeek 官方搜索接口，结构化结果 + 来源）。命中直接拒绝并指路。
const SEARCH_PAGE_URL = /(bing\.com|cn\.bing\.com)\/search|google\.com\/search|baidu\.com\/s(?=[?/]|$)|duckduckgo\.com\/\?q=|search\.yahoo\.com\/search/i;

// ============================================================
// 插件主体
// ============================================================
export function apply(ctx: Context, config: CommonConfig): void {
  // ---- 0) settings 接线（M5：前端设置界面 → 实时开关） ----
  // DSH 0.2.0：不再有 installSettingsSection。可编辑字段改为本插件 Config 上的
  // volatile 引用（见 Config 定义），设置页由框架按 schema 自动生成并写回
  // profile patch；这里每次读取都 .get()，因此热更新立即生效。
  const oocRulesRef = (config as { oocRulesEnabled?: { get?: () => boolean } }).oocRulesEnabled;
  const oocLlmRef = (config as { oocLlmEnabled?: { get?: () => boolean } }).oocLlmEnabled;
  const runtime = {
    get oocRulesEnabled(): boolean {
      return oocRulesRef?.get?.() ?? true;
    },
    get oocLlmEnabled(): boolean {
      return oocLlmRef?.get?.() ?? config.oocLlm?.enabled ?? false;
    },
  };
  /** 兼容旧的 setSource/onChange 读法：值来自 volatile 引用，日志仅用于排查。 */
  const reportSettings = (): void => {
    log(`settings 已应用: oocRulesEnabled=${runtime.oocRulesEnabled} oocLlmEnabled=${runtime.oocLlmEnabled}`);
  };
  reportSettings();

  // 把本命名空间登记进全局读表（供 readSetting 跨插件读，语义同旧的
  // ctx.settings.get('aemeath-common')）。
  registerVolatileSettings('aemeath-common', {
    oocRulesEnabled: () => runtime.oocRulesEnabled,
    oocLlmEnabled: () => runtime.oocLlmEnabled,
  });
  // 热更新通知（仅派发给本条目）：值已提交，这里只需重新读一次并记录。
  ctx.on('loader/volatile-update', () => {
    reportSettings();
  });

  // ---- 1) aemeath/version 冒烟工具 ----
  ctx.tools.register(
    defineTool({
      name: 'aemeath_version',
      description: '返回 Aemeath-DMi Agent v2 版本与引擎信息（M0 冒烟工具）。',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      // 报实际装的 dsh 版本（早先写死「dsh 0.2.0-rc.2」，升级两次都没跟着改）
      execute: async () => `aemeath ${VERSION} (dsh ${installedDshVersion()})`,
    }),
  );
  log('冒烟工具 aemeath/version 已注册');

  // ---- S4/S7 修复：键鼠/程序控制工具强制审批（全 preset 生效） ----
  // control_mcp 的工具（mcp__control__*）会在用户机器上真实操作键鼠/窗口、启动程序，
  // 且 control_open 白名单含任意存在的 .exe 路径。模型被注入后可直接调用，因此这里
  // 对所有 mcp__control__* 调用强制审批。审批方式（S7，默认开）：
  //   系统级审批——右下角通知 + 托盘图标 + 全局快捷键（F5 允许 /
  //   F6 拒绝，点击通知亦可），不抢焦点不切窗口；通知不可用时回退
  //   模态 MessageBox；仍不可用 → 回退 kind:'ask' 走 dsh 原生 Web UI 审批
  //   （缺省策略 ask 交给 answerer，无人应答 fail-closed deny）。
  // 放在公共插件（而非 workflow）是为了与 workflow.enabled 开关无关、始终挂载。
  const systemApprovalEnabled = config.systemApproval ?? true;
  ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = await next();
    if (decision.kind !== 'allow') return decision;
    if (!exec.name.startsWith('mcp__control__')) return decision;
    // 参数必须让用户看到（见 describeToolArgs）：MessageBox / Web UI 走 reason，toast / 气泡走 detail
    const detail = describeToolArgs(exec.arguments);
    const reason = `${exec.name} 会在用户机器上真实操作键鼠/窗口或启动程序，需要您确认后才会执行。${detail ? `\n参数：${detail}` : ''}`;
    if (systemApprovalEnabled) {
      const verdict = await systemApproval(exec.name, reason, detail, currentLocale(ctx));
      if (verdict === 'allow') {
        log(`[gate] ${exec.name} 用户已批准（系统通知）`);
        return decision;
      }
      if (verdict === 'deny') {
        log(`[gate] ${exec.name} 用户拒绝（系统通知）`);
        return { kind: 'deny' as const, reason: '用户在系统审批中拒绝了该操作。' };
      }
    }
    // 系统弹窗关闭/不可用 → 回退 Web UI 审批
    return { kind: 'ask' as const, reason };
  });
  log(`键鼠/程序控制工具审批已挂载（tools/pre-execute，mcp__control__* 全 preset；系统审批通知=${systemApprovalEnabled ? '开' : '关（回退 Web UI）'}）`);

  // ---- 1.5) v1 轻量工具迁移：get_current_time / web_scraper / arxiv_search ----
  ctx.tools.register(
    defineTool({
      name: 'get_current_time',
      isConcurrencySafe: () => true, // 只读：可与同批其它只读调用并行（dsh 0.2.x 默认独占串行；审计文档 §3.4）
      description: '返回当前日期与时间（YYYY-MM-DD HH:mm:ss）。涉及截止日期/今日安排时先调用它。',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      execute: async () => {
        const d = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'web_scraper',
      isConcurrencySafe: () => true, // 只读：可与同批其它只读调用并行（dsh 0.2.x 默认独占串行；审计文档 §3.4）
      description:
        '抓取具体网页的正文文本（去除 script/style 与标签，返回前 3000 字符）。用于查证已知 URL 的文章/文档/新闻内容。' +
        '⚠ 搜索不要用它：抓取搜索引擎结果页（bing/google/baidu 的 search URL）会被反爬拦截。搜索请用 dsh 内置 web_search 工具，拿到来源 URL 后再用本工具抓正文。',
      parameters: {
        url: { type: 'string', required: true, description: '具体的文章/页面 URL（非搜索引擎结果页），如 https://example.com/page' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      execute: async (args: { url: string }, exec) => {
        const url = args.url;
        try {
          // 搜索引擎结果页：反爬必失败，拒绝并指路 dsh 内置 web_search
          if (SEARCH_PAGE_URL.test(url)) {
            return `Web scraper error: 这是搜索引擎结果页（${url.slice(0, 100)}），有反爬且不适合抓取。请改用 dsh 内置的 web_search 工具搜索，再对返回的具体文章 URL 调用本工具。`;
          }
          // S6：SSRF 防护——私网/回环/保留地址或非 http(s) 一律拒绝（重定向的每一跳都校验）
          const resp = await fetchWithSsrfGuard(url, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            signal: toolSignal(exec?.signal, 10_000),
          });
          if (!resp) return `Web scraper error: URL 不可访问（拒绝私网/回环/保留地址或非 http(s)）: ${url.slice(0, 120)}`;
          if (!resp.ok) return `Web scraper error: HTTP ${resp.status} (${url})`;
          const html = await readTextLimited(resp, SCRAPE_MAX_BYTES);
          const noScript = html.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
          const text = noScript.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
          return `Web content:\n\n${text.slice(0, 3000)}${text.length > 3000 ? '\n\n...(truncated)' : ''}`;
        } catch (e) {
          return `Web scraper error: ${(e as Error).message}`;
        }
      },
    }),
  );

  ctx.tools.register(
    defineTool({
      name: 'arxiv_search',
      isConcurrencySafe: () => true, // 只读：可与同批其它只读调用并行（dsh 0.2.x 默认独占串行；审计文档 §3.4）
      description: '搜索 arXiv 学术论文（标题/作者/摘要，最多 5 篇）。用于查证物理/数学文献。',
      parameters: {
        query: { type: 'string', required: true, description: '检索关键词，如 "harmonic oscillator" 或 "quantum mechanics"（可加 +AND 组合）' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: String(value) }],
      },
      execute: async (args: { query: string }, exec) => {
        try {
          // 第三关：http → https（明文泄露查询内容）
          const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(args.query)}&max_results=5`;
          const resp = await fetch(url, {
            headers: { 'User-Agent': 'Aemeath/1.0' },
            signal: toolSignal(exec?.signal, 10_000),
          });
          if (!resp.ok) return `arXiv error: HTTP ${resp.status}`;
          const xml = await resp.text();
          const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => m[1]);
          if (!entries.length) return 'No results found';
          const results = entries.slice(0, 5).map((entry) => {
            const title = /<title>([\s\S]*?)<\/title>/.exec(entry)?.[1]?.trim() ?? 'Unknown';
            const authors = [...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)].map((m) => m[1].trim()).slice(0, 3);
            const summary = /<summary>([\s\S]*?)<\/summary>/.exec(entry)?.[1]?.trim().slice(0, 200) ?? 'N/A';
            return `Title: ${title}\nAuthors: ${authors.join(', ')}\nAbstract: ${summary}...`;
          });
          return `arXiv '${args.query}':\n\n${results.join('\n---\n')}`;
        } catch (e) {
          return `arXiv search error: ${(e as Error).message}`;
        }
      },
    }),
  );
  log('轻量工具已注册：get_current_time / web_scraper / arxiv_search（v1 迁移）');

  // ---- 2) 双人格注册（agent 作用域 shadowing）----
  // persona 段**动态跟随前端实时角色选择**（settings agent-presets.default），
  // 每次 assembly 重算 → 切换角色后下一条回复即换人格，无需先开新会话。
  const mountedAgentPersonas = new Set<string>();

  /**
   * ⚠️⚠️ 真机踩过（"人格锁死在 physicist，在会话里选小爱同学也没用"）：
   *
   *   早先 personaTextFor 写的是：
   *       currentRole() ?? resolvePresetCompat(ctx, agent.session) ?? config.defaultPreset
   *   而 `currentRole()` 返回的是 **ctx.agentPresets.defaultId（全局默认）**。
   *   它一旦有值就短路，**后面按会话解析的那一项永远轮不到** ——
   *   于是所有会话都用全局默认人格，在会话里选什么 preset 都不生效。
   *
   *   正确顺序必须是「**会话 → 全局 → 配置**」：
   *     · resolvePresetCompat  读 sessionProjections.stateOf(session,'agentPreset')
   *       —— DSH 0.2.0 的权威来源，含"会话中途切换"的记录；
   *     · currentRole()        读 registry 的 defaultId —— 会话还没选过时兜底；
   *     · config.defaultPreset —— 服务缺失时的最后兜底。
   *
   *   统一走这个 helper，避免两处调用点再次不一致。
   */
  const roleForAgent = (session: unknown): string | undefined =>
    resolvePresetCompat(ctx, session) ?? currentRole() ?? config.defaultPreset;

  /** 全局默认角色（见模块级 globalDefaultRole）。⚠️ 不是"当前会话的角色" —— 那个用 roleForAgent()。 */
  const currentRole = (): string | undefined => globalDefaultRole(ctx);

  /** 按 role+locale 解析人格文本（结果缓存；switch 后新 role 会 cache-miss 重新读文件）。 */
  const personaTextCache = new Map<string, string>();
  const personaTextFor = (agent: { id: string; session: unknown }): string => {
    // 顺序：会话级 → 全局默认 → 配置默认（见 roleForAgent 的注释）
    const role = roleForAgent(agent.session);
    const persona = config.personas?.[role ?? ''];
    if (!persona) return '';
    const locale = currentLocale(ctx);
    const key = `${role}:${locale}`;
    const cached = personaTextCache.get(key);
    if (cached !== undefined) return cached;
    let text = persona.text ?? '';
    if (!text && persona.file) {
      const localized = personaFileForLocale(persona.file, locale);
      const p = isAbsolute(localized) ? localized : join(process.cwd(), localized);
      try {
        text = readFileSync(p, 'utf-8').trim();
      } catch (e) {
        warn(`读取人格文件失败 ${p}: ${(e as Error).message}`);
        text = '';
      }
    }
    personaTextCache.set(key, text);
    return text;
  };

  // —— 工具隔离：爱弥斯看不到学习类工具（见 AEMEATH_HIDDEN_TOOLS）——
  // 放在这里统一管（原先只有 workflow 自己隐藏了 4 个）。
  // 逐个 restrict：tools.restrict 遇到没注册的名字会整批抛错，而不同 profile 挂的插件不一样。
  // 空白会话改选角色时 dsh 不重建 agent，所以还要跟 agent-preset/selected 重新判定一次。
  const toolRestrictions = new Map<string, Array<() => void>>();
  const applyToolIsolation = (agent: { id: string; ctx: Context }, preset: string | undefined): void => {
    const current = toolRestrictions.get(agent.id);
    const hide = preset === 'aemeath';
    if (hide && !current) {
      const disposers: Array<() => void> = [];
      for (const name of AEMEATH_HIDDEN_TOOLS) {
        try {
          disposers.push(agent.ctx.tools.restrict({ deny: [name] }));
        } catch {
          /* 这个 profile 没挂该工具：无需隐藏 */
        }
      }
      toolRestrictions.set(agent.id, disposers);
      log(`preset=aemeath（${agent.id}）已隐藏 ${disposers.length} 个学习类工具`);
    } else if (!hide && current) {
      for (const dispose of current) dispose();
      toolRestrictions.delete(agent.id);
      log(`preset=${preset}（${agent.id}）已恢复学习类工具`);
    }
  };

  /**
   * 人格槽位（`deployment:persona-prefix`，dsh-system-prompt 导出）：agent 作用域的同名段**遮蔽**
   * 更远作用域的那段 —— 全局的 personaPrefix，以及预设自己的人格。
   *
   * ⚠️ 只给有 Aemeath 人格的角色占这个槽。预设的 dsh-persona 行（web-app 自带的 standard / ptc /
   *   minimal / cordis 都有）挂在预设作用域，也就是 agent 作用域的父作用域；agent 作用域的同名段
   *   离得最近、一定胜出。角色没有 Aemeath 人格时还占着槽，personaTextFor 返回 ''，就是用空文本把
   *   预设人格整段遮掉（minimal 的 complete:true 也一起没了）。
   *   所以按角色挂 / 撤：挂载时判一次；会话改选预设时 dsh 原地重组、不重建 agent，
   *   跟 agent-preset/selected 再判一次。
   */
  const personaSlots = new Map<string, () => void>();
  const applyPersonaSlot = (agent: { id: string; ctx: Context; session: unknown }, role: string | undefined): void => {
    const wanted = !!config.personas?.[role ?? ''];
    const current = personaSlots.get(agent.id);
    if (wanted && !current) {
      try {
        const dispose = agent.ctx.systemPrompt.section({
          name: PERSONA_PREFIX_SECTION,
          order: 0,
          text: () => personaTextFor(agent),
        });
        personaSlots.set(agent.id, dispose);
      } catch (e) {
        // 同一作用域里已经有人格段（如子代理带了 persona 覆盖）：保留它，Aemeath 不抢
        warn(`人格槽位已被占用，保留现有人格（agent=${agent.id} role=${role}）: ${(e as Error).message}`);
      }
    } else if (!wanted && current) {
      current();
      personaSlots.delete(agent.id);
      log(`role=${role}（${agent.id}）没有 Aemeath 人格：让出人格槽位，用预设自己的人格`);
    }
  };

  const mountPersona = (agent: { id: string; ctx: Context; session: { header?: unknown } }): void => {
    applyToolIsolation(agent, resolvePresetCompat(ctx, agent.session) ?? config.defaultPreset);
    if (mountedAgentPersonas.has(agent.id)) {
      warn(`人格已挂载过（跳过重复）: agent=${agent.id}`);
      return;
    }
    if (Object.keys(config.personas ?? {}).length === 0) return;
    // ⚠️ 这里**原来也是 currentRole() 在前** —— 同一个 bug 的第二处。
    //    它只影响日志，所以没被发现；但如果只修 personaTextFor 而不修这里，
    //    日志会显示"role=physicist"而实际用了 aemeath，排查时会误导。
    //    统一走 roleForAgent()。
    const role = roleForAgent(agent.session);
    const persona = config.personas?.[role ?? ''];
    log(`人格路由: agent=${agent.id} role=${role || '(未解析→' + (config.defaultPreset ?? '无') + ')'} defaultPreset=${config.defaultPreset} personaFile=${persona?.file ?? '(未匹配，等实时角色)'}`);
    // persona 段（A1 稳定核心）：文本来自可缓存的稳定字符串（personaTextFor 按
    // role+locale 缓存），每次 assembly 命中缓存返回同一串；切换 locale 时 cache-miss 重新读文件。
    // 段名用 dsh 官方的人格槽位：早先叫 `deployment:persona`，与 profile 的 personaPrefix 两段并存。
    // 只在角色有 Aemeath 人格时占槽（见 applyPersonaSlot），单独 try：槽位冲突不能连累下面几段。
    applyPersonaSlot(agent, role);
    try {
      // 语言指令 section（order 紧贴 persona 之后）：每次 assembly 求值，
      // 读前端上报的 aemeath-ui.locale —— 前端切语言后无需重挂 agent，下一条回复即生效。
      agent.ctx.systemPrompt.section({
        name: 'aemeath:language',
        order: 1,
        text: () => languageDirective(uiLocale(agent.ctx)),
      });
      // 行为原则段（order=2）：跨角色通用（单一权威源），persona 只保留角色专属内容。
      agent.ctx.systemPrompt.section({
        name: 'aemeath:craft',
        order: 2,
        text: () => craftDirective(uiLocale(agent.ctx)),
      });
      // 【近期关系线索】（A4）走 dsh 的运行时上下文（systemPrompt.context），不进系统提示：
      //   · 系统提示一变，dsh 就把**完整提示词**再追加一份进历史（5000+ 字）—— 早先放在
      //     aemeath:runtime-context 段里，每次情绪变化上下文都涨一大截。
      //   · 后来改成 agent/pre-step 手动注入 + 内存 Map 去重：压缩把旧线索总结掉后 Map 仍记着
      //     「已发过」→ 不再补发；重启后 Map 清空 → 同样的线索又发一遍。
      //   context() 由 loop 负责：内容变了才以 <system-reminder> 追加（不破坏缓存前缀），
      //   新快照取代旧的，压缩后 / 恢复会话后自动补发。见 docs/DSH_0.2.2_AGENT_LOOP_AUDIT.md §3.1。
      //   interpolate:false —— 线索是记忆插件生成的自由文本，含 `{{` 时严格插值会让整次组装失败。
      agent.ctx.systemPrompt.context({
        name: 'aemeath:relationship',
        order: RELATIONSHIP_CONTEXT_ORDER,
        interpolate: false,
        text: () => relationshipCueFor(agent.ctx, roleForAgent(agent.session) ?? '').trim(),
      });
      // A2（借 Cyrene cyrene_harness.md 的 Execution Persona 思路）：紧凑执行人格，
      // 只约束工具调用循环的风格——任务正确 > 清晰 > 人格，不让个性泄漏进工具调用/参数。
      agent.ctx.systemPrompt.section({
        name: 'aemeath:execution',
        order: 5,
        text: () => executionDirective(),
      });
      const uiLoc = uiLocale(agent.ctx);
      log(`语言指令已挂载 → agent=${agent.id} locale=${uiLoc || '(未上报，不注入)'}`);
      mountedAgentPersonas.add(agent.id);
      log(`人格段已挂载（动态跟随实时角色）→ agent=${agent.id} 当前role=${role || '(未匹配，等实时角色)'}`);
    } catch (e) {
      warn(`人格挂载失败（agent=${agent.id} role=${role}）: ${(e as Error).message}`);
    }
  };

  // 先补挂已存在的 agents（插件启动晚于 agent-loop，会错过 agent/created）
  for (const agent of ctx.agents.list()) mountPersona(agent);
  log(`现存 agents: ${ctx.agents.list().map((a) => a.id).join(', ') || '(无)'}`);
  ctx.on('agent/created', ({ agent }) => {
    mountPersona(agent);
    return undefined;
  });
  // agent 没了就把登记清掉：同 id 的会话重新打开时要重新挂人格，否则新 agent 没有人格段
  ctx.on('agent/disposed', ({ agent }) => {
    mountedAgentPersonas.delete(agent.id);
    toolRestrictions.delete(agent.id);
    personaSlots.delete(agent.id); // 段本身随 agent 作用域一起释放
  });
  // 空白会话改选角色：dsh 只重组 preset、不重建 agent（事件由 dsh-agent-preset-registry 发出）
  (ctx as unknown as { on(name: string, cb: (sessionId: string, preset: string) => void): void }).on(
    'agent-preset/selected',
    (sessionId, preset) => {
      const agent = ctx.agents.get(sessionId as never);
      if (!agent) return;
      applyToolIsolation(agent, preset);
      applyPersonaSlot(agent, preset); // 没配 personas 的 profile 这里是空操作
    },
  );

  // （2.5 关系线索已并入 mountPersona 的 systemPrompt.context，见那里的注释）

  // ---- 3) OOC 纠偏（agent/turn-stopping：回合关闭前检查本回合最终回答，同回合重答） ----
  // 规则层与 LLM 判定层共用：每个 `${agent.id}:${turn}` 最多纠偏一次（agent.id === session.id）
  //
  // LLM 判定层（M6，默认关）：规则层没命中时判同一条回答。
  // ⚠️ 开关每次调用时再查（volatile）：早先只在启动时开着才挂，设置页打开开关后要重启才生效。
  //    判定也在 turn-stopping 里等完（理由见 installOocRules）；用户点停止时 signal 立刻中止请求。
  const oocLlm = config.oocLlm ?? { enabled: false, apiKey: '', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash' };
  const judgeReply: OocJudge = async ({ reply, preset, signal }) => {
    if (!preset) return null;
    const apiKey = oocLlm.apiKey || (await resolveCredential(ctx, 'DEEPSEEK_API_KEY'));
    if (!apiKey) return null; // 无可用凭据：判定层静默跳过
    const personaName = preset === 'aemeath' ? '爱弥斯（桌宠，活泼俏皮，不讲物理公式）' : 'physicist（物理学霸，严谨专业，不卖萌）';
    try {
      const resp = await fetch(`${oocLlm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: oocLlm.model,
          messages: [
            { role: 'system', content: '你是角色一致性判定器。判断回复是否符合角色设定，只输出 JSON：{"ooc": true/false, "reason": "简要原因"}' },
            { role: 'user', content: `角色：${personaName}\n回复：${reply.slice(0, 600)}` },
          ],
          response_format: { type: 'json_object' },
          max_tokens: 120,
          temperature: 0,
        }),
        // 回合的中止信号 ∪ 15s 超时：用户点停止不用等判定超时
        signal: toolSignal(signal, 15_000),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
      const parsed = JSON.parse(data.choices?.[0]?.message?.content ?? '{}') as { ooc?: boolean; reason?: string };
      return parsed.ooc ? { reason: String(parsed.reason ?? '') } : null;
    } catch {
      return null; // OOC LLM 判定失败静默（不影响对话）
    }
  };

  const steeredTurns = new Map<string, number>();
  installOocRules(ctx as unknown as Parameters<typeof installOocRules>[0], {
    enabled: () => runtime.oocRulesEnabled,
    rulesFor: (session) => {
      const preset = resolvePresetCompat(ctx, session) ?? config.defaultPreset;
      return { preset, forbidPatterns: config.oocRules?.[preset ?? '']?.forbidPatterns ?? [] };
    },
    steered: steeredTurns,
    judge: { enabled: () => runtime.oocLlmEnabled, check: judgeReply },
  });

  log('OOC 纠偏已挂载（agent/turn-stopping：规则层 + LLM 判定层，开关实时生效）');
}
