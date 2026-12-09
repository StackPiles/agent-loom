import { useState } from 'react';
import { ChevronDown, ChevronUp, HardDrive, RefreshCw, Save } from 'lucide-react';
import type { TaskStorageItem, TaskStoragePage, TaskStoragePolicy, TaskStorageResult } from '../shared/task-storage';
import { api } from './api';
import { Button, Field, Toggle, Modal } from './components';
import { dateLabel, useApp } from './context';

export function TaskStorageSettings() {
  const { data, t, locale, connected, toast } = useApp();
  const [expanded, setExpanded] = useState(false);
  const [page, setPage] = useState<TaskStoragePage>();
  const [cursor, setCursor] = useState(0);
  const [policy, setPolicy] = useState<TaskStoragePolicy>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<{ action: 'delete'; item: TaskStorageItem } | { action: 'auto'; policy: TaskStoragePolicy }>();
  const disabled = busy || connected === false;
  const valid = policy && Number.isInteger(policy.compressAfterDays) && Number.isInteger(policy.deleteAfterDays) &&
    policy.compressAfterDays >= 1 && policy.deleteAfterDays >= policy.compressAfterDays && policy.deleteAfterDays <= 3650;

  async function load(after = 0, resetPolicy = false) {
    const next = await api<TaskStoragePage>('/task-storage?cursor=' + after);
    setPage(next);
    setCursor(after);
    if (resetPolicy || !policy) setPolicy(next.policy);
  }
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  }
  async function save(next: TaskStoragePolicy) {
    const saved = await api<TaskStoragePolicy>('/task-storage/settings', 'PUT', next);
    setPolicy(saved);
    await load(cursor, false);
    toast(t('タスク保存ルールを保存しました。', 'Task storage rules saved.'));
  }
  async function clean(item: TaskStorageItem, action: 'compress' | 'delete') {
    const result = await api<TaskStorageResult>('/task-storage/cleanup', 'POST', { ids: [item.messageId], action });
    toast(result.changed
      ? t('整理しました。論理データ削減: ', 'Processed. Logical bytes saved: ') + result.savedBytes.toLocaleString()
      : t('現在の状態では整理できません。', 'This record is no longer eligible.'));
    await load(cursor);
  }
  const blockedLabel = (item: TaskStorageItem) => {
    switch (item.block) {
      case 'protected': return t('保護済み', 'Protected');
      case 'pinned_room': return t('固定ルーム（削除対象外）', 'Pinned room (protected from deletion)');
      case 'related': return t('関連タスク保護中', 'Related task protected');
      case 'unfinished': return t('未完了', 'Not settled');
      case 'pending': return t('未解決の処理あり', 'Unresolved operation');
      case 'work': return t('関連する仕事を保持', 'Work still retained');
      case 'viewing': return t('閲覧中または直後', 'Recently viewed');
      case 'unverified': return t('状態を確認できない', 'Unverified');
      case 'expired': return t('削除済み', 'Removed');
      default: return item.canDelete ? t('整理可能', 'Eligible') : t('保存期間内', 'Within retention period');
    }
  };

  return (
    <section className="settings-section storage-section">
      <div className="settings-section-heading">
        <span><HardDrive size={20} /></span>
        <div>
          <h2>{t('タスクログのストレージ', 'Task log storage')}</h2>
          <p>{t('完了したタスクの推論ログとツール詳細を可逆圧縮します。削除対象は推論ログだけです。', 'Compress completed reasoning and tool details losslessly. Only reasoning is eligible for deletion.')}</p>
        </div>
        <Button type="button" variant="ghost" icon={expanded ? ChevronUp : ChevronDown}
          aria-expanded={expanded} aria-controls="task-storage-panel" disabled={busy}
          onClick={() => {
            setExpanded(!expanded);
            if (!expanded) void run(() => load(0, true));
          }}>
          {expanded ? t('閉じる', 'Close') : t('管理を開く', 'Manage storage')}
        </Button>
      </div>
      {expanded && <div className="settings-section-body storage-panel" id="task-storage-panel">
        {error && <p role="alert" className="storage-error">{error}</p>}
        <Button type="button" icon={RefreshCw} disabled={disabled} onClick={() => void run(() => load(0, true))}>
          {t('再読み込み', 'Refresh')}
        </Button>
        {policy && <div className="storage-policy">
          <Toggle checked={policy.autoCompress} disabled={disabled}
            label={t('自動圧縮（可逆）', 'Automatic lossless compression')}
            description={t('推論全文とツール詳細の内容は変わりません。', 'Full reasoning and tool details remain readable.')}
            onChange={(autoCompress) => setPolicy({ ...policy, autoCompress })} />
          <Field label={t('圧縮までの日数', 'Days before compression')}>
            <input type="number" min={1} max={3650} step={1} value={policy.compressAfterDays} disabled={disabled}
              onChange={(e) => setPolicy({ ...policy, compressAfterDays: e.currentTarget.valueAsNumber })} />
          </Field>
          <Toggle checked={policy.autoDelete} disabled={disabled}
            label={t('自動削除（初期状態では無効）', 'Automatic deletion (off by default)')}
            description={t('条件を満たす古い推論ログだけを不可逆に削除します。', 'Permanently removes only eligible old reasoning logs.')}
            onChange={(autoDelete) => setPolicy({ ...policy, autoDelete })} />
          <Field label={t('削除までの日数', 'Days before deletion')}>
            <input type="number" min={1} max={3650} step={1} value={policy.deleteAfterDays} disabled={disabled}
              onChange={(e) => setPolicy({ ...policy, deleteAfterDays: e.currentTarget.valueAsNumber })} />
          </Field>
          <Button type="button" icon={Save} disabled={disabled || !valid}
            onClick={() => {
              if (policy.autoDelete && !page?.policy.autoDelete) setConfirm({ action: 'auto', policy });
              else void run(() => save(policy));
            }}>{t('保存ルールを保存', 'Save storage rules')}</Button>
          {!valid && <p role="alert">{t('日数は1〜3650の整数、削除日は圧縮日以降にしてください。', 'Enter whole days from 1 to 3650, with deletion no earlier than compression.')}</p>}
          <p className="storage-notice">{t('日数はタスク完了時点から数えます。未完了・関連タスク・未解決処理・閲覧中・保護指定を確認します。固定ルームのログは削除しません。SQLiteの空きページは再利用されます。', 'Age is measured from task completion. Unsettled tasks, related work, unresolved operations, recent readers and protected tasks are excluded. Pinned rooms are excluded from deletion. SQLite can reuse freed pages.')}</p>
        </div>}
        {page && <div className="storage-gallery">
          {page.items.map((item) => {
            const task = data.tasks.find((candidate) => candidate.id === item.taskId);
            const room = data.rooms.find((candidate) => candidate.id === item.roomId);
            return <div key={item.messageId} className="storage-policy">
              <strong>{room?.name ?? item.roomId} · {item.completedAt ? dateLabel(item.completedAt, locale, true) : t('完了日なし', 'No completion date')}</strong>
              <div>{task?.prompt.slice(0, 140) ?? item.taskId ?? item.messageId}</div>
              <p className="storage-notice">{item.units.toLocaleString()} {t('文字単位', 'code units')} · {blockedLabel(item)}{item.compressedAt && !item.expiredAt ? t(' · 圧縮済み', ' · Compressed') : ''}</p>
              <div className="storage-toolbar">
                {item.taskId && <Button type="button" disabled={disabled || !!item.expiredAt}
                  onClick={() => void run(async () => {
                    await api('/tasks/' + encodeURIComponent(item.taskId!) + '/reasoning-protection', 'PUT', { protected: !item.protected });
                    await load(cursor);
                  })}>{item.protected ? t('保護解除', 'Unprotect') : t('保護', 'Protect task')}</Button>}
                <Button type="button" disabled={disabled || !item.canCompress}
                  onClick={() => void run(() => clean(item, 'compress'))}>{t('圧縮', 'Compress')}</Button>
                <Button type="button" variant="danger" disabled={disabled || !item.canDelete}
                  onClick={() => setConfirm({ action: 'delete', item })}>{t('推論ログ削除', 'Delete reasoning')}</Button>
              </div>
            </div>;
          })}
          {page.items.length === 0 && <p>{t('保存済み推論ログはありません。', 'No saved reasoning records.')}</p>}
          <div className="storage-toolbar">
            <Button type="button" disabled={disabled || cursor === 0} onClick={() => void run(() => load(0))}>{t('先頭', 'First page')}</Button>
            <Button type="button" disabled={disabled || page.nextCursor === null} onClick={() => void run(() => load(page.nextCursor!))}>{t('次のページ', 'Next page')}</Button>
          </div>
        </div>}
      </div>}
      {confirm && <Modal title={t('推論ログの削除を確認', 'Confirm reasoning deletion')} onClose={() => setConfirm(undefined)}>
        <p>{confirm.action === 'auto'
          ? t('今後、保存期限を過ぎた対象ログを自動で削除します。削除した推論ログは元に戻せません。', 'Eligible reasoning logs will be automatically removed after the retention period. Removed reasoning cannot be recovered.')
          : t('この推論ログを削除します。回答・タスク・承認・実行記録は残ります。', 'Remove this reasoning log permanently. The answer, task, approval and execution records remain.')}</p>
        <div className="storage-toolbar">
          <Button type="button" onClick={() => setConfirm(undefined)}>{t('キャンセル', 'Cancel')}</Button>
          <Button type="button" variant="danger" disabled={disabled}
            onClick={() => {
              const selected = confirm;
              setConfirm(undefined);
              void run(() => selected.action === 'auto' ? save(selected.policy) : clean(selected.item, 'delete'));
            }}>{t('確認して実行', 'Confirm')}</Button>
        </div>
      </Modal>}
    </section>
  );
}
