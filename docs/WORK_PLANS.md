# Work plans, decisions and results

A team that sends a weekly report may need to keep collecting facts while delivery is on hold. It may also want to test whether putting the deadline first improves comprehension. These are separate decisions. The owner can stop delivery immediately. The team can test a writing method and evaluate it later.

## Review a change

1. Open **Ongoing work**, expand the work item and choose **Change policy**. In a work-linked chat task the same editor is available under **Change standing policy**. Ordinary additional instructions keep their task scope.
2. Choose reservations. Enter a reason for changes other than **Release hold**, which records the action label automatically. Review the full target list, the unchanged count and any task branches already admitted. Select the group option only if the decision should also govern future matches.
3. Apply the reviewed change. Inspect the resulting chat receipt and the history under **Policy and reservations**. Review actual operation receipts if a task had already started an action.

| Action | Scope and effect |
| --- | --- |
| `hold` | Remove the selected reservations from dispatch. Keep the instructions and schedule for review. Stop unissued actions in affected branches. |
| `release` | Restore eligible future occurrences. An elapsed one-time occurrence becomes missed. Releasing a group hold restores any previous group instruction. |
| `skip` | Skip the currently active occurrence, or the next due occurrence if none has been admitted. Leave later occurrences intact. |
| `replace` | Set owner instructions on the selected reservations. Optionally replace the schedule of one pending reservation. |
| `guide` / `withdraw` | Set or withdraw one work-wide instruction. Review individual reservations separately when they must be suspended or rewritten. |
| `clear_group` | Remove the rule for future matches. Existing holds and owner instructions remain in place. |

A group is a stable key local to one work item. A new wake-up defaults to its key. Legacy records have no inferred semantic relationship. Inspect each one before including it in a group. With a standing group rule, a bot must provide a group for new bookings and cannot change an existing group. The server can compare identifiers and revisions. It cannot infer that differently named activities are equivalent.

### Owner API

Read the active task and reservation IDs from the current room. Use the work's `decisionVersion`, defaulting to zero. This is independent of `revision`, which also advances for progress edits. For example, `POST /api/work-items/work_example/decisions` could carry the following body.

```json
{
  "requestId": "8f9f7a34-fb4f-4899-b135-2683ea93af2f",
  "locale": "en",
  "expectedTaskIds": [],
  "change": {
    "baseVersion": 2,
    "action": "hold",
    "targets": [{ "id": "wake_delivery", "revision": 7 }],
    "group": "delivery",
    "reason": "The client is reviewing distribution. Keep collecting facts."
  }
}
```

Include all live members when setting a group rule. Use an empty `targets` array for work guidance, withdrawal or clearing a future group rule. Supply `instruction` for `guide` and `replace`. The editor passes `expectedTaskIds` to bind confirmation to the affected task set. On a conflict, refresh and compare again. A retry of the same owner request UUID and change returns the original decision.

The server stores provenance, replaced decision references, before images, the new policy and affected task state in one SQLite transaction. A handoff inherits the policy for its branch. The scheduler checks the current group and reservation before dispatch. Task admission, recovery and the pre-operation boundary check the applicable policy. Eligible tasks receive a durable immediate input for replanning. Other affected tasks stop. Old approvals are superseded. Operations already issued can finish and record their results. An unresolved operation at a policy stop requires review. Releasing the reservation never acknowledges that operation.

## Link an automation to work

For example, a weekly report and an incoming-mail rule can share a goal and the results of a writing trial. Each rule keeps its own trigger and instructions.

1. In **Automations**, create or edit a rule. Choose its room and bot.
2. Under **Linked work (optional)**, select active work in the same room and workspace, then save. You can link a scheduled wake-up, interval, page watch, webhook or incoming-mail rule. Existing rules stay unlinked until the owner selects a work item.
3. If the work becomes unavailable, Loom holds new runs. Check the work's status, its original workspace, whether its creator is still an enabled room member and any actions with uncertain outcomes. Restore access, select a different work item or choose **None** to remove the link. Calendar rules still follow the [missed-wake-up policy](SCHEDULES.md#timing-recovery-and-overlapping-work).

At each run and handoff, the bot receives the current owner guidance and a bounded summary of the shared objective and reviewed results when available. Work-wide guidance takes precedence over conflicting instructions in the rule. Setting or withdrawing guidance includes active linked tasks in the impact review and applies the same replanning and stop rules described above.

The link grants read-only context. The task keeps its own identity and tool permissions. It cannot use the link to edit the work plan or manage reservations. Changes to individual reservations leave the automation alone. For example, holding a delivery reservation still lets the incoming-mail rule run. To pause the rule itself, disable it in **Automations**.

## Track an objective without adding a timer

From an unbound conversation task, `start_work` takes `name`, `purpose`, a [full checkpoint](API.md#autonomous-work-and-wake-ups) and optional `workKind`. It can include either an `objective` or an `objectiveWorkId`. It does not create a reservation or enable scheduling.

Use **Objective** on a work card, or `work_plan` with `operation` set to `objective` or `link`. An objective has `goal`, `criteria` and `question`. Optional fields are `beneficiary`, `stage`, `verified` and `unknown`. Link another work item using the root work ID. Set the link to `null` to detach it. A link requires the same room and pinned workspace, a distinct root with a defined objective and no nested or cyclic links. Each work item retains its own creator, checkpoints, approvals, execution budget, receipts and completion state.

The founder of a work item can edit its plan within the original scope. An assigned teammate can add observations or propose changes. An objective or link set by the owner is protected against bot edits. Request discussion when an owner-set objective needs revision. The owner can update it in **Objective**.

## Record a trial that can change the approach

Only use a trial if a result could affect what the team does next. A routine question, a status update or an ordinary scheduled run requires no trial.

For the model tool, supply `workId` on every call. Owner requests to `POST /api/work-items/:id/plan` use the path for the ID and omit `workId` in the body. Objective edits, links and forecasts use the current **work** revision. Observations and choices use the **trial** revision returned with that record.

```json
{
  "operation": "predict",
  "baseRevision": 4,
  "forecast": {
    "hypothesis": "Readers notice a deadline in the first line.",
    "method": "Compare two versions of the same briefing with two groups of 20.",
    "prediction": "At least a 15 percentage point gain in correct answers.",
    "measure": "Score the named owner and deadline against the same key.",
    "reviewWhen": "After both groups return their answers.",
    "required": false
  }
}
```

Record the forecast before the trial. Its original wording and the skill versions actually read by the author stay fixed. Add `references` or `basedOnTrialId` when useful. To request a calendar check, a bot can add a `forecast.reviewAt` timestamp with offset and `scheduleReview: true`. If scheduling is off, only the planned observation is saved. With scheduling enabled, room limits apply and a rejected booking rolls back the forecast. The returned `reviewScheduled` flag tells which happened. A date entered by the owner is for reference. A check must inspect evidence without repeating the original action.

```json
{
  "operation": "observe",
  "trialId": "trial_example",
  "baseRevision": 1,
  "observation": {
    "outcome": "missed",
    "evidence": "11 of 20 correct with the original, 12 of 20 with the revision.",
    "value": 5
  }
}
```

Use `supported`, `missed`, `inconclusive` or `unavailable`. The last two require `recheck`. A missing measurement has no numeric value. Zero is a measured value. Subsequent corrections to a supported or missed result require a reason in `correction` and preserve earlier entries. Corrections invalidate a method derived from that observation. Evidence can be appended to paused or finished work without resuming it.

An optional forecast remains open until a result is available or the team records a reason to dismiss it or defer it to follow-up work. Set `required: true` only for an essential condition, such as confirmed receipt. It remains outstanding until supported. A saved draft suffices for a draft-only job. A confirmed send awaiting feedback is a normal wait. Keep a genuinely uncertain external action in `uncertainActions`. See [completion review](WORK_COMPLETION.md).

## Evaluate and consult

```json
{
  "operation": "decide",
  "trialId": "trial_example",
  "baseRevision": 2,
  "choice": {
    "action": "change",
    "reason": "The measured gain was five points.",
    "nextStep": "Test a heading that names both owner and deadline.",
    "appliesWhen": "Short briefings with a single deadline.",
    "limitations": "Small groups. Actual on-time completion remains untested.",
    "transferable": "Score recognition of the owner and the deadline separately."
  }
}
```

A fresh observation supports one decision. The choices are `keep`, `change`, `observe`, `wait`, `stop` and `consult`. A team decision records a method for the next task. It cannot stop a work item, rewrite a calendar or grant tool permission. Use the regular management tools for authorized changes. A missing measurement does not justify adopting a tested method.

The next work task receives the objective, owner policy, recent results, evidence supporting the active method, and the current observation target. Up to six trials enter this context. A related case shares the outcome, reusable method, conditions and limits, without copying raw evidence or source task details. Keep these shared fields free of personal information. There is no automatic redaction of free text. Repeated misses are a reason to revisit the method. A change in the evidence remains separate from [post-task learning](LEARNING.md).

- Use `work_plan` with `operation: "read"` and `page` starting at zero for summaries. Pass `trialId` to page through the full evidence in groups of three, starting with the newest entries. Follow `nextPage` until it is null. The owner history API returns up to 12 records per collection with `more`.
- For a proposed policy change the bot must first read each target with `list_wakeups({wakeupId})`. Use `operation: "propose"` with `impact` and `change`, or `operation: "decide"` with `choice.action: "consult"` and a top-level `change`. Only the owner can resolve the resulting Inbox proposal.
- `GET /api/work-proposals/:id` returns the current targets and affected task IDs. Discuss by replying to the notification. Send `answer: "accept"` or `answer: "decline"` with `expectedTaskIds` to `POST /api/work-proposals/:id`. Acceptance rechecks the policy version, targets, active occurrence and any cited trial revision. Declining keeps the current policy. Review changes to stale proposals before asking for a revision.

Work history is persisted alongside the room and travels with a validated data export. Deleting the room removes these records. Older rooms require no conversion. Ordinary conversation adds no automatic inference pass. The connected model and the quality of evidence still determine which experiments it proposes and whether its conclusions are useful.

## Review idle task work

Set `checkpoint.continueWhenIdle` to true only for an explicitly authorized next step that can proceed now. After at least 15 minutes without activity, Loom can queue one review under the same work occurrence. It consumes the flag atomically and requires a change in recorded completed progress before another review. A review checks results before continuing. It never marks work complete on its own.

Use pending checks for dependencies or owner input and a reservation for a requested time. Standing work, old checkpoints without the flag, holds, unresolved operations, pending checks, existing schedules and disabled autonomous wake-ups do not start a review. Room limits still apply.
