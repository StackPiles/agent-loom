import { useState, type FormEvent } from 'react';
import { ArrowRight, Check, CircleDashed, FlaskConical, Pencil, Plus, Target } from 'lucide-react';
import type { WorkItem } from '../shared/work';
import {
  latestChoice,
  latestObservation,
  trialNeedsResult,
  type TrialChoice,
  type TrialObservation,
  type WorkPlanEdit,
  type WorkPlanDetail,
  type WorkTrial,
} from '../shared/work-plans';
import { dateLabel, useApp, type Locale } from './context';
import { Button, Field } from './components';

export type SavePlan = (input: WorkPlanEdit) => Promise<boolean>;

function fields(e: FormEvent<HTMLFormElement>) {
  e.preventDefault();
  const form = new FormData(e.currentTarget);
  return (name: string) => String(form.get(name) ?? '').trim();
}

export function ObjectivePanel({
  work,
  save,
  disabled,
}: {
  work: WorkItem;
  save: SavePlan;
  disabled: boolean;
}) {
  const { data, t } = useApp();
  const [base, setBase] = useState<number>();
  const [mode, setMode] = useState<'edit' | 'link'>();
  const roots = (data.workItems ?? []).filter(
    (w) =>
      w.roomId === work.roomId &&
      w.workspacePath === work.workspacePath &&
      w.id !== work.id &&
      w.objective &&
      !w.objectiveWorkId &&
      w.status !== 'cancelled',
  );
  const root = work.objectiveWorkId ? roots.find((w) => w.id === work.objectiveWorkId) : work;
  const obj = root?.objective;
  const related = (data.workItems ?? []).filter(
    (w) => w.roomId === work.roomId && w.objectiveWorkId === root?.id && !!root,
  );
  const start = (mode: 'link' | 'edit') => {
    setBase(work.revision);
    setMode(mode);
  };
  const labels = [
    ['goal', t('長期の目的', 'Long-term goal'), true],
    ['beneficiary', t('誰の役に立つか', 'Beneficiary'), false],
    ['criteria', t('成功の判定方法', 'Success criteria'), true],
    ['stage', t('現在の段階', 'Current stage'), false],
    ['question', t('当面の問い', 'Current question'), true],
    ['verified', t('確認済みの範囲と根拠', 'Verified results and evidence'), false],
    ['unknown', t('未確認の範囲', 'Still unverified'), false],
  ] as const;
  if (mode && base)
    return (
      <form
        className="plan-stack"
        onSubmit={async (e) => {
          const get = fields(e);
          if (
            await save(
              mode === 'link'
                ? { operation: 'link', baseRevision: base, objectiveWorkId: get('root') || null }
                : {
                    operation: 'objective',
                    baseRevision: base,
                    objective: {
                      goal: get('goal'),
                      question: get('question'),
                      criteria: get('criteria'),
                      beneficiary: get('beneficiary') || undefined,
                      stage: get('stage') || undefined,
                      verified: get('verified') || undefined,
                      unknown: get('unknown') || undefined,
                    },
                  },
            )
          )
            setMode(undefined);
        }}
      >
        {mode === 'link' ? (
          <Field label={t('目的を共有する仕事', 'Share an objective with')}>
            <select name="root" defaultValue={work.objectiveWorkId ?? ''}>
              <option value="">{t('関連付けなし', 'No link')}</option>
              {roots.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} · {w.objective?.goal}
                </option>
              ))}
            </select>
          </Field>
        ) : (
          labels.map(([key, label, required]) => (
            <Field key={key} label={label + (required ? ' *' : '')}>
              <textarea
                name={key}
                rows={2}
                required={required}
                maxLength={key === 'beneficiary' || key === 'stage' ? 600 : 2000}
                defaultValue={work.objective?.[key]}
              />
            </Field>
          ))
        )}
        <p className="plan-help">
          {t(
            '目的を共有しても、実行権限・予約・完了判定は仕事ごとに独立しています。',
            'Each work item keeps its own permissions, reservations and completion checks.',
          )}
        </p>
        {base !== work.revision && (
          <p role="alert" className="plan-warning">
            {t(
              '仕事が更新されました。最新の内容を開き直してください。',
              'The work changed. Reopen the latest version.',
            )}
          </p>
        )}
        <div className="plan-actions">
          <Button type="button" onClick={() => setMode(undefined)}>
            {t('戻る', 'Back')}
          </Button>
          <Button type="submit" variant="primary" disabled={disabled || base !== work.revision}>
            {t('目的を保存', 'Save objective')}
          </Button>
        </div>
      </form>
    );
  return (
    <div className="plan-stack">
      <div className="plan-highlight">
        <div className="plan-row">
          <Target size={16} />
          <strong>{t('元の依頼', 'Original purpose')}</strong>
        </div>
        <p>{work.purpose}</p>
      </div>
      {obj ? (
        <>
          <h3>{root?.name}</h3>
          <dl className="plan-list">
            {labels.map(
              ([key, label]) =>
                obj[key] && (
                  <div key={key}>
                    <dt>{label}</dt>
                    <dd>{obj[key]}</dd>
                  </div>
                ),
            )}
          </dl>
          {!!related.length && (
            <div className="plan-box">
              <strong>{t('この目的を共有する仕事', 'Work sharing this objective')}</strong>
              {related.map((w) => (
                <p key={w.id}>
                  {w.name} ·{' '}
                  {w.status === 'completed'
                    ? t('完了', 'Complete')
                    : w.status === 'cancelled'
                      ? t('中止', 'Cancelled')
                      : t('未完了', 'Open')}
                </p>
              ))}
            </div>
          )}
        </>
      ) : (
        <p className="plan-help">
          {t(
            '必要に応じて、複数の仕事で追う目的と成功の判定方法を残せます。',
            'Define a shared goal and success criteria when the assignment calls for them.',
          )}
        </p>
      )}
      {!disabled && (
        <div className="plan-actions">
          {!work.objectiveWorkId && (
            <Button type="button" icon={Pencil} onClick={() => start('edit')}>
              {obj ? t('目的を編集', 'Edit objective') : t('目的を設定', 'Set objective')}
            </Button>
          )}
          {!work.objective && !!(roots.length || work.objectiveWorkId) && (
            <Button type="button" onClick={() => start('link')}>
              {t('別の仕事と関連付ける', 'Link another work item')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

function outcomeName(status: TrialObservation['outcome'] | undefined, locale: Locale) {
  if (!status) return locale === 'ja' ? '観測待ち' : 'Awaiting results';
  return locale === 'ja'
    ? {
        supported: '予測を支持',
        missed: '予測未達',
        unavailable: '計測不能・未集計',
        inconclusive: '判定保留',
      }[status]
    : {
        supported: 'Supported',
        missed: 'Missed',
        unavailable: 'Unavailable',
        inconclusive: 'Inconclusive',
      }[status];
}
function strategy(action: TrialChoice['action'], locale: Locale) {
  return locale === 'ja'
    ? {
        keep: '継続',
        change: '手段を変更',
        observe: '追加で観測',
        wait: '待機',
        stop: 'この手段を中止',
        consult: 'オーナーに相談',
      }[action]
    : {
        keep: 'Continue',
        change: 'Change method',
        observe: 'Observe',
        wait: 'Wait',
        stop: 'Stop this method',
        consult: 'Consult owner',
      }[action];
}

function ObservationForm({ trial, submit }: { trial: WorkTrial; submit: SavePlan }) {
  const { locale, t } = useApp();
  const [outcome, setOutcome] = useState<TrialObservation['outcome']>('unavailable');
  const prior = latestObservation(trial);
  const correction = prior?.outcome === 'supported' || prior?.outcome === 'missed';
  return (
    <form
      className="plan-stack plan-box"
      onSubmit={async (e) => {
        const get = fields(e);
        await submit({
          operation: 'observe',
          trialId: trial.id,
          baseRevision: trial.revision,
          observation: {
            outcome,
            evidence: get('evidence'),
            value: get('value') === '' ? undefined : Number(get('value')),
            recheck: get('recheck') || undefined,
            correction: get('correction') || undefined,
          },
        });
      }}
    >
      <Field label={t('結果の判定', 'Assessment')}>
        <select
          value={outcome}
          onChange={(e) => setOutcome(e.target.value as TrialObservation['outcome'])}
        >
          {(['unavailable', 'inconclusive', 'supported', 'missed'] as const).map((v) => (
            <option key={v} value={v}>
              {outcomeName(v, locale)}
            </option>
          ))}
        </select>
      </Field>
      {outcome !== 'unavailable' && (
        <Field label={t('実測値（任意）', 'Measured value (optional)')}>
          <input name="value" type="number" step="any" />
        </Field>
      )}
      <Field label={t('観測内容と根拠', 'Observation and source')}>
        <textarea name="evidence" required maxLength={4000} rows={3} />
      </Field>
      {['unavailable', 'inconclusive'].includes(outcome) && (
        <Field label={t('再確認する条件', 'When to check again')}>
          <input name="recheck" required maxLength={1000} />
        </Field>
      )}
      {correction && (
        <Field label={t('訂正理由', 'Reason for the correction')}>
          <textarea name="correction" required rows={2} maxLength={2000} />
        </Field>
      )}
      <div className="plan-actions">
        <Button type="submit" variant="primary" icon={Check}>
          {t('観測を保存', 'Save observation')}
        </Button>
      </div>
    </form>
  );
}

function ChoiceForm({ trial, submit }: { trial: WorkTrial; submit: SavePlan }) {
  const { locale, t } = useApp();
  const missing = latestObservation(trial)?.outcome === 'unavailable';
  return (
    <form
      className="plan-stack plan-box"
      onSubmit={async (e) => {
        const get = fields(e);
        await submit({
          operation: 'decide',
          trialId: trial.id,
          baseRevision: trial.revision,
          choice: {
            action: get('action') as TrialChoice['action'],
            reason: get('reason'),
            nextStep: get('nextStep'),
            appliesWhen: get('appliesWhen'),
            limitations: get('limitations'),
            transferable: get('transferable') || undefined,
          },
        });
      }}
    >
      <Field label={t('次の判断', 'Next decision')}>
        <select name="action" defaultValue="" required>
          <option value="" disabled>
            {t('選択してください', 'Choose an action')}
          </option>
          {(['keep', 'change', 'observe', 'wait', 'stop'] as const)
            .filter((action) => !missing || !['keep', 'change'].includes(action))
            .map((action) => (
              <option key={action} value={action}>
                {strategy(action, locale)}
              </option>
            ))}
        </select>
      </Field>
      {[
        ['reason', t('判断の根拠', 'Rationale')],
        ['nextStep', t('次の行動', 'Next step')],
        ['appliesWhen', t('どの条件で使えるか', 'Applies when')],
        ['limitations', t('限界と未確認の点', 'Limits and open questions')],
      ].map(([name, label]) => (
        <Field key={name} label={label}>
          <textarea rows={2} name={name} required maxLength={2000} />
        </Field>
      ))}
      <Field label={t('ほかの案件で使える手順（任意）', 'Reusable procedure (optional)')}>
        <textarea rows={2} name="transferable" maxLength={600} />
      </Field>
      <p className="plan-help">
        {t(
          '適用条件・限界・再利用手順は同じ目的の仕事にも表示されます。個人情報を含めないでください。予約を変える場合は「方針と予約」で対象を選びます。',
          'Conditions, limits and reusable steps are shared within this objective. Omit personal details. Use Policy and reservations to change a reservation.',
        )}
      </p>
      <div className="plan-actions">
        <Button type="submit" variant="primary" icon={ArrowRight}>
          {t('判断を保存', 'Save decision')}
        </Button>
      </div>
    </form>
  );
}

export function TrialPanel({
  work,
  trials,
  save,
  disabled,
  related,
}: {
  work: WorkItem;
  trials: WorkTrial[];
  save: SavePlan;
  disabled: boolean;
  related: WorkPlanDetail['related'];
}) {
  const { locale, t } = useApp();
  const [editing, setEditing] = useState<{
    kind: 'predict' | 'observe' | 'decide';
    target?: string;
    revision: number;
  }>();
  const submit: SavePlan = async (input) => {
    if (await save(input)) {
      setEditing(undefined);
      return true;
    }
    return false;
  };
  if (editing?.kind === 'predict')
    return (
      <form
        className="plan-stack"
        onSubmit={async (e) => {
          const get = fields(e);
          await submit({
            operation: 'predict',
            baseRevision: editing.revision,
            forecast: {
              hypothesis: get('hypothesis'),
              method: get('method'),
              prediction: get('prediction'),
              measure: get('measure'),
              reviewWhen: get('reviewWhen'),
              required: !!get('required'),
              basedOnTrialId: get('basedOn') || undefined,
              reviewAt: get('at') ? new Date(get('at')).toISOString() : undefined,
              references: get('ref') ? [get('ref')] : undefined,
            },
          });
        }}
      >
        <h3>{t('試行前の予測', 'Before the trial')}</h3>
        <p className="plan-help">
          {t(
            '保存した予測は固定されます。観測予定の入力だけでは予約は作られません。',
            'Predictions are fixed on save. Recording a review date here does not start an automation.',
          )}
        </p>
        {[
          ['hypothesis', t('仮説', 'Hypothesis')],
          ['method', t('試す方法', 'Method')],
          ['prediction', t('期待する結果', 'Prediction')],
          ['measure', t('測り方と確認先', 'Measurement and source')],
          ['reviewWhen', t('確認する時期・条件', 'Review time or condition')],
        ].map(([name, label]) => (
          <Field key={name} label={label}>
            <textarea
              name={name}
              rows={2}
              required
              maxLength={name === 'reviewWhen' ? 1000 : 2000}
            />
          </Field>
        ))}
        <Field label={t('観測予定（任意・端末の時刻）', 'Review date (optional, local time)')}>
          <input name="at" type="datetime-local" />
        </Field>
        <Field label={t('参照資料（任意）', 'Reference (optional)')}>
          <input name="ref" maxLength={600} />
        </Field>
        <Field label={t('参照する試行ID（任意）', 'Prior trial ID (optional)')}>
          <input name="basedOn" maxLength={160} />
        </Field>
        <label className="plan-inline">
          <input name="required" type="checkbox" />
          {t('この成果を仕事の完了に必須とする', 'Require this outcome to complete the work')}
        </label>
        <div className="plan-actions">
          <Button type="button" onClick={() => setEditing(undefined)}>
            {t('戻る', 'Back')}
          </Button>
          <Button type="submit" disabled={disabled} variant="primary">
            {t('予測を保存', 'Save prediction')}
          </Button>
        </div>
      </form>
    );
  return (
    <div className="plan-stack">
      <div className="plan-row">
        <strong>{t('試行と結果', 'Trials and results')}</strong>
        {!disabled && (
          <Button
            type="button"
            variant="secondary"
            icon={Plus}
            onClick={() => setEditing({ kind: 'predict', revision: work.revision })}
          >
            {t('試行を追加', 'New trial')}
          </Button>
        )}
      </div>
      {!trials.length && (
        <p className="plan-help">
          {t(
            '今後の手段を変える可能性のある試行だけを記録します。',
            'Record trials when the result could change the approach.',
          )}
        </p>
      )}
      {!!related?.length && (
        <details className="plan-box">
          <summary>
            {t('同じ目的の別案件で得た教訓', 'Lessons from related work')} · {related.length}
          </summary>
          <div className="plan-stack">
            {related.map((r) => (
              <div className="plan-history" key={r.trialId}>
                <strong>
                  {r.workName} · {outcomeName(r.outcome, locale)}
                </strong>
                {r.transferable && <p>{r.transferable}</p>}
                <p>
                  {t('適用条件', 'Applies when')} · {r.appliesWhen}
                </p>
                <p>
                  {t('限界', 'Limits')} · {r.limitations}
                </p>
                <small>{r.trialId}</small>
              </div>
            ))}
          </div>
        </details>
      )}
      {trials.filter((trial) => latestObservation(trial)?.outcome === 'missed').length > 1 && (
        <p className="plan-warning">
          {t(
            '未達の試行が複数あります。条件の違いを照合し、同じ方法を続ける根拠を見直してください。',
            'Several trials missed their predictions. Compare conditions and revisit the case for continuing the same method.',
          )}
        </p>
      )}
      {trials.map((trial) => {
        const forecast = trial.forecast,
          observed = latestObservation(trial),
          choice = latestChoice(trial);
        const moved = trial.followUpWorkId && trial.followUpWorkId !== work.id;
        const open = editing?.target === trial.id;
        const editable = !trial.dismissed && !moved;
        const pending = trialNeedsResult(trial) && !moved;
        return (
          <section className="plan-box plan-stack" key={trial.id}>
            <div className="plan-row">
              <FlaskConical size={16} />
              <strong>{forecast.hypothesis}</strong>
              <span className={`plan-chip ${pending ? 'pending' : ''}`}>
                {trial.dismissed
                  ? t('除外', 'Dismissed')
                  : moved
                    ? t('移管済み', 'Transferred')
                    : outcomeName(observed?.outcome, locale)}
              </span>
              {forecast.required && <span className="plan-chip">{t('必須', 'Required')}</span>}
            </div>
            <dl className="plan-list">
              <div>
                <dt>{t('方法', 'Method')}</dt>
                <dd>{forecast.method}</dd>
              </div>
              <div>
                <dt>{t('当初の予測', 'Original prediction')}</dt>
                <dd>{forecast.prediction}</dd>
              </div>
              <div>
                <dt>{t('確認先', 'Source')}</dt>
                <dd>{forecast.measure}</dd>
              </div>
              <div>
                <dt>{t('観測予定', 'Review')}</dt>
                <dd>
                  {forecast.reviewWhen}
                  {forecast.reviewAt && <> · {dateLabel(forecast.reviewAt, locale, true)}</>}
                  {pending && !trial.observationWakeupId && (
                    <> · {t('自動予約なし', 'No linked wake-up')}</>
                  )}
                </dd>
              </div>
            </dl>
            {observed && (
              <div className={observed.outcome === 'supported' ? 'plan-highlight' : 'plan-warning'}>
                <strong>
                  {outcomeName(observed.outcome, locale)}
                  {observed.value !== undefined && ` · ${observed.value}`}
                </strong>
                <p>{observed.evidence}</p>
                {observed.recheck && (
                  <p>
                    {t('再確認', 'Recheck')} · {observed.recheck}
                  </p>
                )}
                {observed.correction && (
                  <p>
                    {t('訂正理由', 'Correction')} · {observed.correction}
                  </p>
                )}
              </div>
            )}
            {pending && forecast.required && (
              <p className="plan-warning">
                <CircleDashed size={14} />{' '}
                {t(
                  '仕事の完了には、この成果の確認が必要です。',
                  'Completion requires evidence of this outcome.',
                )}
              </p>
            )}
            {choice && (
              <div className="plan-stack">
                <strong>
                  {strategy(choice.action, locale)} · {choice.nextStep}
                </strong>
                <p>{choice.reason}</p>
                <p>
                  {t('適用条件', 'Applies when')} · {choice.appliesWhen}
                </p>
                <p>
                  {t('未確認', 'Limits')} · {choice.limitations}
                </p>
                {choice.transferable && (
                  <p>
                    {t('再利用手順', 'Reusable steps')} · {choice.transferable}
                  </p>
                )}
              </div>
            )}
            <details>
              <summary>{t('根拠と変更履歴', 'Sources and history')}</summary>
              <div className="plan-stack">
                <small>
                  {dateLabel(trial.createdAt, locale, true)} · {trial.id} · v{trial.revision}
                </small>
                {trial.author.taskId && (
                  <small>
                    {t('元のタスク', 'Original task')} · {trial.author.taskId}
                  </small>
                )}
                {forecast.basedOnTrialId && (
                  <small>
                    {t('参照元', 'Based on')} · {forecast.basedOnTrialId}
                  </small>
                )}
                {trial.skills.map((s) => (
                  <small key={s.id}>
                    {s.id} · v{s.version}
                  </small>
                ))}
                {forecast.references?.map((ref, i) => (
                  <p key={i}>{ref}</p>
                ))}
                {trial.entries.map((entry, i) => (
                  <div className="plan-history" key={i}>
                    <small>
                      {dateLabel(entry.at, locale, true)} · {entry.botId ?? t('オーナー', 'Owner')}{' '}
                      {entry.taskId}
                    </small>
                    {entry.kind === 'observation' ? (
                      <p>
                        {outcomeName(entry.observation.outcome, locale)} {entry.observation.value} ·{' '}
                        {entry.observation.evidence} {entry.observation.correction}{' '}
                        {entry.observation.recheck}
                      </p>
                    ) : entry.kind === 'choice' ? (
                      <p>
                        {strategy(entry.choice.action, locale)} · {entry.choice.reason} ·{' '}
                        {entry.choice.nextStep} · {entry.choice.appliesWhen} ·{' '}
                        {entry.choice.limitations}
                      </p>
                    ) : (
                      <p>
                        {entry.reason} · {entry.followUpWorkId}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </details>
            {open ? (
              <>
                <div className="plan-actions">
                  <Button type="button" onClick={() => setEditing(undefined)}>
                    {t('編集を閉じる', 'Close editor')}
                  </Button>
                </div>
                {editing.revision !== trial.revision ? (
                  <p role="alert" className="plan-warning">
                    {t(
                      '結果が更新されました。内容を確認して開き直してください。',
                      'The result changed. Review it and reopen the editor.',
                    )}
                  </p>
                ) : editing.kind === 'observe' ? (
                  <ObservationForm trial={trial} submit={submit} />
                ) : (
                  <ChoiceForm trial={trial} submit={submit} />
                )}
              </>
            ) : (
              editable && (
                <div className="plan-actions">
                  <Button
                    type="button"
                    icon={Pencil}
                    onClick={() =>
                      setEditing({ kind: 'observe', target: trial.id, revision: trial.revision })
                    }
                  >
                    {observed
                      ? t('観測を追記・訂正', 'Append or correct')
                      : t('結果を記録', 'Record result')}
                  </Button>
                  {observed && !choice && !disabled && (
                    <Button
                      type="button"
                      variant="primary"
                      icon={ArrowRight}
                      onClick={() =>
                        setEditing({ kind: 'decide', target: trial.id, revision: trial.revision })
                      }
                    >
                      {t('次の判断を記録', 'Record next decision')}
                    </Button>
                  )}
                </div>
              )
            )}
          </section>
        );
      })}
    </div>
  );
}
