// ============================================================
// dsh-plugin-memory · 分层记忆插件（M3 v3 · M3.4 分层改造）
// 职责：
//   1. 存储：ctx.storageDomain 域 'aemeath_memory'（memories + audit + userProfile + knowledge）
//   2. 事实采集：session/event 缓冲每轮 (query, reply)
//   3. 守门员规则层 → save（显式，即时）/ knowledge_routed / skip / blocked / 其余进 L1 缓冲
//   4. L1 分层：有容量上限的采集缓冲（工作区），容量达 80% 触发总结卸载
//      —— LLM 总结层把缓冲总结为记忆候选（落 L2/L3）+ 知识候选（落知识层）；LLM 未启用走规则兜底
//   5. L1 暂存区（scratch）：会话内任务工作态（M6 解题用），与 L1 缓冲共存
//   6. L2（scope='mode' 角色隔离）/ L3（scope='global' 跨角色共享）
//   7. 知识层（knowledge 表）：知识路由写入目标，status='pending' 等人工评审
//   8. user_profile 沉淀 + L3 容量淘汰（importance×recency）
//   9. 召回注入：pre-step 按 preset 召回 L2+L3（form='recall'）
//   10. session/flush 接入：会话结束时把 L1 缓冲卸载落盘
//   11. ctx.memory Service：search/list/save/softDelete/stats/scratch/l1/knowledge
//   12. HTTP 管理端点（可选，仅回环 + token 认证）：/memory/list|stats|delete|knowledge|l1
//        （S5 加固：精确路径、方法校验、body 1MB 上限、Bearer/x-aemeath-token 认证）
//   13. 审计 + 衰减 + /memory 命令
// ============================================================

import { createServer, type IncomingMessage } from 'node:http';
import { randomUUID, createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import type { Context } from '@deepseek-ai/cordis';
import z from '@deepseek-ai/schemastery';
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain';
import type { KvTable } from '@deepseek-ai/dsh-storage-domain';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { resolvePresetCompat, registerVolatileSettings, shouldInjectForStep, resolveCredential } from '@aemeath/dsh-plugin-common';
import type {} from '@deepseek-ai/cordis-plugin-loader';
import type {} from '@deepseek-ai/dsh-settings';
import type {} from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-commands';
import type {} from '@deepseek-ai/dsh-credentials';
import { decide, hasTimeEvidence, isKnowledgeStatement, classifyKnowledgeTopic, writeGate, classifyConflict, extractClaims, hasNewClaimValue, type Category, type WriteGateVerdict, type ConflictDecision, type ConflictType, type ExtractedClaim } from './gatekeeper.js';
import { search as bm25Search, overlapScore } from './bm25.js';
import { selectEviction, suggestProfileFacts, computeActivation, classifyActivation, activationOf, afterRecallActivation, shouldPersistRecall, ACTIVATION_DEFAULT, ACTIVATION_ACTIVE_THRESHOLD } from './engine.js';
import { buildSummarizePrompt, buildWorldbookTriggers, consolidateTarget, fallbackUnload, describeL1Turn, sessionTokens, shouldTriggerL1ByTokens, sanitizeCandidateClaims, type L1MemoryCandidate, type L1KnowledgeCandidate } from './layers.js';
import { memoryRecordSchema, auditRecordSchema, userProfileSchema, knowledgeRecordSchema, l1TurnsSchema, relationshipRecordSchema, insightsSchema, EMPTY_INSIGHTS, type MemoryRecord, type AuditRecord, type UserProfile, type KnowledgeRecord, type L1Turn, type RelationshipRecord, type Insights } from './types.js';
import { MemoryService, MemoryIdError } from './service.js';
import { classifyMoodStable, majorityLabel, pushMoodWindow, relationshipSignalOf, nextCareCueOf, moodClassifierPrompt, MOOD_LABELS, MOOD_WINDOW_CAP } from './mood.js';
// T1/T2（借 ripples-of-aion）：事实时间轴 + 演进≠矛盾
import { findClosableClaims, closeClaims, prepareClaims, activeClaimOf, timelineOf, hasClosedTimelineOverlap, type EntityClaim } from './timeline.js';
// T4（借 ripples-of-aion）：属性归一化
import { canonicalAttr, CANONICAL_ATTRS } from './attributes.js';
// T3/T6（借 ripples-of-aion）：autoDream 空闲整合 + LLM 抢救解析
import { Consolidator, parseLlmJson, type InsightRecordInput } from './insights.js';
// 每轮 (用户输入, 最终输出) 配对：工具步骤里的过程话不进 L1
import { TurnCollector, type CollectedTurn } from './turns.js';
// T7：护栏集中表
import {
  CONSOLIDATION_CATCHUP_DELAY_MS,
  L1_BOOT_SUMMARIZE_DELAY_MS,
  L1_LLM_RETRY_MS,
  RECALL_REINJECT_TURNS,
  CONSOLIDATION_IDLE_MINUTES,
  CONSOLIDATION_MAX_RECORDS,
  CONSOLIDATION_MIN_RECORDS,
  CONSOLIDATION_TIMEOUT_MS,
  MEMORY_PERSIST_INTERVAL_MS,
  OVERLAP_DEDUP_THRESHOLD,
  CONFLICT_MAX_TOKENS,
  MOOD_MAX_TOKENS,
  SUMMARIZE_MAX_TOKENS,
} from './limits.js';

export const name = 'aemeath-memory';
// 不含 'credentials'：headless bundle 禁用了它，写进来整个插件就不激活（见 common 的 resolveCredential）。
export const inject = ['storageDomain', 'commands', 'settings'];

// ===== 配置 =====
export const Config = z.object({
  defaultPreset: z.string(),
  l2RecallTopK: z.number(),
  /** L3（global 池）容量上限：超限按 importance×recency 淘汰最低者。 */
  l3Capacity: z.number(),
  /** L2（mode 池）容量上限：同样超限淘汰（默认 1000；L2 无容量上限会导致
   *  学期级 study_log 记忆无界累积——旧实现只对 global 执行容量淘汰）。 */
  l2Capacity: z.number(),
  /** L1 采集缓冲容量（每会话轮次上限；80% 阈值触发总结卸载）。 */
  l1Capacity: z.number(),
  /** L1 触发阈值（0~1，默认 0.8）。 */
  l1Threshold: z.number(),
  /** L1 触发 token 预算（估算，默认 3000）：累计对话 token ≥ 预算即触发总结，与 80% 容量互为补充。 */
  l1MaxTokens: z.number(),
  llm: z.object({
    enabled: z.boolean(),
    apiKey: z.string(),
    baseUrl: z.string(),
    model: z.string(),
    batchSize: z.number(),
    /** LLM 总结审核最小批次：未达此数不调 LLM（攒批省 token），小批次留在 L1 持久化缓冲。 */
    minBatch: z.number(),
  }),
  knowledge: z.object({
    /** 知识路由写入开关（规则初筛 knowledge_direct → 知识层 accepted + worldbook 桥接）。 */
    enabled: z.boolean(),
  }),
  /** worldbook 桥接：规则初筛/评审通过的知识写入对应馆的生成文件（热重载生效）。 */
  worldbook: z.object({
    enabled: z.boolean(),
    /** 按 preset（馆）映射生成文件目录；不存在该馆则跳过桥接（不跨模态写）。 */
    libraries: z.dict(z.string()),
  }),
  decayDays: z.number(),
  /** 记忆触动词：用户说这些词时立即总结该会话 L1 缓冲（跳过 minBatch 攒批），
   *  让记忆当场落库、跨会话立即可用。默认内建一组，此处可追加/覆盖自定义触发词。 */
  termTriggerPhrases: z.array(z.string()),
  /** T3 空闲整合（autoDream，借 ripples-of-aion）：空闲时把已有记忆整合成
   *  「主题簇 + 疑似矛盾」洞察，写入独立存储（绝不改写原记忆）。 */
  consolidate: z.object({
    enabled: z.boolean(),
    /** 空闲多少分钟后触发一次整合。 */
    idleMinutes: z.number(),
    /** 单次整合纳入的记忆条数上限。 */
    maxRecords: z.number(),
    /** 参与整合的最少记忆条数（低于此不跑）。 */
    minRecords: z.number(),
  }),
  adminHttp: z.object({
    enabled: z.boolean(),
    port: z.number(),
    /** 访问 token（S5 加固）：留空则启动时自动生成并打印一次（schemastery 属性默认可选）。 */
    token: z.string(),
  }),
  // DSH 0.2.0：原 installSettingsSection('aemeath-memory') 的用户层开关
  //（记忆插件总开关；关闭后不再采集/召回/注入）。
  enabled: z.boolean().default(true).volatile(),
});

export interface MemoryConfig {
  defaultPreset?: string;
  /** DSH 0.2.0 volatile 引用：记忆总开关。 */
  enabled?: { get?: () => boolean };
  l2RecallTopK?: number;
  l3Capacity?: number;
  l2Capacity?: number;
  l1Capacity?: number;
  l1Threshold?: number;
  l1MaxTokens?: number;
  llm?: { enabled?: boolean; apiKey?: string; baseUrl?: string; model?: string; batchSize?: number; minBatch?: number };
  knowledge?: { enabled?: boolean };
  worldbook?: { enabled?: boolean; libraries?: Record<string, string> };
  decayDays?: number;
  termTriggerPhrases?: string[];
  consolidate?: { enabled?: boolean; idleMinutes?: number; maxRecords?: number; minRecords?: number };
  adminHttp?: { enabled?: boolean; port?: number; token?: string };
}

// ===== 存储域（zod 记录 schema，见 types.ts） =====
const MEMORY_DOMAIN = defineDomain({
  name: 'aemeath_memory',
  version: 1,
  global: { schema: userProfileSchema, initial: { facts: [] } },
  tables: {
    memories: domainTable<string, MemoryRecord>(memoryRecordSchema),
    audit: domainTable<string, AuditRecord>(auditRecordSchema),
    knowledge: domainTable<string, KnowledgeRecord>(knowledgeRecordSchema),
    l1: domainTable<string, L1Turn[]>(l1TurnsSchema),
    // A3/A4（借 Cyrene 想法）：关系/情绪上下文，按 preset（角色）各存一份
    relationship: domainTable<string, RelationshipRecord>(relationshipRecordSchema),
    // T3（借 ripples-of-aion autoDream）：空闲整合洞察，独立于 memories（单条 key='current'）
    insights: domainTable<string, Insights>(insightsSchema),
  },
});

function log(msg: string): void {
  console.log(`[aemeath-memory] ${msg}`);
}

function warn(msg: string): void {
  console.warn(`[aemeath-memory] ⚠ ${msg}`);
}

const LLM_BATCH_SIZE_DEFAULT = 8;

/** 总结层 LLM 可用的记忆类别（与 Category 对齐）。 */
const LLM_CATEGORIES: readonly Category[] = ['user_fact', 'study_log', 'preference', 'relationship', 'session_summary'];

/** 日志用的会话短 id（session id 都以 session- 开头，直接 slice(0,8) 永远是 "session-"）。 */
function shortId(sid: string): string {
  return sid.replace(/^session-/, '').slice(0, 8);
}

/** 自动生成的管理端点 token 落盘位置：DSH_HOME（scripts/dsh.ps1 固定设置；缺省回退系统临时目录）。 */
export function adminTokenFile(): string {
  return join(process.env.DSH_HOME || tmpdir(), 'aemeath-memory-admin.token');
}

export async function apply(ctx: Context, config: MemoryConfig): Promise<void> {
  // ---- settings 接线（M5：前端设置界面 → 实时开关） ----
  // DSH 0.2.0：installSettingsSection 已移除；可编辑字段改为 Config 上的 volatile
  // 引用（见 Config 定义），框架据此生成设置页并写回 profile patch。
  const enabledRef = (config as { enabled?: { get?: () => boolean } }).enabled;
  const runtime = {
    get enabled(): boolean {
      return enabledRef?.get?.() ?? true;
    },
  };
  log(`settings 已应用: enabled=${runtime.enabled}`);
  registerVolatileSettings('aemeath-memory', { enabled: () => runtime.enabled });
  ctx.on('loader/volatile-update', () => {
    log(`settings 已应用: enabled=${runtime.enabled}`);
  });

  const topK = config.l2RecallTopK ?? 5;
  const l3Capacity = config.l3Capacity ?? 500;
  const l2Capacity = config.l2Capacity ?? 1000;
  const l1Capacity = Math.max(8, config.l1Capacity ?? 40);
  const l1Threshold = Math.min(1, Math.max(0.1, config.l1Threshold ?? 0.8));
  const l1MaxTokens = Math.max(512, config.l1MaxTokens ?? 3000);
  const knowledgeEnabled = config.knowledge?.enabled ?? true;
  // C8：worldbook 桥接的 preset→馆目录映射：显式配置 > worldbook 插件（service）> 内置默认。
  // ⚠️ 真机踩过（"加入世界书"必失败、知识永远写不进世界书）：schemastery 的 z.dict 缺省值是 {}，
  //   早先用 config.worldbook?.libraries ?? service ?? 默认，{} 不是 nullish，后面两项永远轮不到。
  //   service 也不能在 apply 时取一次：worldbook 插件可能还没注册完，要用时现取。
  const worldbookEnabled = config.worldbook?.enabled ?? false;
  const worldbookDirOf = (preset: string): string | undefined => {
    const configured = config.worldbook?.libraries;
    if (configured && Object.keys(configured).length) return configured[preset];
    try {
      const svc = (ctx as unknown as { reflect?: { get(n: string): unknown } }).reflect?.get('worldbook') as { libraries?: Record<string, string> } | undefined;
      if (svc?.libraries && Object.keys(svc.libraries).length) return svc.libraries[preset];
    } catch {
      /* worldbook 插件没挂：用内置默认 */
    }
    return ({ physicist: 'packages/worldbook/data/physicist', aemeath: 'packages/worldbook/data/aemeath' } as Record<string, string>)[preset];
  };
  const decayDays = config.decayDays ?? 90;
  // T3 空闲整合配置（autoDream，借 ripples-of-aion）
  const consolidateOpts = {
    enabled: config.consolidate?.enabled ?? true,
    idleMinutes: Math.max(1, config.consolidate?.idleMinutes ?? CONSOLIDATION_IDLE_MINUTES),
    maxRecords: Math.max(1, config.consolidate?.maxRecords ?? CONSOLIDATION_MAX_RECORDS),
    minRecords: Math.max(2, config.consolidate?.minRecords ?? CONSOLIDATION_MIN_RECORDS),
  };
  const llm = config.llm ?? { enabled: false, apiKey: '', baseUrl: 'https://api.deepseek.com', model: 'deepseek-v4-flash', batchSize: LLM_BATCH_SIZE_DEFAULT, minBatch: 4 };
  const llmMinBatch = Math.max(2, llm.minBatch ?? 4);
  const adminHttp = config.adminHttp ?? { enabled: true, port: 18895 };

  // 记忆触动词：用户说这些词 → 立即总结当前会话 L1 缓冲（跳过 minBatch 攒批，
  // 记忆当场落库、跨会话立即可读）。默认内建一组；config.termTriggerPhrases 追加。
  const termTrigger = [
    /记住/i, /记一下/i, /记下来/i, /记着/i, /整理/i, /总结/i, /总结一下/i,
    /记到/i, /写入记忆/i, /存进记忆/i, /列入记忆/i, /记笔记/i, /回顾一下/i,
    ...(config.termTriggerPhrases ?? []).map((p) => new RegExp(p, 'i')),
  ];

  // ---- 打开存储域 ----
  const domain = await ctx.storageDomain.open(MEMORY_DOMAIN);
  /**
   * 存储域是否已关闭（进程退出/插件卸载）。
   * 关闭后任何对 domain 表的读写都会抛 "domain '…' is closed"；而写入路径有一部分是
   * fire-and-forget（session/disposed 的强制总结），这类异常会**逃出**并让进程 fatal 退出
   * （真机跑一次性会话时踩到过）。因此关闭后：闭合/容量淘汰等收尾动作直接跳过，只留下
   * 已经落盘的主记录。
   */
  let domainClosed = false;
  ctx.effect(() => () => {
    domainClosed = true;
    void domain.close();
  });
  const memories = domain.table('memories') as unknown as KvTable<string, MemoryRecord>;
  const audit = domain.table('audit') as unknown as KvTable<string, AuditRecord>;
  const knowledge = domain.table('knowledge') as unknown as KvTable<string, KnowledgeRecord>;
  const l1 = domain.table('l1') as unknown as KvTable<string, L1Turn[]>;
  const relationship = domain.table('relationship') as unknown as KvTable<string, RelationshipRecord>;
  // T3：洞察独立存储（单条 key='current'）——整条整合路径只**读** memories、只**写**本表
  const insightsTable = domain.table('insights') as unknown as KvTable<string, Insights>;
  const profile = domain.global as unknown as { get(): UserProfile; set(v: UserProfile): Promise<void> };
  log(`存储域 aemeath_memory 已打开（memories=${memories.size} 条历史记录, knowledge=${knowledge.size} 条知识, L1 缓冲=${l1.size} 会话, L1 容量=${l1Capacity} 阈值=${l1Threshold} token预算=${l1MaxTokens} minBatch=${llmMinBatch}）`);

  const auditWrite = async (action: string, memoryId: string | undefined, detail: string): Promise<void> => {
    // 存储域已关（进程退出中）：审计写不进去了，安静跳过（headless 一次性运行每次都会撞上）
    if (domainClosed) return;
    try {
      // 第三关：audit 记录 key 与记录内 id 用同一个 UUID（原实现两次 randomUUID 不一致）
      const id = randomUUID();
      await audit.put(id, { id, ts: Date.now(), action, memory_id: memoryId, detail });
    } catch (e) {
      warn(`审计写入失败: ${(e as Error).message}`);
    }
  };

  // ============================================================
  // T1/T2 · 事实时间轴接线（借 ripples-of-aion 的 entityClaims + valid_until 闭合）
  // 写入顺序**必须**：① 先落新记录（调用方已完成）→ ② 再闭合旧 claim。
  // 闭合失败只 warn，**不回滚新记录**（时间轴是增强信息，不能拖垮写入主路径）。
  // ============================================================

  /** 读某条记忆的现有活跃 claim（写入侧去重/新值判定用）。 */
  const claimsOfRecord = (id: string): EntityClaim[] => memories.get(id)?.entity_claims ?? [];

  /** 全部记录的 (id, entity_claims) 快照（找闭合目标用；跳过 deleted）。 */
  const claimSourceRecords = (): Array<{ id: string; entity_claims?: EntityClaim[] | null; deleted?: boolean | null }> =>
    [...memories.entries()].map(([key, rec]) => ({ id: key, entity_claims: rec.entity_claims ?? [], deleted: rec.deleted }));

  /**
   * 抽 claim + T1 写入侧后处理：规范化、同批三元组去重、同批 valid_from 错峰。
   * @param texts 抽取源文本（content 及可选的原始 query）
   * @param batchExisting 仅放"同一批次内已见过的断言"（一般传 []）。**不要传全表活跃断言**：
   *        否则第二次写入同一事实时返回空数组，会连带丢掉本该发生的旧断言闭合
   *        （值相同的重述由记录层 consolidateTarget 的内容去重吸收）。
   * @param presets 已备好的断言（LLM claims 层）；给定时**跳过正则抽取**，直接用它们
   * @returns 过滤后的新 claim；空数组 → 调用方不写 entity_claims 字段
   */
  const prepareEntityClaims = (
    texts: readonly string[],
    batchExisting: readonly EntityClaim[],
    baseTs: number,
    presets?: readonly ExtractedClaim[],
  ): EntityClaim[] => {
    try {
      const raw: ExtractedClaim[] = [];
      if (presets) raw.push(...presets);
      else for (const t of texts) raw.push(...extractClaims(t, '用户'));
      if (!raw.length) return [];
      const asClaims: EntityClaim[] = raw.map((c) => ({ entity: c.entity, attribute: c.attribute, value: c.value, valid_from: baseTs, valid_until: null }));
      return prepareClaims(asClaims, batchExisting, baseTs);
    } catch (e) {
      warn(`claim 抽取失败（已忽略）: ${(e as Error).message}`);
      return [];
    }
  };

  /**
   * 闭合时刻 = max(新记录 created_at, 新 claim 的 valid_from + 1)。
   *
   * 为什么不是直接取 created_at：同一轮的"规则层直存"与"总结层卸载"可能在同一毫秒先后写入
   * 同一三元组，而 claim 的 valid_from 取自过程更早的时刻——直接拿 created_at 去闭合会得到
   * `valid_until < valid_from` 的**负区间**（真机管线实测过 1–2ms）。取 max 保证被闭断言
   * 获得严格正长度；正常时序下 created_at 更大，结果与"闭合时间 == 新记录 created_at"一致。
   */
  const closureTimeOf = (createdAt: number, newClaims: readonly EntityClaim[]): number => {
    const maxFrom = newClaims.reduce((m, c) => (c.valid_from > m ? c.valid_from : m), 0);
    return Math.max(createdAt, maxFrom + 1);
  };

  /**
   * T1 核心：新记录落库**之后**，把同 (entity, canonicalAttr) 的旧活跃断言闭合到闭合时刻。
   * 幂等（已闭合的不再动）、跳过 deleted 与自身、失败只 warn。
   * @param newId 新记录 id（跳过自闭合）
   * @param newClaims 本次写入的 claim（已规范化；空则不做事）
   * @param at 闭合并刻（用 closureTimeOf 计算）
   * @param snapshot **写入前**的记录快照（缺省取实时表状态；并发写入场景必须传写入前快照）
   * @returns 本次闭合的记录数（供日志/测试）
   */
  const closeSupersededClaims = async (
    newId: string,
    newClaims: readonly EntityClaim[],
    at: number,
    snapshot?: readonly { id: string; entity_claims?: EntityClaim[] | null; deleted?: boolean | null }[],
  ): Promise<number> => {
    if (!newClaims.length) return 0;
    let closedCount = 0;
    try {
      const targets = findClosableClaims(snapshot ?? claimSourceRecords(), newClaims, newId, at);
      for (const target of targets) {
        const rec = memories.get(target.recordId);
        if (!rec?.entity_claims?.length) continue;
        try {
          const closed = closeClaims(rec.entity_claims, target.indexes, at);
          await memories.put(target.recordId, { ...rec, entity_claims: closed });
          closedCount++;
          const detail = target.indexes
            .map((i) => rec.entity_claims?.[i])
            .filter((c): c is EntityClaim => !!c)
            .map((c) => `${c.entity}·${c.attribute}=${c.value}（→ ${new Date(at).toISOString()} 失效）`)
            .join('；');
          await auditWrite('claim_closed', target.recordId, `时间轴闭合 ${target.indexes.length} 条断言：${detail}（被 ${newId.slice(0, 8)} 取代）`);
          log(`时间轴闭合：${target.recordId.slice(0, 8)} 的 ${target.indexes.length} 条 claim 失效（${detail}）`);
        } catch (e) {
          // 闭合失败不回滚新记录（文档 §6.3 明确要求）
          warn(`claim 闭合失败（已忽略）: ${(e as Error).message}`);
        }
      }
    } catch (e) {
      warn(`时间轴闭合流程失败（已忽略）: ${(e as Error).message}`);
    }
    return closedCount;
  };

  /** 时间轴查询（实体+属性 → 按 valid_from 升序的全部断言），供面板/工具。 */
  const timelineQuery = (entity: string, attribute: string): EntityClaim[] => {
    const all: EntityClaim[] = [];
    for (const [, rec] of memories.entries()) {
      if (rec.deleted) continue;
      for (const c of rec.entity_claims ?? []) all.push(c as EntityClaim);
    }
    return timelineOf(all, entity, attribute) as EntityClaim[];
  };

  /** 当前值查询（多条活跃取 valid_from 最大者）。 */
  const currentClaim = (entity: string, attribute: string): EntityClaim | undefined => {
    const all: EntityClaim[] = [];
    for (const [, rec] of memories.entries()) {
      if (rec.deleted) continue;
      for (const c of rec.entity_claims ?? []) all.push(c as EntityClaim);
    }
    return activeClaimOf(all, entity, attribute) as EntityClaim | undefined;
  };

  // ============================================================
  // T3 · autoDream 空闲整合（借 ripples-of-aion 的 createConsolidator 思想）
  // 硬不变量：只**读** memories、只**写** insights 表；洞察只存 recordIds；
  // 失败/输出不合法 → 保留旧洞察；inFlight 与写入互斥。
  // ============================================================

  /** 整合用记忆快照（只读；按激活值降序取前 N 条，把"最该被整理"的放前面）。 */
  const actNow = (rec: MemoryRecord, now: number): number => activationOf({ importance: rec.importance, lastAccess: rec.last_access, activation: rec.activation }, now);
  const consolidationRecords = (): InsightRecordInput[] => {
    const now = Date.now();
    return memoryService
      .list()
      .map(({ key, rec }) => ({ key, rec }))
      .sort((a, b) => actNow(b.rec, now) - actNow(a.rec, now))
      .slice(0, consolidateOpts.maxRecords)
      .map(({ key, rec }) => ({ id: key, content: rec.content, entity_claims: rec.entity_claims ?? [], deleted: rec.deleted }));
  };

  /** 整合 LLM 通道（复用 dsh 的 provider HTTP 通道；失败/无 key → null → 保留旧洞察）。 */
  const askConsolidationLlm = async (prompt: string, opts: { maxTokens: number; purpose: string }): Promise<string | null> => {
    const apiKey = await resolveLlmKey();
    if (!llm.enabled || !apiKey) return null;
    try {
      const resp = await fetch(`${llm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: llm.model,
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
          max_tokens: opts.maxTokens,
          temperature: 0.2,
        }),
        signal: AbortSignal.timeout(CONSOLIDATION_TIMEOUT_MS),
      });
      if (!resp.ok) throw new Error(`LLM HTTP ${resp.status}`);
      const data = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
      return data.choices?.[0]?.message?.content ?? null;
    } catch (e) {
      warn(`整合 LLM 调用失败（保留旧洞察）: ${(e as Error).message}`);
      return null;
    }
  };

  let disposed = false;
  const consolidator = new Consolidator({
    insights: insightsTable,
    listRecords: consolidationRecords,
    askLlm: askConsolidationLlm,
    // 候选对排序用热度：直接用激活值（Aemeath 的复合 activation 比参考对象的单一 heat 更强）
    heatOf: (id) => {
      const rec = memories.get(id);
      return rec ? actNow(rec, Date.now()) : 0;
    },
    isDisposed: () => disposed,
    log,
    warn,
    minRecords: consolidateOpts.minRecords,
    maxRecords: consolidateOpts.maxRecords,
  });

  /** 三重闸门：配置关闭 / 已在跑 / 已 dispose → 直接 null。 */
  const runConsolidation = async (): Promise<Insights | null> => {
    if (!runtime.enabled || !consolidateOpts.enabled) return null;
    if (disposed) return null;
    if (consolidator.running) return null;
    const result = await consolidator.run();
    if (result) await auditWrite('consolidate', undefined, `空闲整合：簇 ${result.clusters.length} / 矛盾 ${result.conflicts.length}`);
    return result;
  };

  // 空闲调度：每次会话活动重置计时器，静默 idleMinutes 后跑一次
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const armIdleConsolidation = (): void => {
    if (!consolidateOpts.enabled) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      void runConsolidation().catch((e) => warn(`空闲整合失败: ${(e as Error).message}`));
    }, consolidateOpts.idleMinutes * 60 * 1000);
    if (idleTimer.unref) idleTimer.unref();
  };
  ctx.effect(() => () => {
    disposed = true;
    if (idleTimer) clearTimeout(idleTimer);
  });

  // ---- ctx.memory 服务 ----
  // writeWorldbook 依赖为延迟闭包：writeWorldbookEntry 在下方定义，closure 在调用时才解析，
  // 既避免了 undefined 引用，也让 service 的 toWorldbook（纯手动桥接）复用同一份写入逻辑。
  const memoryService = new MemoryService(
    ctx,
    {
      memories,
      audit,
      knowledge,
      l1,
      relationship,
      profile,
      auditWrite,
      writeWorldbook: (input) => writeWorldbookEntry(input.preset, input.content, input.topic, input.source),
      // T1：时间轴只读查询（走本文件的闭合数据源，保证与写入侧同源）
      timeline: (entity, attribute) => timelineQuery(entity, attribute),
      currentClaim: (entity, attribute) => currentClaim(entity, attribute),
      // T3：手动整合入口（面板「立即整合」）；consolidator 在下方创建，闭包延迟解析
      dreamNow: () => runConsolidation(),
      insights: () => consolidator.current(),
    },
    { capacity: l1Capacity, threshold: l1Threshold },
  );
  log('ctx.memory 服务已注册（search/list/save/softDelete/stats/scratch/l1/knowledge/toWorldbook/relationshipCue/timeline/dreamNow）');

  // ---- 事实采集：缓冲每轮 (用户输入, 最终输出)，回合结束后进入 L1 分层 ----
  // 配对规则见 turns.ts：带工具调用的 step 是中间过程，正文不收；取最后一个无工具 step 的正文。
  // 第三关：未配对轮次（turn/end 缺失/会话中断）有上限，超限淘汰最旧（TurnCollector 内部）。
  const turnBuffer = new TurnCollector();

  // ---- A3 mood observer 滚动窗口（近 MOOD_WINDOW_CAP 轮观测做多数表决；按 preset 维护） ----
  const moodWindow = new Map<string, string[]>();
  const trimMoodWindow = (): void => {
    // 防无界增长：淘汰最旧（Map 保持插入序，超上限删最旧一条）
    while (moodWindow.size > 512) {
      const oldest = moodWindow.keys().next().value;
      if (oldest === undefined) break;
      moodWindow.delete(oldest);
    }
  };

  ctx.on('session/event', (session, event) => {
    try {
      if (!runtime.enabled) return;
      const sid = session.id;
      if (event.type === 'user/message' && (event.data.source?.kind ?? 'user') === 'user') {
        const text = (event.data.content ?? [])
          .map((b: { type?: string; text?: string }) => (b.type === 'text' ? b.text ?? '' : ''))
          .join('')
          .trim();
        if (text) turnBuffer.userMessage(sid, text, resolvePresetCompat(ctx, session) ?? config.defaultPreset ?? '', Date.now());
      } else if (event.type === 'assistant/message') {
        // 每个模型 step 一条：只记最终输出，不在这里结束配对（后面可能还有工具步骤 / 重写）
        turnBuffer.assistantMessage(sid, event.data.message?.content ?? []);
      } else if (event.type === 'turn/end') {
        // 回合结束才交出这一轮（2026-08-17 起 turn/end 也是 LLM 失败/流中断时的兜底：
        // 没有最终输出时 reply 为空串，用户输入照样进规则初筛，事实不丢）。
        const turn = turnBuffer.turnEnd(sid);
        // 这是 fire-and-forget：异常不接住会变成 unhandledRejection，宿主直接退出进程
        if (turn) void processTurn(sid, turn).catch((e) => warn(`处理本轮记忆失败: ${(e as Error).message}`));
      }
    } catch (e) {
      warn(`采集失败: ${(e as Error).message}`);
    }
  });

  // ---- 画像沉淀：user_fact 类记忆归集进全局 userProfile ----
  const promoteProfileFacts = async (): Promise<void> => {
    try {
      const facts: string[] = [];
      for (const { rec } of memoryService.list()) {
        if (rec.deleted || rec.category !== 'user_fact') continue;
        facts.push(rec.content);
      }
      const existing = profile.get().facts;
      const added = suggestProfileFacts(facts, existing, 20);
      if (added.length) {
        await profile.set({ facts: [...existing, ...added].slice(-40) });
        await auditWrite('profile_promote', undefined, `沉淀 ${added.length} 条用户事实`);
        log(`画像沉淀：+${added.length} 条（${added[0].slice(0, 20)}…）`);
      }
    } catch (e) {
      warn(`画像沉淀失败: ${(e as Error).message}`);
    }
  };

  // ---- L2/L3 容量淘汰：各 scope 独立容量，importance×recency 最低者淘汰 ----
  const enforceCapacity = async (scope: 'mode' | 'global', capacity: number): Promise<void> => {
    const candidates = memoryService
      .list()
      .map(({ key, rec }) => ({ id: key, importance: rec.importance, lastAccess: rec.last_access, scope: rec.scope, status: rec.status, activation: rec.activation }));
    const evict = selectEviction(candidates, scope, capacity, Date.now());
    if (!evict.length) return;
    // L3（global）淘汰前先沉淀稳定画像；L2（mode）无 user_fact，跳过
    if (scope === 'global') await promoteProfileFacts();
    for (const id of evict) {
      const rec = memories.get(id);
      if (!rec) continue;
      await memories.put(id, { ...rec, deleted: true, status: 'dormant' });
      await auditWrite('capacity_evict', id, `${scope === 'global' ? 'L3' : 'L2'} 容量淘汰（${scope === 'global' ? '已先沉淀画像' : '直接淘汰'}）`);
      log(`${scope === 'global' ? 'L3' : 'L2'} 容量淘汰：${id.slice(0, 8)}（${rec.content.slice(0, 20)}…）`);
    }
  };

  /**
   * @param texts claim 抽取源文本（缺省 [content]）
   * @param preparedClaims 已备好的 claim（supersede 路径复用同一批 claim，避免重复抽取；
   *        传 undefined 则按 texts 现场抽取）
   */
  const saveMemory = async (preset: string, content: string, category: Category, importance: number, confidence: number, sid: string, scope: 'mode' | 'global', texts: readonly string[] = [], preparedClaims?: readonly EntityClaim[]): Promise<string> => {
    // T1：抽取 claim（同批去重 + valid_from 错峰）；重述的记录级去重由 consolidateTarget 负责
    const newClaims = preparedClaims ?? prepareEntityClaims(texts.length ? texts : [content], [], Date.now());
    // T1 关键：闭合必须针对**写入前**的快照。若用写入后的实时快照，同一轮并发写入
    //（规则层直存 + 总结层卸载在同一 tick 交错）会把"同批刚写入的同键断言"误当成旧值闭合，
    // 出现 valid_until < valid_from 的负区间（真机管线实测到过）。
    const preWriteSnapshot = claimSourceRecords();
    const id = await memoryService.save({ content, category, importance, confidence, scope, preset, source_mode: preset, entityClaims: [...newClaims] });
    await enforceCapacity(scope, scope === 'global' ? l3Capacity : l2Capacity);
    log(`记忆已写入 preset=${preset} cat=${category} imp=${importance} scope=${scope}（${content.slice(0, 30)}…）${newClaims.length ? ` claim=${newClaims.length}` : ''}`);
    // T1：**先落新记录**（上一步）→ **再闭合**同 (entity, attr) 的旧活跃断言；失败只 warn。
    // 存储域可能已关闭（进程退出时 session/disposed 的总结还会写一次）：此时 `memories.get`
    // 会抛 "domain is closed"，而这发生在 fire-and-forget 的调用链里，**异常会逃出并让进程
    // fatal 退出**（真机跑一次性会话时踩到过）。故整段包 try/catch，且 dispose 后不再读表。
    if (newClaims.length && !domainClosed) {
      try {
        const rec = memories.get(id);
        await closeSupersededClaims(id, newClaims, closureTimeOf(rec?.created_at ?? Date.now(), newClaims), preWriteSnapshot);
      } catch (e) {
        warn(`时间轴闭合跳过（存储域可能已关闭）: ${(e as Error).message}`);
      }
    }
    return id;
  };

  const supersedeMemory = async (oldKey: string, preset: string, content: string, category: Category, sid: string, clash: ConflictDecision, texts: readonly string[] = [], preparedClaims?: readonly EntityClaim[]): Promise<void> => {
    const old = memories.get(oldKey);
    if (!old) return;
    // T1：闭合目标要看到"旧记录最新的 claim 状态"，因此在写入新记录**之前**取快照，
    // 但闭合动作仍在新记录落库**之后**执行（写入顺序不变量）。
    const beforeSnapshot = claimSourceRecords();
    // supersede 路径：复用调用方备好的 claim（没有则现场抽一次）
    const newClaims = preparedClaims ?? prepareEntityClaims(texts.length ? texts : [content], [], Date.now());
    const newId = await saveMemory(preset, content, category, Math.max(60, old.importance), 0.8, sid, old.scope, texts, newClaims);
    await memories.put(oldKey, { ...old, superseded_by: newId, status: 'dormant', confidence: Math.max(0, old.confidence - 0.2) });
    await auditWrite('supersede', oldKey, `被 ${newId.slice(0, 8)} 取代（${clash.type}${clash.viaLlm ? '·LLM' : '·规则'}：${clash.reason}）`);
    log(`冲突 supersede（${clash.type}${clash.viaLlm ? '·LLM' : '·规则'}）：${oldKey.slice(0, 8)} → ${newId.slice(0, 8)}（${content.slice(0, 30)}…）`);
    // T1：supersede 是"整体取代"，其时间轴语义由 claim 闭合承载。
    // saveMemory 内已按写入后的实时快照闭合过一遍；这里用**写入前快照 + 幂等谓词**再兜一次，
    // 只为覆盖"旧记录在 saveMemory 中被容量淘汰/改写"的边角情况：
    // 谓词与 saveMemory 完全一致（同一 at + 同一时间单调性护栏）→ 已闭合的不会重复闭合，
    // 且不会产生把新断言倒挂成负区间的闭合。
    if (newClaims.length) {
      const createdAt = memories.get(newId)?.created_at ?? Date.now();
      const at = closureTimeOf(createdAt, newClaims);
      const hit = findClosableClaims(beforeSnapshot, newClaims, newId, at).find((t) => t.recordId === oldKey);
      if (hit) {
        const cur = memories.get(oldKey);
        if (cur?.entity_claims?.length) {
          try {
            await memories.put(oldKey, { ...cur, entity_claims: closeClaims(cur.entity_claims, hit.indexes, at) });
            await auditWrite('claim_closed', oldKey, `时间轴闭合 ${hit.indexes.length} 条断言（supersede 路径兜底）`);
          } catch (e) {
            warn(`claim 闭合失败（已忽略）: ${(e as Error).message}`);
          }
        }
      }
    }
  };

  /**
   * 分层主入口：规则层初筛——
   *  blocked → 审计拦截；skip → 丢弃；
   *  save（显式"记住/记一下"关键词）→ 直接写 L2/L3（不经 LLM）；若内容是知识型 → 同时直达知识层/worldbook；
   *  knowledge_direct（公式/定律/数学术语）→ 直达知识层（accepted）+ worldbook 桥接（不经 LLM）；
   *  pending（规则拿不准）→ 进 L1 缓冲攒批 → 80% 或攒够 minBatch → LLM 总结审核（省 token）。
   */
  const processTurn = async (sid: string, turn: CollectedTurn): Promise<void> => {
    // A3（借 Cyrene 想法）：每轮更新角色情绪（mood observer）。fire-and-forget：
    // void 掉 await，绝不阻塞本轮；出错也只记日志，不影响记忆主流程。
    void observeMood(sid, turn).catch((e) => warn(`情绪观察失败: ${(e as Error).message}`));

    const decision = decide(turn.query, turn.reply);
    switch (decision.kind) {
      case 'blocked':
        await auditWrite('blocked', undefined, `凭据拦截（${sid}）`);
        break;
      case 'knowledge_direct':
        await handleKnowledgeDirect(turn.preset, decision.content, decision.topic, sid, 'user_query');
        break;
      case 'skip':
        break;
      case 'save': {
        // 显式记忆命令 → 即时写入（规则级冲突：时间证据 + 高相似 → supersede）
        const mems = allMemories();
        const hits = bm25Search(`${turn.query} ${turn.reply}`, mems, 1);
        // 第三关：相似度判定改用有界 overlapScore（原裸 BM25 分数阈值 0.8 无量纲、随语料漂移）
        const hitRec = hits.length > 0 ? memories.get(hits[0].id) : undefined;
        const conflictHit = !!hitRec && overlapScore(`${turn.query} ${turn.reply}`, hitRec.content) >= 0.5 && hasTimeEvidence(turn.query);
        // B5 写门：user_fact（核心画像）只接收用户明确自述的事实；锁存/幻觉 → 拦截（仅审计），
        // 非第一人称自述 → 降置信保存（demote）。
        const wg: WriteGateVerdict = decision.category === 'user_fact'
          ? writeGate(turn.query, decision.content)
          : { action: 'accept', reason: '非用户事实，不经写门' };
        // L3 升级：user_fact 类显式事实 → global（跨角色稳定）
        const scope: 'mode' | 'global' = decision.category === 'user_fact' ? 'global' : 'mode';
        if (wg.action === 'drop') {
          await auditWrite('write_gate', undefined, `user_fact 被写门拦截：${wg.reason}（「${decision.content.slice(0, 30)}」）`);
          log(`写门拦截 user_fact（${shortId(sid)}）：${wg.reason}`);
          break;
        }
        const confidence = wg.action === 'demote' ? (wg.confidence ?? 0.55) : 0.9;
        const importance = wg.action === 'demote' ? Math.max(0, decision.importance - 20) : decision.importance;
        if (conflictHit && hitRec) {
          // B6 类型化冲突：先分类（preference_evolution / direct_conflict）再 supersede，类型记入审计
          // T2：把两侧 claim 一起送进去——同一属性取值变化 → 上游短路判为「演进」而非矛盾
          const clash = await resolveConflictTyped(hitRec.content, decision.content, hitRec.category, decision.category, {
            oldClaims: hitRec.entity_claims ?? [],
            newClaims: extractClaims(decision.content, '用户') as ExtractedClaim[],
          });
          await supersedeMemory(hits[0].id, turn.preset, decision.content, decision.category, sid, clash, [decision.content, turn.query]);
        } else {
          await saveMemory(turn.preset, decision.content, decision.category, importance, confidence, sid, scope, [decision.content, turn.query]);
        }
        // 规则初筛扩展：显式命令 + 内容是知识型（如"记住 F=ma"）→ 也直达知识层/worldbook（不经 LLM）
        if (knowledgeEnabled && isKnowledgeStatement(decision.content)) {
          await handleKnowledgeDirect(turn.preset, decision.content, classifyKnowledgeTopic(decision.content), sid, 'user_query');
        }
        // 喂满 L1：显式 save 轮次的完整 (query+reply) 也进采集缓冲（此前 save 绕开 L1，
        // 直存只存命令文字，图片/回复里的真正内容如课表被丢弃）。L1 → 总结层 LLM 会把
        // 整轮（含模型复述的课表）提取为记忆。触动词（/记住|记一下/）下方会触发即时总结。
        await bufferL1(sid, { sessionId: sid, query: turn.query, reply: turn.reply, preset: turn.preset, ts: turn.ts, kind: 'fact' });
        break;
      }
      case 'pending':
        await bufferL1(sid, { sessionId: sid, query: turn.query, reply: turn.reply, preset: turn.preset, ts: turn.ts, kind: 'fact' });
        break;
    }

    // 记忆触动词：当前轮含"记住/整理/总结…" → 立即总结该会话 L1 缓冲（force 跳过
    // minBatch），记忆当场落库、跨会话立即可用。空缓冲时 summarizeL1 无副作用。
    if (termTrigger.some((re) => re.test(turn.query))) {
      log(`记忆触动词「${turn.query.slice(0, 20)}」→ 触发 ${shortId(sid)} 的 L1 即时总结（跨会话可读）`);
      await summarizeL1(sid, false, true);
    }

    // L1 攒批总结：攒够 minBatch 就卸载（不足时 summarizeL1 立即返回；80% 容量 / token 预算的
    // 硬触发仍在 bufferL1 里）。
    // ⚠️ 这一步原来挂在 session/flush 上。dsh 0.2.x 的 flush 是 checkpoint policy 在**每次模型请求、
    //   每次顶层工具调用、每个 pre-step 之前都要等它跑完**的持久化检查点 —— 在那里 await 一次 LLM
    //   总结，用户的下一次请求就得先等总结结束。processTurn 是 turn/end 后的后台任务，放这里不挡 loop。
    if (memoryService.l1Count(sid) > 0) await summarizeL1(sid);

    // T3 空闲整合：每轮结束重置空闲计时器（静默 idleMinutes 后跑一次 autoDream）
    armIdleConsolidation();
  };

  /** 规则初筛直达：知识层（accepted，不经 LLM/评审门）+ worldbook 桥接（physicist 馆，生成文件热重载）。 */
  const handleKnowledgeDirect = async (preset: string, content: string, topic: string, sid: string, sourceKind: 'user_query'): Promise<void> => {
    const clean = (content || '').trim().replace(/\s+/g, ' ');
    if (!clean) return;
    // 知识层去重（同内容跳过）
    const dup = memoryService.knowledgeList().some(({ rec }) => rec.content === clean && rec.preset === preset);
    if (dup) {
      log(`知识层去重跳过（已存在）：${clean.slice(0, 30)}…`);
      return;
    }
    await memoryService.knowledgeAdd({ preset, content: clean, topic: topic || '物理/数学', sourceKind, sourceSession: sid, status: 'accepted' });
    log(`规则初筛直达知识层（accepted）：[${topic}] ${clean.slice(0, 40)}…`);
    if (worldbookEnabled) await writeWorldbookEntry(preset, clean, topic);
    else await auditWrite('knowledge_direct', undefined, `规则直达知识层（${topic}），worldbook 桥接关闭`);
  };

  /**
   * worldbook 桥接：写 preset 对应馆的 generated_knowledge.json（数组追加、内容哈希去重）。
   * 模态隔离：每个模态的知识只写自己馆（不跨模态）；worldbook 注入本就按 preset 选馆，
   * 未命中时靠模型本身能力回答。热重载 ≤3s 生效。
   * @param source 条目来源标注（知识直达默认「规则层生成（用户提问）」；记忆桥接传「记忆桥接 L2/L3」）
   * @returns 成功（含"已存在"幂等）返回 { id, title }；不可写/失败返回 null
   */
  const writeWorldbookEntry = async (preset: string, content: string, topic: string, source = '规则层生成（用户提问）'): Promise<{ id: string; title: string } | null> => {
    const title = topic || '物理知识';
    const dir = worldbookDirOf(preset);
    if (!dir) {
      log(`worldbook 桥接跳过（无 ${preset} 馆目录，不跨模态写入）`);
      return null;
    }
    const absDir = isAbsolute(dir) ? dir : join(process.cwd(), dir);
    const file = join(absDir, 'generated_knowledge.json');
    try {
      if (!existsSync(absDir)) {
        warn(`worldbook 馆目录不存在: ${absDir}（跳过桥接）`);
        return null;
      }
      const raw = existsSync(file) ? readFileSync(file, 'utf-8') : '[]';
      const entries = (JSON.parse(raw || '[]') as Array<Record<string, unknown>>);
      const id = `gen_${createHash('sha1').update(content).digest('hex').slice(0, 8)}`;
      if (entries.some((e) => e.id === id)) return { id, title }; // 去重：已存在，幂等返回
      entries.push({
        id,
        title,
        kind: 'knowledge',
        triggers: buildWorldbookTriggers(content, topic),
        content,
        source,
        verifiable: false,
        priority: 1,
      });
      writeFileSync(file, JSON.stringify(entries, null, 2), 'utf-8');
      log(`worldbook 生成条目 +1（馆=${preset} ${id} [${topic}] ${content.slice(0, 30)}…，热重载 ≤3s 生效）`);
      return { id, title };
    } catch (e) {
      warn(`worldbook 写入失败: ${(e as Error).message}`);
      return null;
    }
  };

  /** 进 L1 缓冲（域表持久化）；达到 80% 容量或 token 预算触发总结卸载。 */
  const bufferL1 = async (sid: string, turn: L1Turn): Promise<void> => {
    const count = await memoryService.l1Append(turn);
    const tokens = sessionTokens(memoryService.l1Turns(sid));
    const byCount = memoryService.l1ShouldTrigger(sid);
    const byTokens = shouldTriggerL1ByTokens(tokens, l1MaxTokens);
    log(`L1 缓冲 +1（${shortId(sid)}，${count}/${l1Capacity} 轮，~${tokens}/${l1MaxTokens} token，kind=${turn.kind}）：${turn.query.slice(0, 30)}…`);
    if (byCount || byTokens) {
      log(`L1 触发总结卸载（${byTokens ? 'token 预算' : '容量 80%'}：${count}/${l1Capacity} 轮，~${tokens}/${l1MaxTokens} token）`);
      await summarizeL1(sid, byTokens);
    }
  };

  const allMemories = (): Array<{ id: string; content: string }> => {
    return memoryService.list().map(({ key, rec }) => ({ id: key, content: rec.content }));
  };

  /** 一条记忆候选落库（规则级 consolidate：supersede / merge / save）。preset 取该会话角色。 */
  const applyMemoryCandidate = async (m: L1MemoryCandidate, preset: string, sid: string): Promise<void> => {
    // B5 写门：L1 总结出的 user_fact 候选也只接收用户明确自述的事实；否则拦截/降置信（不污染画像）。
    const wg: WriteGateVerdict = m.category === 'user_fact'
      ? writeGate(m.content, m.content)
      : { action: 'accept', reason: '非用户事实，不经写门' };
    if (wg.action === 'drop') {
      await auditWrite('write_gate', undefined, `L1 user_fact 候选被写门拦截：${wg.reason}（「${m.content.slice(0, 30)}」）`);
      log(`写门拦截 L1 user_fact（${shortId(sid)}）：${wg.reason}`);
      return;
    }
    const confidence = wg.action === 'demote' ? (wg.confidence ?? 0.55) : 0.7;
    // T1：claim 在**写入前一次性备好**（真实 valid_from），随后 save/supersede 两条分支复用
    // 同一批——merge 分支若重新生成 claim，会得到"更晚的 valid_from"，被新一轮写入闭合时
    // 就会出现 valid_until < valid_from 的脏区间（真机管线验证时踩到过）。
    //
    // 2026-09（LLM claims 层）：优先级 = 总结层 LLM 产出的 claims > 规则层正则抽取。
    // LLM 抽得到的表述（作息/偏好/多事实句/考试日程）是规则层的主要漏抽来源；两者都空时
    // 就不写 entity_claims（机制完好，只是这条事实没有属性化）。规则层抽取同时兜底
    // "LLM 没给 claims / 规则兜底总结"的场景。
    const llmClaims = m.claims ?? [];
    const ruleClaims = llmClaims.length ? [] : extractClaims(m.content, '用户');
    const claimSource: ExtractedClaim[] = llmClaims.length ? llmClaims.map((c) => ({ entity: c.entity ?? '用户', attribute: c.attribute, value: c.value })) : ruleClaims;
    const preparedClaims = prepareEntityClaims([m.content], [], Date.now(), claimSource);
    if (llmClaims.length) auditWrite('claim_llm', undefined, `总结层产出 ${llmClaims.length} 条断言（${llmClaims.map((c) => `${c.attribute}=${c.value}`).join('；')}）`);
    // 2026-09 修复（真机管线验证暴露）：**同一轮**的"即时总结"会把刚写入的记忆再总结一次，
    // 而调用方传入的记忆快照是过程开始时的旧状态 → consolidateTarget 看不到刚写的记录，
    // 于是新旧两条内容在候选里并存。此处用**实时表状态**复检一次：若该事实已在表里
    //（内容相同或高度相似），直接跳过——否则会写出 "X；X" 的重复内容，并让记录"合并到自己"，
    // 使新断言的 valid_from 晚于随后闭合产生的 valid_until（负区间）。
    const liveTarget = consolidateTarget(m.content, allMemories());
    if (liveTarget.action !== 'save' && liveTarget.targetId) {
      const existingRec = memories.get(liveTarget.targetId);
      if (existingRec && (existingRec.content === m.content || overlapScore(m.content, existingRec.content) >= OVERLAP_DEDUP_THRESHOLD)) {
        await auditWrite('dedup_skip', liveTarget.targetId, `同轮重复候选跳过（内容已存在：${m.content.slice(0, 30)}…）`);
        log(`同轮重复候选跳过（已在表中）：${m.content.slice(0, 30)}…`);
        return;
      }
    }
    const target = liveTarget;
    if (target.action === 'supersede' && target.targetId) {
      const old = memories.get(target.targetId);
      if (old) {
        // B6 类型化冲突：分类后再 supersede，类型记入审计
        // T2：带 claim 进上游短路（同一属性取值变化 → 演进）
        const clash = await resolveConflictTyped(old.content, m.content, old.category, m.category, {
          oldClaims: old.entity_claims ?? [],
          newClaims: extractClaims(m.content, '用户') as ExtractedClaim[],
        });
        await supersedeMemory(target.targetId, old?.preset ?? preset, m.content, m.category, sid, clash, [m.content], preparedClaims);
      }
      return;
    }
    if (target.action === 'merge' && target.targetId) {
      const old = memories.get(target.targetId);
      if (old) {
        const merged = old.content.length + m.content.length < 200 ? `${old.content}；${m.content}` : m.content;
        // T1：合并是"记录内容的合并"，**不是**时间轴的合并——直接把新 claim 追加进旧记录会产生
        // 同一 (entity, attr, value) 的重复活跃断言（同一事实挂两条记录），于是后续闭合会命中
        // "同值的新断言"而把时间轴写脏。这里逐条按 (entity, canonicalAttr, value) 去重后合并：
        // 旧值原样保留（历史可回溯），新值只在未出现过时才叠加，且沿用其真实 valid_from。
        const oldClaims = old.entity_claims ?? [];
        const key = (c: { entity: string; attribute: string; value: string }): string => `${c.entity}\u0000${canonicalAttr(c.attribute)}\u0000${c.value.trim().replace(/\s+/g, ' ')}`;
        const existing = new Set(oldClaims.map(key));
        const mergedClaims = [...oldClaims, ...preparedClaims.filter((c) => !existing.has(key(c)))];
        await memories.put(target.targetId, {
          ...old,
          content: merged,
          importance: Math.max(old.importance, m.importance),
          last_access: Date.now(),
          ...(mergedClaims.length ? { entity_claims: mergedClaims } : {}),
        });
        await auditWrite('merge', target.targetId, `L1 总结合并（${m.content.slice(0, 30)}…）${preparedClaims.length ? ` +claim ${preparedClaims.length}` : ''}`);
        log(`记忆合并 → ${target.targetId.slice(0, 8)}${mergedClaims.length !== oldClaims.length ? `（claim ${oldClaims.length}→${mergedClaims.length}，已按三元组去重）` : ''}`);
        return;
      }
    }
    const importance = wg.action === 'demote' ? Math.max(0, m.importance - 20) : m.importance;
    await saveMemory(preset, m.content, m.category, importance, confidence, sid, m.scope, [m.content], preparedClaims);
  };

  /** 一条知识候选落知识层（pending 评审门）。sourceKind 区分 LLM 总结提取 / 规则兜底直录。 */
  const applyKnowledgeCandidate = async (k: L1KnowledgeCandidate, preset: string, sid: string, sourceKind: 'llm_extract' | 'user_query'): Promise<void> => {
    const content = k.content.trim().replace(/\s+/g, ' ');
    if (!content) return;
    await memoryService.knowledgeAdd({ preset, content, topic: k.topic || '物理/数学', sourceKind, sourceSession: sid });
    log(`知识层 +1（pending 评审）：[${k.topic}] ${content.slice(0, 40)}…`);
  };

  /** 会话内总结进行中标记（防并发重复卸载）。 */
  const summarizing = new Set<string>();
  /** 总结层 LLM 上次失败后的冷却截止时间。 */
  let llmRetryAfter = 0;

  /**
   * L1 总结卸载：把会话缓冲总结为记忆候选（落 L2/L3）+ 知识候选（落知识层 pending）。
   * LLM 启用且批次 ≥ minBatch → 总结层 LLM（攒批省 token）；批次不足 → 留在缓冲继续攒（持久化）；
   * forceByTokens=true（token 预算触发）时跳过 minBatch 攒批——单轮超长对话不应卡在攒批里。
   * force=true（session 结束时强制）也跳过 minBatch：会话是独立 sessionId，轮次不跨会话累积，
   * 短会话（1-2 轮）永远达不到 minBatch，"攒批留到下次"实际永不发生 → L1 无限积压。
   * LLM 未启用/无 key → 规则兜底（fallbackUnload）。
   * 完成后精确移除已总结轮次（并发新进轮次不误清）。
   */
  const summarizeL1 = async (sid: string, forceByTokens = false, force = false): Promise<void> => {
    if (summarizing.has(sid)) return;
    // 存储域已关（进程退出中）：L1 轮次早已落盘，留给下次启动的 bootSummarize，别在这里报「失败」
    if (domainClosed) return;
    const turns = memoryService.l1Turns(sid);
    if (!turns.length) return;
    summarizing.add(sid);
    try {
      const preset = turns[0].preset;
      let memoriesOut: L1MemoryCandidate[] = [];
      let knowledgeOut: L1KnowledgeCandidate[] = [];
      let viaLlm = false;
      let dropped = 0;

      const apiKey = await resolveLlmKey();
      if (llm.enabled && apiKey) {
        if (turns.length < llmMinBatch && !forceByTokens && !force) {
          // 攒批：批次不足不调 LLM，留在 L1 持久化缓冲，等下次会话继续攒（省 token）
          log(`L1 攒批中（${shortId(sid)}：${turns.length}/${llmMinBatch} 轮，未达最小批次，暂不总结）`);
          return;
        }
        // 冷却中不调 LLM（不每轮都等一次超时）
        const cooling = Date.now() < llmRetryAfter;
        let parsed: Awaited<ReturnType<typeof callSummarizeLlm>> = null;
        if (!cooling) {
          // 每条缓冲轮附相似记忆上下文（BM25 top-3）
          const similar = turns.flatMap((t) =>
            bm25Search(`${t.query} ${t.reply}`, allMemories(), 3).map((h) => ({ id: h.id.slice(0, 8), content: (memories.get(h.id)?.content ?? '').slice(0, 80) })),
          );
          parsed = await callSummarizeLlm(buildSummarizePrompt(turns, similar), apiKey);
          if (!parsed) llmRetryAfter = Date.now() + L1_LLM_RETRY_MS;
        }
        if (parsed) {
          memoriesOut = parsed.memories;
          knowledgeOut = parsed.knowledge;
          viaLlm = true;
        } else if (turns.length < l1Capacity) {
          // LLM 配了但暂时不可用：留在缓冲等下次。走规则兜底的话，规则拿不准的轮次会被直接丢弃，
          // 一次网络抖动就丢掉一批对话。
          if (!cooling) log(`L1 总结 LLM 失败（${shortId(sid)}），${turns.length} 轮留在缓冲，${L1_LLM_RETRY_MS / 60000} 分钟后再试`);
          return;
        } else {
          // ⚠️ 缓冲已满还等不到 LLM（key 过期 / 欠费 / 长时间断网）：再留着，下一轮进来时
          //   最旧的一轮会被 appendL1 直接挤掉，连规则能认出来的事实也一起丢。这时改走规则兜底。
          log(`L1 缓冲已满（${shortId(sid)}：${turns.length}/${l1Capacity} 轮）而 LLM 不可用，改走规则兜底，避免最旧的轮次被挤掉`);
        }
      }
      if (!viaLlm) {
        const fb = fallbackUnload(turns);
        memoriesOut = fb.result.memories;
        knowledgeOut = fb.result.knowledge;
        dropped = fb.dropped;
      }

      for (const m of memoriesOut) await applyMemoryCandidate(m, preset, sid);
      if (knowledgeEnabled) for (const k of knowledgeOut) await applyKnowledgeCandidate(k, preset, sid, viaLlm ? 'llm_extract' : 'user_query');

      await auditWrite('l1_summarize', undefined, `${turns.length} 轮 → ${memoriesOut.length} 记忆${viaLlm ? '(LLM)' : '(规则兜底)'} + ${knowledgeEnabled ? knowledgeOut.length : 0} 知识${!viaLlm && dropped ? `，${dropped} 轮无定论丢弃` : ''}`);
      log(`L1 总结卸载完成（${shortId(sid)}）：${turns.length} 轮 → ${memoriesOut.length} 记忆 + ${knowledgeOut.length} 知识（${viaLlm ? 'LLM' : '规则兜底'}）`);
      await memoryService.l1Remove(sid, turns);
    } catch (e) {
      if (domainClosed) {
        // 总结跑到一半进程退出（headless 一次性运行的常态）：没写完的轮次还在 L1，下次启动接着总结
        log(`L1 总结中止（${shortId(sid)}）：存储域已关闭，未完成的轮次留给下次启动`);
        return;
      }
      await auditWrite('l1_error', undefined, `L1 总结失败: ${(e as Error).message}`);
      warn(`L1 总结失败（${shortId(sid)}）: ${(e as Error).message}`);
    } finally {
      summarizing.delete(sid);
    }
  };

  /**
   * 陈旧 L1 兜底卸载：攒批（未达 minBatch）且长期未更新的会话，规则兜底卸载并清空
   * ——防 LLM 攒批模式下 l1 域表行随废弃会话无限累积（session/flush 在批次不足时
   * 会 early return 保留缓冲）。
   */
  const flushStaleL1 = async (sid: string, reason: string): Promise<void> => {
    if (summarizing.has(sid)) return;
    const turns = memoryService.l1Turns(sid);
    if (!turns.length) return;
    summarizing.add(sid);
    try {
      const preset = turns[0].preset;
      const fb = fallbackUnload(turns);
      for (const m of fb.result.memories) await applyMemoryCandidate(m, preset, sid);
      if (knowledgeEnabled) for (const k of fb.result.knowledge) await applyKnowledgeCandidate(k, preset, sid, 'user_query');
      await auditWrite('l1_stale_flush', undefined, `${turns.length} 轮陈旧缓冲规则兜底卸载（${reason}）`);
      log(`L1 陈旧兜底卸载（${shortId(sid)}，${reason}）：${turns.length} 轮 → ${fb.result.memories.length} 记忆 + ${fb.result.knowledge.length} 知识`);
      await memoryService.l1Remove(sid, turns);
    } catch (e) {
      await auditWrite('l1_error', undefined, `L1 陈旧卸载失败: ${(e as Error).message}`);
      warn(`L1 陈旧卸载失败（${shortId(sid)}）: ${(e as Error).message}`);
    } finally {
      summarizing.delete(sid);
    }
  };

  // 凭据服务懒取（不写进 inject：headless 没有它，见 common 的 resolveCredential）
  const resolveLlmKey = async (): Promise<string> => llm.apiKey || (await resolveCredential(ctx, 'DEEPSEEK_API_KEY'));

  /** 调总结层 LLM，返回 {memories, knowledge}；失败/解析失败返回 null（走规则兜底）。 */
  const callSummarizeLlm = async (prompt: string, apiKey: string): Promise<{ memories: L1MemoryCandidate[]; knowledge: L1KnowledgeCandidate[] } | null> => {
    try {
      const resp = await fetch(`${llm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: llm.model,
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
          max_tokens: SUMMARIZE_MAX_TOKENS,
          temperature: 0.2,
        }),
        signal: AbortSignal.timeout(60000),
      });
      if (!resp.ok) throw new Error(`LLM HTTP ${resp.status}`);
      const data = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
      const text = data.choices?.[0]?.message?.content ?? '{}';
      // 2026-09：解析走**抢救层**（围栏剥离 → JSON.parse → 首个 {} → 首个 []），
      // 不再直接 JSON.parse——模型偶尔会在 JSON 外包一层说明文字，旧实现会整批走规则兜底。
      const parsed = parseLlmJson(text);
      const obj = (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}) as {
        memories?: Array<Record<string, unknown>>;
        knowledge?: L1KnowledgeCandidate[];
      };
      // LLM 输出一律当不可信：类别错了 zod 写库会抛（整批卡在缓冲里、每轮重试扣费），
      // 空内容不写，importance 夹到合法范围，知识候选只留有内容的。
      const memories: L1MemoryCandidate[] = (Array.isArray(obj.memories) ? obj.memories : [])
        .map((m) => ({
          content: String(m?.content ?? '').trim(),
          category: LLM_CATEGORIES.includes(m?.category as Category) ? (m.category as Category) : 'session_summary',
          importance: typeof m?.importance === 'number' ? Math.min(100, Math.max(0, m.importance)) : 50,
          scope: (m?.scope === 'global' ? 'global' : 'mode') as 'global' | 'mode',
          // claims 白名单清洗（编造属性名不进时间轴；类型错误安全丢弃）
          claims: sanitizeCandidateClaims(m?.claims, CANONICAL_ATTRS),
        }))
        .filter((m) => m.content);
      const knowledge: L1KnowledgeCandidate[] = (Array.isArray(obj.knowledge) ? obj.knowledge : []).flatMap((k) => {
        const content = typeof k?.content === 'string' ? k.content.trim() : '';
        return content ? [{ content, topic: typeof k?.topic === 'string' ? k.topic : '' }] : [];
      });
      return { memories, knowledge };
    } catch (e) {
      warn(`总结层 LLM 调用失败: ${(e as Error).message}`);
      return null;
    }
  };

  /**
   * B6 类型化冲突判定：LLM 启用且有 key 时可选经由 LLM 分类（preference_evolution /
   * direct_conflict）；否则/失败时退回 deterministic classifyConflict（规则兜底，测试稳定）。
   *
   * T2（借 ripples-of-aion 的 hasClosedTimelineOverlap）：**上游短路**——本次抽到的 claim
   * 与旧记忆的活跃 claim 存在**同一 (entity, canonicalAttr) 但值不同**的项时，说明这是
   * "同一属性的取值变化"（旧值将被时间轴记成"当时"，新值此后生效）→ 直接按
   * preference_evolution 处理并标注原因，不再白花一次 LLM 判定。
   * 若旧断言此前已被闭合（hasClosedTimelineOverlap），同样直接判演进。
   * 注意 classifyConflict（确定性规则）**保留**（T2 只加这道短路，不替换它）。
   */
  const resolveConflictTyped = async (
    oldContent: string,
    newContent: string,
    oldCategory: Category,
    newCategory: Category,
    claims?: { oldClaims?: readonly EntityClaim[]; newClaims?: readonly ExtractedClaim[] },
  ): Promise<ConflictDecision> => {
    const oldClaims = claims?.oldClaims ?? [];
    const newClaims = claims?.newClaims ?? [];
    if (newClaims.length && hasNewClaimValue(oldClaims, newClaims)) {
      return { type: 'preference_evolution', reason: '时间轴演进：同一属性的取值发生变化（旧值保留为“当时”，新值此后生效）', viaLlm: false };
    }
    if (hasClosedTimelineOverlap(oldClaims, newClaims)) {
      return { type: 'preference_evolution', reason: '时间轴已闭合：同一属性先后取值的变化属演进，不是矛盾', viaLlm: false };
    }
    const apiKey = await resolveLlmKey();
    if (llm.enabled && apiKey) {
      const label = await callConflictLlm(oldContent, newContent, oldCategory, newCategory, apiKey);
      if (label) return { type: label.type, reason: label.reason, viaLlm: true };
    }
    return classifyConflict(oldContent, newContent, oldCategory, newCategory);
  };

  /** 调 LLM 做冲突类型判定（B6 可选 LLM 通道）；失败/解析失败返回 null（走规则兜底）。 */
  const callConflictLlm = async (oldContent: string, newContent: string, oldCategory: Category, newCategory: Category, apiKey: string): Promise<ConflictDecision | null> => {
    try {
      const prompt = `记忆冲突判定。旧记忆（${oldCategory}）：「${oldContent.slice(0, 120)}」；新记忆（${newCategory}）：「${newContent.slice(0, 120)}」。请仅输出 JSON {"type":"preference_evolution"|"direct_conflict","reason":"简短原因"}。preference_evolution=用户改变了偏好（新值生效）；direct_conflict=矛盾/被取代的事实（新值生效）。`;
      const resp = await fetch(`${llm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: llm.model,
          messages: [{ role: 'user', content: prompt }],
          response_format: { type: 'json_object' },
          max_tokens: CONFLICT_MAX_TOKENS,
          temperature: 0.0,
        }),
        signal: AbortSignal.timeout(20000),
      });
      if (!resp.ok) throw new Error(`LLM HTTP ${resp.status}`);
      const data = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
      const text = data.choices?.[0]?.message?.content ?? '{}';
      const parsed = JSON.parse(text) as { type?: ConflictType; reason?: string };
      if (parsed.type !== 'preference_evolution' && parsed.type !== 'direct_conflict') return null;
      return { type: parsed.type, reason: parsed.reason ?? 'LLM 判定', viaLlm: true };
    } catch (e) {
      warn(`冲突判定 LLM 调用失败（走规则兜底）: ${(e as Error).message}`);
      return null;
    }
  };

  // ---- A3 mood observer（借 Cyrene 桌面伴侣想法：小模型读对话标角色情绪 +
  // 平滑 + 存关系日志；只取思想不复制代码） ----
  /** 调小模型给角色当前情绪打标签（仅在本轮表情观察时、llm.enabled && apiKey 时）。 */
  const callMoodLlm = async (query: string, reply: string, apiKey: string, personaHint: string): Promise<string | null> => {
    try {
      const resp = await fetch(`${llm.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: llm.model,
          messages: [{ role: 'user', content: moodClassifierPrompt(query, reply, personaHint) }],
          max_tokens: MOOD_MAX_TOKENS,
          temperature: 0.0,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as { choices?: { message?: { content?: string } }[] };
      const label = (data.choices?.[0]?.message?.content ?? '').trim().replace(/[\s。.!！，,]+$/g, '');
      // 只认词表里的标签：模型多说几句的话，整段文本会被当成情绪写库、再注入提示词
      return (MOOD_LABELS as readonly string[]).includes(label) ? label : null;
    } catch (e) {
      warn(`情绪观察 LLM 调用失败（走规则兜底）: ${(e as Error).message}`);
      return null;
    }
  };

  /**
   * 情绪观察器：给定一轮 (query, reply)，分类角色当前情绪并平滑后写入关系表。
   * LLM 启用且有 key 时优先走 LLM（失败/无 key → 确定性规则兜底 classifyMoodStable）；
   * 平滑用近 MOOD_WINDOW_CAP 轮观测的多数表决（majorityLabel），避免单轮跳变。
   */
  const observeMood = async (sid: string, turn: CollectedTurn): Promise<void> => {
    if (!runtime.enabled) return;
    const preset = turn.preset || config.defaultPreset || 'default';
    // 直接读表（不走 service 的 relationshipGet，避免关键名差异；二者同源）
    const stored = relationship.get(preset);
    const apiKey = await resolveLlmKey();
    let label: string;
    if (llm.enabled && apiKey) {
      const llmLabel = await callMoodLlm(turn.query, turn.reply, apiKey, preset);
      label = llmLabel && llmLabel.trim() ? llmLabel.trim() : classifyMoodStable(turn.query, turn.reply);
    } else {
      label = classifyMoodStable(turn.query, turn.reply);
    }
    // 平滑：seed 窗口用已存情绪（跨重启连续），再推入新标签，多数表决
    const window = pushMoodWindow(moodWindow.get(preset) ?? (stored?.mood ? [stored.mood] : []), label);
    const mood = majorityLabel(window);
    moodWindow.set(preset, window);
    trimMoodWindow();
    const rec: RelationshipRecord = {
      mood,
      moodTs: Date.now(),
      signal: relationshipSignalOf(mood),
      preference: stored?.preference ?? '',
      nextCareCue: nextCareCueOf(mood),
      updatedTs: Date.now(),
    };
    await relationship.put(preset, rec);
    log(`情绪观察 preset=${preset} → ${mood}（本轮${label}，${window.length}/${MOOD_WINDOW_CAP} 窗）`);
  };

  // ---- 召回注入（agent/pre-step，form='recall'） ----
  const recallTurns = new Map<string, number>();
  const recallSeen = new Map<string, Map<string, number>>();
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (decision.kind === 'reject') return decision;

    if (!runtime.enabled) return decision;

    const preset = resolvePresetCompat(ctx, payload.agent.session) ?? config.defaultPreset;
    if (!preset) return decision;

    // 第三关：召回注入只在每轮第一步、或用户回合中途追问（steer）带来新输入时执行。
    // dsh-agent-loop 会把每次 pre-step 注入的消息 append 进会话历史，并被后续每个 step
    // 的 LLM 请求整体包含——若工具循环的每个 step 都注入同一份召回块，多 step 解题流程
    // （compute_verify 等）上下文会随 step 数线性膨胀。见 common 的 shouldInjectForStep。
    if (!shouldInjectForStep(payload.step, decision.messages)) return decision;

    const now = Date.now();
    let query = '';
    for (let i = decision.messages.length - 1; i >= 0; i--) {
      const m = decision.messages[i] as { role?: string; source?: { kind?: string }; content?: readonly { type?: string; text?: string }[] };
      if (m.role === 'user' && m.source?.kind === 'user') {
        query = (m.content ?? []).map((b) => (b.type === 'text' ? b.text ?? '' : '')).join('').trim();
        break;
      }
    }
    // 注入的消息会留在会话历史里，每轮都发同一批只是涨上下文：同一条隔 N 轮才再发。
    // 「轮」按回合计：回合中途追问（step > 1）沿用本回合的编号，不另算一轮 ——
    // 否则一回合里追问两次，节流就提前两轮到期。
    const sid = payload.agent.session.id;
    const turnNo = payload.step === 1 ? (recallTurns.get(sid) ?? 0) + 1 : (recallTurns.get(sid) ?? 1);
    recallTurns.set(sid, turnNo);
    const seen = recallSeen.get(sid) ?? new Map<string, number>();
    recallSeen.set(sid, seen);
    const recalled = memoryService.recallForPreset(preset, topK, query);
    if (!recalled.length) return decision;

    /** T5 节流抑制计数（仅用于日志可观测量）。 */
    let recallWriteSuppressed = 0;

    for (const { key, rec, relevant } of recalled) {
      // 只有真的和问题相关才算"被用到"；按激活值补位的不抬高（否则越靠前越活跃，自我强化）
      if (!relevant) continue;
      // 借 Cyrene wake-on-recall：召回即把 last_access 推到 now（近因变满），
      // 并按 T5 的**渐近饱和**抬高激活值（衰减抵抗），把 archived 唤醒回 active。
      // T5 落盘节流（借 ripples-of-aion 的 30 分钟节流）：内存值/近因照常推进，
      // 但只在距上次落盘 ≥ MEMORY_PERSIST_INTERVAL_MS 时才真正写库——高频召回不再放大写入。
      // 节流锚点用 last_persist_at（不能用 last_access：后者每次召回都推进，差值恒为 0）。
      const shouldPersist = shouldPersistRecall(rec.last_persist_at, now);
      if (!shouldPersist) {
        recallWriteSuppressed++;
        continue;
      }
      void memories
        .update(key, (cur) => {
          const wake = afterRecallActivation({ importance: cur.importance, activation: cur.activation ?? ACTIVATION_DEFAULT }, now);
          return { ...cur, last_access: now, activation: wake.activation, status: wake.status, last_persist_at: now };
        })
        .catch(() => undefined);
    }
    if (recallWriteSuppressed > 0) log(`召回回写节流：抑制 ${recallWriteSuppressed} 次落盘（${recalled.length} 条命中）`);

    const top = recalled.filter(({ key }) => turnNo - (seen.get(key) ?? -RECALL_REINJECT_TURNS) >= RECALL_REINJECT_TURNS);
    if (!top.length) return decision;
    for (const { key } of top) seen.set(key, turnNo);

    const block = ['## 关于用户的记忆（第一人称）', ...top.map(({ rec }) => `- [${rec.category}|imp=${rec.importance}|${rec.scope}] ${rec.content}`)].join('\n');
    log(`preset=${preset} 召回 ${top.length} 条记忆注入`);
    const injectMsg = createUserMessage({
      content: [{ type: 'text', text: block }],
      source: { kind: 'aemeath-memory', form: 'recall' },
    });
    return { kind: 'enter', messages: [...decision.messages, injectMsg] };
  });
  log('记忆召回注入已挂载（agent/pre-step）');

  // ---- session/flush：只重置空闲计时，绝不做慢活 ----
  // dsh 0.2.x 的 session/flush 是被等待的持久化检查点（dsh-session-checkpoint-policy：每次模型请求、
  // 每次顶层工具调用、每个 agent/pre-step 之前都 `await ctx.sessions.flush()`），回合进行中会触发多次。
  //   · 2026-08-17：在这里清 turnBuffer / scratch 会把进行中的轮次清掉 → 已移到 session/disposed。
  //   · 2026-11-28：在这里 await L1 总结（一次 LLM 调用）会卡住用户的下一次请求 → 已移到 processTurn
  //     （turn/end 后台任务）。见 docs/DSH_0.2.2_AGENT_LOOP_AUDIT.md §2.2。
  ctx.on('session/flush', () => {
    // T3：会话落盘检查点也重置空闲计时（空闲判定以"最后活动"为准）
    armIdleConsolidation();
  });
  // ---- session/disposed：真正会话结束 → 强制总结 L1 + 清理缓冲/scratch ----
  // 会话结束才做强制总结（force=true 跳过 minBatch）：会话是独立 sessionId，轮次不跨会话
  // 累积，短会话（1-2 轮）永远达不到 minBatch——session/flush 的"攒批留到下次"对短会话
  // 实际永不发生，会导致 L1 无限积压（用户曾见 53 轮未清）。会话真正结束时强制落库清空。
  ctx.on('session/disposed', (session) => {
    turnBuffer.drop(session.id);
    recallTurns.delete(session.id);
    recallSeen.delete(session.id);
    memoryService.clearScratch(session.id);
    if (memoryService.l1Count(session.id) > 0) {
      void summarizeL1(session.id, false, true).catch((e) => warn(`L1 会话结束总结失败: ${(e as Error).message}`));
    }
  });
  log('L1 攒批总结挂在 turn/end 后台（不占 session/flush 检查点）；session/disposed 已接入（强制总结 + 残留清理）');

  // ---- 启动：把上次遗留的 L1 缓冲交给总结层 ----
  // ⚠️ 早先这里每次启动都走规则兜底：规则拿不准的轮次（也就是大多数）直接丢弃，
  //   每次重启都丢一批还没总结的对话。现在交给 LLM；LLM 开着但暂时拿不到 key 就先留着，
  //   真放太久由下面的 14 天陈旧清理处理。
  //   没启用 LLM 的配置照旧处理：summarizeL1 本来就只走规则，留着也等不来别的结果，
  //   跳过的话上次没正常结束的会话要等 14 天才落库。
  const bootSummarize = setTimeout(() => {
    void (async () => {
      if (llm.enabled && !(await resolveLlmKey())) return;
      for (const sid of memoryService.l1Sessions()) {
        if (disposed) return;
        await summarizeL1(sid, false, true);
      }
    })().catch((e) => warn(`启动总结 L1 失败: ${(e as Error).message}`));
  }, L1_BOOT_SUMMARIZE_DELAY_MS);
  if (bootSummarize.unref) bootSummarize.unref();
  ctx.effect(() => () => clearTimeout(bootSummarize));

  // ---- 衰减（宿主级定时）+ 沉淀 + L1 陈旧清理 ----
  const decayTimer = setInterval(() => {
    const now = Date.now();
    for (const { key, rec } of memoryService.list()) {
      if (now - rec.last_access > decayDays * 24 * 3600 * 1000) {
        // 借 Cyrene 激活衰减抵抗：按当前信号算激活值——
        // 高激活（重要且未完全陈旧）→ 温和衰减（不动 importance，保持 active）；
        // 否则（陈旧低激活）→ -10 importance + 按激活值落三态（dormant/archived）。
        const lifeAct = computeActivation({ importance: rec.importance, lastAccess: rec.last_access, now });
        const resist = lifeAct >= ACTIVATION_ACTIVE_THRESHOLD;
        const next = resist ? rec.importance : Math.max(0, rec.importance - 10);
        const nextActivation = resist ? lifeAct : computeActivation({ importance: next, lastAccess: rec.last_access, now });
        const nextStatus = resist ? 'active' : classifyActivation(nextActivation);
        void memories
          .update(key, (cur) => ({ ...cur, importance: next, activation: nextActivation, status: nextStatus }))
          .then(() => auditWrite('decay', key, `importance ${rec.importance}→${next} activation→${nextActivation} status→${nextStatus}`))
          .catch(() => undefined);
      }
    }
    // L1 陈旧缓冲清理：最后轮次超过 14 天未更新的会话 → 规则兜底卸载并清空
    const STALE_L1_DAYS = 14;
    const staleCutoff = now - STALE_L1_DAYS * 24 * 3600 * 1000;
    for (const sid of memoryService.l1Sessions()) {
      const turns = memoryService.l1Turns(sid);
      // 用 reduce 而非 Math.max(...spread)：极端情况（攒批模式下超长缓冲）下
      // spread 超过 ~10 万元素会抛 RangeError，reduce 无此上限
      const lastTs = turns.length ? turns.reduce((m, t) => (t.ts > m ? t.ts : m), 0) : 0;
      if (lastTs > 0 && lastTs < staleCutoff) {
        void flushStaleL1(sid, `最后更新 ${Math.round((now - lastTs) / 86400000)} 天前`);
      }
    }
    // 陈旧行硬清理：dormant/archived（衰减/supersede/三态降级）或已删（容量淘汰/用户删除）的行
    // 距上次访问超过宽限期（decayDays + 30 天）后彻底删除——这些行不再参与召回，
    // 只占存储并拖慢 list/stats/检索与每 6h 遍历（此前的实现让它们永久驻留）。
    // 例外保护：user_fact 且未被取代的保留（画像沉淀每轮已抄录其要点，但此处
    // 不删原始行以防画像截断丢失细节）。
    const PURGE_GRACE_DAYS = 30;
    const purgeCutoff = now - (decayDays + PURGE_GRACE_DAYS) * 24 * 3600 * 1000;
    for (const [key, rec] of memories.entries()) {
      if (rec.last_access >= purgeCutoff) continue;
      const isGarbage = rec.deleted === true || ((rec.status === 'dormant' || rec.status === 'archived') && !(rec.category === 'user_fact' && !rec.superseded_by));
      if (!isGarbage) continue;
      void memories
        .delete(key)
        .then(() => auditWrite('purge_dormant', key, `陈旧行清理（status=${rec.status} deleted=${!!rec.deleted}，距上次访问 ${Math.round((now - rec.last_access) / 86400000)} 天）`))
        .catch(() => undefined);
    }
    void promoteProfileFacts();
  }, 6 * 3600 * 1000);
  if (decayTimer.unref) decayTimer.unref();
  ctx.effect(() => () => clearInterval(decayTimer));
  log(`衰减已启用（${decayDays} 天未访问：高激活抵抗衰减，其余 -10 importance + 按激活值落三态，每 6h 检查）`);

  // ---- T3 启动补跑：上次整合距今超过一个空闲周期 → 延迟补跑一次 ----
  if (consolidateOpts.enabled) {
    const lastRun = consolidator.current().last_run_at;
    const stale = !lastRun || Date.now() - lastRun > consolidateOpts.idleMinutes * 60 * 1000;
    if (stale) {
      const catchup = setTimeout(() => {
        void runConsolidation().catch((e) => warn(`启动补跑整合失败: ${(e as Error).message}`));
      }, CONSOLIDATION_CATCHUP_DELAY_MS);
      if (catchup.unref) catchup.unref();
      ctx.effect(() => () => clearTimeout(catchup));
      log(`空闲整合已启用（空闲 ${consolidateOpts.idleMinutes} 分钟触发；启动补跑 ${CONSOLIDATION_CATCHUP_DELAY_MS / 1000}s 后，上次整合=${lastRun ? new Date(lastRun).toISOString() : '从未'}）`);
    } else {
      log(`空闲整合已启用（空闲 ${consolidateOpts.idleMinutes} 分钟触发；上次整合 ${new Date(lastRun).toISOString()} 尚新，跳过启动补跑）`);
    }
  } else {
    log('空闲整合已关闭（config.consolidate.enabled=false）');
  }

  // ---- /memory 命令 ----
  ctx.commands.register({
    name: 'memory',
    description: '记忆管理：list / stats / delete <id> / profile / scratch / l1 / knowledge / timeline / dream',
    input: { hint: 'list | stats | delete <id> | profile | scratch <sessionId> | l1 | knowledge [pending|accept <id>|reject <id>] | timeline <实体> <属性> | dream' },
    handler: async ({ rawInput }) => {
      const args = (rawInput || '').trim().split(/\s+/);
      const cmd = args[0] || 'stats';
      const ok = (text: string) => ({ kind: 'success' as const, text });
      const err = (text: string) => ({ kind: 'error' as const, text });
      // 按 id 操作的子命令：前缀太短 / 命中多条时服务层抛 MemoryIdError —— 原样告诉用户
      const byId = async (run: () => Promise<string>) => {
        try {
          return ok(await run());
        } catch (e) {
          if (e instanceof MemoryIdError) return err(e.message);
          throw e;
        }
      };
      if (cmd === 'list') {
        const lines = memoryService.list().map(({ key, rec }) => `- ${key.slice(0, 8)} [${rec.preset}|${rec.scope}|${rec.category}|imp=${rec.importance}|${rec.status}] ${rec.content}`);
        return ok(lines.length ? `记忆列表（${lines.length} 条）:\n${lines.join('\n')}` : '（暂无记忆）');
      }
      if (cmd === 'delete' && args[1]) {
        return byId(async () => ((await memoryService.softDelete(args[1]!)) ? `已软删 1 条：${args[1]}` : `未找到 ${args[1]}`));
      }
      if (cmd === 'profile') {
        const facts = profile.get().facts;
        return ok(`用户画像（${facts.length} 条）:\n${facts.map((f) => `- ${f}`).join('\n') || '（空）'}`);
      }
      if (cmd === 'scratch') {
        const sid = args[1] ?? '';
        if (!sid) return err('用法: /memory scratch <sessionId>');
        const keys = memoryService.scratchKeys(sid);
        return ok(`scratch(${shortId(sid)}) keys: ${keys.join(', ') || '（空）'}`);
      }
      if (cmd === 'l1') {
        const cap = memoryService.l1CapacityOf();
        const sessions = memoryService.l1Sessions();
        if (!sessions.length) return ok(`L1 缓冲（容量 ${cap.capacity}，阈值 ${Math.round(cap.threshold * 100)}%）当前为空`);
        const lines = sessions.flatMap((sid) =>
          memoryService.l1Turns(sid).map((t, i) => `- ${shortId(sid)}#${i} ${describeL1Turn(t)}`),
        );
        return ok(`L1 缓冲（容量 ${cap.capacity}，阈值 ${Math.round(cap.threshold * 100)}%，${memoryService.stats().l1} 轮）:\n${lines.join('\n')}`);
      }
      if (cmd === 'knowledge') {
        const sub = args[1] || 'list';
        const items = memoryService.knowledgeList();
        if (sub === 'accept' && args[2]) {
          return byId(async () => ((await memoryService.knowledgeSetStatus(args[2]!, 'accepted')) ? `已接受 ${args[2]}` : `未找到 ${args[2]}`));
        }
        if (sub === 'reject' && args[2]) {
          return byId(async () => ((await memoryService.knowledgeSetStatus(args[2]!, 'rejected')) ? `已拒绝 ${args[2]}` : `未找到 ${args[2]}`));
        }
        const STATUSES = ['pending', 'accepted', 'rejected'];
        const byStatus = STATUSES.includes(sub);
        const byPreset = !byStatus && sub !== 'list' && sub !== 'all';
        const filtered = items.filter(({ rec }) => (byStatus ? rec.status === sub : byPreset ? rec.preset === sub : true));
        const lines = filtered.map(({ key, rec }) => `- ${key.slice(0, 8)} [${rec.preset}|${rec.status}|${rec.source_kind}] ${rec.topic ? `〈${rec.topic}〉` : ''}${rec.content.slice(0, 60)}`);
        return ok(`知识层（${filtered.length}/${items.length} 条${byPreset ? `，馆=${sub}` : ''}）:\n${lines.join('\n') || '（空）'}`);
      }
      if (cmd === 'dream') {
        // T3：手动立即整合（面板/命令入口）
        const r = await runConsolidation();
        if (!r) return ok('记忆整合未执行（已关闭 / 记忆条数不足 / LLM 不可用 / 正在整合中）——旧洞察保持不变');
        return ok(
          `记忆整合完成（${new Date(r.last_run_at).toISOString()}）：主题簇 ${r.clusters.length} 个、疑似矛盾 ${r.conflicts.length} 对\n` +
            r.clusters.map((c) => `- 〈${c.label}〉${c.recordIds.length} 条：${c.recordIds.map((i) => i.slice(0, 8)).join(', ')}`).join('\n') +
            (r.conflicts.length ? `\n${r.conflicts.map((c) => `- ${c.recordIds.map((i) => i.slice(0, 8)).join(' ←→ ')}：${c.note}`).join('\n')}` : ''),
        );
      }
      if (cmd === 'timeline') {
        // T1：时间轴查询（/memory timeline <实体> <属性>）
        const entity = args[1] ?? '用户';
        const attribute = args[2];
        if (!attribute) return err('用法: /memory timeline <实体> <属性>（例：/memory timeline 用户 所在地）');
        const items = timelineQuery(entity, attribute);
        if (!items.length) return ok(`时间轴（${entity}·${canonicalAttr(attribute)}）为空`);
        const fmt = (t: number): string => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
        return ok(
          `时间轴（${entity}·${canonicalAttr(attribute)}，${items.length} 段）：\n` +
            items
              .map((c) => `- ${c.value}　${fmt(c.valid_from)} → ${c.valid_until === null ? '至今' : fmt(c.valid_until)}`)
              .join('\n'),
        );
      }
      if (cmd === 'stats') {
        const s = memoryService.stats();
        return ok(
          `记忆统计：active=${s.active} dormant=${s.dormant} archived=${s.archived} 按角色=${Object.entries(s.byPreset).map(([k, v]) => `${k}:${v}`).join(' ')} 按层=${Object.entries(s.byScope).map(([k, v]) => `${k}:${v}`).join(' ')} L1缓冲=${s.l1} 知识层=${Object.entries(s.knowledge).map(([k, v]) => `${k}:${v}`).join(' ')}`,
        );
      }
      return ok('用法: /memory list | stats | delete <id> | profile | scratch <sessionId> | l1 | knowledge [pending|accept <id>|reject <id>] | timeline <实体> <属性> | dream');
    },
  });
  log('/memory 命令已注册（list/stats/delete/profile/scratch/l1/knowledge/timeline/dream）');

  // ---- HTTP 管理端点（可选，仅回环 + token 认证；S5 加固）----
  if (adminHttp.enabled) {
    try {
      // 访问 token：配置未给则自动生成（uuid 随机），启动时打印一次供本地脚本使用
      // 用 ||：配置里写 token: '' 时不能真的用空串，否则不带任何头的请求也能通过认证
      const adminToken = adminHttp.token || randomUUID();
      const MAX_ADMIN_BODY = 1024 * 1024; // 1MB body 上限（防内存耗尽）

      /** 读 JSON body，超过 1MB 直接拒绝（S5：原实现 body += c 无上限）。 */
      const readJsonLimited = (req: IncomingMessage): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          // 先攒 Buffer 再解码：逐块 += 会把跨块的多字节字符（中文）解成乱码
          const parts: Buffer[] = [];
          let size = 0;
          let done = false;
          const fail = (code: number, msg: string): void => {
            if (done) return;
            done = true;
            const err = new Error(msg) as Error & { status?: number };
            err.status = code;
            reject(err);
          };
          req.on('data', (c) => {
            if (done) return;
            const chunk = Buffer.isBuffer(c) ? c : Buffer.from(c as string);
            size += chunk.length;
            if (size > MAX_ADMIN_BODY) {
              fail(413, 'body too large (max 1MB)');
              return;
            }
            parts.push(chunk);
          });
          req.on('end', () => {
            if (done) return;
            done = true;
            try {
              resolve(JSON.parse(Buffer.concat(parts).toString('utf-8') || '{}') as Record<string, unknown>);
            } catch (e) {
              reject(e);
            }
          });
          req.on('error', (e) => fail(400, (e as Error).message));
        });

      const server = createServer((req, res) => {
        const send = (code: number, obj: unknown): void => {
          res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(obj));
        };
        // 认证：所有端点均需 Bearer token 或 x-aemeath-token 头（S5）
        const authHeader = req.headers.authorization ?? '';
        const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length).trim() : '';
        const altToken = String(req.headers['x-aemeath-token'] ?? '');
        if (bearer !== adminToken && altToken !== adminToken) {
          send(401, { ok: false, error: 'unauthorized: missing or invalid token' });
          return;
        }
        void (async () => {
          try {
            // 精确路径匹配（S5：原实现用 url.startsWith 前缀匹配 + GET 也能触发删除语义）
            const url = (req.url ?? '').split('?')[0];
            if (url === '/memory/list') {
              if (req.method !== 'GET') return send(405, { ok: false, error: 'method not allowed: GET' });
              return send(200, { ok: true, items: memoryService.list().map(({ rec }) => ({ ...rec })) });
            }
            if (url === '/memory/stats') {
              if (req.method !== 'GET') return send(405, { ok: false, error: 'method not allowed: GET' });
              return send(200, { ok: true, stats: memoryService.stats(), profile: profile.get() });
            }
            if (url === '/memory/knowledge') {
              if (req.method !== 'GET') return send(405, { ok: false, error: 'method not allowed: GET' });
              return send(200, { ok: true, items: memoryService.knowledgeList().map(({ rec }) => ({ ...rec })) });
            }
            if (url === '/memory/l1') {
              if (req.method !== 'GET') return send(405, { ok: false, error: 'method not allowed: GET' });
              return send(200, { ok: true, stats: memoryService.stats(), capacity: memoryService.l1CapacityOf(), sessions: Object.fromEntries(memoryService.l1Sessions().map((sid) => [sid, memoryService.l1Turns(sid).map((t) => ({ ...t }))])) });
            }
            if (url === '/memory/insights') {
              if (req.method !== 'GET') return send(405, { ok: false, error: 'method not allowed: GET' });
              return send(200, { ok: true, insights: consolidator.current() });
            }
            if (url === '/memory/timeline') {
              if (req.method !== 'GET') return send(405, { ok: false, error: 'method not allowed: GET' });
              const q = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
              const entity = q.get('entity') ?? '用户';
              const attribute = q.get('attribute') ?? '';
              if (!attribute) return send(400, { ok: false, error: 'attribute required' });
              return send(200, { ok: true, entity, attribute: canonicalAttr(attribute), current: currentClaim(entity, attribute) ?? null, timeline: timelineQuery(entity, attribute) });
            }
            if (url === '/memory/dream') {
              // T3 手动整合（面板「立即整合」）：POST，无需 body
              if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed: POST' });
              const r = await runConsolidation();
              return send(200, { ok: true, ran: !!r, insights: r ?? consolidator.current() });
            }
            if (url === '/memory/delete') {
              if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed: POST' });
              const payload = await readJsonLimited(req);
              const prefix = payload.idPrefix;
              if (typeof prefix !== 'string' || !prefix) return send(400, { ok: false, error: 'idPrefix required' });
              return send(200, { ok: (await memoryService.softDelete(prefix)) > 0 });
            }
            if (url === '/memory/knowledge/status') {
              if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed: POST' });
              const payload = await readJsonLimited(req);
              const prefix = payload.idPrefix;
              const status = payload.status;
              if (typeof prefix !== 'string' || !prefix) return send(400, { ok: false, error: 'idPrefix required' });
              if (status !== 'accepted' && status !== 'rejected') return send(400, { ok: false, error: 'status must be accepted|rejected' });
              return send(200, { ok: await memoryService.knowledgeSetStatus(prefix, status) });
            }
            if (url === '/memory/toWorldbook') {
              // 纯手动桥接：把一条 L2/L3 记忆写入世界书生成文件（与 /aemeath/api/memory 同源，token 认证）
              if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed: POST' });
              const payload = await readJsonLimited(req);
              const id = payload.id;
              if (typeof id !== 'string' || !id) return send(400, { ok: false, error: 'id required' });
              const library = typeof payload.library === 'string' ? payload.library : undefined;
              const topic = typeof payload.topic === 'string' ? payload.topic : undefined;
              const r = await memoryService.toWorldbook(id, { library, topic });
              if (!r.ok) return send(400, { ok: false, error: r.error });
              return send(200, { ok: true, id: r.id, title: r.title });
            }
            return send(404, { ok: false, error: 'not found: use /memory/list | /memory/stats | /memory/delete | /memory/knowledge | /memory/knowledge/status | /memory/toWorldbook | /memory/l1 | /memory/insights | /memory/timeline | /memory/dream' });
          } catch (e) {
            const err = e as Error & { status?: number };
            send(err.status ?? 400, { ok: false, error: err.message });
          }
        })();
      });
      // listen 失败（端口被占）是异步的 'error' 事件，外层 try/catch 接不到；
      // 不处理就是 uncaught exception，整个进程退出。管理端点是可选的，不该拖垮主程序。
      server.on('error', (e) => warn(`HTTP 管理端点启动失败（端口 ${adminHttp.port}）: ${(e as Error).message}`));
      server.listen(adminHttp.port, '127.0.0.1');
      // 与本仓库的定时器同一习惯：管理端点不该单独吊住进程（宿主退出 / 测试结束时不拖住事件循环）
      server.unref();
      ctx.effect(() => () => {
        server.close();
      });
      // ⚠️ 早先自动生成的 token 原样打进启动日志 —— 日志会被贴进 bug 报告 / 截图，
      //   拿到它就能读、删全部记忆。现在写进 DSH_HOME 下的文件（与记忆库同一目录，
      //   不额外扩大暴露面），日志只给路径。
      if (!adminHttp.token) {
        const tokenFile = adminTokenFile();
        try {
          writeFileSync(tokenFile, adminToken, { encoding: 'utf-8', mode: 0o600 });
          log(`HTTP 管理端点已启动（http://127.0.0.1:${adminHttp.port}/memory/*，仅回环 + token 认证；自动生成的 token 已写入 ${tokenFile}）`);
        } catch (e) {
          warn(`HTTP 管理端点已启动，但 token 文件写入失败（${(e as Error).message}）——需要访问时请在配置里显式设置 adminHttp.token`);
        }
      } else log(`HTTP 管理端点已启动（http://127.0.0.1:${adminHttp.port}/memory/*，仅回环 + token 认证，token 来自配置）`);
    } catch (e) {
      warn(`HTTP 管理端点启动失败: ${(e as Error).message}`);
    }
  }
}
