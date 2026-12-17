import type { Message, QueueState, Snapshot, Task, TaskStatus } from '../shared/types';
import { isTaskOutputMessage } from '../shared/message-context.js';
import type { HistoryIndex } from './history-index';
import { taskWorkResumeDetail } from './task-work';
import { taskErrorPresentation } from './task-diagnostics';

export const activeTaskStatuses: TaskStatus[] = [
  'queued',
  'running',
  'waiting_model',
  'waiting_tool',
  'awaiting_approval',
];
export type TaskPhase =
  | 'queued'
  | 'waiting_model'
  | 'preparing'
  | 'thinking'
  | 'generating'
  | 'tool'
  | 'approval'
  | 'stopped'
  | 'interrupted'
  | 'failed'
  | 'completed'
  | 'unconfirmed';
export interface TaskPresentation {
  phase: TaskPhase;
  label: string;
  detail: string;
  animated: boolean;
  /** Last observed server state is nonterminal; not a connection heartbeat. */
  active: boolean;
  resumable: boolean;
}
type WaitingReason = NonNullable<QueueState['waitingTasks']>[number]['reason'];
export interface TaskPresentationOptions {
  message?: Pick<Message, 'status' | 'body' | 'reasoning' | 'reasoningStatus'>;
  waitingReason?: WaitingReason;
  hasPendingApproval?: boolean;
  connected?: boolean;
}

/** Task state wins over stale streaming flags. Only the latest run's message is relevant. */
export function getTaskPresentation(
  status: TaskStatus,
  locale: 'ja' | 'en',
  options: TaskPresentationOptions = {},
): TaskPresentation {
  const t = (ja: string, en: string) => (locale === 'ja' ? ja : en);
  const active = activeTaskStatuses.includes(status);
  const resumable = ['stopped', 'interrupted', 'failed'].includes(status);
  const presentation = (
    phase: TaskPhase,
    ja: string,
    en: string,
    detailJa: string,
    detailEn: string,
    animated = false,
  ): TaskPresentation => ({
    phase,
    label: t(ja, en),
    detail: t(detailJa, detailEn),
    animated,
    active,
    resumable,
  });
  if (status === 'stopped')
    return presentation(
      'stopped',
      '停止済み',
      'Stopped',
      '作業を停止しました。再開できます。',
      'Work has stopped. You can resume it.',
    );
  if (status === 'interrupted')
    return presentation(
      'interrupted',
      '中断・再開できます',
      'Interrupted · resumable',
      '作業が中断しました。内容を確認して再開できます。',
      'Work was interrupted. Review it before resuming.',
    );
  if (status === 'failed')
    return presentation(
      'failed',
      'エラーで終了',
      'Failed',
      'エラーで終了しました。詳細を確認して再開できます。',
      'Work ended with an error. Review the details before resuming.',
    );
  if (status === 'completed')
    return presentation(
      'completed',
      '完了',
      'Completed',
      'この作業は完了しました。',
      'This task is complete.',
    );
  if (options.connected === false)
    return presentation(
      'unconfirmed',
      '状態を確認できません',
      'Status unconfirmed',
      '接続が切れています。表示は最後に受信した状態です。',
      'Connection lost. This is the last received state.',
    );
  if (options.waitingReason === 'paused')
    return presentation(
      'queued',
      '休止中・再開待ち',
      'Paused · waiting for resume',
      status === 'queued'
        ? 'ルームを休止しています。ルームを再開すると、この作業を開始します。'
        : '次の処理へ進む前に休止しています。ルームを再開すると、続きから処理します。',
      status === 'queued'
        ? 'This room is paused. Resume the room to start this task.'
        : 'This task is paused between actions. Resume the room to continue from this point.',
    );
  if (options.hasPendingApproval || status === 'awaiting_approval')
    return presentation(
      'approval',
      '承認待ち',
      'Needs approval',
      'この操作について、あなたの許可・拒否を待っています。',
      'Waiting for you to approve or deny this action.',
    );
  if (options.waitingReason || status === 'queued' || status === 'waiting_model') {
    const reason = options.waitingReason ?? (status === 'waiting_model' ? 'inference' : 'worker');
    const reasons: Record<Exclude<WaitingReason, 'paused'>, [string, string, string, string]> = {
      inference: [
        '生成枠待ち',
        'Waiting for generation slot',
        '生成枠が空くのを待っています。',
        'Waiting for an available generation slot.',
      ],
      room: [
        'ルーム内の順番待ち',
        'Waiting for this room',
        'このルームの別の生成が終わるのを待っています。',
        'Waiting for another response in this room to finish generating.',
      ],
      session: [
        '前の作業を待機中',
        'Waiting for previous task',
        'このボットの前の作業が終わるのを待っています。',
        'Waiting for this bot’s previous task in the room to finish.',
      ],
      worker: [
        '順番待ち',
        'Queued',
        '実行枠が空くのを待っています。',
        'Waiting for available execution capacity.',
      ],
      memory: [
        'メモリの空き待ち',
        'Waiting for conversation memory',
        '会話を保持するメモリの空きを待っています。空きができると自動的に続行します。',
        'Waiting for memory to hold this conversation. Work continues automatically when capacity is available.',
      ],
    };
    return presentation(reason === 'inference' ? 'waiting_model' : 'queued', ...reasons[reason]);
  }
  if (status === 'waiting_tool')
    return presentation(
      'tool',
      'ツール実行中',
      'Running a tool',
      'ツールの処理結果を待っています。',
      'Waiting for the tool to finish.',
      true,
    );
  const message = options.message;
  if (
    message?.status === 'streaming' &&
    message.reasoningStatus === 'streaming' &&
    message.reasoning
  )
    return presentation(
      'thinking',
      '思考を生成中',
      'Generating reasoning',
      'モデルから思考のテキストを受信しています。',
      'Receiving reasoning text from the model.',
      true,
    );
  if (message?.status === 'streaming' && message.body)
    return presentation(
      'generating',
      '回答を生成中',
      'Generating response',
      'モデルから回答のテキストを受信しています。',
      'Receiving response text from the model.',
      true,
    );
  if (message?.status === 'streaming')
    return presentation(
      'preparing',
      '生成準備中',
      'Preparing response',
      'モデルから次の出力を待っています。',
      'Waiting for the model’s next output.',
      true,
    );
  return presentation(
    'preparing',
    '実行中',
    'Running',
    '作業を実行しています。',
    'Work is in progress.',
    true,
  );
}

export function getTaskStatus(
  task: Task,
  data: Pick<Snapshot, 'messages' | 'approvals' | 'queue' | 'workItems'> &
    Partial<Pick<Snapshot, 'bots'>>,
  locale: 'ja' | 'en',
  connected?: boolean,
  history?: HistoryIndex,
): TaskPresentation {
  let presentation = getTaskPresentation(task.status, locale, {
    message: history ? history.messages.outputByTask.get(task.id)?.at(-1) : data.messages.findLast((item) => item.taskId === task.id && isTaskOutputMessage(item)),
    waitingReason: data.queue.waitingTasks?.find((item) => item.taskId === task.id)?.reason,
    hasPendingApproval: history ? (history.approvals.byTask.get(task.id) ?? []).some((item) => item.status === 'pending') : data.approvals.some((item) => item.taskId === task.id && item.status === 'pending'),
    connected,
  });
  if (task.modelRecovery && connected !== false && !task.contextHold) {
    const extra = task.correctedEmptyReply ? 1 : 0;
    const count = (task.automaticRetryAttempts ?? 0) + extra;
    const ja = locale === 'ja';
    if (task.status === 'failed') {
      const labels = {
        waiting: ja ? '自動復旧待ち' : 'Waiting for automatic retry',
        review: ja ? '操作結果の確認待ち' : 'Review required before retry',
        exhausted: ja ? '自動復旧失敗・要確認' : 'Automatic retries exhausted',
      };
      if (task.modelRecovery !== 'retrying') {
        const waiting = task.modelRecovery === 'waiting';
        presentation = {
          ...presentation,
          label: labels[task.modelRecovery] + (waiting ? ` (${count + 1}/${2 + extra})` : ''),
          detail: waiting
            ? ja
              ? 'モデル応答の異常を検出しました。再開前に操作履歴を再確認します。'
              : 'Model response failed. Operation history will be checked before retry.'
            : ja
              ? '実行履歴と操作結果を確認してから再開してください。'
              : 'Check the history and operation results before resuming.',
        };
      }
    } else if (
      task.modelRecovery === 'retrying' &&
      presentation.active &&
      presentation.phase !== 'approval' &&
      !data.queue.waitingTasks?.some((t) => t.taskId === task.id && t.reason === 'paused')
    ) {
      presentation = {
        ...presentation,
        label:
          (ja ? '自動復旧中' : 'Retrying') + ` (${count}/${2 + extra}) · ${presentation.label}`,
      };
    }
  }
  if (task.status === 'failed' && task.contextHold) {
    presentation = {
      ...presentation,
      label: locale === 'ja' ? '会話履歴の調整待ち' : 'Waiting for conversation recovery',
      detail:
        locale === 'ja'
          ? 'この会話に必要な入力枠を確保できず、タスクを保留しています。'
          : 'This task is held until the conversation can fit the model input.',
    };
  }
  if (task.status === 'stopped' && task.stopContext) {
    const actorName =
      task.stopContext.actorType === 'bot'
        ? data.bots?.find((bot) => bot.id === task.stopContext?.actorId)?.name
        : undefined;
    const cause = taskErrorPresentation(task.error || '', locale, task.stopContext, actorName);
    const labels = {
      owner_stop: ['ユーザーによる停止', 'Stopped by user'],
      work_completed: ['仕事完了に伴い終了', 'Ended with completed work'],
      work_cancelled: ['仕事中止に伴い終了', 'Ended with cancelled work'],
      work_paused: ['仕事の一時停止', 'Work paused'],
      work_superseded: ['不要となり終了', 'No longer needed'],
      work_deferred: ['後続へ引き継ぎ', 'Saved for later'],
    };
    presentation = {
      ...presentation,
      label: labels[task.stopContext.reason][locale === 'ja' ? 0 : 1],
      detail: [cause.title, cause.detail].filter(Boolean).join(' '),
      resumable:
        task.stopContext.reason === 'owner_stop' || task.stopContext.reason === 'work_paused',
    };
  }
  const hold =
    ['stopped', 'interrupted', 'failed'].includes(task.status) &&
    taskWorkResumeDetail(task, data, locale);
  if (!hold) return presentation;
  return {
    ...presentation,
    label:
      task.status === 'interrupted'
        ? locale === 'ja'
          ? '中断'
          : 'Interrupted'
        : presentation.label,
    detail: task.stopContext ? `${presentation.detail} ${hold}` : hold,
  };
}
