import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  BrainCircuit,
  Check,
  ChevronDown,
  Clock3,
  Copy,
  FolderOpen,
  LoaderCircle,
  Maximize2,
  MessageSquareText,
  MessageSquarePlus,
  ShieldCheck,
  Square,
  Wrench,
  X,
} from 'lucide-react';
import type { Activity, Message, RunActivityPage } from '../shared/types';
import { activityBelongsToRun, runOwnsEvent, RUN_ACTIVITY_PAGE_SIZE } from '../shared/run-activity';
import { api } from './api';
import { canAcceptTaskInput } from '../shared/task-inputs';
import { isTaskOutputMessage } from '../shared/message-context.js';
import { activeStatuses, dateLabel, useApp, type Locale } from './context';
import { Button, Markdown, Status } from './components';
import { ApprovalCard } from './ApprovalCard';
import { ReasoningDialog } from './ReasoningDialog';
import { ActivityDetail } from './ActivityDetail';
import { getTaskStatus } from './task-status';
import { TaskScheduling, taskQueueDetail } from './TaskScheduling';
import { TaskRecoveryActions } from './TaskRecovery';
import { getTaskWork } from './task-work';
import { isArchivedTask } from './TaskArchive';
import {
  activityDiagnostic,
  formatTaskDiagnostic,
  taskDiagnostic,
  taskErrorPresentation,
  type TaskDiagnostic,
} from './task-diagnostics';


export function RunProgress({
  taskId,
  message,
  onTaskInput,
}: {
  taskId: string;
  message?: Message;
  onTaskInput?: (taskId: string) => void;
}) {
  const { data, history, t, locale, mutate, connected } = useApp();
  const task = history ? history.tasks.byId.get(taskId) : data.tasks.find((item) => item.id === taskId);
  const inputRoom = task && data.rooms.find((item) => item.id === task.roomId);
  const inputBot = task && data.bots.find((item) => item.id === task.botId);
  const siblings = data.browserHistory?.taskRuns[taskId] ?? (history ? history.messages.outputByTask.get(taskId) ?? [] : data.messages.filter((item) => item.taskId === taskId && isTaskOutputMessage(item)));
  const currentRun = !message || siblings.at(-1)?.id === message.id;
  const currentMessage = message
    ? (history ? history.messages.byId.get(message.id) : data.messages.find((item) => item.id === message.id)) || message
    : undefined;
  const activities = (history ? history.activities.byTask.get(taskId) ?? [] : data.activities.filter((item) => item.taskId === taskId)).filter(
    (item) => activityBelongsToRun(item, message?.id, siblings),
  );
  const approvals = (history ? history.approvals.byTask.get(taskId) ?? [] : data.approvals.filter((item) => item.taskId === taskId)).filter((item) => runOwnsEvent(message?.id, item.createdAt, siblings));
  const pending = approvals.filter((item) => item.status === 'pending');
  const decided = approvals.filter((item) => item.status !== 'pending');
  const running = !!task && currentRun && activeStatuses.includes(task.status);
  const resumable =
    !!task && currentRun && ['stopped', 'interrupted', 'failed'].includes(task.status);
  const [expanded, setExpanded] = useState(running || pending.length > 0);
  const [busy, setBusy] = useState(false);
  if (!task && !activities.length && !approvals.length && !currentMessage?.reasoning && !currentMessage?.reasoningLength && !currentMessage?.reasoningTruncated) return null;
  const latest = activities.at(-1);
  const waiting = running
    ? data.queue.waitingTasks?.find((item) => item.taskId === taskId)
    : undefined;
  const presentation = task ? getTaskStatus(task, data, locale, connected, history) : undefined;
  const liveReasoning = currentRun && presentation?.phase === 'thinking';
  const reasoningPhase = liveReasoning
    ? 'streaming'
    : currentMessage?.reasoningStatus === 'interrupted' ||
        (currentMessage?.reasoningStatus === 'streaming' &&
          (currentMessage.status === 'error' ||
            (currentRun && !!task && ['stopped', 'interrupted', 'failed'].includes(task.status))))
      ? 'interrupted'
      : running && connected === false
        ? 'unconfirmed'
        : 'complete';
  const waitingLabels = {
    paused: presentation?.detail,
    inference: t('生成枠が空くのを待っています。', 'Waiting for an available generation slot.'),
    room: t(
      'このルームの別の生成が終わるのを待っています。',
      'Waiting for another response in this room to finish generating.',
    ),
    session: t(
      'このボットの前の作業が終わるのを待っています。',
      'Waiting for this bot’s previous task in the room to finish.',
    ),
    worker:
      presentation?.detail ||
      t('実行中の作業が進むのを待っています。', 'Waiting for an available task worker.'),
    memory: t(
      '会話を保持するメモリの空きを待っています。空きができると自動的に続行します。',
      'Waiting for conversation memory. Work continues automatically when capacity is available.',
    ),
  };
  return (
    <section
      className="run-progress"
      data-task-id={taskId}
      data-run-message-id={message?.id}
      data-current-run={currentRun}
      aria-label={t('この実行の進捗', 'Run progress')}
    >
      <div className="run-status-line">
        <span className="run-status-label">{t('実行状況', 'Task')}</span>
        {task && currentRun ? (
          <Status status={task.status} presentation={presentation} />
        ) : (
          <span className="run-history-status">
            {currentMessage?.status === 'error'
              ? t('この実行は中断済み', 'Previous run interrupted')
              : t('この実行は終了済み', 'Previous run finished')}
          </span>
        )}
        {task && currentRun && isArchivedTask(task) && (
          <span className="task-archived-label">{t('履歴へ移動済み', 'Archived')}</span>
        )}
        {currentRun &&
          task &&
          !data.settings.demoMode &&
          canAcceptTaskInput(task) &&
          onTaskInput && (
            <Button
              variant="ghost"
              icon={MessageSquarePlus}
              className="task-input-action"
              disabled={
                connected === false ||
                !inputBot?.enabled ||
                !inputRoom?.botIds.includes(inputBot.id) ||
                !!inputRoom.archived ||
                !!inputRoom.deletion
              }
              aria-label={t('この作業に追加指示', 'Add an instruction to this task')}
              data-task-input-action={taskId}
              onClick={() => onTaskInput(taskId)}
            >
              {t('追加指示', 'Add instruction')}
            </Button>
          )}
        {task && resumable && <TaskRecoveryActions task={task} />}
        {running && (
          <Button
            variant="ghost"
            icon={Square}
            busy={busy}
            disabled={connected === false}
            title={t('この作業だけを今すぐ中断', 'Stop only this task immediately')}
            aria-label={t('この作業を今すぐ中断', 'Stop this task now')}
            onClick={async () => {
              setBusy(true);
              try {
                await mutate(`/tasks/${taskId}/stop`, 'POST');
              } catch {
              } finally {
                setBusy(false);
              }
            }}
          >
            {t('停止', 'Stop')}
          </Button>
        )}
      </div>
      {waiting && connected !== false && presentation?.phase !== 'approval' && (
        <p className="run-queue-reason" data-queue-reason={waiting.reason}>
          <Clock3 size={13} aria-hidden="true" />
          {task
            ? taskQueueDetail(task, data, locale) || waitingLabels[waiting.reason]
            : waitingLabels[waiting.reason]}
        </p>
      )}
      {task &&
        currentRun &&
        (!waiting || connected === false || presentation?.phase === 'approval') && (
          <p className={`run-state-detail run-state-${presentation?.phase}`}>
            {(connected !== false && taskQueueDetail(task, data, locale)) || presentation?.detail}
          </p>
        )}
      {task && running && <TaskScheduling task={task} />}
      {task?.error && currentRun && (
        <TaskDiagnosticPanel
          record={taskDiagnostic(
            data.version,
            task,
            currentMessage?.id || siblings.at(-1)?.id,
            getTaskWork(task, data),
          )}
        />
      )}
      {task?.workspacePath && (
        <div className="run-workspace" title={task.workspacePath}>
          <FolderOpen size={12} aria-hidden="true" />
          <span>{t('作業場所', 'Workspace')}</span>
          <code>{task.workspacePath}</code>
        </div>
      )}
      {currentMessage && (currentMessage.reasoning || currentMessage.reasoningLength || currentMessage.reasoningTruncated) ? (
        <Reasoning key={currentMessage.id} message={currentMessage} locale={locale} phase={reasoningPhase} />
      ) : null}
      {data.browserHistory?.scopedActivities && task && !running &&
        (data.browserHistory.activityTasks === undefined || Object.hasOwn(data.browserHistory.activityTasks, taskId)) ? (
        <HistoricalRunLog
          key={taskId + ':' + (message?.id ?? '')}
          taskId={taskId}
          roomId={task.roomId}
          messageId={message?.id}
          latest={latest}
          expanded={expanded}
          onExpanded={setExpanded}
          connected={connected !== false}
          locale={locale}
          diagnosticVersion={data.version}
          runState={resumable || currentMessage?.status === 'error' ? 'interrupted' : 'finished'}
        />
      ) : activities.length > 0 && (
        <details
          className="run-steps"
          open={expanded}
          onToggle={(event) => setExpanded(event.currentTarget.open)}
        >
          <summary>
            <ChevronDown size={14} />
            <strong>{t(`作業ログ ${activities.length}件`, `${activities.length} steps`)}</strong>
            {!expanded && latest && (
              <span className="run-latest-step">{activityTitle(latest, locale)}</span>
            )}
          </summary>
          <ol>
            {activities.map((item) => (
              <li key={item.id}>
                <ActivityStep
                  activity={item}
                  locale={locale}
                  diagnosticVersion={data.version}
                  owningMessageId={message?.id}
                  runState={
                    running
                      ? connected === false
                        ? 'unconfirmed'
                        : waiting?.reason === 'paused'
                          ? 'paused'
                          : 'live'
                      : resumable || currentMessage?.status === 'error'
                        ? 'interrupted'
                        : 'finished'
                  }
                />
              </li>
            ))}
          </ol>
        </details>
      )}
      {pending.map((approval) => (
        <ApprovalCard key={approval.id} approval={approval} />
      ))}
      {decided.length > 0 && (
        <div className="approval-results">
          {decided.map((approval) => (
            <details
              className={`approval-result approval-result-${approval.status}`}
              key={approval.id}
            >
              <summary>
                {approval.status === 'approved' ? <Check size={13} /> : <X size={13} />}
                <span>
                  {approval.status === 'approved'
                    ? t('許可済み', 'Approved')
                    : approval.status === 'denied'
                      ? t('拒否済み', 'Denied')
                      : approval.cancellationReason === 'superseded'
                        ? t('追加指示により取り下げ', 'Withdrawn for the new instruction')
                        : t('取消済み', 'Cancelled')}
                </span>
                <code>{approval.toolName}</code>
                <span className="approval-result-target">{approval.target}</span>
                <ChevronDown size={13} />
              </summary>
              <pre>{JSON.stringify(approval.args, null, 2)}</pre>
            </details>
          ))}
        </div>
      )}
    </section>
  );
}

/** Historical pages live only inside their opened run card. */
function HistoricalRunLog({
  taskId, roomId, messageId, latest, expanded, onExpanded, connected, locale,
  diagnosticVersion, runState,
}: {
  taskId: string; roomId: string; messageId?: string; latest?: Activity;
  expanded: boolean; onExpanded: (value: boolean) => void; connected: boolean; locale: Locale;
  diagnosticVersion: string; runState: 'interrupted' | 'finished';
}) {
  const t = (ja: string, en: string) => locale === 'ja' ? ja : en;
  const [page, setPage] = useState<RunActivityPage>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const request = useRef<AbortController | undefined>(undefined);

  async function read(before: string | null, controller: AbortController) {
    setBusy(true);
    setFailed(false);
    try {
      const query = new URLSearchParams();
      if (messageId !== undefined) query.set('messageId', messageId);
      if (before) query.set('before', before);
      const value = await api<RunActivityPage>(
        '/tasks/' + encodeURIComponent(taskId) + '/activity-history?' + query.toString(),
        'GET', undefined, controller.signal,
      );
      if (controller.signal.aborted || request.current !== controller) return;
      if (value.taskId !== taskId || value.roomId !== roomId || value.messageId !== messageId ||
          !Array.isArray(value.activities) || value.activities.length > RUN_ACTIVITY_PAGE_SIZE ||
          value.activities.some((activity) => activity.taskId !== taskId || activity.roomId !== roomId ||
            (activity.messageId && activity.messageId !== messageId)) ||
          (value.nextBefore !== null && (!value.activities.length || value.nextBefore !== value.activities[0]!.id || value.nextBefore === before)))
        throw new Error('Invalid activity history page.');
      setPage((previous) => {
        if (!before || !previous || previous.nextBefore !== before) return value;
        const known = new Set(previous.activities.map((item) => item.id));
        return { ...value, activities: [...value.activities.filter((item) => !known.has(item.id)), ...previous.activities] };
      });
    } catch {
      if (!controller.signal.aborted && request.current === controller) setFailed(true);
    } finally {
      if (!controller.signal.aborted && request.current === controller) setBusy(false);
    }
  }

  useEffect(() => {
    request.current?.abort();
    request.current = undefined;
    setPage(undefined);
    setFailed(false);
    setBusy(false);
    if (!expanded || !connected) return;
    const controller = new AbortController();
    request.current = controller;
    void read(null, controller);
    return () => {
      controller.abort();
      if (request.current === controller) request.current = undefined;
    };
  }, [taskId, roomId, messageId, expanded, connected, retry]);

  return (
    <details className="run-steps" open={expanded}
      onToggle={(event) => onExpanded(event.currentTarget.open)} data-historical-activity-log="">
      <summary>
        <ChevronDown size={14} />
        <strong>{t('作業ログ', 'Work log')}{page && !page.nextBefore ? ' ' + page.activities.length : ''}</strong>
        {!expanded && latest && <span className="run-latest-step">{activityTitle(latest, locale)}</span>}
      </summary>
      {expanded && <>
        {!connected ? <p role="status">{t('再接続を待っています。', 'Waiting to reconnect.')}</p> :
          failed ? <Button type="button" variant="ghost" onClick={() => setRetry((value) => value + 1)}>{t('読み込み失敗・再試行', 'Could not load log. Retry')}</Button> :
          busy ? <p role="status">{t('作業ログを読み込み中', 'Loading work log…')}</p> : null}
        {page && <>
          {page.nextBefore && <Button type="button" variant="ghost" data-older-activity-page=""
            disabled={busy || !connected || failed}
            onClick={() => { if (request.current && page.nextBefore) void read(page.nextBefore, request.current); }}>
            {t('以前の作業ログ', 'Load earlier steps')}
          </Button>}
          {!page.activities.length && !busy && <p>{t('保存済みの作業ログはありません。', 'No saved work log.')}</p>}
          <ol>
            {page.activities.map((item) => <li key={item.id}>
              <ActivityStep activity={item} locale={locale} diagnosticVersion={diagnosticVersion}
                owningMessageId={messageId} runState={runState} />
            </li>)}
          </ol>
        </>}
      </>}
    </details>
  );
}

function TaskDiagnosticPanel({ record }: { record: TaskDiagnostic }) {
  const { data, locale, t } = useApp();
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const text = formatTaskDiagnostic(record);
  const latestText = useRef(text);
  latestText.current = text;
  const actorName =
    record.stopContext?.actorType === 'bot'
      ? data.bots.find((bot) => bot.id === record.stopContext?.actorId)?.name
      : undefined;
  const presentation = taskErrorPresentation(record.error, locale, record.stopContext, actorName);
  useEffect(() => {
    setCopied(false);
    setCopyFailed(false);
  }, [text]);

  async function copy() {
    setCopying(true);
    setCopied(false);
    setCopyFailed(false);
    try {
      if (typeof navigator.clipboard?.writeText !== 'function')
        throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(text);
      if (latestText.current === text) setCopied(true);
    } catch {
      if (latestText.current === text) {
        setCopyFailed(true);
        setExpanded(true);
      }
    } finally {
      setCopying(false);
    }
  }

  return (
    <section
      className="run-diagnostic"
      data-task-diagnostics={record.source === 'task' ? 'current' : 'activity'}
      data-task-error-reason={presentation.reason}
      aria-label={t('この実行の診断', 'Diagnostics for this run')}
    >
      <div className="run-diagnostic-heading">
        <strong role="status">{presentation.title}</strong>
        <Button
          type="button"
          variant="ghost"
          icon={copied ? Check : Copy}
          busy={copying}
          data-copy-task-diagnostics=""
          aria-label={t('診断情報をコピー', 'Copy diagnostics')}
          onClick={() => void copy()}
        >
          {copied ? t('コピーしました', 'Copied') : t('診断情報をコピー', 'Copy diagnostics')}
        </Button>
      </div>
      {presentation.detail && <p className="run-diagnostic-summary">{presentation.detail}</p>}
      <p className="run-error" data-task-error="">
        {record.error}
      </p>
      {copyFailed && (
        <p className="run-diagnostic-copy-status" role="status">
          {t(
            'コピーできませんでした。下の診断情報を選択してコピーしてください。',
            'Could not copy. Select and copy the diagnostic text below.',
          )}
        </p>
      )}
      <details
        className="run-diagnostic-details"
        data-task-diagnostic-details=""
        open={expanded}
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary>{t('診断情報を表示', 'Show diagnostics')}</summary>
        <pre
          data-task-diagnostic-text=""
          tabIndex={0}
          aria-label={t('診断情報', 'Diagnostic text')}
        >
          {text}
        </pre>
      </details>
    </section>
  );
}
const Reasoning = memo(
  function Reasoning({
    message,
    locale,
    phase,
  }: {
    message: Message;
    locale: Locale;
    phase: 'streaming' | 'complete' | 'interrupted' | 'unconfirmed';
  }) {
    const [expanded, setExpanded] = useState(phase === 'streaming');
    const [readerOpen, setReaderOpen] = useState(false);
    const scroll = useRef<HTMLDivElement>(null);
    const follow = useRef(true);
    const t = (ja: string, en: string) => (locale === 'ja' ? ja : en);
    useLayoutEffect(() => {
      if (follow.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
    }, [message.reasoning, expanded]);
    if (message.reasoningExpiredAt) return (
      <p className="reasoning-limit">{t('推論ログは保存期限により整理済みです。回答と実行履歴は保持されています。', 'Reasoning was removed by the retention policy. Answers and execution history are retained.')}</p>
    );
    return (
      <div className="reasoning-panel-wrap">
      <details
        className="reasoning-panel"
        open={expanded}
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary>
          <BrainCircuit size={15} />
          <strong>{t('モデルの推論', 'Model reasoning')}</strong>
          {phase === 'streaming' ? (
            <span className="reasoning-phase">
              <LoaderCircle className="spin" size={12} />
              {t('受信中', 'Streaming')}
            </span>
          ) : phase === 'interrupted' ? (
            <span className="reasoning-phase">{t('中断', 'Interrupted')}</span>
          ) : phase === 'unconfirmed' ? (
            <span className="reasoning-phase">{t('接続待ち', 'Connection lost')}</span>
          ) : null}
          <ChevronDown size={14} />
        </summary>
        <div
          className="reasoning-text"
          ref={scroll}
          onScroll={(event) => {
            const element = event.currentTarget;
            follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 35;
          }}
        >
          <Markdown>{message.reasoning || ''}</Markdown>
        </div>
        {(message.reasoningLength ?? 0) > (message.reasoning?.length ?? 0) && (
          <p className="reasoning-limit">{t('直近の推論を表示しています。全文表示から保存済みの推論を確認できます。', 'Showing a recent preview. Open full text to read all retained reasoning.')}</p>
        )}
        {message.reasoningTruncated && (
          <p className="reasoning-limit">
            {t('一部の推論は保存されていません。', 'Some reasoning was not saved.')}
          </p>
        )}
      </details>
      <Button
        type="button"
        variant="ghost"
        className="reasoning-open-button"
        icon={Maximize2}
        onClick={() => setReaderOpen(true)}
      >
        {t('全文表示', 'View full text')}
      </Button>
      {readerOpen && <ReasoningDialog message={message} phase={phase} onClose={() => setReaderOpen(false)} />}
      </div>
    );
  },
  (previous, next) =>
    previous.locale === next.locale &&
    previous.phase === next.phase &&
    previous.message.id === next.message.id &&
    previous.message.reasoning === next.message.reasoning &&
    previous.message.reasoningLength === next.message.reasoningLength &&
    previous.message.reasoningExpiredAt === next.message.reasoningExpiredAt &&
    previous.message.reasoningStatus === next.message.reasoningStatus &&
    previous.message.reasoningTruncated === next.message.reasoningTruncated,
);

export function activityTitle(activity: Activity, locale: Locale) {
  const imageActions: Record<string, [string, string]> = {
    'Generate an image': ['画像を生成', 'Generate an image'],
    'Edit an image': ['画像を編集', 'Edit an image'],
    'View an image': ['画像を確認', 'View an image'],
  };
  if (imageActions[activity.title]) return imageActions[activity.title][locale === 'ja' ? 0 : 1];
  if (activity.kind === 'approval' && activity.approvalRule) {
    const rules: Record<string, [string, string]> = {
      auto_approve_all: ['すべての操作を自動承認', 'Auto-approve all actions'],
      new_workspace_document: ['新規ドキュメントの作成', 'Create a new document'],
      public_web_read: ['公開ページの取得', 'Read a public page'],
      configured_web_search: ['設定済みのWeb検索', 'Use configured web search'],
      workspace_inspection: ['作業フォルダの確認', 'Inspect the workspace'],
    };
    const reason = rules[activity.approvalRule]?.[locale === 'ja' ? 0 : 1] || activity.approvalRule;
    return locale === 'ja' ? `自動承認: ${reason}` : `Automatically approved: ${reason}`;
  }
  if (activity.title === 'Starting Pi agent session') {
    return activity.status === 'success'
      ? locale === 'ja'
        ? '実行完了'
        : 'Run completed'
      : locale === 'ja'
        ? '実行開始'
        : 'Run started';
  }
  if (activity.title === 'Running the labelled demo')
    return locale === 'ja' ? 'デモ実行' : 'Demo run';
  if (activity.title === 'Reviewing a completed workflow')
    return locale === 'ja' ? '完了したタスクを確認' : 'Review completed task';
  return activity.title;
}

const ActivityStep = memo(
  function ActivityStep({
    activity,
    locale,
    diagnosticVersion,
    owningMessageId,
    runState,
  }: {
    activity: Activity;
    locale: Locale;
    diagnosticVersion: string;
    owningMessageId?: string;
    runState: 'live' | 'paused' | 'unconfirmed' | 'interrupted' | 'finished';
  }) {
    const [expanded, setExpanded] = useState(
      activity.status === 'running' || activity.status === 'pending',
    );
    const t = (ja: string, en: string) => (locale === 'ja' ? ja : en);
    const Icon =
      activity.kind === 'approval'
        ? ShieldCheck
        : activity.kind === 'progress'
          ? MessageSquareText
          : activity.kind === 'tool'
            ? Wrench
            : activity.status === 'error'
              ? X
              : Clock3;
    const labels = {
      running:
        runState === 'live'
          ? t('実行中', 'Running')
          : runState === 'paused'
            ? t('休止中', 'Paused')
            : runState === 'unconfirmed'
              ? t('状態未確認', 'Unconfirmed')
              : runState === 'interrupted'
                ? t('中断', 'Interrupted')
                : t('終了', 'Finished'),
      success: t('完了', 'Done'),
      error: t('エラー', 'Error'),
      pending: t('確認待ち', 'Pending'),
    };
    if (activity.kind === 'progress')
      return (
        <div className="run-note">
          <div className="run-note-heading">
            <Icon size={14} />
            <span>{t('途中経過', 'Progress update')}</span>
            <time>{dateLabel(activity.createdAt, locale)}</time>
          </div>
          <Markdown>{activity.detail}</Markdown>
        </div>
      );
    return (
      <details
        className={`run-step run-step-${activity.status}`}
        data-activity-id={activity.id}
        open={expanded}
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary>
          <Icon size={14} />
          <span className="run-step-title">{activityTitle(activity, locale)}</span>
          <span className="run-step-status">{labels[activity.status]}</span>
          {activity.detail && <ChevronDown size={12} />}
        </summary>
        {activity.detail &&
          (activity.kind === 'status' && activity.status === 'error' ? (
            <TaskDiagnosticPanel
              record={activityDiagnostic(diagnosticVersion, activity, owningMessageId)}
            />
          ) : (
            <ActivityDetail activity={activity} expanded={expanded} className="run-step-detail" />
          ))}
      </details>
    );
  },
  (previous, next) =>
    previous.locale === next.locale &&
    previous.diagnosticVersion === next.diagnosticVersion &&
    previous.owningMessageId === next.owningMessageId &&
    previous.runState === next.runState &&
    previous.activity.title === next.activity.title &&
    previous.activity.id === next.activity.id &&
    previous.activity.detailLength === next.activity.detailLength &&
    previous.activity.detail === next.activity.detail &&
    previous.activity.kind === next.activity.kind &&
    previous.activity.status === next.activity.status &&
    previous.activity.approvalRule === next.activity.approvalRule &&
    previous.activity.createdAt === next.activity.createdAt,
);
