// ============================================================
// client/workbench.tsx — 习题工作台
//
// **骨架照抄 lecture**（用户定案："前端有点丑，照抄 lecture 的前端就行"）：
//   .lec-top 顶栏 / .lec-wb 三栏 / .lec-wb-nav 左栏 / .lec-wb-main 中栏（自己滚动）
//   / .lec-wb-side 右栏（.lec-sidetabs + .lec-sidebody）
// 类名沿用 lecture 的 lec-*（样式表是整份搬过来的，见 styles.ts 头注释）。
//
// 与 lecture 的差别只在**内容**：这里的主对象是一道一道的题，
// 所以中栏是"套题头 + 题卡列表"，右栏是"符号 / 错题本 / 经验 / 进度"。
//
// 滚动：中栏滚动交给 .lec-wb-scroll（flex:1 + overflow-y:auto），
// 题干再长也只在 .lec-statement 里自己滚（max-height 34vh）——
// 这样解答框永远在视野里（真机反馈过"内容太长翻不下去"）。
// ============================================================

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  API_BASE,
  ApiError,
  apiGet,
  apiPost,
  type CourseView,
  type AskTurnView,
  type DigestView,
  type MistakeView,
  type ProblemGroupView,
  type ProblemView,
  type SheetMetaView,
  type SheetView,
} from './api.ts';
import { ProblemCard } from './problem-card.tsx';
import { GroupCard, partsToCheck } from './group-card.tsx';
import { Menu } from './menu.tsx';
import type { AskResult } from './problem-tools.tsx';
import { MistakesPanel } from './mistakes-panel.tsx';
import { SymbolPanel } from './symbol-palette.tsx';
import { ImportDialog } from './import-dialog.tsx';
import { ScratchWorkspace } from './scratch.tsx';
import type { ApproachResult } from './approach-panel.tsx';
import type { ComputeResultView } from './compute-panel.tsx';
import { insertIntoActiveEditor } from './answer-editor.tsx';
import { MathText } from './math.tsx';
import { EX_CLASS } from './styles.ts';
import { useT } from './i18n.ts';
import { prepareImageUpload } from './upload.ts';
import { loadKatex } from './katex-runtime.ts';
import { verdictLabel } from './check-panel.tsx';

type Tab = 'symbols' | 'mistakes' | 'lessons' | 'progress';
type Translate = (key: string, params?: Record<string, unknown>) => string;

export interface WorkbenchProps {
  onClose: () => void;
  standalone?: boolean;
}

function dueText(t: Translate, m: SheetMetaView): string {
  if (m.due_in_days == null) return '';
  if (m.due_in_days < 0) return t('exercise.wb.due.overdue', { n: -m.due_in_days });
  if (m.due_in_days === 0) return t('exercise.wb.due.today');
  return t('exercise.wb.due.inDays', { n: m.due_in_days });
}

type ProblemBlock =
  | { kind: 'single'; problem: ProblemView }
  | { kind: 'group'; group: ProblemGroupView; parts: ProblemView[] };

/** 按题目顺序排成"独立题 / 大题（一串小题）"；找不到大题的小题当独立题显示，别丢。 */
function problemBlocks(sheet: SheetView): ProblemBlock[] {
  const groups = new Map((sheet.groups ?? []).map((g) => [g.id, g]));
  const out: ProblemBlock[] = [];
  for (const p of sheet.problems) {
    const g = p.group ? groups.get(p.group) : undefined;
    const last = out.at(-1);
    if (g && last?.kind === 'group' && last.group.id === g.id) last.parts.push(p);
    else if (g) out.push({ kind: 'group', group: g, parts: [p] });
    else out.push({ kind: 'single', problem: p });
  }
  return out;
}

/** JSON 序列化缓存：同一个题对象只序列化一次（旧题对象会被反复拿来比较）。 */
const jsonCache = new WeakMap<object, string>();
function jsonOf(o: object): string {
  let s = jsonCache.get(o);
  if (s === undefined) {
    s = JSON.stringify(o);
    jsonCache.set(o, s);
  }
  return s;
}

/**
 * 新题集里**内容没变**的题 / 大题沿用旧对象。
 * host 每次写操作都回整套题（全是新对象），不这样做的话自动保存一次，所有题卡都要重渲染；
 * 沿用之后只有真变了的那张题卡会重渲染（题卡是 memo 的，见 ProblemCardItem）。
 */
function shareUnchanged(prev: SheetView, next: SheetView): SheetView {
  const reuse = <T extends { id: string }>(old: readonly T[] | undefined, fresh: T[]): T[] => {
    const byId = new Map((old ?? []).map((x) => [x.id, x]));
    return fresh.map((x) => {
      const o = byId.get(x.id);
      return o && jsonOf(o) === jsonOf(x) ? o : x;
    });
  };
  return {
    ...next,
    problems: reuse(prev.problems, next.problems),
    groups: next.groups ? reuse(prev.groups, next.groups) : next.groups,
  };
}

function attachmentUrl(cid: string, sid: string, name: string): string {
  return `${API_BASE}?action=attachment&course=${encodeURIComponent(cid)}&sheet=${encodeURIComponent(sid)}&name=${encodeURIComponent(name)}`;
}

/**
 * 回调对象身份永远不变、调用时转发到**最新一次渲染**的实现。
 * 题卡是 memo 的，回调要稳定才不会每次渲染都重画；而实现本身要读最新的 state。
 * （键在首次渲染时定死，之后不能增减。）
 */
function useStableActions<T extends Record<string, (...args: never[]) => unknown>>(impl: T): T {
  const ref = useRef(impl);
  ref.current = impl;
  return useMemo(() => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(ref.current)) {
      out[key] = (...args: unknown[]) => (ref.current[key] as unknown as (...a: unknown[]) => unknown)(...args);
    }
    return out as T;
  }, []);
}

/** 题卡要用到的写操作：课程 / 题集 / 题号都**显式传入**（题卡渲染时绑定，切走后晚到的保存也写回原处）。 */
type CardActions = {
  save: (cid: string, sid: string, pid: string, patch: Record<string, unknown>) => Promise<void>;
  check: (cid: string, sid: string, pid: string) => Promise<void>;
  ask: (cid: string, sid: string, pid: string, question: string, history: AskTurnView[]) => Promise<AskResult>;
  compute: (cid: string, sid: string, pid: string, draft: string) => Promise<ComputeResultView>;
  approach: (cid: string, sid: string, pid: string) => Promise<ApproachResult & { ok: boolean; error?: string }>;
  attach: (cid: string, sid: string, pid: string, file: File) => Promise<void>;
  deleteImage: (cid: string, sid: string, pid: string, imageId: string) => Promise<void>;
  rebut: (cid: string, sid: string, pid: string, text: string) => Promise<void>;
  collectMistake: (cid: string, sid: string, pid: string) => Promise<void>;
  splitParts: (cid: string, sid: string, pid: string) => Promise<boolean>;
  remove: (cid: string, sid: string, pid: string) => Promise<void>;
  toast: (msg: string) => void;
}

interface ProblemCardItemProps {
  courseId: string;
  sheetId: string;
  problem: ProblemView;
  busy: boolean;
  pageImageUrl?: string;
  actions: CardActions;
}

/**
 * 一张题卡（memo）：props 只有字符串 / 布尔 / 沿用的题对象 / 稳定的 actions，
 * 别的题保存、检查时这张不重渲染。
 *
 * ⚠️ 课程和题集 id 必须在**这里**绑定，不能让 actions 去读"当前"的题集：
 *   切到别的题集时，答案框卸载前会把没存的内容补存一次 —— 那次保存要写回**原来**的题集。
 */
const ProblemCardItem = memo(function ProblemCardItem({
  courseId,
  sheetId,
  problem,
  busy,
  pageImageUrl,
  actions,
}: ProblemCardItemProps): JSX.Element {
  const pid = problem.id;
  const isPart = !!problem.group;
  const cb = useMemo(
    () => ({
      onSave: (patch: Record<string, unknown>) => actions.save(courseId, sheetId, pid, patch),
      onCheck: () => void actions.check(courseId, sheetId, pid),
      onAsk: (question: string, history: AskTurnView[]) => actions.ask(courseId, sheetId, pid, question, history),
      onCompute: (draft: string) => actions.compute(courseId, sheetId, pid, draft),
      onApproach: () => actions.approach(courseId, sheetId, pid),
      imageUrl: (name: string) => attachmentUrl(courseId, sheetId, name),
      onAttachImage: (file: File) => actions.attach(courseId, sheetId, pid, file),
      onDeleteImage: (imageId: string) => void actions.deleteImage(courseId, sheetId, pid, imageId),
      onRebuttal: (text: string) => actions.rebut(courseId, sheetId, pid, text),
      onCollectMistake: () => void actions.collectMistake(courseId, sheetId, pid),
      onSplitParts: () => void actions.splitParts(courseId, sheetId, pid),
      onDelete: () => void actions.remove(courseId, sheetId, pid),
    }),
    [actions, courseId, sheetId, pid],
  );
  return (
    <ProblemCard
      problem={problem}
      pageImageUrl={pageImageUrl}
      busy={busy}
      mistakeCount={problem.mistakes.length}
      isPart={isPart}
      onSave={cb.onSave}
      onCheck={cb.onCheck}
      onSplitParts={isPart ? undefined : cb.onSplitParts}
      onAsk={cb.onAsk}
      onCompute={cb.onCompute}
      onApproach={cb.onApproach}
      imageUrl={cb.imageUrl}
      onAttachImage={cb.onAttachImage}
      onDeleteImage={cb.onDeleteImage}
      onRebuttal={cb.onRebuttal}
      onCollectMistake={cb.onCollectMistake}
      onDelete={cb.onDelete}
      onToast={actions.toast}
    />
  );
});

/**
 * 打开一个文档地址；带 download=1 的直接下载。返回 false = 弹窗被拦截。
 *
 * ⚠️ 下载地址不能走 window.open 再看返回值：桌面版对它是"开始下载 + 不开窗口"，
 *   window.open 返回 null，会被当成弹窗被拦截 —— 下载已经开始，页面上还多一条
 *   「已生成 · 打开」，点它又下载一遍。用 <a download> 触发，浏览器和桌面版行为一致。
 */
function openOrDownload(url: string): boolean {
  if (/[?&]download=1(?:&|$)/.test(url)) {
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
    return true;
  }
  return !!window.open(url, '_blank');
}

export function Workbench({ onClose, standalone = false }: WorkbenchProps): JSX.Element {
  const t = useT();
  const [courses, setCourses] = useState<CourseView[]>([]);
  const [courseId, setCourseId] = useState('');
  const [sheet, setSheet] = useState<SheetView | null>(null);
  const [mistakes, setMistakes] = useState<MistakeView[]>([]);
  const [digest, setDigest] = useState<DigestView | null>(null);
  const [tab, setTab] = useState<Tab>('symbols');
  const [toast, setToast] = useState('');
  /** 正在检查 / 答辩 / 上传的题（小题会并行检查，所以是集合） */
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const setBusyFor = useCallback((id: string, on: boolean): void => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  const [busy, setBusy] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lessonDraft, setLessonDraft] = useState('');
  const [printUrl, setPrintUrl] = useState('');
  /** 生成好的提交 PDF：弹窗被拦截时显示一个可点的按钮（生成要几秒，已经不算用户手势了）。 */
  const [submissionUrl, setSubmissionUrl] = useState('');
  const [newSheetOpen, setNewSheetOpen] = useState(false);
  const [newSheetTitle, setNewSheetTitle] = useState('');
  const [newSheetDue, setNewSheetDue] = useState('');
  const [creatingSheetBusy, setCreatingSheetBusy] = useState(false);
  const creatingSheet = useRef(false);
  const [navOpen, setNavOpen] = useState(true);
  // 极简模式：临时做题（一个工作区、无课程/提交功能），偏好记在 localStorage
  const [minimal, setMinimal] = useState<boolean>(() => {
    try {
      return localStorage.getItem('aemeath-exercise-minimal') === '1';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem('aemeath-exercise-minimal', minimal ? '1' : '0');
    } catch {
      /* 隐私模式下写不了，忽略 */
    }
  }, [minimal]);
  /** 每门课的折叠状态（`true` = 收起）；未记录的课按"当前选中那门展开"处理。 */
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const toastTimer = useRef<number | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const digestSeq = useRef(0);
  const selectSeq = useRef(0);
  /** 正在看的题集：晚到的保存响应不能把界面切回别的题集。 */
  const viewRef = useRef({ courseId: '', sheetId: '' });
  viewRef.current = { courseId, sheetId: sheet?.id ?? '' };

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current != null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 4200);
  }, []);

  const loadCourses = useCallback(async (): Promise<CourseView[]> => {
    const r = await apiGet<{ courses: CourseView[] }>('courses');
    setCourses(r.courses);
    return r.courses;
  }, []);

  const loadMistakes = useCallback(async () => {
    const r = await apiGet<{ mistakes: MistakeView[] }>('mistakes');
    setMistakes(r.mistakes);
  }, []);

  /**
   * 写操作 / 刷新的响应只在用户**还停在发请求时那套题**上时才落到界面。
   *
   * 早先只有自动保存和"检查小题"做了这一步。检查要等十几秒：期间切到别的课，
   * 结果回来界面跳回旧题集、courseId 却还是新课 —— 接着打字，答案就按"新课 + 旧题集"保存，
   * 两门课都有 ub01 时写进了别的课。所有改 sheet 的地方都必须走这里。
   */
  const applySheet = useCallback((cid: string, next: SheetView): boolean => {
    const view = viewRef.current;
    if (view.courseId !== cid || view.sheetId !== next.id) return false;
    setSheet((prev) => (prev && prev.id === next.id ? shareUnchanged(prev, next) : next));
    return true;
  }, []);

  /** 重新取**当前**这套题（写操作之后刷新用）；用户已经切走就不动界面。 */
  const reloadSheet = useCallback(
    async (cid: string, sid: string): Promise<void> => {
      const r = await apiGet<{ sheet: SheetView }>('sheet', { course: cid, sheet: sid });
      applySheet(cid, r.sheet);
    },
    [applySheet],
  );

  const loadDigest = useCallback(async (cid: string) => {
    const seq = ++digestSeq.current;
    if (!cid) {
      setDigest(null);
      return;
    }
    const r = await apiGet<DigestView>('digest', { course: cid });
    if (seq === digestSeq.current) setDigest({ digest: r.digest, stats: r.stats });
  }, []);

  /**
   * 选套题（跨课程也能选：左栏列出全部课程，和 lecture 一样）。
   *
   * 取到新题集后再一起切换。早先先换课程再等请求，这段时间答案框的自动保存会带着
   * "新课程 + 旧题集"发出去；两门课都有 ub01 时，答案就写进了别的课。
   * 进度摘要在题集切过去之后再取，但不等它（只影响「进度」页，不该拖住题集显示和首屏）。
   */
  const selectSheet = useCallback(async (cid: string, sid: string): Promise<void> => {
    const seq = ++selectSeq.current;
    const r = await apiGet<{ sheet: SheetView }>('sheet', { course: cid, sheet: sid });
    if (seq !== selectSeq.current) return;
    // 同步改 viewRef：在下一次渲染之前回来的写响应也要按新题集判断
    viewRef.current = { courseId: cid, sheetId: r.sheet.id };
    setCourseId(cid);
    setSheet(r.sheet);
    setPrintUrl('');
    setSubmissionUrl('');
    scrollRef.current?.scrollTo({ top: 0 });
    // 进度页跟着当前课走（早先只在启动时读一次，切课后还显示第一门课）；loadDigest 自带序号，晚到的不会覆盖
    void loadDigest(cid).catch(() => undefined);
  }, [loadDigest]);

  /** 点击触发的切换：失败给个提示（早先没有 catch，失败了界面毫无反应）。 */
  const openSheet = (cid: string, sid: string): Promise<boolean> =>
    selectSheet(cid, sid).then(
      () => true,
      (e: unknown) => {
        showToast(t('exercise.wb.toast.loadFailed', { error: (e as Error).message }));
        return false;
      },
    );

  useEffect(() => {
    void (async () => {
      // KaTeX 不在 client.js 里（见 katex-runtime.ts）：和首屏数据并行加载，就绪前一直显示"加载中"
      const katexP = loadKatex();
      try {
        const [list] = await Promise.all([loadCourses(), loadMistakes()]);
        const first = list[0];
        if (first) {
          const pick = first.sheets.find((s) => !s.submitted) ?? first.sheets[first.sheets.length - 1] ?? null;
          if (pick) {
            await selectSheet(first.course_id, pick.id);
          } else {
            setCourseId(first.course_id);
            await loadDigest(first.course_id);
          }
        }
      } catch (e) {
        setError((e as Error).message);
      } finally {
        await katexP;
        setLoading(false);
      }
    })();
  }, [loadCourses, loadMistakes, selectSheet, loadDigest]);

  const current = useMemo(() => courses.find((c) => c.course_id === courseId) ?? null, [courses, courseId]);

  const refreshAfterWrite = async (): Promise<void> => {
    if (!courseId) return;
    await Promise.all([loadCourses(), sheet ? reloadSheet(courseId, sheet.id) : undefined, loadMistakes()]);
  };

  // ---------- 写操作 ----------

  const saveProblem = async (cid: string, sid: string, problemId: string, patch: Record<string, unknown>): Promise<void> => {
    const r = await apiPost<{ sheet: SheetView; stale?: number }>('update_problem', {
      course_id: cid,
      sheet_id: sid,
      problem_id: problemId,
      patch,
    });
    if (!applySheet(cid, r.sheet)) return;
    if (r.stale) showToast(t('exercise.wb.toast.answerUpdated', { n: r.stale }));
  };

  const checkProblem = async (cid: string, sid: string, problemId: string): Promise<void> => {
    setBusyFor(problemId, true);
    try {
      const r = await apiPost<{ sheet: SheetView; check: { verdict: string } }>('check', {
        course_id: cid,
        sheet_id: sid,
        problem_id: problemId,
      });
      applySheet(cid, r.sheet);
      await loadMistakes();
      showToast(t('exercise.wb.toast.checked', { verdict: verdictLabel(t, r.check.verdict) }));
    } catch (e) {
      showToast(t('exercise.wb.toast.checkFailed', { error: (e as Error).message }));
    } finally {
      setBusyFor(problemId, false);
    }
  };

  /**
   * 「检查未通过的小题」：只查有答案、还没判 correct 的小题（已经 correct 且答案没改过的跳过）。
   * 两个一组并行，结果陆续回来；全部完成后汇总一句。
   */
  const checkGroupParts = async (groupId: string): Promise<void> => {
    if (!courseId || !sheet) return;
    const cid = courseId;
    const sid = sheet.id;
    const todo = partsToCheck(sheet.problems.filter((p) => p.group === groupId));
    if (!todo.length) {
      showToast(t('exercise.group.nothingToCheck'));
      return;
    }
    for (const p of todo) setBusyFor(p.id, true);
    const verdicts: string[] = [];
    let failed = 0;
    const queue = [...todo];
    const worker = async (): Promise<void> => {
      for (let p = queue.shift(); p; p = queue.shift()) {
        try {
          const r = await apiPost<{ sheet: SheetView; check: { verdict: string } }>('check', {
            course_id: cid,
            sheet_id: sid,
            problem_id: p.id,
          });
          verdicts.push(r.check.verdict);
          applySheet(cid, r.sheet);
        } catch {
          failed++;
        } finally {
          setBusyFor(p.id, false);
        }
      }
    };
    await Promise.all([worker(), worker()]);
    await loadMistakes().catch(() => undefined);
    const ok = verdicts.filter((v) => v === 'correct').length;
    showToast(
      t('exercise.group.checked', {
        n: todo.length,
        ok,
        fix: verdicts.length - ok,
        failed: failed ? t('exercise.group.checkedFailed', { n: failed }) : '',
      }),
    );
  };

  const splitParts = async (cid: string, sid: string, problemId: string, quiet = false): Promise<boolean> => {
    try {
      const r = await apiPost<{ sheet: SheetView }>('split_parts', { course_id: cid, sheet_id: sid, problem_id: problemId });
      applySheet(cid, r.sheet);
      if (!quiet) showToast(t('exercise.group.split'));
      return true;
    } catch (e) {
      if (!quiet) showToast((e as Error).message);
      return false;
    }
  };

  /** 整套题里能拆的都拆（每道独立题各试一次；拆不开的不动）。 */
  const splitAllParts = async (): Promise<void> => {
    if (!courseId || !sheet) return;
    const cid = courseId;
    const sid = sheet.id;
    setBusy(true);
    let n = 0;
    try {
      for (const p of sheet.problems.filter((x) => !x.group)) if (await splitParts(cid, sid, p.id, true)) n++;
    } finally {
      setBusy(false);
    }
    showToast(n ? t('exercise.group.splitAll', { n }) : t('exercise.group.splitNone'));
  };

  const mergeParts = async (groupId: string): Promise<void> => {
    if (!courseId || !sheet) return;
    try {
      const r = await apiPost<{ sheet: SheetView }>('merge_parts', { course_id: courseId, sheet_id: sheet.id, group_id: groupId });
      applySheet(courseId, r.sheet);
    } catch (e) {
      showToast((e as Error).message);
    }
  };

  const saveGroup = async (groupId: string, patch: { text?: string; title?: string }): Promise<void> => {
    if (!courseId || !sheet) return;
    const r = await apiPost<{ sheet: SheetView }>('update_group', { course_id: courseId, sheet_id: sheet.id, group_id: groupId, patch });
    applySheet(courseId, r.sheet);
  };

  const collectMistake = async (cid: string, sid: string, problemId: string): Promise<void> => {
    try {
      await apiPost('collect_mistake', { course_id: cid, sheet_id: sid, problem_id: problemId });
      await refreshAfterWrite();
      showToast(t('exercise.wb.toast.collected'));
    } catch (e) {
      showToast(t('exercise.wb.toast.collectFailed', { error: (e as Error).message }));
    }
  };

  const addProblem = async (): Promise<void> => {
    if (!courseId || !sheet) return;
    try {
      const r = await apiPost<{ sheet: SheetView }>('add_problem', { course_id: courseId, sheet_id: sheet.id });
      applySheet(courseId, r.sheet);
    } catch (e) {
      showToast(t('exercise.wb.toast.addFailed', { error: (e as Error).message }));
    }
  };

  const deleteProblem = async (cid: string, sid: string, problemId: string): Promise<void> => {
    try {
      const r = await apiPost<{ sheet: SheetView }>('delete_problem', {
        course_id: cid,
        sheet_id: sid,
        problem_id: problemId,
      });
      applySheet(cid, r.sheet);
    } catch (e) {
      showToast(t('exercise.common.deleteFailed', { error: (e as Error).message }));
    }
  };

  const attachImage = async (cid: string, sid: string, problemId: string, file: File): Promise<void> => {
    setBusyFor(problemId, true);
    try {
      const base64 = await prepareImageUpload(file);
      const r = await apiPost<{ sheet: SheetView }>('add_attachment', {
        course_id: cid,
        sheet_id: sid,
        problem_id: problemId,
        base64,
        caption: file.name.replace(/\.[a-z0-9]+$/i, ''),
      });
      applySheet(cid, r.sheet);
      showToast(t('exercise.wb.toast.imageAttached', { name: file.name }));
    } catch (e) {
      showToast(t('exercise.wb.toast.uploadFailed', { error: (e as Error).message }));
    } finally {
      setBusyFor(problemId, false);
    }
  };

  const deleteImage = async (cid: string, sid: string, problemId: string, imageId: string): Promise<void> => {
    try {
      const r = await apiPost<{ sheet: SheetView }>('delete_attachment', {
        course_id: cid,
        sheet_id: sid,
        problem_id: problemId,
        image_id: imageId,
      });
      applySheet(cid, r.sheet);
    } catch (e) {
      showToast(t('exercise.common.deleteFailed', { error: (e as Error).message }));
    }
  };

  const rebut = async (cid: string, sid: string, problemId: string, text: string): Promise<void> => {
    setBusyFor(problemId, true);
    try {
      const r = await apiPost<{ sheet: SheetView }>('rebut', {
        course_id: cid,
        sheet_id: sid,
        problem_id: problemId,
        text,
      });
      applySheet(cid, r.sheet);
      const last = r.sheet.problems.find((x) => x.id === problemId)?.rebuttals.at(-1);
      showToast(
        last?.outcome === 'conceded'
          ? t('exercise.wb.toast.rebuttalConceded')
          : last?.outcome === 'upheld'
            ? t('exercise.wb.toast.rebuttalUpheld')
            : t('exercise.wb.toast.rebuttalPartial'),
      );
    } catch (e) {
      showToast(t('exercise.wb.toast.rebuttalFailed', { error: (e as Error).message }));
    } finally {
      setBusyFor(problemId, false);
    }
  };

  /** 题卡的回调（稳定身份，见 useStableActions / ProblemCardItem）。 */
  const cardActions = useStableActions<CardActions>({
    save: saveProblem,
    check: checkProblem,
    ask: (cid, sid, pid, question, history) =>
      apiPost<AskResult>('ask', { course_id: cid, sheet_id: sid, problem_id: pid, question, history }),
    compute: (cid, sid, pid, draft) =>
      apiPost<ComputeResultView>('compute', { course_id: cid, sheet_id: sid, problem_id: pid, draft }),
    approach: (cid, sid, pid) =>
      apiPost<ApproachResult & { ok: boolean; error?: string }>('approach', { course_id: cid, sheet_id: sid, problem_id: pid }),
    attach: attachImage,
    deleteImage,
    rebut,
    collectMistake,
    splitParts: (cid, sid, pid) => splitParts(cid, sid, pid),
    remove: deleteProblem,
    toast: showToast,
  });

  const newSheet = async (): Promise<void> => {
    if (!courseId) {
      showToast(t('exercise.wb.toast.importFirst'));
      return;
    }
    // ⚠️ 不能用 window.prompt：Electron 不支持，直接抛错，桌面版这个按钮等于坏的
    setNewSheetTitle('');
    setNewSheetDue('');
    setNewSheetOpen(true);
  };

  const createSheet = async (): Promise<void> => {
    // 请求没回来之前弹窗还开着：不挡住的话连点两下就建出两套空题集
    if (!courseId || creatingSheet.current) return;
    creatingSheet.current = true;
    setCreatingSheetBusy(true);
    try {
      const r = await apiPost<{ sheet: SheetView }>('create', { course_id: courseId, title: newSheetTitle.trim(), due: newSheetDue.trim() });
      setNewSheetOpen(false);
      await loadCourses();
      await selectSheet(courseId, r.sheet.id);
      showToast(t('exercise.wb.toast.sheetCreated', { number: r.sheet.number }));
    } catch (e) {
      showToast(t('exercise.wb.toast.createFailed', { error: (e as Error).message }));
    } finally {
      creatingSheet.current = false;
      setCreatingSheetBusy(false);
    }
  };

  /** 删一套题 / 整门课（不可逆，所以要确认）。 */
  const deleteSheet = async (cid: string, m: SheetMetaView): Promise<void> => {
    if (!window.confirm(t('exercise.wb.confirm.deleteSheet', { number: m.number, answered: m.answered }))) return;
    try {
      await apiPost('delete', { scope: 'sheet', course_id: cid, sheet_id: m.id });
      if (cid === courseId && sheet?.id === m.id) setSheet(null);
      await Promise.all([loadCourses(), loadMistakes(), loadDigest(courseId)]);
    } catch (e) {
      showToast(t('exercise.common.deleteFailed', { error: (e as Error).message }));
    }
  };

  const deleteCourse = async (c: CourseView): Promise<void> => {
    if (!window.confirm(t('exercise.wb.confirm.deleteCourse', { title: c.title, n: c.sheets.length }))) return;
    try {
      await apiPost('delete', { scope: 'course', course_id: c.course_id });
      if (c.course_id === courseId) {
        setCourseId('');
        setSheet(null);
        setDigest(null);
      }
      await Promise.all([loadCourses(), loadMistakes()]);
    } catch (e) {
      showToast(t('exercise.common.deleteFailed', { error: (e as Error).message }));
    }
  };

  /** 重新分块：默认**用 LLM**（regex 对 LaTeX 排版基本没救）。 */
  const resplit = async (useLlm: boolean): Promise<void> => {
    if (!courseId || !sheet) return;
    const tip = useLlm ? t('exercise.wb.confirm.resplitLlm') : t('exercise.wb.confirm.resplitRules');
    if (!window.confirm(tip)) return;
    setBusy(true);
    try {
      const r = await apiPost<{ sheet: SheetView; used_llm?: boolean; note?: string }>('resplit', {
        course_id: courseId,
        sheet_id: sheet.id,
        use_llm: useLlm,
      });
      applySheet(courseId, r.sheet);
      showToast(
        t('exercise.wb.toast.resplit', {
          n: r.sheet.problems.length,
          mode: r.used_llm ? t('exercise.wb.toast.resplitLlm') : t('exercise.wb.toast.resplitRules'),
        }),
      );
    } catch (e) {
      showToast(t('exercise.wb.toast.resplitFailed', { error: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  /** 导出纯文本（markdown）：确定性输出，给 git 管理用。 */
  const exportText = async (): Promise<void> => {
    setBusy(true);
    try {
      const r = await apiPost<{
        dir: string;
        written: string[];
        unchanged: string[];
        removed: string[];
        files: string[];
      }>('export_text', {});
      await refreshAfterWrite();
      showToast(
        t('exercise.wb.toast.exported', {
          dir: r.dir,
          written: r.written.length,
          unchanged: r.unchanged.length,
          removed: r.removed.length ? t('exercise.wb.toast.exportedRemoved', { n: r.removed.length }) : '',
          files: r.files.length,
        }),
      );
    } catch (e) {
      showToast(t('exercise.wb.toast.exportFailed', { error: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const buildSubmission = async (): Promise<void> => {
    if (!courseId || !sheet) return;
    setBusy(true);
    setPrintUrl('');
    setSubmissionUrl('');
    try {
      const r = await apiPost<{ url: string; pages: number; bytes: number; renderer?: string; math_warnings?: string[] }>(
        'build_submission',
        {
          course_id: courseId,
          sheet_id: sheet.id,
        },
      );
      await refreshAfterWrite();
      showToast(
        t('exercise.wb.toast.submission', {
          pages: r.pages,
          kb: Math.round(r.bytes / 1024),
          renderer: r.renderer ?? t('exercise.wb.renderer.browser'),
        }) +
          (r.math_warnings?.length
            ? t('exercise.wb.toast.submissionMathWarn', {
                n: r.math_warnings.length,
                list: r.math_warnings.join('\n'),
              })
            : ''),
      );
      if (!openOrDownload(r.url)) setSubmissionUrl(r.url);
    } catch (e) {
      const err = e as ApiError;
      showToast(err.message);
      if (typeof err.payload?.print_url === 'string') setPrintUrl(err.payload.print_url);
    } finally {
      setBusy(false);
    }
  };

  const syncWorldbook = async (): Promise<void> => {
    setBusy(true);
    try {
      const r = await apiPost<{ written: number; skipped: number; failed: number; removed?: number }>('sync_worldbook', {
        course_id: courseId || undefined,
      });
      await Promise.all([loadMistakes(), sheet ? reloadSheet(courseId, sheet.id) : undefined]);
      showToast(
        t('exercise.wb.toast.worldbook', {
          written: r.written,
          skipped: r.skipped,
          removed: r.removed ?? 0,
        }),
      );
    } catch (e) {
      showToast(t('exercise.wb.toast.syncFailed', { error: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const exportHandoff = async (): Promise<void> => {
    setBusy(true);
    try {
      const r = await apiPost<{ files: string[]; dir: string }>('export_handoff', { course_id: courseId || undefined });
      showToast(
        t('exercise.wb.toast.handoffExported', {
          dir: r.dir,
          files: r.files.map((f) => f.split(/[\\/]/).pop()).join(t('exercise.common.enumSep')),
        }),
      );
    } catch (e) {
      showToast(t('exercise.wb.toast.exportFailed', { error: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const importHandoff = async (): Promise<void> => {
    setBusy(true);
    try {
      const pre = await apiPost<{
        degraded?: boolean;
        previews?: string[];
        memories?: number;
        worldbook?: number;
        dropped?: number;
        outcomes?: string[];
      }>('import_handoff', { dry_run: true });
      if (pre.degraded) {
        showToast(t('exercise.wb.toast.importPreview', { list: (pre.previews ?? []).join('\n') }));
        return;
      }
      const summary = (pre.outcomes ?? []).slice(0, 4).join('\n');
      const ok = window.confirm(
        t('exercise.wb.confirm.importHandoff', {
          memories: pre.memories ?? 0,
          worldbook: pre.worldbook ?? 0,
          dropped: pre.dropped ?? 0,
          summary,
        }),
      );
      if (!ok) {
        showToast(t('exercise.wb.toast.importCancelled'));
        return;
      }
      const r = await apiPost<{ memories?: number; worldbook?: number; dropped?: number }>('import_handoff', {
        dry_run: false,
      });
      await Promise.all([loadMistakes(), sheet ? reloadSheet(courseId, sheet.id) : undefined]);
      showToast(
        t('exercise.wb.toast.imported', {
          memories: r.memories ?? 0,
          worldbook: r.worldbook ?? 0,
          dropped: r.dropped ?? 0,
        }),
      );
    } catch (e) {
      showToast(t('exercise.wb.toast.importFailed', { error: (e as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const addLesson = async (): Promise<void> => {
    if (!courseId || !sheet) return;
    const text = lessonDraft.trim();
    if (!text) return;
    try {
      const r = await apiPost<{ sheet: SheetView }>('lesson', {
        op: 'add',
        course_id: courseId,
        sheet_id: sheet.id,
        text,
      });
      applySheet(courseId, r.sheet);
      setLessonDraft('');
      showToast(t('exercise.wb.toast.lessonAdded'));
    } catch (e) {
      showToast(t('exercise.wb.toast.lessonFailed', { error: (e as Error).message }));
    }
  };

  const deleteLesson = async (lessonId: string): Promise<void> => {
    if (!courseId || !sheet) return;
    try {
      const r = await apiPost<{ sheet: SheetView }>('lesson', {
        op: 'delete',
        course_id: courseId,
        sheet_id: sheet.id,
        lesson_id: lessonId,
      });
      applySheet(courseId, r.sheet);
    } catch (e) {
      showToast(t('exercise.common.deleteFailed', { error: (e as Error).message }));
    }
  };

  /** 失败时抛错：错题面板据此提示（不能在这里吞掉，否则面板会照样提示"已保存"）。 */
  const patchMistake = async (id: string, patch: { lesson?: string; mastered?: boolean; tags?: string[] }): Promise<void> => {
    await apiPost('patch_mistake', { id, patch });
    await loadMistakes();
  };

  const jumpToMistake = async (cid: string, sid: string, problemId: string): Promise<void> => {
    if (!(await openSheet(cid, sid))) return;
    window.setTimeout(() => {
      document.getElementById(`lec-problem-${problemId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 120);
  };

  const openPdf = (kind: 'source_pdf' | 'submission', download = false): void => {
    if (!courseId || !sheet) return;
    const q = new URLSearchParams({ action: kind, course: courseId, sheet: sheet.id });
    if (download) q.set('download', '1');
    openOrDownload(`${API_BASE}?${q.toString()}`);
  };

  const openPrint = (): void => {
    if (!courseId || !sheet) return;
    const u =
      printUrl || `${API_BASE}?action=print&course=${encodeURIComponent(courseId)}&sheet=${encodeURIComponent(sheet.id)}`;
    window.open(u, '_blank');
  };

  // ---------- 渲染 ----------

  /** 题卡（独立题或小题）。 */
  const renderCard = (p: ProblemView): JSX.Element | null => {
    if (!sheet) return null;
    return (
      <ProblemCardItem
        key={`${courseId}/${sheet.id}/${p.id}`}
        courseId={courseId}
        sheetId={sheet.id}
        problem={p}
        busy={busyIds.has(p.id)}
        pageImageUrl={pageUrlOf(p.page)}
        actions={cardActions}
      />
    );
  };

  const pageUrlOf = (page: number): string | undefined =>
    sheet?.has_page_images && courseId
      ? `${API_BASE}?action=page&course=${encodeURIComponent(courseId)}&sheet=${encodeURIComponent(sheet.id)}&page=${page || 1}`
      : undefined;


  if (loading) {
    return (
      <div className={EX_CLASS} data-standalone={standalone ? '1' : '0'}>
        <div className="lec-empty lec-empty-big" style={{ margin: 'auto' }}>
          <div className="lec-empty-h">{t('exercise.wb.title')}</div>
          <p>{t('exercise.common.loading')}</p>
        </div>
      </div>
    );
  }

  const progress = sheet?.progress;

  return (
    <div className={EX_CLASS} data-standalone={standalone ? '1' : '0'} data-workbench="1">
      {/* ── 顶栏 ── */}
      <div className="lec-top">
        {!minimal && (
          <button
            type="button"
            className="lec-icon-btn"
            title={navOpen ? t('exercise.wb.nav.collapse') : t('exercise.wb.nav.expand')}
            onClick={() => setNavOpen((v) => !v)}
          >
            {navOpen ? '‹' : '›'}
          </button>
        )}
        <span className="lec-title">{t('exercise.wb.title')}</span>
        <span className="lec-sub">
          {minimal
            ? t('exercise.scratch.title')
            : sheet
              ? `${current?.title ?? courseId} · Übungsblatt ${sheet.number}`
              : t('exercise.wb.noSheet')}
        </span>
        <span className="lec-grow" />
        {!minimal && (
          <>
            <button type="button" className="lec-btn-tiny" onClick={() => setImportOpen(true)}>
              {t('exercise.wb.importPdf')}
            </button>
            <button type="button" className="lec-btn" onClick={() => void buildSubmission()} disabled={busy || !sheet}>
              {busy ? t('exercise.wb.processing') : t('exercise.wb.buildSubmission')}
            </button>
            {/* 不常用的进「⋯」（2026-11-20 精简：顶栏原来一排 6 个按钮） */}
            <Menu
              title={t('exercise.common.more')}
              items={[
                { label: t('exercise.wb.newSheet'), onSelect: () => void newSheet(), disabled: !courseId },
                { label: t('exercise.wb.exportText'), title: t('exercise.wb.exportTextTitle'), onSelect: () => void exportText(), disabled: busy },
                { label: t('exercise.wb.exportHandoff'), onSelect: () => void exportHandoff(), disabled: busy },
                { label: t('exercise.wb.importHandoff'), onSelect: () => void importHandoff(), disabled: busy },
              ]}
            />
          </>
        )}
        <button
          type="button"
          className="lec-btn-tiny"
          data-active={minimal ? '1' : '0'}
          title={minimal ? t('exercise.scratch.exit') : t('exercise.scratch.enter')}
          onClick={() => setMinimal((v) => !v)}
        >
          {minimal ? t('exercise.scratch.exit') : t('exercise.scratch.enter')}
        </button>
        <button type="button" className="lec-icon-btn" title={t('exercise.common.close')} onClick={onClose}>
          ✕
        </button>
      </div>

      <div className="lec-wb" data-minimal={minimal ? '1' : '0'}>
        {minimal ? (
          <ScratchWorkspace onToast={showToast} />
        ) : (
          <>
        {/* ── 左栏：课程 / 套题 ── */}
        {navOpen ? (
          <aside className="lec-wb-nav">
            <div className="lec-wb-navhead">Übungsblätter</div>

            {!courses.length && (
              <div className="lec-hint" style={{ padding: '0 10px' }}>
                {t('exercise.wb.noCourses')}
                <br />
                {t('exercise.wb.noCoursesHint')}
              </div>
            )}

            {/* 课程列表：和 lecture 一样，每门课可折叠，套题列在课程下面 */}
            {courses.map((c) => {
              const isOpen = collapsed[c.course_id] !== undefined ? !collapsed[c.course_id] : c.course_id === courseId;
              return (
                <div key={c.course_id} className="lec-course">
                  <div className="lec-course-name" title={c.course_id}>
                    <button
                      type="button"
                      className="lec-course-toggle"
                      aria-expanded={isOpen}
                      title={isOpen ? t('exercise.wb.course.collapse') : t('exercise.wb.course.expand')}
                      onClick={() => setCollapsed((prev) => ({ ...prev, [c.course_id]: isOpen }))}
                    >
                      {isOpen ? '▾' : '▸'}
                    </button>
                    <span className="lec-course-title" onClick={() => setCollapsed((prev) => ({ ...prev, [c.course_id]: isOpen }))}>
                      {c.title}
                      {c.semester ? <span className="lec-course-sem">{c.semester}</span> : null}
                      {!isOpen && c.sheets.length ? <span className="lec-course-count">{c.sheets.length}</span> : null}
                    </span>
                    <button
                      type="button"
                      className="lec-del lec-del-course"
                      title={t('exercise.wb.course.deleteTitle', { title: c.title })}
                      onClick={(e) => {
                        e.stopPropagation();
                        void deleteCourse(c);
                      }}
                    >
                      ✕
                    </button>
                  </div>
                  {isOpen && c.sheets.length === 0 ? (
                    <div className="lec-hint" style={{ padding: '2px 10px 6px' }}>
                      {t('exercise.wb.noSheets')}
                    </div>
                  ) : null}
                  {isOpen
                    ? c.sheets.map((m) => (
                        <div key={m.id} className="lec-unit-row">
                          <button
                            type="button"
                            className="lec-unit"
                            data-active={c.course_id === courseId && sheet?.id === m.id ? '1' : '0'}
                            onClick={() => void openSheet(c.course_id, m.id)}
                            title={t('exercise.wb.unitTitle', {
                              answered: m.answered,
                              total: m.total,
                              hint: m.next_hint,
                            })}
                          >
                            <span className="lec-unit-title">
                              Blatt {m.number}
                              {m.title ? ` · ${m.title}` : ''}
                            </span>
                            <span className="lec-unit-meta">
                              {t('exercise.wb.unitMeta', { answered: m.answered, total: m.total })}
                              {m.needs_fix ? t('exercise.wb.needsFix', { n: m.needs_fix }) : ''}
                              {dueText(t, m) ? ` · ${dueText(t, m)}` : ''}
                            </span>
                            <span className="lec-progress">
                              <i style={{ width: `${Math.max(2, m.percent)}%` }} />
                            </span>
                          </button>
                          <button
                            type="button"
                            className="lec-del"
                            title={t('exercise.wb.sheet.deleteTitle', { number: m.number })}
                            onClick={(e) => {
                              e.stopPropagation();
                              void deleteSheet(c.course_id, m);
                            }}
                          >
                            ✕
                          </button>
                        </div>
                      ))
                    : null}
                </div>
              );
            })}

            {error ? <div className="lec-warn" style={{ padding: '0 10px' }}>{error}</div> : null}
          </aside>
        ) : null}

        {/* ── 中栏：套题 ── */}
        <main className="lec-wb-main">
          <div className="lec-wb-scroll" ref={scrollRef}>
            {!sheet && (
              <div className="lec-empty lec-empty-big">
                <div className="lec-empty-h">{t('exercise.wb.title')}</div>
                <p>
                  {t('exercise.wb.empty.lead')}
                  <b>{t('exercise.wb.empty.strong')}</b>
                  {t('exercise.wb.empty.tail')}
                </p>
                <p className="lec-hint">{t('exercise.wb.empty.hint')}</p>
              </div>
            )}

            {sheet && (
              <>
                <div className="lec-sheethead">
                  <h1>
                    Übungsblatt {sheet.number}
                    {sheet.title ? ` — ${sheet.title}` : ''}
                  </h1>
                  <Menu
                    title={t('exercise.wb.sheetTools')}
                    align="left"
                    items={[
                      { label: t('exercise.wb.openSourcePdf'), onSelect: () => openPdf('source_pdf'), disabled: !sheet.source_pdf },
                      sheet.submitted_at ? { label: t('exercise.wb.downloadSubmission'), onSelect: () => openPdf('submission', true) } : null,
                      { label: t('exercise.wb.addProblem'), onSelect: () => void addProblem() },
                      { label: t('exercise.group.splitAllMenu'), title: t('exercise.problem.splitPartsTitle'), onSelect: () => void splitAllParts(), disabled: busy },
                      { label: t('exercise.wb.resplitLlm'), onSelect: () => void resplit(true), disabled: busy },
                      { label: t('exercise.wb.resplitRules'), onSelect: () => void resplit(false), disabled: busy },
                    ]}
                  />
                  <span className="lec-hint">
                    {t('exercise.wb.summary', {
                      answered: progress?.answered ?? 0,
                      total: progress?.total ?? 0,
                      checked: progress?.checked ?? 0,
                    })}
                    {progress?.needsFix ? t('exercise.wb.needsFix', { n: progress.needsFix }) : ''}
                    {sheet.due ? t('exercise.wb.summaryDue', { date: sheet.due }) : ''}
                    {sheet.submitted_at ? t('exercise.wb.submitted', { pages: sheet.submission_pages }) : ''}
                  </span>
                </div>

                {sheet.progress_digest && (
                  <div className="lec-digest">
                    <b>{t('exercise.wb.progressDigest')}</b>
                    {sheet.progress_digest}
                  </div>
                )}
                {sheet.needs_manual_text && (
                  <div className="lec-nextstep">{t('exercise.wb.needsManualText')}</div>
                )}
                {sheet.next_hint && <div className="lec-nextstep">{sheet.next_hint}</div>}
                {submissionUrl && (
                  <div className="lec-nextstep">
                    {t('exercise.wb.submissionReady')}
                    <button type="button" className="lec-btn lec-btn-ghost" style={{ marginLeft: 6 }} onClick={() => openOrDownload(submissionUrl)}>
                      {t('exercise.wb.openSubmission')}
                    </button>
                  </div>
                )}
                {printUrl && (
                  <div className="lec-nextstep">
                    {t('exercise.wb.noChrome')}
                    <button type="button" className="lec-btn lec-btn-ghost" style={{ marginLeft: 6 }} onClick={openPrint}>
                      {t('exercise.wb.openPrint')}
                    </button>
                  </div>
                )}

                {sheet.problems.length === 0 && (
                  <div className="lec-empty">{t('exercise.wb.noProblems')}</div>
                )}

                {problemBlocks(sheet).map((b) =>
                  b.kind === 'single' ? (
                    renderCard(b.problem)
                  ) : (
                    <GroupCard
                      key={`${courseId}/${sheet.id}/group/${b.group.id}`}
                      group={b.group}
                      parts={b.parts}
                      pageImageUrl={pageUrlOf(b.group.page)}
                      checking={b.parts.filter((x) => busyIds.has(x.id)).length}
                      onCheckParts={() => void checkGroupParts(b.group.id)}
                      onSaveGroup={(patch) => saveGroup(b.group.id, patch)}
                      onMerge={() => void mergeParts(b.group.id)}
                      onToast={showToast}
                    >
                      {b.parts.map((x) => renderCard(x))}
                    </GroupCard>
                  ),
                )}
                <div style={{ height: 40 }} />
              </>
            )}
          </div>
        </main>

        {/* ── 右栏：符号 / 错题本 / 经验 / 进度 ── */}
        <aside className="lec-wb-side">
          <div className="lec-sidetabs">
            <button type="button" className="lec-sidetab" data-active={tab === 'symbols' ? '1' : '0'} onClick={() => setTab('symbols')}>
              {t('exercise.wb.tab.symbols')}
            </button>
            <button type="button" className="lec-sidetab" data-active={tab === 'mistakes' ? '1' : '0'} onClick={() => setTab('mistakes')}>
              {t('exercise.wb.tab.mistakes')}
            </button>
            <button type="button" className="lec-sidetab" data-active={tab === 'lessons' ? '1' : '0'} onClick={() => setTab('lessons')}>
              {t('exercise.wb.tab.lessons')}
            </button>
            <button type="button" className="lec-sidetab" data-active={tab === 'progress' ? '1' : '0'} onClick={() => setTab('progress')}>
              {t('exercise.wb.tab.progress')}
            </button>
          </div>
          <div className="lec-sidebody">
            {tab === 'symbols' && (
              <SymbolPanel
                onInsert={(text, caret) => insertIntoActiveEditor(text, caret)}
                onToast={showToast}
              />
            )}

            {tab === 'mistakes' && (
              <MistakesPanel
                mistakes={mistakes}
                busy={busy}
                onPatch={patchMistake}
                onDelete={async (id) => {
                  // 失败时抛错，错题面板负责提示
                  await apiPost('delete_mistake', { id });
                  // 题卡上的「已加入错题本」也跟着变（服务端已把 id 从题目上摘掉）
                  await Promise.all([loadMistakes(), courseId && sheet ? reloadSheet(courseId, sheet.id) : undefined]);
                }}
                onJump={(cid, sid, pid) => void jumpToMistake(cid, sid, pid)}
                onSyncWorldbook={() => void syncWorldbook()}
                onToast={showToast}
              />
            )}

            {tab === 'lessons' && (
              <div>
                <div className="lec-hint">
                  {t('exercise.wb.lessons.hint')}
                </div>
                <textarea
                  className="lec-mistake-lesson"
                  placeholder={t('exercise.wb.lessons.placeholder')}
                  value={lessonDraft}
                  onChange={(e) => setLessonDraft(e.currentTarget.value)}
                />
                <div className="lec-toolrow">
                  <button type="button" className="lec-btn" onClick={() => void addLesson()} disabled={!lessonDraft.trim()}>
                    {t('exercise.wb.lessons.add')}
                  </button>
                  <span className="lec-grow" />
                  <button type="button" className="lec-btn lec-btn-ghost" onClick={() => void syncWorldbook()} disabled={busy}>
                    {t('exercise.wb.lessons.sync')}
                  </button>
                </div>

                {(sheet?.lessons.length ?? 0) === 0 && <div className="lec-empty">{t('exercise.wb.lessons.empty')}</div>}
                {sheet?.lessons.map((l) => (
                  <div key={l.id} className="lec-mistake">
                    <div className="lec-problem-head">
                      <span className="lec-badge">
                        {l.in_worldbook ? t('exercise.mistakes.inWorldbook') : t('exercise.wb.lessons.pendingSync')}
                      </span>
                      <span className="lec-mistake-path">{new Date(l.created_at).toLocaleDateString()}</span>
                      <span className="lec-grow" />
                      <button type="button" className="lec-del" onClick={() => void deleteLesson(l.id)}>
                        ✕
                      </button>
                    </div>
                    <MathText text={l.text} compact />
                  </div>
                ))}
              </div>
            )}

            {tab === 'progress' && (
              <div>
                {!digest && <div className="lec-empty">{t('exercise.wb.progress.pickCourse')}</div>}
                {digest && (
                  <>
                    <div className="lec-hint">{t('exercise.wb.progress.hint')}</div>
                    <div className="lec-digest" style={{ marginTop: 0 }}>
                      {digest.digest || t('exercise.wb.progress.empty')}
                    </div>
                    <div className="lec-hint" style={{ marginTop: 10 }}>
                      <div>
                        {t('exercise.wb.progress.sheets', {
                          submitted: digest.stats.sheetsSubmitted,
                          total: digest.stats.sheetsTotal,
                        })}
                      </div>
                      <div>
                        {t('exercise.wb.progress.problems', {
                          answered: digest.stats.problemsAnswered,
                          total: digest.stats.problemsTotal,
                        })}
                      </div>
                      <div>{t('exercise.wb.progress.checks', { n: digest.stats.checksPassed })}</div>
                      <div>{t('exercise.wb.progress.mistakes', { n: digest.stats.unmasteredMistakes })}</div>
                    </div>
                    {digest.stats.topWeakTags.length > 0 && (
                      <div className="lec-toolrow">
                        {digest.stats.topWeakTags.map((tag) => (
                          <span key={tag} className="lec-badge">
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>
        </aside>
          </>
        )}
      </div>

      <ImportDialog
        open={importOpen}
        defaultCourse={courseId}
        onClose={() => setImportOpen(false)}
        onImported={async (cid, s, warnings) => {
          // 导入对话框不等这个回调：这里自己兜住错误，不留未处理的 rejection
          await loadCourses().catch(() => undefined);
          if ((await openSheet(cid, s.id)) && warnings.length) showToast(warnings.join('\n'));
        }}
        onToast={showToast}
      />

      {newSheetOpen && (
        <div className="lec-modal-mask" onMouseDown={(e) => e.target === e.currentTarget && setNewSheetOpen(false)}>
          <div className="lec-modal">
            <h2>{t('exercise.wb.newSheet')}</h2>
            <div className="lec-field">
              <div className="lec-label">{t('exercise.wb.prompt.sheetTitle')}</div>
              <input className="lec-input" autoFocus value={newSheetTitle} onChange={(e) => setNewSheetTitle(e.currentTarget.value)} />
            </div>
            <div className="lec-field">
              <div className="lec-label">{t('exercise.wb.prompt.sheetDue')}</div>
              <input className="lec-input" type="date" value={newSheetDue} onChange={(e) => setNewSheetDue(e.currentTarget.value)} />
            </div>
            <div className="lec-modal-actions">
              <button type="button" className="lec-btn lec-btn-ghost" onClick={() => setNewSheetOpen(false)}>
                {t('exercise.common.cancel')}
              </button>
              <button type="button" className="lec-btn" disabled={creatingSheetBusy} onClick={() => void createSheet()}>
                {t('exercise.wb.newSheet')}
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className="lec-toast">{toast}</div>}
    </div>
  );
}
