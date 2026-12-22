import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Play } from 'lucide-react';
import type { Snapshot, Task } from '../shared/types';
import type { WorkItem } from '../shared/work';
import {
  isWorkResumeTask,
  type WorkResumeEvidence,
  type WorkResumeItem,
  type WorkResumeResult,
} from '../shared/work-resume';
import { api } from './api';
import { Button, Field, Modal } from './components';
import { dateLabel, useApp } from './context';

type Target = { work: WorkItem; tasks: Task[]; evidence?: WorkResumeEvidence };
function needsConfirmation({ work, evidence }: Target) {
  return Boolean(evidence || work.checkpoint.uncertainActions.length);
}
type ReviewDraft = { previous: string; result: string; nextStep: string };

export function canResumeWork(work: WorkItem, data: Snapshot) {
  if (work.status !== 'paused' && work.status !== 'blocked') return false;
  const room = data.rooms.find((item) => item.id === work.roomId);
  if (!room || room.archived || room.deletion || room.paused) return false;
  if ((room.autonomousWakeups?.mode ?? 'off') !== 'off') return true;
  return (
    !!work.unscheduledOrigin &&
    !data.wakeups?.some((wake) => wake.workId === work.id && wake.status === 'scheduled')
  );
}

// Keep each work and its tasks in the same request. Bound large selections by
// the server's count and body limits, even with long multilingual review notes.
function* batches(items: WorkResumeItem[]) {
  let batch: WorkResumeItem[] = [];
  let bytes = 0;
  let tasks = 0;
  const encoder = new TextEncoder();
  for (const item of items) {
    const size = encoder.encode(JSON.stringify(item)).length + 1;
    const count = item.tasks?.length ?? 0;
    if (batch.length && (batch.length >= 200 || bytes + size > 500_000 || tasks + count > 200)) {
      yield batch;
      batch = [];
      bytes = tasks = 0;
    }
    batch.push(item);
    bytes += size;
    tasks += count;
  }
  if (batch.length) yield batch;
}

export function useWorkResume(onSuccess?: (ids: Set<string>) => void) {
  const { data, connected, mutate, toast, t } = useApp();
  const [review, setReview] = useState<Target[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const preview = useRef<AbortController | null>(null);
  useEffect(() => () => preview.current?.abort(), [data.settings.workspacePath]);
  // Chrome blurs the trigger while the preview request disables it. Restore
  // it before Modal captures where to send keyboard focus on dismissal.
  const trigger = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (review && trigger.current) {
      trigger.current.focus({ preventScroll: true });
      trigger.current = null;
    }
  }, [review]);

  async function submit(targets: Target[], items: WorkResumeItem[]) {
    if (lock.current || connected === false) return;
    lock.current = true;
    setBusy(true);
    setError('');
    const succeeded = new Set<string>();
    let queued = 0;
    const errors: string[] = [];
    try {
      for (const batch of batches(items)) {
        const { results } = await mutate<{ results: WorkResumeResult[] }>(
          '/work-items/resume',
          'POST',
          { items: batch },
        );
        for (const result of results) {
          if (result.error) {
            const work = targets.find(({ work }) => work.id === result.workId)?.work;
            errors.push(`${work?.name ?? result.workId} — ${result.error}`);
          } else {
            succeeded.add(result.workId);
            queued += result.queuedTaskIds.length;
          }
        }
      }
    } catch (cause) {
      errors.push(
        cause instanceof Error
          ? cause.message
          : t('再開できませんでした。', 'Could not resume work.'),
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
    if (succeeded.size) {
      onSuccess?.(succeeded);
      toast(
        t(
          `仕事を${succeeded.size}件再開しました${queued ? `。タスク${queued}件を実行待ちに戻しました` : ''}`,
          `Resumed ${succeeded.size} work item(s)${queued ? ` and queued ${queued} task(s)` : ''}`,
        ),
      );
      const remaining = targets.filter(({ work }) => !succeeded.has(work.id));
      if (review) setReview(remaining.length ? remaining : undefined);
    }
    setError(errors.join('\n'));
  }

  async function begin(works: WorkItem[]) {
    if (lock.current || review || connected === false || !works.length) return;
    const opener = document.activeElement;
    setError('');
    const request = new AbortController();
    preview.current = request;
    lock.current = true;
    setBusy(true);
    const evidence = new Map<string, WorkResumeEvidence>();
    try {
      for (let i = 0; i < works.length; i += 200) {
        const { reviews } = await api<{ reviews: WorkResumeEvidence[] }>(
          '/work-items/resume/preview',
          'POST',
          { workIds: works.slice(i, i + 200).map((work) => work.id) },
          request.signal,
        );
        for (const group of reviews) evidence.set(group.workId, group);
      }
    } catch (cause) {
      if (!request.signal.aborted) {
        const message =
          cause instanceof Error
            ? cause.message
            : t('操作結果を取得できませんでした。', 'Could not load outcomes.');
        setError(message);
        toast(message, 'error');
      }
      return;
    } finally {
      preview.current = null;
      lock.current = false;
      setBusy(false);
    }
    if (request.signal.aborted) return;
    // Pin the displayed attempts. A later snapshot must not add more tasks or
    // acknowledge an operation that wasn't in the owner's review.
    const targets: Target[] = works.map((work) => ({
      work,
      evidence: evidence.get(work.id),
      tasks: [],
    }));
    const byId = new Map(targets.map((target) => [target.work.id, target]));
    for (const task of data.tasks) {
      const target = task.workId && byId.get(task.workId);
      if (target && isWorkResumeTask(target.work, task, data.wakeups ?? []))
        target.tasks.push(task);
    }
    if (targets.some((target) => needsConfirmation(target) || target.tasks.length)) {
      trigger.current = opener instanceof HTMLElement ? opener : null;
      setReview(targets);
    } else {
      void submit(
        targets,
        works.map((work) => ({ workId: work.id, baseRevision: work.revision })),
      );
    }
  }
  return {
    busy,
    begin,
    feedback: review ? (
      <WorkResumeDialog
        targets={review}
        error={error}
        busy={busy}
        onClose={() => {
          if (!lock.current) {
            setReview(undefined);
            setError('');
          }
        }}
        onSubmit={(items) => void submit(review, items)}
      />
    ) : error ? (
      <p className="form-error work-resume-error" role="alert">
        {error}
      </p>
    ) : null,
  };
}

function SelectAll({
  count,
  total,
  disabled,
  onChange,
  children,
}: {
  count: number;
  total: number;
  disabled: boolean;
  onChange: (all: boolean) => void;
  children: ReactNode;
}) {
  return (
    <label className="work-resume-check">
      <input
        type="checkbox"
        ref={(node) => {
          if (node) node.indeterminate = count > 0 && count < total;
        }}
        checked={count === total}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      {children}
    </label>
  );
}

export function useWorkSelection(works: WorkItem[]) {
  const { data, connected, t } = useApp();
  const [selection, setSelection] = useState(new Map<string, number>());
  const resume = useWorkResume((ids) =>
    setSelection((previous) => {
      const remaining = new Map(previous);
      ids.forEach((id) => remaining.delete(id));
      return remaining;
    }),
  );
  const available = works.filter((work) => canResumeWork(work, data));
  const selected = available.filter((work) => selection.get(work.id) === work.revision);
  const disabled = connected === false || resume.busy;
  return {
    toolbar: (
      <>
        {available.length > 0 && (
          <div className="work-resume-bar">
            <SelectAll
              count={selected.length}
              total={available.length}
              disabled={disabled}
              onChange={(all) =>
                setSelection(new Map(all ? available.map((work) => [work.id, work.revision]) : []))
              }
            >
              {t(
                `再開できる仕事をすべて選択（${available.length}件）`,
                `Select all resumable work (${available.length})`,
              )}
            </SelectAll>
            <Button
              type="button"
              variant="primary"
              icon={Play}
              busy={resume.busy}
              disabled={disabled || !selected.length}
              onClick={() => resume.begin(selected)}
            >
              {t(
                `選択した仕事を再開（${selected.length}件）`,
                `Resume selected (${selected.length})`,
              )}
            </Button>
          </div>
        )}
        {resume.feedback}
      </>
    ),
    row(work: WorkItem, children: ReactNode) {
      if (!available.includes(work)) return children;
      const name = `${work.name} · #${data.rooms.find((room) => room.id === work.roomId)?.name}`;
      const checked = selection.get(work.id) === work.revision;
      return (
        <div key={work.id} className="work-resume-row" data-resume-id={work.id}>
          <label className="work-resume-check">
            <input
              type="checkbox"
              checked={checked}
              disabled={disabled}
              aria-label={t(`${name}を選択`, `Select ${name}`)}
              onChange={() => {
                const next = new Map(selection);
                if (checked) next.delete(work.id);
                else next.set(work.id, work.revision);
                setSelection(next);
              }}
            />
          </label>
          {children}
          <Button
            type="button"
            icon={Play}
            disabled={disabled}
            aria-label={t(`${name}を再開`, `Resume ${name}`)}
            onClick={() => resume.begin([work])}
          >
            {t('再開', 'Resume')}
          </Button>
        </div>
      );
    },
  };
}

function WorkResumeDialog({
  targets,
  busy,
  error,
  onSubmit,
  onClose,
}: {
  targets: Target[];
  busy: boolean;
  error: string;
  onSubmit: (items: WorkResumeItem[]) => void;
  onClose: () => void;
}) {
  const { data, connected, t, locale } = useApp();
  const [confirmed, setConfirmed] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, ReviewDraft>>({});
  const [selected, setSelected] = useState(new Set<string>());
  const needsReview = targets.some(needsConfirmation);
  const tasks = targets.flatMap((target) => target.tasks);
  const selectedCount = tasks.filter((task) => selected.has(task.id)).length;
  const multiple = targets.length > 1;
  const items: WorkResumeItem[] = targets.map((target) => {
    const { work, tasks, evidence } = target;
    const item: WorkResumeItem = { workId: work.id, baseRevision: work.revision };
    if (needsConfirmation(target)) {
      const draft = drafts[work.id];
      item.review = evidence ? { receiptVersion: evidence.receiptVersion } : {};
      if (draft) {
        const comment = draft.result.trim();
        const summary = [
          draft.previous.trim(),
          comment && t(`確認結果：${comment}`, `Reviewed result: ${comment}`),
        ]
          .filter(Boolean)
          .join('\n\n');
        if (comment || draft.previous !== work.checkpoint.summary) item.review.summary = summary;
        if (draft.nextStep !== work.checkpoint.nextStep)
          item.review.nextStep = draft.nextStep.trim();
      }
    }
    const attempts = tasks.filter((task) => selected.has(task.id));
    if (attempts.length) item.tasks = attempts.map(({ id, updatedAt }) => ({ id, updatedAt }));
    return item;
  });
  const tooLong = (item: WorkResumeItem) => (item.review?.summary?.length ?? 0) > 4000;
  const stale = targets.filter(({ work }) => {
    const current = data.workItems?.find((item) => item.id === work.id);
    return !current || current.revision !== work.revision || !canResumeWork(current, data);
  });
  const disabled =
    busy ||
    stale.length === targets.length ||
    connected === false ||
    (needsReview && !confirmed) ||
    items.some(tooLong) ||
    selectedCount > 200;
  return (
    <Modal
      title={
        multiple
          ? t(`仕事を${targets.length}件再開`, `Resume ${targets.length} work items`)
          : needsReview
            ? t('結果を確認して仕事を再開', 'Review outcomes and resume work')
            : t('仕事を再開', 'Resume work')
      }
      description={
        needsReview
          ? t(
              '送信や登録などがすでに完了していないか、再開前に確認してください。',
              'Verify whether the attempted actions took effect before resuming.',
            )
          : t(
              '仕事を再開すると、今後の予約が有効になります。',
              'Resuming work enables future wake-ups.',
            )
      }
      onClose={onClose}
    >
      <form
        className="autonomous-work-review"
        onSubmit={(event) => {
          event.preventDefault();
          if (!disabled) onSubmit(items);
        }}
      >
        {targets.map(({ work, evidence }, index) => {
          const cp = work.checkpoint;
          const draft = drafts[work.id] ?? {
            previous: cp.summary,
            nextStep: cp.nextStep,
            result: '',
          };
          const change = (patch: Partial<ReviewDraft>) =>
            setDrafts({ ...drafts, [work.id]: { ...draft, ...patch } });
          const overflow = tooLong(items[index]);
          const fields = (
            <>
              <details className="autonomous-work-detail" open={overflow || undefined}>
                <summary>{t('これまでの状況', 'Previous state')}</summary>
                <Field label={t('これまでの状況', 'Previous state')}>
                  <textarea
                    rows={3}
                    maxLength={4000}
                    value={draft.previous}
                    disabled={busy}
                    onChange={(event) => change({ previous: event.target.value })}
                  />
                </Field>
                {cp.completed && (
                  <p>
                    {t('完了したこと：', 'Done so far: ')}
                    {cp.completed}
                  </p>
                )}
              </details>
              <Field
                label={t('確認した結果', 'Reviewed result')}
                hint={t('任意。空欄でも再開できます。', 'Optional. You can leave this blank.')}
              >
                <textarea
                  rows={2}
                  maxLength={4000}
                  value={draft.result}
                  disabled={busy}
                  onChange={(event) => change({ result: event.target.value })}
                  placeholder={t(
                    '例：保存済みの下書きから続ける。',
                    'e.g. Continue from the saved draft.',
                  )}
                />
              </Field>
              <Field label={t('次に行うこと', 'Next step')}>
                <textarea
                  rows={2}
                  maxLength={4000}
                  value={draft.nextStep}
                  disabled={busy}
                  onChange={(event) => change({ nextStep: event.target.value })}
                />
              </Field>
              {overflow && (
                <p className="form-error" role="alert">
                  {t(
                    'これまでの状況と確認結果を合わせて4,000文字以内にしてください。',
                    'Keep the previous state and review within 4,000 characters.',
                  )}
                </p>
              )}
            </>
          );
          return (
            <section className="work-resume-item" key={work.id}>
              <strong>{work.name}</strong> · #
              {data.rooms.find((room) => room.id === work.roomId)?.name}
              {items[index].review && (
                <>
                  <div className="autonomous-work-notice">
                    <strong>{t('確認する操作', 'Actions to review')}</strong>
                    <ul>
                      {cp.uncertainActions.map((action, i) => (
                        <li key={i}>{action}</li>
                      ))}
                      {evidence?.operations.map((op, i) => (
                        <li key={`op-${i}`}>
                          {op.toolName} · {dateLabel(op.updatedAt, locale, true)}
                          {op.draftId && (
                            <>
                              {' '}
                              · {t('下書き', 'Draft')} {op.draftId}
                            </>
                          )}
                          <small>
                            {t('タスク', 'Task')} {op.taskId}
                          </small>
                        </li>
                      ))}
                    </ul>
                  </div>
                  {multiple ? (
                    <details className="autonomous-work-detail" open={overflow || undefined}>
                      <summary>
                        {t(
                          '確認結果を記入・次の行動を編集（任意）',
                          'Add a note or edit the next step (optional)',
                        )}
                      </summary>
                      {fields}
                    </details>
                  ) : (
                    fields
                  )}
                </>
              )}
            </section>
          );
        })}
        {needsReview && (
          <label className="autonomous-work-review-confirm">
            <input
              type="checkbox"
              required
              checked={confirmed}
              disabled={busy}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            <span>
              {t(
                '上記すべての操作結果を確認し、仕事を続けてよいと判断しました。',
                'I have verified all the outcomes above and confirmed this work can continue.',
              )}
            </span>
          </label>
        )}
        {tasks.length > 0 && (
          <div className="work-resume-tasks">
            <SelectAll
              count={selectedCount}
              total={tasks.length}
              disabled={busy}
              onChange={(all) => setSelected(new Set(all ? tasks.map((task) => task.id) : []))}
            >
              {t(
                `関連する失敗・中断タスクも再開（${tasks.length}件）`,
                `Also resume failed and interrupted tasks (${tasks.length})`,
              )}
            </SelectAll>
            <p className="field-hint">
              {t(
                '選んだタスクを実行待ちに戻します。何も選ばない場合は仕事だけを再開します。',
                'Selected tasks will return to the queue. Leave all unchecked to resume work alone.',
              )}
            </p>
            <details className="autonomous-work-detail">
              <summary>
                {t(
                  `対象を確認・選択（${selectedCount}件選択中）`,
                  `Review tasks (${selectedCount} selected)`,
                )}
              </summary>
              {targets.map(({ work, tasks }) =>
                tasks.map((task) => (
                  <label key={task.id} className="work-resume-check">
                    <input
                      type="checkbox"
                      checked={selected.has(task.id)}
                      disabled={busy}
                      onChange={(event) => {
                        const next = new Set(selected);
                        if (event.target.checked) next.add(task.id);
                        else next.delete(task.id);
                        setSelected(next);
                      }}
                    />
                    <span>
                      {work.name} ·{' '}
                      {task.status === 'failed' ? t('失敗', 'Failed') : t('中断', 'Interrupted')} ·{' '}
                      {dateLabel(task.updatedAt, locale, true)}
                      <small>
                        {data.bots.find((bot) => bot.id === task.botId)?.name} · {task.id}
                      </small>
                      {task.prompt.slice(0, 180)}
                      {task.prompt.length > 180 && '…'}
                    </span>
                  </label>
                )),
              )}
            </details>
            {selectedCount > 200 && (
              <p className="form-error" role="alert">
                {t('一度に再開できるタスクは200件までです。', 'Select up to 200 tasks at a time.')}
              </p>
            )}
          </div>
        )}
        {!busy && stale.length > 0 && (
          <p role="alert" className="form-error">
            {t(
              '状態が変わった仕事があります。画面を閉じて対象を選び直してください。',
              'Some work changed. Close this dialog and reselect it to review the latest state.',
            )}
          </p>
        )}
        {error && (
          <p role="alert" className="form-error work-resume-error">
            {error}
          </p>
        )}
        <footer className="form-actions">
          <Button type="button" disabled={busy} onClick={onClose}>
            {t('キャンセル', 'Cancel')}
          </Button>
          <Button type="submit" variant="primary" busy={busy} disabled={disabled}>
            {needsReview
              ? t('確認を記録して再開', 'Save review and resume')
              : t('再開する', 'Resume')}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
