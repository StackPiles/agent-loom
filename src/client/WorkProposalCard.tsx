import { useEffect, useRef, useState } from 'react';
import { Check, CircleHelp, RefreshCw, X } from 'lucide-react';
import type { Notification } from '../shared/types';
import type { ProposalView, WorkProposal } from '../shared/work-plans';
import { scheduleDescription } from '../shared/schedules';
import { api } from './api';
import { useApp } from './context';
import { Button } from './components';
import { changeLabel } from './WorkDecisionForm';

export function WorkProposalCard({ item, disabled }: { item: Notification; disabled: boolean }) {
  const { t, locale, data, mutate, connected } = useApp();
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<ProposalView>();
  const [error, setError] = useState('');
  const [refresh, request] = useState(0);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const path = `/work-proposals/${encodeURIComponent(item.workProposalId!)}`;
  const status = item.workProposalStatus;
  useEffect(() => {
    if (!open) return;
    const c = new AbortController();
    setPreview(undefined);
    setError('');
    api<ProposalView>(path, 'GET', undefined, c.signal)
      .then((result) => {
        if (!c.signal.aborted) setPreview(result);
      })
      .catch((err) => {
        if (!c.signal.aborted) setError((err as Error).message);
      });
    return () => c.abort();
  }, [open, path, refresh, status]);
  const p = preview?.proposal;
  const work = (data.workItems ?? []).find((w) => w.id === p?.workId && w.roomId === item.roomId);
  const stale =
    preview?.stale ||
    !work ||
    (!!p?.trialId && preview?.workRevision !== work.revision) ||
    (work.decisionVersion ?? 0) !== p?.change.baseVersion ||
    p?.change.targets.some(
      (target) =>
        !(data.wakeups ?? []).some(
          (w) => w.id === target.id && w.workId === work?.id && w.revision === target.revision,
        ),
    );
  const answer = async (answer: 'accept' | 'decline') => {
    if (lock.current || !p || p.status !== 'pending' || (answer === 'accept' && stale)) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const proposal = await mutate<WorkProposal>(
        path,
        'POST',
        { answer, locale, expectedTaskIds: preview?.affectedTaskIds },
        answer === 'accept'
          ? t('方針に反映しました', 'Policy updated')
          : t('提案を見送りました', 'Proposal declined'),
      );
      setPreview((previous) => (previous ? { ...previous, proposal } : previous));
    } catch (e) {
      setError((e as Error).message);
      request((v) => v + 1);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="plan-proposal plan-stack">
      <div className="plan-row">
        <CircleHelp size={16} />
        <strong>{t('方針の相談', 'Policy proposal')}</strong>
        <span className="plan-chip">
          {status === 'pending'
            ? t('回答待ち', 'Pending')
            : status === 'accepted'
              ? t('採用済み', 'Accepted')
              : t('見送り', 'Declined')}
        </span>
        <Button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {open ? t('詳細を閉じる', 'Hide details') : t('変更内容を確認', 'Review changes')}
        </Button>
      </div>
      {!open && <p>{item.body}</p>}
      {open && error && (
        <p role="alert" className="plan-warning">
          {error}
        </p>
      )}
      {open && !preview && !error && <p role="status">{t('確認中…', 'Checking…')}</p>}
      {open && preview && p && (
        <>
          <dl className="plan-list">
            <div>
              <dt>{t('提案時の条件', 'At proposal time')}</dt>
              <dd>
                {p.current}
                {p.currentSchedule && <p>{scheduleDescription(p.currentSchedule, locale)}</p>}
              </dd>
            </div>
            <div>
              <dt>{t('提案', 'Proposed change')}</dt>
              <dd>
                <strong>{changeLabel(p.change.action, locale)}</strong>
                {'instruction' in p.change && <p>{p.change.instruction}</p>}
                {'group' in p.change && p.change.group && (
                  <p>
                    {t('今後も適用する区分', 'Future matches')} · {p.change.group}
                  </p>
                )}
                {p.change.action === 'replace' && p.change.schedule && (
                  <p>{scheduleDescription(p.change.schedule, locale)}</p>
                )}
              </dd>
            </div>
            <div>
              <dt>{t('理由', 'Reason')}</dt>
              <dd>{p.change.reason}</dd>
            </div>
            <div>
              <dt>{t('影響', 'Impact')}</dt>
              <dd>{p.impact}</dd>
            </div>
          </dl>
          {p.status === 'pending' && (
            <>
              <p>
                {t('現在の対象タスク', 'Current tasks affected')} · {preview.affectedTaskIds.length}
              </p>
              {!!preview.targets.length && (
                <strong>{t('対象予約の現在の内容', 'Current reservations')}</strong>
              )}
              {preview.targets.map((w) => (
                <div className="plan-history" key={w.id}>
                  <strong>
                    {w.key} · v{w.revision} · @
                    {data.bots.find((b) => b.id === w.botId)?.handle ?? w.botId}
                  </strong>
                  <p>{w.prompt}</p>
                  <small>{scheduleDescription(w.schedule, locale)}</small>
                </div>
              ))}
              {!preview.targets.length && work?.guidance && (
                <p>
                  {t('現在の方針', 'Current guidance')} · {work.guidance.instruction}
                </p>
              )}
              {stale && (
                <div className="plan-warning" role="alert">
                  {t(
                    '対象や根拠が変わりました。最新の内容を確認し、返信から新しい提案を依頼できます。',
                    'The scope or evidence changed. Check the latest details and request a revised proposal in a reply.',
                  )}
                  <Button type="button" icon={RefreshCw} onClick={() => request((v) => v + 1)}>
                    {t('最新の状態を確認', 'Refresh details')}
                  </Button>
                </div>
              )}
              <p className="plan-help">
                {t(
                  '採用しても外部操作の許可は増えません。返信での議論中は未採用のままです。',
                  'Accepting does not grant tool permissions. Discussion leaves the proposal pending.',
                )}
              </p>
              <div className="plan-actions">
                <Button
                  type="button"
                  icon={X}
                  disabled={busy || disabled || connected === false}
                  onClick={() => answer('decline')}
                >
                  {t('見送る', 'Decline')}
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  icon={Check}
                  disabled={busy || disabled || connected === false || !!stale}
                  onClick={() => answer('accept')}
                >
                  {t('採用する', 'Accept')}
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
