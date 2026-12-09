import { useEffect, useState } from 'react';
import type { Activity } from '../shared/types';
import { api } from './api';
import { Markdown } from './components';
import { useApp } from './context';

export function ActivityDetail({
  activity,
  expanded,
  className,
}: {
  activity: Activity;
  expanded: boolean;
  className?: string;
}) {
  const { t } = useApp();
  const [result, setResult] = useState<{ id: string; detail: string }>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const needsFull = (activity.detailLength ?? activity.detail.length) > activity.detail.length;
  const id = activity.id;
  const preview = activity.detail;
  const length = activity.detailLength;
  useEffect(() => {
    setResult(undefined);
    setFailed(false);
    if (!expanded || !needsFull) return;
    const abort = new AbortController();
    void api<{ id: string; detail: string }>('/activities/' + encodeURIComponent(id) + '/detail', 'GET', undefined, abort.signal)
      .then((value) => {
        if (abort.signal.aborted) return;
        if (value.id !== id || typeof value.detail !== 'string' ||
          value.detail.length !== length || !value.detail.startsWith(preview)) {
          setFailed(true);
          return;
        }
        setResult(value);
      })
      .catch(() => { if (!abort.signal.aborted) setFailed(true); });
    return () => abort.abort();
  }, [expanded, needsFull, id, preview, length, attempt]);
  const detail = expanded && needsFull && result?.id === id &&
    result.detail.length === length && result.detail.startsWith(preview) ? result.detail : preview;
  return <>
    {activity.kind === 'progress' ? <Markdown>{detail}</Markdown> : <pre className={className}>{detail}</pre>}
    {expanded && needsFull && detail.length !== length && (
      <div role="status">{failed ? (
        <button type="button" onClick={() => setAttempt((value) => value + 1)}>{t('詳細の取得に失敗しました。再試行', 'Could not load details. Retry')}</button>
      ) : t('詳細を読み込み中', 'Loading details…')}</div>
    )}
  </>;
}

export function TimelineActivityDetail({ activity, label }: { activity: Activity; label: string }) {
  const [expanded, setExpanded] = useState(false);
  return <details onToggle={(event) => setExpanded(event.currentTarget.open)}>
    <summary>{label}</summary>
    <ActivityDetail activity={activity} expanded={expanded} />
  </details>;
}
