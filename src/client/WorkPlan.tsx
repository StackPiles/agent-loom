import { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  FlaskConical,
  History,
  SlidersHorizontal,
  Target,
} from 'lucide-react';
import type { WorkItem } from '../shared/work';
import type { WorkDecision, WorkPlanDetail } from '../shared/work-plans';
import { api } from './api';
import { dateLabel, useApp } from './context';
import { Button, Modal } from './components';
import { changeLabel, CurrentPolicy, WorkDecisionForm } from './WorkDecisionForm';
import { ObjectivePanel, TrialPanel, type SavePlan } from './TrialPanel';

type Page = 'policy' | 'objective' | 'trials' | 'history';

function DecisionHistory({ detail }: { detail: WorkPlanDetail }) {
  const { t, locale } = useApp();
  return (
    <div className="plan-stack">
      {!detail.decisions.length && !detail.proposals.length && (
        <p className="plan-help">
          {t('方針の変更履歴はありません。', 'No decisions have been recorded yet.')}
        </p>
      )}
      {detail.decisions.map((d) => {
        const active =
          detail.work.guidance?.id === d.id || detail.work.groupRules?.some((g) => g.id === d.id);
        return (
          <details className="plan-box" key={d.id}>
            <summary>
              v{d.version} · {changeLabel(d.change.action, locale)} ·{' '}
              {dateLabel(d.createdAt, locale, true)} {active && t('適用中', 'Active')}
            </summary>
            <div className="plan-stack">
              <p>{d.change.reason}</p>
              {'instruction' in d.change && (
                <p className="plan-highlight">{d.change.instruction}</p>
              )}
              {d.before.map((w) => (
                <div className="plan-history" key={w.id}>
                  <strong>
                    {w.key} · {t('変更前', 'Before')}
                  </strong>
                  <p>{w.prompt}</p>
                </div>
              ))}
              <small>
                {t('再計画', 'Replanning')} {d.revisedTaskIds.length} · {t('停止対象', 'Stopping')}{' '}
                {d.stoppedTaskIds.length} · {t('開始済み', 'In flight')} {d.inFlightTaskIds.length}
              </small>
              <small>
                {t('決定の出所', 'Source')} ·{' '}
                {d.proposalId
                  ? t('提案を採用', 'Accepted proposal')
                  : t('オーナーの指示', 'Owner instruction')}{' '}
                · {d.messageId}
              </small>
            </div>
          </details>
        );
      })}
      {detail.proposals.map((p) => (
        <div className="plan-box" key={p.id}>
          <div className="plan-row">
            <strong>
              {t('相談', 'Proposal')} · {changeLabel(p.change.action, locale)}
            </strong>
            <span className="plan-chip">
              {p.status === 'pending'
                ? t('回答待ち', 'Pending')
                : p.status === 'accepted'
                  ? t('採用', 'Accepted')
                  : t('見送り', 'Declined')}
            </span>
          </div>
          <p>{p.change.reason}</p>
          <small>{p.impact}</small>
        </div>
      ))}
    </div>
  );
}

export function WorkPlan({
  work,
  compact = false,
  initialText,
  initialWakeupId,
  onApplied,
}: {
  work: WorkItem;
  compact?: boolean;
  initialText?: string;
  initialWakeupId?: string;
  onApplied?: (decision: WorkDecision) => void;
}) {
  const { data, t, connected, mutate, toast } = useApp();
  const [tab, setTab] = useState<Page>();
  const [page, setPage] = useState(0);
  const [detail, setDetail] = useState<WorkPlanDetail>();
  const [revision, refresh] = useState(0);
  const [done, setDone] = useState<WorkDecision>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const path = `/work-items/${encodeURIComponent(work.id)}`;
  const history = tab === 'history' || tab === 'trials';
  const room = data.rooms.find((r) => r.id === work.roomId);
  const terminal = ['completed', 'cancelled'].includes(work.status);
  const disabled = connected === false || !room || !!room.archived || !!room.deletion;
  const root = work.objectiveWorkId
    ? (data.workItems ?? []).find((w) => w.roomId === work.roomId && w.id === work.objectiveWorkId)
    : work;
  const wakes = (data.wakeups ?? []).filter(
    (w) => w.roomId === work.roomId && w.workId === work.id,
  );
  const held = wakes.filter((w) => w.status === 'held');
  const current =
    detail?.work.id === work.id && detail.work.revision >= work.revision ? detail.work : work;
  const tabs = [
    ['policy', t('方針と予約', 'Policy and reservations'), SlidersHorizontal],
    ['objective', t('目的', 'Objective'), Target],
    ['trials', t('試行と結果', 'Trials and results'), FlaskConical],
    ['history', t('変更履歴', 'History'), History],
  ] as const;
  const select = (next?: Page) => {
    setTab(next);
    setPage(0);
    setError('');
    setDone(undefined);
    setDetail(undefined);
  };
  useEffect(() => {
    if (!history) return;
    const controller = new AbortController();
    setLoading(true);
    api<WorkPlanDetail>(`${path}/plan?page=${page}`, 'GET', undefined, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setDetail(value);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError((err as Error).message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [history, tab, path, page, work.revision, revision]);
  const save: SavePlan = async (input) => {
    if (lock.current || disabled) return false;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await mutate<{ work: WorkItem }>(
        path + '/plan',
        'POST',
        input,
        t('記録しました', 'Saved'),
      );
      setDetail((previous) => (previous ? { ...previous, work: result.work } : previous));
      setPage(0);
      refresh((v) => v + 1);
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
      lock.current = false;
    }
  };
  return (
    <>
      {compact ? (
        <div className="plan-scope">
          <span>{t('追加指示はこのタスクのみ', 'This task only')}</span>
          {!terminal && (
            <button
              type="button"
              className="text-button"
              disabled={disabled}
              onClick={() => select('policy')}
            >
              {t('今後の方針を変更', 'Change standing policy')}
            </button>
          )}
        </div>
      ) : (
        <div className="plan-launch">
          {root?.objective && (
            <div>
              <strong>{root.objective.goal}</strong>
              <p>{root.objective.question}</p>
            </div>
          )}
          {work.guidance && (
            <p>
              <b>v{work.guidance.version}</b> · {work.guidance.instruction}
            </p>
          )}
          {work.approach && (
            <p>
              <b>{t('結果を踏まえた次の行動', 'Next step from the latest review')}</b> ·{' '}
              {work.approach.nextStep}
            </p>
          )}
          {!!work.pendingTrialCount && (
            <p className={terminal ? 'plan-warning' : 'plan-help'}>
              {work.status === 'completed'
                ? t(
                    '完了後に結果が訂正されました。再確認が必要です。',
                    'Evidence changed after completion. Reassess the outcome.',
                  )
                : t('結果待ちの試行', 'Trials awaiting evidence')}{' '}
              · {work.pendingTrialCount}
            </p>
          )}
          {!!held.length && (
            <p className="plan-held">
              {t('保留中の予約', 'On hold')} · {held.map((w) => w.key).join(', ')}
            </p>
          )}
          <div className="plan-row">
            <Button type="button" icon={SlidersHorizontal} onClick={() => select('policy')}>
              {terminal ? t('方針を確認', 'Review policy') : t('方針を変更', 'Change policy')}
            </Button>
            <Button type="button" icon={Target} variant="ghost" onClick={() => select('objective')}>
              {t('目的', 'Objective')}
            </Button>
            <Button
              type="button"
              icon={FlaskConical}
              variant="ghost"
              onClick={() => select('trials')}
            >
              {t('試行と結果', 'Trials and results')}
              {work.trialCount ? ` · ${work.trialCount}` : ''}
            </Button>
          </div>
        </div>
      )}
      {tab && (
        <Modal
          title={work.name}
          description={t('継続中の仕事', 'Ongoing work')}
          onClose={() => {
            if (!busy) select();
          }}
          wide
          className="plan-modal"
        >
          <div className="work-plan plan-stack">
            <nav className="plan-tabs" aria-label={t('仕事の詳細', 'Work details')}>
              {tabs.map(([key, label, Icon]) => (
                <button
                  type="button"
                  key={key}
                  aria-pressed={key === tab}
                  disabled={busy}
                  onClick={() => {
                    if (key !== tab) select(key);
                  }}
                >
                  <Icon size={15} />
                  {label}
                </button>
              ))}
            </nav>
            {error && (
              <div role="alert" className="plan-warning">
                {error}
                <Button
                  type="button"
                  onClick={() => {
                    setError('');
                    refresh((v) => v + 1);
                  }}
                >
                  {t('読み直す', 'Refresh')}
                </Button>
              </div>
            )}
            {tab === 'policy' && (
              <>
                <CurrentPolicy work={work} wakes={wakes} />
                {done ? (
                  <div className="plan-highlight" role="status">
                    <div className="plan-row">
                      <Check size={17} />
                      <strong>
                        {t(
                          `方針 v${done.version} を反映しました`,
                          `Policy v${done.version} applied`,
                        )}
                      </strong>
                    </div>
                    <p>
                      {t('対象予約', 'Reservations')} {done.before.length} ·{' '}
                      {t('再計画', 'Replanning')} {done.revisedTaskIds.length} ·{' '}
                      {t('停止対象', 'Stopping')} {done.stoppedTaskIds.length}
                    </p>
                    {!!done.inFlightTaskIds.length && (
                      <p className="plan-warning">
                        {t(
                          '開始済みのため、結果を確認してください。',
                          'Verify actions already in flight.',
                        )}{' '}
                        {done.inFlightTaskIds.join(', ')}
                      </p>
                    )}
                    <div className="plan-actions">
                      <Button type="button" onClick={() => setDone(undefined)}>
                        {t('続けて変更', 'Another change')}
                      </Button>
                      <Button type="button" variant="primary" onClick={() => select()}>
                        {t('閉じる', 'Close')}
                      </Button>
                    </div>
                  </div>
                ) : (
                  !terminal &&
                  !disabled && (
                    <WorkDecisionForm
                      work={work}
                      initialText={initialText}
                      initialWakeupId={initialWakeupId}
                      onSaved={(d) => {
                        setDone(d);
                        onApplied?.(d);
                        toast(t('方針を反映しました', 'Policy applied'));
                      }}
                    />
                  )
                )}
              </>
            )}
            {tab === 'objective' && (
              <ObjectivePanel
                work={current}
                save={save}
                disabled={disabled || busy || work.status !== 'active'}
              />
            )}
            {history && loading && !detail && (
              <p role="status">{t('履歴を読み込んでいます…', 'Loading history…')}</p>
            )}
            {tab === 'trials' && detail && (
              <fieldset className="plan-fieldset" disabled={busy || disabled}>
                <TrialPanel
                  work={current}
                  trials={detail.trials}
                  save={save}
                  disabled={work.status !== 'active' || disabled}
                  related={detail.related}
                />
              </fieldset>
            )}
            {tab === 'history' && detail && <DecisionHistory detail={detail} />}
            {history && detail && (page > 0 || detail.more) && (
              <div className="plan-actions">
                <Button
                  icon={ChevronLeft}
                  disabled={!page || loading || busy}
                  onClick={() => {
                    setDetail(undefined);
                    setPage(page - 1);
                  }}
                >
                  {t('新しい記録', 'Newer')}
                </Button>
                <Button
                  icon={ChevronRight}
                  disabled={!detail.more || loading || busy}
                  onClick={() => {
                    setDetail(undefined);
                    setPage(page + 1);
                  }}
                >
                  {t('古い記録', 'Older')}
                </Button>
              </div>
            )}
          </div>
        </Modal>
      )}
    </>
  );
}
