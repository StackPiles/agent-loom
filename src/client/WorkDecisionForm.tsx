import { useRef, useState } from 'react';
import { AlertCircle, ArrowRight, Check, Pause, CalendarClock } from 'lucide-react';
import type { Wakeup, WorkItem } from '../shared/work';
import type { WorkChange, WorkDecision } from '../shared/work-plans';
import { reservationSource } from '../shared/work-plans';
import { scheduleDescription } from '../shared/schedules';
import { useApp, activeStatuses, dateLabel, type Locale } from './context';
import { Button, Field } from './components';
import { createScheduleDraft, previewSchedule, ScheduleFields } from './ScheduleFields';
import { newTaskInputRequestId } from './requestId';

export function changeLabel(action: WorkChange['action'], locale: Locale) {
  return locale === 'ja'
    ? {
        guide: '仕事全体の方針を設定',
        withdraw: '全体方針を撤回',
        clear_group: '今後の区分指定を解除',
        hold: '予約を保留',
        replace: '実行内容を変更',
        skip: '今回だけ見送る',
        release: '保留を解除',
      }[action]
    : {
        guide: 'Set work guidance',
        withdraw: 'Withdraw guidance',
        clear_group: 'Clear future group rule',
        hold: 'Hold reservations',
        replace: 'Replace instructions',
        skip: 'Skip once',
        release: 'Release hold',
      }[action];
}

export function WorkDecisionForm({
  work,
  onSaved,
  initialText = '',
  initialWakeupId,
}: {
  work: WorkItem;
  onSaved: (result: WorkDecision) => void;
  initialText?: string;
  initialWakeupId?: string;
}) {
  const { data, t, locale, connected, mutate } = useApp();
  const tasks = new Map(data.tasks.map((task) => [task.id, task]));
  const currentTasks = data.tasks.filter(
    (task) =>
      task.roomId === work.roomId &&
      (task.workId === work.id || task.contextWorkId === work.id) &&
      task.kind !== 'learning' &&
      (activeStatuses.includes(task.status) || task.contextHold) &&
      !task.stopContext,
  );
  const source = (task: (typeof data.tasks)[number]) =>
    task.workId === work.id ? reservationSource(task, (id) => tasks.get(id)) : undefined;
  const live = (data.wakeups ?? []).filter(
    (w) =>
      w.workId === work.id &&
      w.roomId === work.roomId &&
      (['scheduled', 'held'].includes(w.status) ||
        (w.status === 'dispatched' && currentTasks.some((task) => source(task) === w.id))),
  );
  // Freeze the exact visible revisions through confirmation. A live patch never silently retargets a draft.
  const [snapshot, setSnapshot] = useState(() => ({
    version: work.decisionVersion ?? 0,
    wakes: live,
  }));
  const initial = live.find(
    (w) => w.id === initialWakeupId && !w.observationTrialId && w.status !== 'held',
  );
  const [action, setAction] = useState<WorkChange['action']>(
    initial
      ? 'replace'
      : initialText
        ? 'guide'
        : live.some((w) => w.status !== 'held')
          ? 'hold'
          : live.length
            ? 'release'
            : 'guide',
  );
  const [selected, setSelected] = useState<string[]>(initial ? [initial.id] : []);
  const [group, setGroup] = useState('');
  const [instruction, setInstruction] = useState(initialText);
  const [reason, setReason] = useState('');
  const [schedule, setSchedule] = useState<ReturnType<typeof createScheduleDraft>>();
  const [confirmation, setConfirmation] = useState<{
    requestId: string;
    change: WorkChange;
    tasks: string[];
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const whole = action === 'guide' || action === 'withdraw';
  const options = snapshot.wakes.filter((w) =>
    action === 'release'
      ? w.status === 'held'
      : w.status !== 'held' && !(action === 'replace' && w.observationTrialId),
  );
  const clear = action === 'clear_group';
  const choices = whole || clear ? [] : options.filter((w) => selected.includes(w.id));
  const groupRule = work.groupRules?.find((rule) => rule.group === group);
  const needsGroup =
    !group &&
    choices.some((w) =>
      work.groupRules?.some(
        (r) =>
          r.group === (w.group ?? w.key) &&
          ((action === 'release' && r.action === 'hold') ||
            (action === 'replace' && r.instruction !== instruction.trim())),
      ),
    );
  const running = currentTasks.filter(
    (task) => whole || choices.some((w) => w.id === source(task)),
  );
  const stale =
    (work.decisionVersion ?? 0) !== snapshot.version ||
    choices.some((w) => !live.some((n) => n.id === w.id && n.revision === w.revision)) ||
    (!clear &&
      !!group &&
      live.some((w) => (w.group ?? w.key) === group && !selected.includes(w.id))) ||
    (confirmation &&
      confirmation.tasks.join(',') !==
        running
          .map((t) => t.id)
          .sort()
          .join(','));
  const instructionRequired = action === 'guide' || action === 'replace';
  const decisionReason = action === 'release' ? changeLabel(action, locale) : reason.trim();
  const calendar = schedule && previewSchedule(schedule, true, undefined, Date.now(), locale);
  const eligible =
    !!decisionReason &&
    !needsGroup &&
    (!instructionRequired || !!instruction.trim()) &&
    (clear ? !!groupRule : whole || choices.length > 0) &&
    (!schedule || (!calendar?.error && !!calendar?.schedule));
  const change = (): WorkChange => {
    const base = {
      baseVersion: snapshot.version,
      reason: decisionReason,
      targets: choices.map(({ id, revision }) => ({ id, revision })),
    };
    if (action === 'guide') return { ...base, action, instruction: instruction.trim() };
    if (action === 'clear_group') return { ...base, action, group };
    if (action === 'withdraw' || action === 'skip') return { ...base, action };
    const scope = group ? { group } : {};
    return action === 'replace'
      ? {
          ...base,
          action,
          ...scope,
          instruction: instruction.trim(),
          ...(calendar?.schedule ? { schedule: calendar.schedule } : {}),
        }
      : { ...base, action, ...scope };
  };
  const resetTargets = () => {
    setConfirmation(undefined);
    setSelected([]);
    setGroup('');
    setSchedule(undefined);
    setError('');
  };
  const commit = async () => {
    if (!confirmation || lock.current || stale) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await mutate<WorkDecision>(
        `/work-items/${encodeURIComponent(work.id)}/decisions`,
        'POST',
        {
          requestId: confirmation.requestId,
          change: confirmation.change,
          locale,
          expectedTaskIds: confirmation.tasks,
        },
      );
      onSaved(result);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const actions: WorkChange['action'][] = [
    'hold',
    'skip',
    'replace',
    'release',
    'guide',
    ...(work.guidance ? ['withdraw' as const] : []),
    ...(work.groupRules?.length ? ['clear_group' as const] : []),
  ];
  return (
    <div className="plan-stack">
      {stale && (
        <div role="alert" className="plan-warning">
          {t(
            '選択後に方針・予約・作業が変わりました。最新の対象を選び直してください。',
            'The policy, reservations or tasks changed. Review the latest targets.',
          )}
          <Button
            type="button"
            onClick={() => {
              resetTargets();
              setSnapshot({ version: work.decisionVersion ?? 0, wakes: live });
            }}
          >
            {t('読み直す', 'Refresh')}
          </Button>
        </div>
      )}
      {confirmation ? (
        <section className="plan-stack">
          <h3>{t('変更内容を確認', 'Review the change')}</h3>
          <div className="plan-highlight">
            <strong>{changeLabel(action, locale)}</strong>
            {'instruction' in confirmation.change && <p>{confirmation.change.instruction}</p>}
            {calendar?.schedule && <p>{scheduleDescription(calendar.schedule, locale)}</p>}
            {action !== 'release' && <p>{confirmation.change.reason}</p>}
          </div>
          {clear ? (
            <p>
              {group} ·{' '}
              {t(
                '今後の予約に対する指定を解除します。既存の予約の保留と実行指示は変わりません。',
                'Remove the rule for future bookings. Existing holds and instructions stay in effect.',
              )}
            </p>
          ) : whole ? (
            <p>
              {t(
                'この仕事と、この仕事を参照する自動化の現在・将来のタスクに適用します。個々の予約内容は保持します。',
                'Applies to current and future tasks in this work and its linked automations. Individual reservations keep their instructions.',
              )}
            </p>
          ) : (
            <div className="plan-stack">
              {choices.map((w) => (
                <div className="plan-box" key={w.id}>
                  <strong>{w.key}</strong>
                  <p>{w.prompt}</p>
                  <small>{scheduleDescription(w.schedule, locale)}</small>
                </div>
              ))}
              {group && (
                <p>
                  {t(
                    `今後の「${group}」区分にも適用します。`,
                    `Also applies to future reservations in “${group}”.`,
                  )}
                </p>
              )}
              <p>
                {t(
                  `対象 ${choices.length} 件 · 変更しない予約 ${live.length - choices.length} 件`,
                  `${choices.length} selected · ${live.length - choices.length} unchanged`,
                )}
              </p>
            </div>
          )}
          <p className="plan-warning">
            {t(
              `現在の対象タスクは ${running.length} 件です。未開始の操作と古い承認を取り下げます。開始済みの操作は記録を確認してください。`,
              `${running.length} current tasks are in scope. Unissued actions and old approvals are withdrawn. Verify receipts for actions already started.`,
            )}
          </p>
          <div className="plan-actions">
            <Button type="button" disabled={busy} onClick={() => setConfirmation(undefined)}>
              {t('編集に戻る', 'Back to edit')}
            </Button>
            <Button
              type="button"
              variant="primary"
              icon={Check}
              busy={busy}
              disabled={!!stale || connected === false}
              onClick={commit}
            >
              {t('この内容で反映', 'Apply change')}
            </Button>
          </div>
        </section>
      ) : (
        <form
          className="plan-stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (eligible && !stale)
              setConfirmation({
                requestId: newTaskInputRequestId(),
                change: change(),
                tasks: running.map((t) => t.id).sort(),
              });
          }}
        >
          <Field label={t('変更する内容', 'Change')}>
            <select
              value={action}
              onChange={(e) => {
                resetTargets();
                setAction(e.target.value as WorkChange['action']);
              }}
            >
              {actions.map((a) => (
                <option key={a} value={a}>
                  {changeLabel(a, locale)}
                </option>
              ))}
            </select>
          </Field>
          {clear ? (
            <Field label={t('対象の区分', 'Group to clear')}>
              <select value={group} onChange={(e) => setGroup(e.target.value)} required>
                <option value="">{t('区分を選択', 'Select a group')}</option>
                {work.groupRules?.map((rule) => (
                  <option key={rule.id} value={rule.group}>
                    {rule.group} · {changeLabel(rule.action, locale)}
                  </option>
                ))}
              </select>
            </Field>
          ) : whole ? (
            <p className="plan-help">
              {t(
                '仕事全体の判断基準です。特定の予約を止めるには「予約を保留」を選びます。',
                'Use guidance for shared criteria. Select Hold reservations to stop specific scheduled actions.',
              )}
            </p>
          ) : (
            <fieldset className="plan-stack plan-fieldset">
              <legend>{t('対象の予約', 'Reservations in scope')}</legend>
              {!options.length && (
                <p className="plan-help">
                  {t('対象にできる予約はありません。', 'No eligible reservations.')}
                </p>
              )}
              {options.map((w) => (
                <label className="plan-pick" key={w.id}>
                  <input
                    type="checkbox"
                    checked={selected.includes(w.id)}
                    onChange={(e) => {
                      setSchedule(undefined);
                      setGroup('');
                      setSelected(
                        e.target.checked ? [...selected, w.id] : selected.filter((v) => v !== w.id),
                      );
                    }}
                  />
                  <span>
                    <strong>
                      {w.key} · @{data.bots.find((b) => b.id === w.botId)?.handle ?? w.botId}
                    </strong>
                    <small>
                      {scheduleDescription(w.schedule, locale)} ·{' '}
                      {w.group ?? t('旧予約・区分未指定', 'Legacy · review group')}
                    </small>
                    <span>{w.prompt}</span>
                  </span>
                </label>
              ))}
              {action !== 'skip' &&
                choices.length > 0 &&
                choices.every(
                  (w) => (w.group ?? w.key) === (choices[0].group ?? choices[0].key),
                ) && (
                  <label className="plan-inline">
                    <input
                      type="checkbox"
                      checked={!!group}
                      onChange={(e) => {
                        const key = choices[0].group ?? choices[0].key;
                        setGroup(e.target.checked ? key : '');
                        setSchedule(undefined);
                        if (e.target.checked)
                          setSelected(
                            options.filter((w) => (w.group ?? w.key) === key).map((w) => w.id),
                          );
                      }}
                    />
                    {t(
                      `「${choices[0].group ?? choices[0].key}」区分全体と今後の同区分にも適用`,
                      `Include the whole “${choices[0].group ?? choices[0].key}” group and future matches`,
                    )}
                  </label>
                )}
              {action === 'skip' && (
                <p className="plan-help">
                  {t(
                    'すでに実行待ちならその回だけ、なければ次の1回を見送ります。',
                    'Skip the current dispatched occurrence, or the next one if none is active.',
                  )}
                </p>
              )}
              {action === 'release' && (
                <p className="plan-help">
                  {t(
                    '保留中に過ぎた予定は実行しません。',
                    'Elapsed occurrences will not run on release.',
                  )}
                </p>
              )}
              {action === 'release' && groupRule?.resume && (
                <p className="plan-help">
                  {t('保留前の実行指示に戻ります。', 'The previous instruction will apply again.')}{' '}
                  v{groupRule.resume.version}
                </p>
              )}
              {needsGroup && (
                <p className="plan-warning">
                  {t(
                    '区分全体に方針があります。区分全体を選択するか、先に今後の区分指定を解除してください。',
                    'This group has a standing rule. Select the full group or clear its rule first.',
                  )}
                </p>
              )}
            </fieldset>
          )}
          {instructionRequired && (
            <Field
              label={
                action === 'guide'
                  ? t('今後の方針', 'Standing guidance')
                  : t('新しい実行指示', 'New instructions')
              }
            >
              <textarea
                required
                rows={3}
                maxLength={4000}
                value={instruction}
                onChange={(e) => setInstruction(e.target.value)}
              />
            </Field>
          )}
          {action === 'replace' &&
            choices.length === 1 &&
            choices[0].status === 'scheduled' &&
            !group && (
              <>
                <label className="plan-inline">
                  <input
                    type="checkbox"
                    checked={!!schedule}
                    onChange={(e) =>
                      setSchedule(
                        e.target.checked ? createScheduleDraft(choices[0].schedule) : undefined,
                      )
                    }
                  />
                  {t('日時・頻度も変更する', 'Also change time or frequency')}
                </label>
                {schedule && calendar && (
                  <ScheduleFields
                    value={schedule}
                    onChange={setSchedule}
                    preview={calendar}
                    enabled
                  />
                )}
              </>
            )}
          {action !== 'release' && (
            <Field label={t('変更の理由', 'Reason for the change')}>
              <textarea
                rows={2}
                value={reason}
                required
                maxLength={2000}
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
          )}
          <div className="plan-actions">
            <Button
              type="submit"
              variant="primary"
              icon={ArrowRight}
              disabled={!eligible || !!stale || connected === false}
            >
              {t('影響を確認', 'Review impact')}
            </Button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="plan-warning">
          <AlertCircle size={14} />
          {error}
        </p>
      )}
    </div>
  );
}

export function CurrentPolicy({ work, wakes }: { work: WorkItem; wakes: Wakeup[] }) {
  const { t, locale } = useApp();
  const held = wakes.filter((w) => w.status === 'held');
  const locked = wakes.filter((w) => w.status === 'scheduled' && w.decision);
  return (
    <div className="plan-stack">
      <div className="plan-row">
        <strong>{t('有効な方針', 'Current policy')}</strong>
        <span className="plan-chip">v{work.decisionVersion ?? 0}</span>
      </div>
      {work.guidance && <p className="plan-highlight">{work.guidance.instruction}</p>}
      {work.groupRules?.map((rule) => (
        <div key={rule.group}>
          <p>
            {rule.group} · {changeLabel(rule.action, locale)} · v{rule.version}
          </p>
          {rule.instruction && <p>{rule.instruction}</p>}
        </div>
      ))}
      {held.map((w) => (
        <div className="plan-row plan-warning" key={w.id}>
          <Pause size={15} />
          <strong>{w.key}</strong>
          {t('保留中', 'On hold')} · {scheduleDescription(w.schedule, locale)}
        </div>
      ))}
      {locked.map((w) => (
        <div className="plan-box" key={w.id}>
          <div className="plan-row">
            <CalendarClock size={15} />
            <strong>{w.key}</strong> · v{w.decision!.version}
          </div>
          <p>{w.prompt}</p>
          {w.nextRunAt && <small>{dateLabel(w.nextRunAt, locale, true)}</small>}
        </div>
      ))}
      {!work.guidance && !work.groupRules?.length && !held.length && !locked.length && (
        <p className="plan-help">
          {t(
            '個別に設定された継続方針はありません。',
            'No standing decision is currently applied.',
          )}
        </p>
      )}
    </div>
  );
}
