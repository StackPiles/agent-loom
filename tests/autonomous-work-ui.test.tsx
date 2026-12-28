import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { JSDOM } from 'jsdom';
import type { AppContextValue } from '../src/client/context';
import type { Bot, Room, Snapshot, Task } from '../src/shared/types';
import type { Wakeup, WorkItem } from '../src/shared/work';
import type { WorkResumeEvidence } from '../src/shared/work-resume';
import { DEFAULT_AUTONOMOUS_WAKEUP_POLICY } from '../src/shared/work';

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost:3210',
  pretendToBeVisual: true,
});
for (const name of [
  'window',
  'document',
  'navigator',
  'localStorage',
  'HTMLElement',
  'HTMLInputElement',
  'HTMLTextAreaElement',
  'HTMLSelectElement',
  'HTMLDialogElement',
  'Element',
  'SVGElement',
  'Event',
  'MouseEvent',
  'MutationObserver',
]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: (dom.window as unknown as Record<string, unknown>)[name],
  });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  fetch: async (url: string) =>
    url === '/api/work-items/resume/preview'
      ? Response.json({ reviews: receiptReviews })
      : Response.json({ available: false, platform: 'linux', reason: 'headless' }),
});
Object.defineProperty(dom.window, 'matchMedia', {
  value: (query: string) => ({
    matches: query.includes('reduced-motion'),
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }),
});
dom.window.HTMLDialogElement.prototype.showModal = function () {
  this.setAttribute('open', '');
};
dom.window.HTMLDialogElement.prototype.close = function () {
  this.removeAttribute('open');
};
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { AppContext } = await import('../src/client/context');
const { RoomDialog } = await import('../src/client/RoomDialog');
const { AutonomousWorkSection, RoomWorkSummary } = await import('../src/client/AutonomousWork');
const { AutomationsPage } = await import('../src/client/AutomationsPage');

const now = '2026-11-09T09:00:00.000Z';
const next = '2026-11-10T00:30:00.000Z';
const bot = (id: string, name: string): Bot => ({
  id,
  name,
  handle: name.toLowerCase(),
  role: 'Research',
  systemPrompt: 'Research carefully.',
  avatar: 'sparkles',
  color: '#829479',
  enabled: true,
  createdAt: now,
});
const room: Room = {
  id: 'room_research',
  name: 'Research',
  description: 'Keep research current.',
  botIds: ['bot_aster', 'bot_nova'],
  archived: false,
  pinned: false,
  createdAt: now,
  updatedAt: now,
};
const work = (id = 'work_research'): WorkItem => ({
  id,
  roomId: room.id,
  name: 'Weekly source review',
  purpose: 'Keep the published facts up to date.',
  kind: 'standing',
  status: 'active',
  createdByBotId: 'bot_aster',
  sourceTaskId: 'task_source',
  scope: 'Keep research current.',
  workspacePath: '/tmp/research',
  revision: 1,
  checkpoint: {
    summary: 'Two sources checked.',
    completed: 'Confirmed the current release.',
    nextStep: 'Ask Nova to verify the remaining source.',
    references: ['research/notes.md'],
    doneWhen: 'The weekly report is checked.',
    uncertainActions: [],
  },
  createdAt: now,
  updatedAt: now,
});
const wakeup = (id = 'wake_nova'): Wakeup => ({
  id,
  workId: 'work_research',
  roomId: room.id,
  botId: 'bot_nova',
  createdByBotId: 'bot_aster',
  sourceTaskId: 'task_source',
  key: 'source-review',
  reason: 'The source becomes available tomorrow.',
  prompt: 'Verify the primary source and update the checkpoint.',
  schedule: {
    type: 'once',
    dateTime: '2026-11-10T09:30',
    timeZone: 'Asia/Tokyo',
    missedRunPolicy: 'run_once',
  },
  status: 'scheduled',
  nextRunAt: next,
  workRunId: 'run_research',
  revision: 1,
  createdAt: now,
  updatedAt: now,
});
const task = (): Task => ({
  id: 'task_active',
  roomId: room.id,
  botId: 'bot_aster',
  prompt: 'Continue review.',
  status: 'running',
  rootTaskId: 'task_active',
  depth: 0,
  kind: 'chat',
  output: '',
  createdAt: now,
  updatedAt: now,
  inputTokens: 0,
  outputTokens: 0,
  workId: 'work_research',
  workRunId: 'run_research',
});
test('independent retries distinguish waiting, exhausted retries and approvals', async () => {
  const { needsWorkAttention } = await import('../src/client/WorkSummary');
  const failed: Task = { ...task(), status: 'failed', updatedAt: new Date().toISOString() };
  const active = { ...work(), status: 'active' as const, independentFailureIds: [failed.id] };
  assert.equal(needsWorkAttention(active, [failed]), false);
  assert.equal(needsWorkAttention(active, [{ ...failed, automaticRetryAttempts: 2 }]), true);
  assert.equal(
    needsWorkAttention(active, [
      failed,
      { ...task(), id: 'approval', status: 'awaiting_approval' },
    ]),
    true,
  );
  assert.equal(needsWorkAttention(active, []), true);
});

function fixture(): Snapshot {
  return {
    version: 'test',
    settings: {
      model: {
        baseUrl: 'http://localhost:8080/v1',
        modelId: 'fixture',
        apiKeyConfigured: false,
        contextWindow: 32768,
        maxOutputTokens: 4096,
        temperature: 0.7,
      },
      demoMode: false,
      autoLearn: false,
      maxHandoffs: 6,
      workspacePath: '/tmp/loom',
      permissions: { shell: 'ask', fileWrite: 'ask', network: 'allow' },
      search: { provider: 'none', baseUrl: '', apiKeyConfigured: false },
    },
    bots: [bot('bot_aster', 'Aster'), bot('bot_nova', 'Nova')],
    rooms: [{ ...room }, { ...room, id: 'room_other', name: 'Other' }],
    messages: [],
    tasks: [],
    activities: [],
    approvals: [],
    skills: [],
    memories: [],
    automations: [],
    notifications: [],
    queue: { active: 0, waiting: 0 },
  };
}
function activeFixture(): Snapshot {
  const data = fixture();
  data.rooms[0].autonomousWakeups = { ...DEFAULT_AUTONOMOUS_WAKEUP_POLICY, mode: 'room' };
  data.workItems = [work()];
  data.wakeups = [wakeup()];
  return data;
}
let root: ReturnType<typeof createRoot> | undefined;
let receiptReviews: WorkResumeEvidence[] = [];
const mutations: { path: string; method?: string; body?: any }[] = [];
const navigations: { view: string; roomId?: string }[] = [];
let respond: (() => Promise<unknown>) | undefined;
async function mount(
  render: (data: Snapshot) => React.ReactNode,
  data = fixture(),
  locale: 'ja' | 'en' = 'en',
  connected = true,
) {
  if (root) await act(async () => root!.unmount());
  mutations.length = 0;
  receiptReviews = [];
  navigations.length = 0;
  respond = undefined;
  localStorage.clear();
  const context: AppContextValue = {
    data,
    locale,
    t: (ja, en) => (locale === 'ja' ? ja : en),
    view: 'automations',
    roomId: room.id,
    connected,
    navigate(view, roomId) {
      navigations.push({ view, roomId });
    },
    async refresh() {},
    toast() {},
    async signOut() {},
    async mutate<T>(path: string, method?: string, body?: unknown) {
      mutations.push({ path, method, body });
      const result = await respond?.();
      if (result) return result as T;
      if (path === '/work-items/resume') {
        const { items } = body as { items: { workId: string; tasks?: { id: string }[] }[] };
        return {
          results: items.map(({ workId, tasks }) => ({
            workId,
            queuedTaskIds: tasks?.map((task) => task.id) ?? [],
          })),
        } as T;
      }
      return { ...room, ...(body as object) } as T;
    },
  };
  root = createRoot(document.getElementById('root')!);
  await act(async () =>
    root!.render(<AppContext.Provider value={context}>{render(data)}</AppContext.Provider>),
  );
}
function button(label: string, scope: ParentNode = document) {
  const found = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
    (element) =>
      element.textContent?.trim() === label || element.getAttribute('aria-label') === label,
  );
  assert.ok(found, `Missing button: ${label}`);
  return found;
}
function field<
  T extends HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement = HTMLInputElement,
>(label: string): T {
  const wrapper = [...document.querySelectorAll('label.field')].find(
    (element) => element.querySelector('.field-label')?.textContent === label,
  );
  const found = wrapper?.querySelector<T>('input, select, textarea');
  assert.ok(found, `Missing field: ${label}`);
  return found;
}
async function input(
  element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
  value: string,
) {
  await act(async () => {
    const isSelect = element instanceof dom.window.HTMLSelectElement;
    const prototype = isSelect
      ? dom.window.HTMLSelectElement.prototype
      : element instanceof dom.window.HTMLTextAreaElement
        ? dom.window.HTMLTextAreaElement.prototype
        : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new dom.window.Event(isSelect ? 'change' : 'input', { bubbles: true }));
  });
}
async function click(element: HTMLElement) {
  await act(async () => element.click());
}
async function save() {
  await act(async () =>
    document
      .querySelector('form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true })),
  );
  return mutations.at(-1)!;
}

test('legacy and new rooms stay opted out until the owner explicitly changes the scope', async () => {
  await mount((data) => <RoomDialog room={data.rooms[0]} onClose={() => {}} />);
  assert.equal(field<HTMLSelectElement>('Who bots may schedule').value, 'off');
  await input(field('Room name'), 'Renamed research');
  const renamed = await save();
  assert.equal(renamed.method, 'PATCH');
  assert.equal('autonomousWakeups' in renamed.body, false);
  await mount(() => <RoomDialog onClose={() => {}} />);
  await input(field('Room name'), 'New research');
  const created = await save();
  assert.equal(created.method, 'POST');
  assert.deepEqual(created.body.autonomousWakeups, DEFAULT_AUTONOMOUS_WAKEUP_POLICY);
});

test('scope and room-wide bounds save together; revocation remains available during an active task', async () => {
  await mount((data) => <RoomDialog room={data.rooms[0]} onClose={() => {}} />);
  await input(field<HTMLSelectElement>('Who bots may schedule'), 'room');
  await click(document.querySelector('.autonomous-wake-limits > summary')!);
  const interval = field('Minimum interval (minutes)');
  assert.equal(interval.min, '1');
  assert.equal(interval.max, '1440');
  await input(interval, '0');
  assert.equal(interval.checkValidity(), false);
  await input(interval, '10');
  await input(field('Maximum pending wake-ups'), '8');
  await input(field('Maximum task starts per hour'), '4');
  assert.deepEqual((await save()).body.autonomousWakeups, {
    mode: 'room',
    minIntervalMinutes: 10,
    maxPendingWakeups: 8,
    maxRunsPerHour: 4,
  });
  const data = activeFixture();
  data.tasks = [task()];
  await mount((value) => <RoomDialog room={value.rooms[0]} onClose={() => {}} />, data);
  assert.equal(document.querySelector('fieldset')?.disabled, false);
  assert.equal(document.querySelector<HTMLInputElement>('.member-picker input')?.disabled, true);
  await input(field<HTMLSelectElement>('Who bots may schedule'), 'off');
  assert.match(
    document.querySelector('.autonomous-work-notice')?.textContent || '',
    /Saving pauses autonomous work/,
  );
  const revoked = await save();
  assert.equal(revoked.body.autonomousWakeups.mode, 'off');
  assert.equal('botIds' in revoked.body, false);
  assert.equal('workspacePath' in revoked.body, false);
});

test('work cards expose purpose, handoff progress, creator, pending target and explicit local time', async () => {
  const data = activeFixture();
  data.tasks = [task()];
  data.workItems!.push({ ...work('work_finished'), name: 'Finished report', status: 'completed' });
  await mount(() => <AutomationsPage />, data);
  const card = document.querySelector('[data-work-id="work_research"]')!;
  for (const content of [
    'Keep the published facts up to date.',
    'Two sources checked.',
    'Confirmed the current release.',
    'Ask Nova to verify the remaining source.',
    'The weekly report is checked.',
    'Created by @aster',
    '@nova',
    'Asia/Tokyo',
    '09:30',
    'Running',
  ])
    assert.ok(card.textContent?.includes(content), `Missing work detail: ${content}`);
  assert.equal(document.querySelector('[data-work-id="work_finished"]'), null);
  await click(button('Show finished work (1)'));
  const finished = document.querySelector('[data-work-id="work_finished"]')!;
  assert.ok(finished);
  assert.equal(finished.querySelector('.button-danger'), null);
  await click(button('View results in room', card));
  assert.deepEqual(navigations.at(-1), { view: 'chat', roomId: room.id });
  await click(button('Configure autonomous work in Research'));
  assert.equal(field<HTMLSelectElement>('Who bots may schedule').value, 'room');
});

test('pending checks remain ordinary progress while active work waits for its scheduled wake-up', async () => {
  const data = activeFixture();
  const checks = [
    'Check whether the service review has finished.',
    'Ask Nova whether the source ledger was corrected.',
    'Wait for the user to supply the remaining title.',
  ];
  data.workItems![0].checkpoint.pendingChecks = checks;
  for (const locale of ['ja', 'en'] as const) {
    await mount(() => <AutonomousWorkSection />, data, locale);
    const card = document.querySelector('[data-work-id="work_research"]')!;
    const pending = card.querySelector('.autonomous-work-pending-checks')!;
    assert.ok(pending);
    assert.equal(
      pending.previousElementSibling?.textContent,
      locale === 'ja' ? '次回以降に確認すること' : 'Pending checks',
    );
    assert.deepEqual(
      [...pending.querySelectorAll('li')].map((item) => item.textContent),
      checks,
    );
    assert.ok(pending.closest('.autonomous-work-progress'));
    assert.equal(
      card.querySelector('.autonomous-work-status')?.textContent,
      locale === 'ja' ? '起床待ち' : 'Waiting for wake-up',
    );
    assert.ok(card.querySelector('[data-wakeup-id="wake_nova"]'));
    assert.equal(card.querySelector('.autonomous-work-notice'), null);
    assert.equal(card.querySelector('[role="alert"]'), null);
    assert.equal(
      [...card.querySelectorAll('button')].some((item) =>
        /仕事を再開|確認して再開|Resume work|Review and resume/.test(item.textContent || ''),
      ),
      false,
    );
    assert.equal(button(locale === 'ja' ? '仕事を一時停止' : 'Pause work', card).disabled, false);
    assert.equal(mutations.length, 0);
  }
});

test('legacy checkpoints without pending checks keep their active display and distinguish blocked reasons', async () => {
  const data = activeFixture();
  assert.equal('pendingChecks' in data.workItems![0].checkpoint, false);
  await mount(() => <AutonomousWorkSection />, data);
  assert.equal(document.querySelector('.autonomous-work-pending-checks'), null);
  assert.equal(document.querySelector('.autonomous-work-notice'), null);
  assert.equal(
    document.querySelector('.autonomous-work-status')?.textContent,
    'Waiting for wake-up',
  );
  data.workItems![0].status = 'blocked';
  for (const locale of ['ja', 'en'] as const) {
    data.workItems![0].checkpoint.uncertainActions = [];
    await mount(() => <AutonomousWorkSection />, data, locale);
    assert.equal(
      document.querySelector('.autonomous-work-status')?.textContent,
      locale === 'ja' ? '再開待ち' : 'Awaiting resumption',
    );
    assert.equal(button(locale === 'ja' ? '仕事を再開' : 'Resume work').disabled, false);
    data.workItems![0].checkpoint.uncertainActions = [
      'A submitted draft may have been saved before the connection was lost.',
    ];
    await mount(() => <AutonomousWorkSection />, data, locale);
    assert.equal(
      document.querySelector('.autonomous-work-status')?.textContent,
      locale === 'ja' ? '操作結果の確認待ち' : 'Awaiting outcome review',
    );
    assert.equal(button(locale === 'ja' ? '確認して再開' : 'Review and resume').disabled, false);
    assert.equal(document.querySelector('.autonomous-work-pending-checks'), null);
    assert.equal('pendingChecks' in data.workItems![0].checkpoint, false);
  }
});

test('cancel work is one bounded action; duplicate clicks are locked and failures remain retryable', async () => {
  await mount(() => <AutonomousWorkSection />, activeFixture());
  let fail!: (reason: Error) => void;
  respond = () =>
    new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
  const cancel = button('Cancel work');
  await act(async () => {
    cancel.click();
    cancel.click();
  });
  assert.deepEqual(mutations, [
    { path: '/work-items/work_research/stop', method: 'POST', body: undefined },
  ]);
  assert.equal(cancel.disabled, true);
  assert.equal(button('Cancel wake-up for Nova').disabled, true);
  await act(async () => fail(new Error('The connection was interrupted.')));
  assert.match(
    document.querySelector('[role="alert"]')?.textContent || '',
    /connection was interrupted/,
  );
  assert.equal(button('Cancel work').disabled, false);
  respond = undefined;
  await click(button('Cancel work'));
  assert.equal(mutations.length, 2);
  assert.equal(document.querySelector('[role="alert"]'), null);
});

test('individual reservations, pauses and completion call distinct owner actions', async () => {
  await mount(() => <AutonomousWorkSection />, activeFixture());
  await click(button('Cancel wake-up for Nova'));
  await click(button('Pause work'));
  await click(button('Mark complete'));
  assert.deepEqual(
    mutations.map(({ path, method }) => ({ path, method })),
    [
      { path: '/wakeups/wake_nova/cancel', method: 'POST' },
      { path: '/work-items/work_research/pause', method: 'POST' },
      { path: '/work-items/work_research/complete', method: 'POST' },
    ],
  );
});

test('a missed one-time wake-up remains visible after it leaves the pending list', async () => {
  const data = activeFixture();
  data.wakeups![0] = {
    ...wakeup(),
    status: 'missed',
    nextRunAt: undefined,
    lastError: 'The reserved time was missed and the selected policy skipped it.',
  };
  await mount(() => <AutonomousWorkSection />, data);
  assert.match(document.body.textContent || '', /Wake-ups that did not run/);
  assert.match(document.body.textContent || '', /selected policy skipped it/);
  assert.match(document.body.textContent || '', /Asia\/Tokyo/);
  assert.equal(document.querySelector('[data-wakeup-id="wake_nova"]'), null);
  assert.equal(button('Cancel work').disabled, false);
});

test('paused work explains review; resuming is blocked when the room, policy or connection is off', async () => {
  const data = activeFixture();
  data.workItems![0].status = 'paused';
  await mount(() => <AutonomousWorkSection />, data);
  assert.match(
    document.body.textContent || '',
    /failed or interrupted actions are not retried automatically/,
  );
  await click(button('Resume work'));
  assert.deepEqual(mutations.at(-1), {
    path: '/work-items/resume',
    method: 'POST',
    body: { items: [{ workId: 'work_research', baseRevision: 1 }] },
  });
  data.rooms[0].autonomousWakeups!.mode = 'off';
  await mount(() => <AutonomousWorkSection />, data);
  assert.equal(button('Resume work').disabled, true);
  assert.equal(button('Cancel work').disabled, false);
  data.rooms[0].autonomousWakeups!.mode = 'room';
  data.rooms[0].paused = true;
  await mount(() => <AutonomousWorkSection />, data);
  assert.equal(button('Resume work').disabled, true);
  data.rooms[0].paused = false;
  data.workItems![0].status = 'blocked';
  await mount(() => <AutonomousWorkSection />, data, 'en', false);
  assert.equal(button('Resume work').disabled, true);
  assert.equal(button('Cancel work').disabled, true);
  assert.match(
    document.querySelector('.autonomous-work-status')?.textContent || '',
    /Awaiting resumption/,
  );
});

test('collapsed work selection scopes a single review and retries only the failed subset', async () => {
  const data = activeFixture();
  const first = data.workItems![0];
  first.status = 'blocked';
  first.checkpoint.uncertainActions = ['Check draft A.'];
  first.checkpoint.summary = 'a'.repeat(4000);
  first.checkpoint.nextStep = '';
  const second = work('work_second');
  second.name = 'Daily summary';
  second.status = 'paused';
  second.checkpoint.uncertainActions = ['Check draft B.'];
  data.workItems!.push(
    second,
    work('running'),
    { ...work('held'), roomId: 'room_other', status: 'paused' },
    { ...work('done'), status: 'completed' },
  );
  data.tasks = [
    { ...task(), status: 'failed' },
    { ...task(), id: 'other', workId: second.id, status: 'interrupted' },
    { ...task(), id: 'manual', status: 'stopped' },
    { ...task(), id: 'archived', status: 'failed', archivedAt: now },
    { ...task(), id: 'foreign', status: 'failed', roomId: 'room_other' },
    { ...task(), id: 'reference', status: 'failed', workId: undefined, contextWorkId: first.id },
  ];
  await mount(() => <AutonomousWorkSection />, data);
  const all = document.querySelector<HTMLInputElement>('.work-resume-bar input')!;
  assert.equal(button('Resume selected (0)').disabled, true);
  assert.equal(document.querySelectorAll('.work-resume-row').length, 2);
  await click(document.querySelector<HTMLInputElement>('.work-resume-row input')!);
  assert.equal(all.indeterminate, true);
  await click(all);
  assert.equal(all.checked, true);
  await click(button('Resume selected (2)'));
  assert.equal(document.querySelector('.compact-work[open]'), null);
  assert.equal(mutations.length, 0);
  const form = document.querySelector<HTMLFormElement>('.autonomous-work-review')!;
  assert.match(form.textContent!, /Check draft A/);
  assert.equal(form.querySelector('textarea, input[type="text"]'), null);
  assert.match(form.textContent!, /Check draft B/);
  assert.equal(form.querySelectorAll('.autonomous-work-review-confirm input').length, 1);
  const tasks = form.querySelectorAll<HTMLInputElement>('.work-resume-tasks input');
  assert.equal(tasks.length, 3);
  assert.equal(tasks[0].checked, false);
  await click(tasks[0]);
  await click(tasks[1]);
  assert.equal(tasks[0].indeterminate, true);
  assert.equal(button('Confirm and resume').disabled, true);
  await click(form.querySelector<HTMLInputElement>('.autonomous-work-review-confirm input')!);
  respond = async () => ({
    results: [
      { workId: first.id, queuedTaskIds: [] },
      { workId: second.id, queuedTaskIds: [], error: 'The queue is full.' },
    ],
  });
  await click(button('Confirm and resume'));
  const remaining = {
    workId: second.id,
    baseRevision: 1,
    review: {},
    tasks: [{ id: 'other', updatedAt: now }],
  };
  assert.deepEqual(mutations[0], {
    path: '/work-items/resume',
    method: 'POST',
    body: { items: [{ workId: first.id, baseRevision: 1, review: {} }, remaining] },
  });
  assert.match(form.querySelector('[role="alert"]')!.textContent!, /Daily summary.*queue is full/);
  assert.doesNotMatch(form.textContent!, /Check draft A/);
  assert.equal(button('Resume selected (1)').disabled, false);
  respond = undefined;
  await click(button('Confirm and resume'));
  assert.deepEqual(mutations[1].body, { items: [remaining] });
  assert.equal(document.querySelector('dialog'), null);
  assert.equal(button('Resume selected (0)').disabled, true);
});

test('quick resume does not open a work card or include tasks that failed after review opened', async () => {
  const data = activeFixture();
  data.workItems![0].status = 'blocked';
  data.tasks = [{ ...task(), status: 'interrupted' }];
  await mount(() => <AutonomousWorkSection />, data);
  await click(document.querySelector<HTMLButtonElement>('.work-resume-row > button')!);
  assert.equal(document.querySelector('.compact-work[open]'), null);
  assert.equal(document.querySelector('.autonomous-work-review-confirm'), null);
  data.tasks.push({ ...task(), id: 'late', status: 'failed' });
  await click(document.querySelector<HTMLInputElement>('.work-resume-tasks input')!);
  await click(
    document.querySelector<HTMLButtonElement>('.autonomous-work-review button[type="submit"]')!,
  );
  assert.deepEqual(mutations[0].body, {
    items: [
      { workId: 'work_research', baseRevision: 1, tasks: [{ id: 'task_active', updatedAt: now }] },
    ],
  });
});

test('an unresolved tool receipt prompts for review even without a checkpoint warning', async () => {
  const data = activeFixture();
  data.workItems![0].status = 'paused';
  await mount(() => <AutonomousWorkSection />, data);
  receiptReviews = [
    {
      workId: 'work_research',
      receiptVersion: 'receipt-a',
      operations: [
        { taskId: 'task_hidden', toolName: 'send_mail', draftId: 'draft_b', updatedAt: now },
      ],
    },
  ];
  await click(button('Resume work'));
  const form = document.querySelector<HTMLFormElement>('.autonomous-work-review')!;
  assert.match(form.textContent!, /send_mail.*draft_b.*task_hidden/);
  assert.equal(button('Confirm and resume').disabled, true);
  assert.equal(mutations.length, 0);
  await click(form.querySelector<HTMLInputElement>('.autonomous-work-review-confirm input')!);
  await click(button('Confirm and resume'));
  assert.deepEqual(mutations[0].body, {
    items: [{ workId: 'work_research', baseRevision: 1, review: { receiptVersion: 'receipt-a' } }],
  });
});

test('a changed work revision cannot use a confirmation from an older review', async () => {
  const data = activeFixture();
  data.workItems![0].status = 'blocked';
  data.workItems![0].checkpoint.uncertainActions = ['First attempt'];
  await mount(() => <AutonomousWorkSection />, data);
  await click(button('Review and resume'));
  data.workItems = [{ ...data.workItems![0], revision: 2 }];
  await click(document.querySelector<HTMLInputElement>('.autonomous-work-review-confirm input')!);
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /reselect/);
  assert.equal(button('Confirm and resume').disabled, true);
  assert.equal(mutations.length, 0);
});

test('uncertain action review requires only confirmation and keeps pending checks on retry', async () => {
  const data = activeFixture();
  data.workItems![0].status = 'blocked';
  data.workItems![0].checkpoint.uncertainActions = ['A draft may already have been saved.'];
  data.workItems![0].checkpoint.pendingChecks = ['Check the later service review decision.'];
  const original = structuredClone(data.workItems![0].checkpoint);
  await mount(() => <AutonomousWorkSection />, data);
  await click(button('Review and resume'));
  assert.equal(mutations.length, 0);
  const dialog = document.querySelector('dialog')!;
  assert.match(dialog.textContent || '', /A draft may already have been saved/);
  assert.doesNotMatch(dialog.textContent || '', /Check the later service review decision/);
  assert.match(dialog.textContent || '', /Verify whether the attempted actions took effect/);
  assert.equal(button('Confirm and resume').disabled, true);
  assert.equal(dialog.querySelector('textarea, input[type="text"]'), null);
  assert.ok(dialog.textContent!.includes(original.nextStep));
  assert.equal(button('Confirm and resume').disabled, true);
  await click(document.querySelector<HTMLInputElement>('.autonomous-work-review-confirm input')!);
  let fail!: (reason: Error) => void;
  respond = () =>
    new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
  const submit = button('Confirm and resume');
  await act(async () => {
    submit.click();
    submit.click();
  });
  assert.equal(mutations.length, 1);
  assert.deepEqual(mutations[0], {
    path: '/work-items/resume',
    method: 'POST',
    body: {
      items: [
        {
          workId: 'work_research',
          baseRevision: 1,
          review: {},
        },
      ],
    },
  });
  assert.equal(submit.disabled, true);
  assert.equal(
    dialog.querySelector<HTMLInputElement>('.autonomous-work-review-confirm input')!.disabled,
    true,
  );
  await act(async () => fail(new Error('Review could not be saved.')));
  assert.match(
    dialog.querySelector('[role="alert"]')?.textContent || '',
    /Review could not be saved/,
  );
  assert.equal(
    dialog.querySelector<HTMLInputElement>('.autonomous-work-review-confirm input')!.checked,
    true,
  );
  assert.equal(button('Confirm and resume').disabled, false);
  assert.deepEqual(
    data.workItems![0].checkpoint,
    original,
    'An unsaved review never changes the snapshot',
  );
  respond = undefined;
  await click(button('Confirm and resume'));
  assert.equal(mutations.length, 2);
  assert.equal(document.querySelector('dialog'), null);
});

test('long review history is not silently truncated and nested review dismissal keeps the room dialog open', async () => {
  const data = activeFixture();
  data.workItems![0].status = 'blocked';
  data.workItems![0].checkpoint.summary = 'Existing notes. '.repeat(266);
  data.workItems![0].checkpoint.uncertainActions = ['Verify the saved draft.'];
  await mount(() => <RoomWorkSummary roomId={room.id} />, data);
  await click(document.querySelector('.room-work-summary')!);
  const reviewButton = button('Review and resume');
  reviewButton.focus();
  await click(reviewButton);
  const form = document.querySelector<HTMLFormElement>('dialog dialog .autonomous-work-review')!;
  assert.equal(form.querySelector('textarea, input[type="text"]'), null);
  assert.ok(form.textContent!.includes(data.workItems![0].checkpoint.summary));
  await click(form.querySelector<HTMLInputElement>('.autonomous-work-review-confirm input')!);
  assert.equal(button('Confirm and resume').disabled, false);
  assert.equal(form.querySelector('[role="alert"]'), null);
  await act(async () =>
    document
      .querySelector('dialog dialog')!
      .dispatchEvent(new dom.window.Event('cancel', { cancelable: true, bubbles: true })),
  );
  assert.equal(document.querySelectorAll('dialog').length, 1);
  assert.equal(document.activeElement, reviewButton);
  assert.equal(mutations.length, 0);
});

test('the room summary is scoped, identifies held reservations, and restores keyboard focus when dismissed', async () => {
  const data = activeFixture();
  data.workItems![0].status = 'paused';
  data.workItems!.push({
    ...work('work_other'),
    roomId: 'room_other',
    name: 'Unrelated assignment',
  });
  await mount(() => <RoomWorkSummary roomId={room.id} />, data);
  const summary = document.querySelector<HTMLButtonElement>('.room-work-summary')!;
  assert.match(summary.textContent || '', /1 ongoing work item/);
  assert.match(summary.textContent || '', /Held wake-up/);
  summary.focus();
  await click(summary);
  assert.equal(summary.getAttribute('aria-expanded'), 'true');
  assert.equal(document.querySelectorAll('[data-work-id]').length, 1);
  assert.equal(document.querySelector('[data-work-id="work_other"]'), null);
  await act(async () =>
    document
      .querySelector('dialog')!
      .dispatchEvent(new dom.window.Event('cancel', { cancelable: true })),
  );
  assert.equal(document.querySelector('dialog'), null);
  assert.equal(document.activeElement, summary);
  assert.equal(summary.getAttribute('aria-expanded'), 'false');
});

test('Japanese labels and older snapshots remain usable without work collections', async () => {
  await mount(() => <AutonomousWorkSection />, fixture(), 'ja');
  assert.match(document.body.textContent || '', /ルームの設定で自律予約を許可/);
  await click(button('Researchの自律予約を設定'));
  assert.equal(field<HTMLSelectElement>('予約を任せる範囲').value, 'off');
  await input(field<HTMLSelectElement>('予約を任せる範囲'), 'self');
  assert.match(document.body.textContent || '', /このルームの目的や任せた役割/);
  assert.equal((await save()).body.autonomousWakeups.mode, 'self');
  await mount(() => <RoomWorkSummary roomId={room.id} />);
  assert.equal(document.querySelector('.room-work-summary'), null);
});

after(async () => {
  if (root) await act(async () => root!.unmount());
  dom.window.close();
});

test('work card identifies a held reservation and lets the owner change its execution mode', async () => {
  const data = activeFixture();
  const wake = data.wakeups![0];
  const blocker = task();
  data.tasks = [blocker];
  data.wakeupOccurrences = [
    {
      id: 'occurrence',
      workId: wake.workId,
      roomId: wake.roomId,
      wakeupId: wake.id,
      dueAt: wake.nextRunAt!,
      recordedAt: next,
      blockingTaskId: blocker.id,
    },
  ];
  await mount(() => <AutonomousWorkSection />, data);
  const card = document.querySelector('[data-work-id="work_research"]')!;
  assert.match(card.textContent!, /Waiting for a preceding task/);
  assert.ok(card.textContent!.includes(blocker.id));
  await click(card.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  assert.deepEqual(mutations.at(-1), {
    path: `/wakeups/${wake.id}/execution-mode`,
    method: 'PATCH',
    body: { executionMode: 'independent', baseRevision: wake.revision },
  });
});

test('owner impact preview is scoped and applies only the reviewed reservation and task versions', async () => {
  const { WorkDecisionForm } = await import('../src/client/WorkDecisionForm');
  const data = activeFixture();
  const selected = data.wakeups![0];
  selected.group = 'verify';
  data.wakeups!.push({ ...wakeup('second'), key: 'draft', group: 'compile' });
  data.tasks = [
    { ...task(), wakeupId: selected.id },
    {
      ...task(),
      id: 'linked',
      kind: 'automation',
      contextWorkId: selected.workId,
      workId: undefined,
      workRunId: undefined,
      wakeupId: selected.id,
    },
  ];
  await mount((d) => <WorkDecisionForm work={d.workItems![0]} onSaved={() => {}} />, data, 'ja');
  assert.equal(button('影響を確認').disabled, true);
  await click(document.querySelector<HTMLInputElement>('.plan-pick input')!);
  await input(field<HTMLTextAreaElement>('変更の理由'), '依頼主の確認を待つ');
  await click(button('影響を確認'));
  assert.match(document.body.textContent!, /対象 1 件 · 変更しない予約 1 件/);
  assert.match(document.body.textContent!, /対象タスクは 1 件/);
  assert.equal(mutations.length, 0);
  await click(button('編集に戻る'));
  assert.equal(mutations.length, 0);
  await click(button('影響を確認'));
  await click(button('この内容で反映'));
  assert.equal(mutations.length, 1);
  const request = mutations[0];
  assert.equal(request.path, '/work-items/work_research/decisions');
  assert.equal(request.method, 'POST');
  assert.deepEqual(request.body.expectedTaskIds, ['task_active']);
  assert.deepEqual(request.body.change, {
    baseVersion: 0,
    action: 'hold',
    reason: '依頼主の確認を待つ',
    targets: [{ id: selected.id, revision: 1 }],
  });
});

test('work-wide impact includes live linked tasks for guidance and withdrawal', async () => {
  const { WorkDecisionForm } = await import('../src/client/WorkDecisionForm');
  const data = activeFixture();
  const item = data.workItems![0];
  item.guidance = { id: 'guide', version: 1, instruction: 'Use primary sources.' };
  const linked: Task = {
    ...task(),
    id: 'linked',
    kind: 'automation',
    contextWorkId: item.id,
    workId: undefined,
    workRunId: undefined,
  };
  data.tasks = [
    task(),
    linked,
    { ...linked, id: 'held', status: 'failed', contextHold: 'waiting' },
    { ...linked, id: 'learning', kind: 'learning' },
    { ...linked, id: 'finished', status: 'completed' },
    { ...linked, id: 'other', contextWorkId: 'other' },
    { ...linked, id: 'elsewhere', roomId: 'room_other' },
  ];
  for (const action of ['guide', 'withdraw']) {
    await mount(() => <WorkDecisionForm work={item} onSaved={() => {}} />, data);
    await input(field<HTMLSelectElement>('Change'), action);
    if (action === 'guide')
      await input(field<HTMLTextAreaElement>('Standing guidance'), 'Review evidence.');
    await input(field<HTMLTextAreaElement>('Reason for the change'), 'Owner review');
    await click(button('Review impact'));
    assert.match(document.body.textContent!, /3 current tasks are in scope/);
    assert.match(document.body.textContent!, /linked automations/);
    await click(button('Apply change'));
    assert.deepEqual(mutations[0].body.expectedTaskIds, ['held', 'linked', 'task_active']);
    assert.equal(mutations[0].body.change.action, action);
  }
});

test('live revisions cannot silently retarget an open policy draft', async () => {
  const { WorkDecisionForm } = await import('../src/client/WorkDecisionForm');
  const data = activeFixture();
  function Live() {
    const [item, setItem] = React.useState(data.workItems![0]);
    return (
      <>
        <button onClick={() => setItem({ ...item, decisionVersion: 1 })}>Remote edit</button>
        <WorkDecisionForm work={item} onSaved={() => {}} />
      </>
    );
  }
  await mount(() => <Live />, data);
  await click(document.querySelector<HTMLInputElement>('.plan-pick input')!);
  await input(field<HTMLTextAreaElement>('Reason for the change'), 'Awaiting confirmation');
  await click(button('Review impact'));
  await click(button('Remote edit'));
  assert.equal(button('Apply change').disabled, true);
  assert.match(document.querySelector('[role="alert"]')!.textContent!, /changed/);
  await click(button('Refresh'));
  assert.equal(button('Review impact').disabled, true);
  assert.equal(document.querySelector<HTMLInputElement>('.plan-pick input')!.checked, false);
  assert.deepEqual(mutations, []);
});

test('releasing a reservation needs no comment and records only the localized action', async () => {
  const { WorkDecisionForm } = await import('../src/client/WorkDecisionForm');
  for (const locale of ['ja', 'en'] as const) {
    const data = activeFixture();
    const held = { ...wakeup('held'), status: 'held' as const, nextRunAt: undefined, revision: 4 };
    data.wakeups = locale === 'ja' ? [held] : [wakeup(), held];
    await mount(
      (d) => <WorkDecisionForm work={d.workItems![0]} onSaved={() => {}} />,
      data,
      locale,
    );
    if (locale === 'en') {
      await click(document.querySelector<HTMLInputElement>('.plan-pick input')!);
      assert.equal(button('Review impact').disabled, true);
      await input(field<HTMLTextAreaElement>('Reason for the change'), 'Earlier hold reason');
      await input(field<HTMLSelectElement>('Change'), 'release');
    }
    const review = button(locale === 'ja' ? '影響を確認' : 'Review impact');
    assert.equal(document.querySelector('textarea'), null);
    assert.equal(review.disabled, true);
    await click(document.querySelector<HTMLInputElement>('.plan-pick input')!);
    assert.equal(review.disabled, false);
    await click(review);
    assert.doesNotMatch(document.body.textContent!, /Earlier hold reason/);
    assert.equal(mutations.length, 0);
    await click(button(locale === 'ja' ? 'この内容で反映' : 'Apply change'));
    assert.equal(mutations.length, 1);
    assert.deepEqual(mutations[0].body.change, {
      baseVersion: 0,
      action: 'release',
      reason: locale === 'ja' ? '保留を解除' : 'Release hold',
      targets: [{ id: held.id, revision: held.revision }],
    });
  }
});
