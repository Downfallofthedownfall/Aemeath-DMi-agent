// ============================================================
// client/answer-editor.tsx — 答案编辑区（**边写边渲染 LaTeX**）
//
// 用户要求：
//   ① "输入框最好也要能渲染 LaTeX，否则做题的时候眼花缭乱的"
//   ② "符号键盘也要可以点击后注入当前输入框，复制功能也保留"
//
// ① 的做法：输入框与渲染结果**左右并排**（.lec-editor），滚动同步；
//    另有「只写」和「只看渲染」两个模式。不做"输入框内直接排版"的原因：
//    textarea 里没法渲染 KaTeX，真 WYSIWYG 要 contentEditable，
//    光标/撤销/中文输入法/公式边界都会崩 —— 分栏是稳妥且好用的折中。
//
// ② 的做法（2026-10-20 修）：**按 DOM 元素登记**插入器（WeakMap），
//    focus 时把该 textarea 记为"当前目标"，点符号时先看活动元素、
//    再退回"最近聚焦的 textarea"。早先按函数身份登记 + 在每次 render 的
//    effect 清理里把 active 置空 —— 结果**只有第一次点进输入框能插入**，
//    之后 active 永远是 null（用户实测报的就是这个）。
//
// 保存：900ms 防抖 + 失焦；答案一改，host 会把旧检查标 stale（D6）。
//
// 「计算 =」（2026-11-27）：顶栏按钮把式子末尾写了 `=` 的地方算出来、直接填进答案
// （计算器，不解题：见 src/compute.ts）。填入走和打字一样的保存路径；「撤销填入」恢复填之前的答案。
// ============================================================

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { ProblemView } from './api.ts';
import { MathText } from './math.tsx';
import { useT, useLocale } from './i18n.ts';
import { hasMath } from '../math-parse.ts';
import { applyComputeFills, findComputeTargets } from '../compute-fill.ts';
import { ComputeBox, type ComputeOutcome, type ComputeResultView } from './compute-panel.tsx';
import { collectMathLiveReplacements, collectMathIssuesInText } from '../mathlive-compat.ts';

export type Inserter = (text: string, caretOffset: number) => boolean;

/** 每个 textarea 自己的插入实现（WeakMap：元素换/卸载自动失效，不需要手动清理）。 */
const inserters = new WeakMap<HTMLTextAreaElement, Inserter>();
/** 最近聚焦的答案框（符号面板在右栏，点按钮时它仍应是活动目标）。 */
let activeTextArea: HTMLTextAreaElement | null = null;

export function registerInserter(ta: HTMLTextAreaElement, fn: Inserter): void {
  inserters.set(ta, fn);
}

export function setActiveTextArea(ta: HTMLTextAreaElement | null): void {
  activeTextArea = ta;
  if (typeof document !== 'undefined') {
    if (ta) document.body.dataset.exActiveEditor = '1';
    else delete document.body.dataset.exActiveEditor;
  }
}

/**
 * 符号面板调用：插到当前答案框；返回 false 表示"没有可插入的目标"
 * （调用方退回复制到剪贴板）。
 */
export function insertIntoActiveEditor(text: string, caretOffset: number): boolean {
  const el =
    activeTextArea ??
    (typeof document !== 'undefined' && document.activeElement instanceof HTMLTextAreaElement
      ? document.activeElement
      : null);
  if (!el) return false;
  const fn = inserters.get(el);
  if (!fn) return false;
  try {
    return fn(text, caretOffset);
  } catch {
    return false;
  }
}

export interface AnswerEditorProps {
  problem: ProblemView;
  onSave: (patch: { answer?: string; notes?: string }) => Promise<void>;
  /** 不传 = 不显示检查按钮（精简布局里检查在 problem-tools 的操作栏） */
  onCheck?: () => void;
  /** 可选：极简模式没有错题本，不传就不显示按钮 */
  onCollectMistake?: () => void;
  onToast: (msg: string) => void;
  busy?: boolean;
  /** 图片附件：上传（File → 后端存盘）/ 删除 / 取 URL */
  onAttachImage?: (file: File) => Promise<void>;
  onDeleteImage?: (imageId: string) => void;
  imageUrl?: (name: string) => string;
  /**
   * 精简布局（2026-11-20）：不画「＋图片」那一行和底部按钮行（检查 / 错题本在操作栏和「⋯」里）；
   * 备注框只在 showNotes 或已有备注时出现。
   */
  compact?: boolean;
  showNotes?: boolean;
  /** 「计算 =」：把当前草稿发给 host 算（不传 = 不显示按钮） */
  onCompute?: (draft: string) => Promise<ComputeResultView>;
}

const SAVE_DEBOUNCE_MS = 900;

type EditorMode = 'split' | 'write' | 'render';

export function AnswerEditor({
  problem,
  onSave,
  onCheck,
  onCollectMistake,
  onToast,
  busy = false,
  onAttachImage,
  onDeleteImage,
  imageUrl,
  compact = false,
  showNotes = false,
  onCompute,
}: AnswerEditorProps): JSX.Element {
  const t = useT();
  const locale = useLocale();
  const [draft, setDraft] = useState(problem.answer);
  const [notes, setNotes] = useState(problem.notes);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [mode, setMode] = useState<EditorMode>('split');
  const [computeBusy, setComputeBusy] = useState(false);
  const [computed, setComputed] = useState<ComputeOutcome | null>(null);
  /** 撤销填入：只有答案还是"刚填完"的样子才能整体恢复 */
  const [undoFill, setUndoFill] = useState<{ before: string; after: string } | null>(null);
  /**
   * 预览和公式提示用"延后"的草稿：打字优先，渲染在空闲时跟上（React 18 useDeferredValue）。
   * KaTeX 结果另有缓存（mathlive-compat.ts），每次按键只有正在改的那个公式会真的解析。
   */
  const shownDraft = useDeferredValue(draft);
  const hasComputeTarget = useMemo(() => !!onCompute && findComputeTargets(shownDraft).length > 0, [shownDraft, onCompute]);
  // 公式内容层面的提示（渲染期兼容 + 未知命令）
  const mathReplacements = useMemo(() => collectMathLiveReplacements(shownDraft, locale === 'en' ? 'en' : 'zh'), [shownDraft, locale]);
  const mathIssues = useMemo(() => collectMathIssuesInText(shownDraft, locale === 'en' ? 'en' : 'zh'), [shownDraft, locale]);
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const timer = useRef<number | null>(null);
  const pending = useRef<{ answer?: string; notes?: string }>({});
  const dirtyRef = useRef(false);
  /** 进行中的保存：响应回来时编辑框里可能已经有更新的内容，不能用响应覆盖。 */
  const inflightRef = useRef<Promise<void> | null>(null);
  const flushRef = useRef<() => Promise<void>>(async () => undefined);
  // onSave / onToast 是父组件每次渲染新建的，放 ref 里：effect 不依赖它们（见卸载 effect 的注释）
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  /** 让"稳定的插入器"始终调到最新的 schedule 实现（避免每次 render 重建插入器）。 */
  const scheduleRef = useRef<(patch: { answer?: string; notes?: string }) => void>(() => undefined);

  useEffect(() => {
    if (!dirtyRef.current && !inflightRef.current) {
      setDraft(problem.answer);
      setNotes(problem.notes);
    }
  }, [problem.answer, problem.notes, problem.answer_updated_at]);

  const flush = useCallback(async (): Promise<void> => {
    if (timer.current != null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    if (!dirtyRef.current) return;
    // ⚠️ 同一时间只发一个保存：并发时后发的请求可能先到，旧内容反而盖掉新内容。
    //    这里直接返回，上一个保存结束后会接着发。
    if (inflightRef.current) return;
    // ⚠️ 发请求前就把待保存内容取走：早先响应回来才清空，保存途中打的字被一起清掉，
    //    下一次发的是 {}，编辑框还会退回旧内容（真实丢字）。
    const patch = pending.current;
    pending.current = {};
    dirtyRef.current = false;
    setDirty(false);
    if (!Object.keys(patch).length) return;
    setSaving(true);
    let failed = false;
    const saving = onSaveRef.current(patch);
    inflightRef.current = saving;
    try {
      await saving;
      setSavedAt(Date.now());
    } catch (e) {
      failed = true;
      pending.current = { ...patch, ...pending.current }; // 新打的内容优先
      dirtyRef.current = true;
      setDirty(true);
      onToastRef.current(t('exercise.common.saveFailed', { error: (e as Error).message }));
    } finally {
      inflightRef.current = null;
      setSaving(false);
    }
    // 保存途中又有新内容：接着发。失败时不自动重试（避免死循环），等下一次输入或失焦。
    if (!failed && dirtyRef.current && timer.current == null) void flushRef.current();
  }, [t]);
  flushRef.current = flush;

  const schedule = useCallback(
    (patch: { answer?: string; notes?: string }) => {
      pending.current = { ...pending.current, ...patch };
      dirtyRef.current = true;
      setDirty(true);
      if (timer.current != null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        void flush();
      }, SAVE_DEBOUNCE_MS);
    },
    [flush],
  );
  scheduleRef.current = schedule;

  // 只在卸载时收尾。早先依赖 [onSave]，而 onSave 每次渲染都是新函数：父组件任何一次
  // 重渲染（弹个提示、切个标签）都会跑这段清理 —— 定时器被清、界面卡在"未保存"。
  useEffect(() => {
    return () => {
      if (timer.current != null) window.clearTimeout(timer.current);
      if (dirtyRef.current) {
        dirtyRef.current = false;
        const patch = pending.current;
        const save = onSaveRef.current;
        // 排在进行中的保存之后发，不和它抢（上一个失败也不影响这一个）
        void (inflightRef.current ?? Promise.resolve())
          .catch(() => undefined)
          .then(() => save(patch))
          .catch((e: unknown) => {
            onToastRef.current(t('exercise.common.saveFailed', { error: (e as Error).message }));
          });
      }
      const ta = taRef.current;
      if (ta && activeTextArea === ta) setActiveTextArea(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 插入器只建一次（依赖全在 ref 里）：读 textarea 的真实值/选区，
   * 写回 React 状态并恢复光标。稳定身份 → WeakMap 里的登记永远有效。
   */
  const inserterRef = useRef<Inserter>((text, caretOffset) => {
    const ta = taRef.current;
    if (!ta) return false;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    const next = `${ta.value.slice(0, start)}${text}${ta.value.slice(end)}`;
    setDraft(next);
    scheduleRef.current({ answer: next });
    const caret = start + Math.max(0, Math.min(caretOffset, text.length));
    window.requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(caret, caret);
    });
    return true;
  });

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    registerInserter(ta, inserterRef.current);
    return () => {
      // 元素卸载后 WeakMap 自然释放；只需保证活动目标不指向已卸载元素
      if (activeTextArea === ta) setActiveTextArea(null);
    };
  }, []);

  const syncScroll = useCallback(() => {
    const ta = taRef.current;
    const pv = previewRef.current;
    if (!ta || !pv) return;
    const max = ta.scrollHeight - ta.clientHeight;
    if (max <= 0) return;
    pv.scrollTop = (ta.scrollTop / max) * Math.max(0, pv.scrollHeight - pv.clientHeight);
  }, []);

  /** 改答案（和打字同一条保存路径） */
  const replaceDraft = (next: string): void => {
    setDraft(next);
    scheduleRef.current({ answer: next });
  };

  const runCompute = async (): Promise<void> => {
    if (!onCompute) return;
    const sent = taRef.current?.value ?? draft;
    setComputeBusy(true);
    try {
      const r = await onCompute(sent);
      const fills = r.items.map((i) => i.fill).filter((f): f is NonNullable<typeof f> => !!f);
      // 计算途中可能又打了字：按**现在**的答案回填（位置变了就按上下文找，找不到就跳过）
      const current = taRef.current?.value ?? sent;
      const out = applyComputeFills(current, fills);
      if (out.applied.length) {
        replaceDraft(out.text);
        setUndoFill({ before: current, after: out.text });
      } else {
        setUndoFill(null);
      }
      setComputed({ ...r, applied: out.applied, skipped: out.skipped });
      const notFilled = r.items.length - out.applied.length;
      onToast(
        out.applied.length
          ? notFilled
            ? t('exercise.compute.filledPartial', { n: out.applied.length, m: notFilled })
            : t('exercise.compute.filled', { n: out.applied.length })
          : t('exercise.compute.noneFilled'),
      );
    } catch (e) {
      onToast(t('exercise.compute.failed', { error: (e as Error).message }));
    } finally {
      setComputeBusy(false);
    }
  };

  const undoCompute = (): void => {
    if (!undoFill || (taRef.current?.value ?? draft) !== undoFill.after) return;
    replaceDraft(undoFill.before);
    setUndoFill(null);
    onToast(t('exercise.compute.undone'));
  };

  const savedLabel = saving
    ? t('exercise.common.saving')
    : dirty
      ? t('exercise.common.unsaved')
      : savedAt
        ? t('exercise.common.saved')
        : '';

  return (
    <div>
      <div className="lec-answer-head">
        <span>{t('exercise.answer.heading')}</span>
        <span className="lec-saved">{savedLabel}</span>
        <span className="lec-grow" />
        {onCompute ? (
          <button
            type="button"
            className="lec-btn lec-btn-ghost lec-compute-btn"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void runCompute()}
            disabled={computeBusy || !hasComputeTarget}
            title={hasComputeTarget ? t('exercise.compute.title') : t('exercise.compute.disabledTitle')}
          >
            {computeBusy ? t('exercise.compute.busy') : t('exercise.compute.button')}
          </button>
        ) : null}
        <div className="lec-toolrow" style={{ marginTop: 0 }}>
          <button type="button" className="lec-tab" data-active={mode === 'split' ? '1' : '0'} onClick={() => setMode('split')}>
            {t('exercise.answer.mode.split')}
          </button>
          <button type="button" className="lec-tab" data-active={mode === 'write' ? '1' : '0'} onClick={() => setMode('write')}>
            {t('exercise.answer.mode.write')}
          </button>
          <button type="button" className="lec-tab" data-active={mode === 'render' ? '1' : '0'} onClick={() => setMode('render')}>
            {t('exercise.answer.mode.render')}
          </button>
        </div>
      </div>

      <div className="lec-editor" data-mode={mode}>
        <textarea
          ref={taRef}
          className="lec-textarea"
          value={draft}
          placeholder={t('exercise.answer.placeholder')}
          onChange={(e) => {
            const v = e.currentTarget.value;
            setDraft(v);
            schedule({ answer: v });
          }}
          onScroll={syncScroll}
          onFocus={(e) => setActiveTextArea(e.currentTarget)}
          onBlur={(e) => {
            // 点符号时按钮 mousedown 已 preventDefault，不会走到这里；
            // 走到这里就是真的离开了 → 清掉活动目标
            if (activeTextArea === e.currentTarget) setActiveTextArea(null);
            void flush();
          }}
          spellCheck={false}
        />
        <div className="lec-preview-pane" ref={previewRef}>
          {shownDraft.trim() ? <MathText text={shownDraft} /> : null}
          {(problem.images ?? []).filter((i) => i.role !== 'problem').length > 0 && (
            <div className="lec-figure-strip">
              {(problem.images ?? []).filter((i) => i.role !== 'problem').map((img) => (
                <figure key={img.id} className="lec-figure">
                  <img src={imageUrl?.(img.name)} alt={img.caption || img.name} loading="lazy" />
                  {img.caption ? <figcaption>{img.caption}</figcaption> : null}
                  {onDeleteImage ? (
                    <button type="button" className="lec-figure-del" title={t('exercise.answer.deleteImageTitle')} onClick={() => onDeleteImage(img.id)}>
                      ×
                    </button>
                  ) : null}
                </figure>
              ))}
            </div>
          )}
        </div>
      </div>

      {computed ? (
        <ComputeBox
          result={computed}
          canUndo={!!undoFill && draft === undoFill.after}
          onUndo={undoFill ? undoCompute : undefined}
          onClear={() => {
            setComputed(null);
            setUndoFill(null);
          }}
        />
      ) : null}

      {onAttachImage && !compact ? (
        <div className="lec-toolrow" style={{ marginTop: 6 }}>
          <label className="lec-btn lec-btn-ghost" style={{ cursor: 'pointer', margin: 0 }}>
            {t('exercise.answer.addImage')}
            <input
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = '';
                if (file) void onAttachImage(file);
              }}
            />
          </label>
          <span className="lec-hint">{t('exercise.answer.imageHint')}</span>
        </div>
      ) : null}

      {shownDraft.trim() && !hasMath(shownDraft) && /\\[A-Za-z]+/.test(shownDraft) && (
        <div className="lec-hint" style={{ marginTop: 6 }}>
          {t('exercise.answer.rawCmd.lead')} <code>{t('exercise.answer.rawCmd.code')}</code> {t('exercise.answer.rawCmd.mid')}{' '}
          <code>$…$</code> {t('exercise.answer.rawCmd.tail')}
        </div>
      )}

      {/* 公式内容层面的问题（这条与上一条分工不同：上一行是"没认成公式"，这里是"认成了但内容错"） */}
      {mathReplacements.length > 0 && (
        <div className="lec-hint" style={{ marginTop: 6 }}>
          {t('exercise.answer.mathlive.lead')}
          {mathReplacements.map((r) => (
            <span key={r.from}>
              {' '}
              <code>{r.from}</code> → <code>{r.to}</code>
            </span>
          ))}
          {mathReplacements.some((r) => r.note) && (
            <>
              <br />
              {mathReplacements
                .filter((r) => r.note)
                .map((r) => r.note)
                .join(t('exercise.common.listSep'))}
            </>
          )}
        </div>
      )}
      {mathIssues.length > 0 && (
        <div className="lec-warn" style={{ marginTop: 6, fontWeight: 400 }}>
          {t('exercise.answer.katexError.lead')}
          {mathIssues.map((i) => (
            <div key={i.command} style={{ marginTop: 2 }}>
              <code>{i.command}</code>
              {i.position > 0 ? t('exercise.answer.katexError.position', { pos: i.position }) : ''} —— {i.hint}
            </div>
          ))}
        </div>
      )}

      {compact ? (
        showNotes || notes.trim() ? (
          <div className="lec-toolrow">
            <input
              className="lec-input lec-notes-input"
              placeholder={t('exercise.answer.notesPlaceholder')}
              value={notes}
              onChange={(e) => {
                const v = e.currentTarget.value;
                setNotes(v);
                schedule({ notes: v });
              }}
              onBlur={() => void flush()}
            />
          </div>
        ) : null
      ) : (
        <div className="lec-toolrow">
          {onCheck ? (
            <button type="button" className="lec-btn" onClick={onCheck} disabled={busy}>
              {busy ? t('exercise.check.busy') : t('exercise.answer.check')}
            </button>
          ) : null}
          {onCollectMistake ? (
            <button type="button" className="lec-btn lec-btn-ghost" onClick={onCollectMistake}>
              {t('exercise.answer.collectMistake')}
            </button>
          ) : null}
          <span className="lec-grow" />
          <input
            className="lec-input"
            style={{ width: 220 }}
            placeholder={t('exercise.answer.notesPlaceholder')}
            value={notes}
            onChange={(e) => {
              const v = e.currentTarget.value;
              setNotes(v);
              schedule({ notes: v });
            }}
            onBlur={() => void flush()}
          />
        </div>
      )}
    </div>
  );
}
