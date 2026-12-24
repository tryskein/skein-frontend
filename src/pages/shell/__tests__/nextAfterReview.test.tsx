/**
 * sk-1272 — «Mark as reviewed» opens the next task of the visible list.
 *
 * The real Shell with the real session, layout, list and card; only `fetch`
 * is faked. The defects this file looks for live between the button, the
 * re-read of the list, the order the Tasks column publishes and the address,
 * so no link of that chain is replaced.
 *
 * A list is described by the server's rows; their order on screen comes from
 * `updatedAt`, which `row()` derives from the position in the array given to
 * `rows()`. «The address does not change» is asserted only after the answers
 * have been applied (`settled()`), never right after the press.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType } from 'react-router';
import { useEffect } from 'react';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CommentDTO, EpicRollup, IssueDetail, IssueSummary, IssueTreeNode } from '../../../api/issues';
import { AuthProvider } from '../../../auth/AuthContext';
import { KANBAN_CLOSED_WINDOW_DAYS } from '../../../lib/kanbanBoard';
import { invalidateForSignal } from '../../../lib/livePersonalSignal';
import { issueCommentsKey, issueDetailKey } from '../../../lib/useIssueDetail';
import { remindersListKey } from '../../../lib/useReminders';
import { uiPrefsKey } from '../../../lib/useUiPrefs';
import { setViewportWidth } from '../../../test/viewport';
import { Shell } from '../Shell';

const USER = {
  id: 'u-1', email: 'u1@test.com', username: 'u1', name: 'U1', role: 'user',
  createdAt: null, lastLoginAt: null,
};
const PROJECT = 'p-demo-uuid';
const OTHER_PROJECT = 'p-other-uuid';
const SPACE = 'k3x9p2qa';
const COMP_X = 'comp-x';
const COMP_Y = 'comp-y';
/** The lens and the selection most cases open with. */
const Q = '?lens=delegated&select=unreviewed';

// Names by role; the numbers are out of order on purpose.
const A = 'demo-30';
const B = 'demo-10';
const C = 'demo-20';
const D = 'demo-5';
const N = 'demo-40';
const X = 'demo-15';
const E = 'demo-50';
const F = 'other-1';
const R1 = 'demo-60';
const R2 = 'demo-55';
const K1 = 'demo-60.1';
const P = 'demo-70';
const K3 = 'demo-70.1';
const M = 'demo-65';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const titleOf = (id: string) => `Result ${id}`;

function row(id: string, over: Partial<IssueSummary> = {}): IssueSummary {
  return {
    id, projectId: PROJECT, spaceId: SPACE, parentIdCurrent: null, version: 1,
    title: titleOf(id), type: 'task', priority: 2, status: 'closed', pinned: false,
    assignee: 'bob', assigneeUserId: null, createdBy: USER.id, isBlocked: false,
    componentIds: [], labels: [],
    createdAt: '2026-10-01T10:00:00Z', updatedAt: '2026-10-01T10:00:00Z',
    ...over,
  };
}

/** The rows in the order the column must show them: each older than the one above. */
function rows(...items: Array<string | IssueSummary>): IssueSummary[] {
  const now = Date.now();
  return items.map((it, i) => ({
    ...(typeof it === 'string' ? row(it) : it),
    updatedAt: new Date(now - (i + 1) * MINUTE).toISOString(),
  }));
}

/** The same rows, each keeping its date, without the named ones. */
const without = (items: IssueSummary[], ...ids: string[]) => items.filter((it) => !ids.includes(it.id));

// ─────────────────────────── The network ───────────────────────────

/** Holds the requests that pass through it until it is released. */
class Gate {
  private held = false;
  private queue: Array<() => void> = [];
  hold() { this.held = true; }
  release() {
    this.held = false;
    for (const go of this.queue.splice(0)) go();
  }
  get waiting() { return this.queue.length; }
  pass(): Promise<void> {
    return this.held ? new Promise((resolve) => this.queue.push(resolve)) : Promise.resolve();
  }
}

/** What the server answers with; a mark lays the next `afterMark` over it. */
interface World {
  /** `/me/created-by` — the Delegated lens without a project. */
  delegated: IssueSummary[];
  /** `/issues` — every task, no lens. */
  all: IssueSummary[];
  /** `/projects/{id}/issues`. */
  project: IssueSummary[];
  /** The issue tree endpoints. */
  tree: IssueTreeNode[];
  /** `/search/lookup-id-batch`, by id. */
  codes: IssueSummary[];
  reminders: string[];
  hasMore: boolean;
}

let world: World;
let afterMark: Array<Partial<World>>;
/** Every task a card can be opened on. */
let known: Map<string, IssueSummary>;
let reviewed: Map<string, string>;
let flagOff: Set<string>;
let requests: Array<{ method: string; url: URL }>;
let markStatus: number;
/** The next list reads that fail. */
let failLists: number;
/** The views in which the card is a pop-up window. */
let modalViews: string[];
/** What the server says to an edit of a text field, and the edits it got. */
let editStatus: number;
let edits: Array<{ id: string; patch: Record<string, unknown> }>;
let editGate: Gate;
/** The thread of every card. */
let comments: CommentDTO[];
let commentGate: Gate;
let markGate: Gate;
let listGate: Gate;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function detail(id: string) {
  const it = known.get(id);
  if (!it) return null;
  const at = reviewed.get(id);
  return {
    ...it, description: '', source: 'web', design: '', acceptanceCriteria: '', notes: '',
    closedAt: it.updatedAt, closedReason: 'done', closeOutcome: 'done', metadata: {}, commentsCount: 0,
    commitRefs: [], mentions: [], blockers: [],
    reviewRequired: !flagOff.has(id),
    ...Object.assign({}, ...(editStatus === 200 ? edits.filter((e) => e.id === id).map((e) => e.patch) : [])),
    ...(at ? { reviewedAt: at, reviewedBy: USER.id } : {}),
  };
}

const PROJECTS = [
  { id: PROJECT, name: 'Demo', idPrefix: 'demo' },
  { id: OTHER_PROJECT, name: 'Other', idPrefix: 'other' },
].map((p) => ({
  ...p, defaultIdMode: 'counter', description: '', spaceId: SPACE, archivedAt: null,
  createdAt: '2026-05-01T09:00:00Z', updatedAt: '2026-05-01T09:00:00Z',
  openCount: 0, inProgressCount: 0, blockedCount: 0,
  myOutboxOpenCount: 0, myOutboxInProgressCount: 0, myOutboxBlockedCount: 0,
}));

const COMPONENTS = [[COMP_X, 'Xylo'], [COMP_Y, 'Yard']].map(([id, name]) => ({
  id, projectId: PROJECT, name, description: '', paths: [], archivedAt: null, createdBy: USER.id,
  createdAt: '2026-05-01T09:00:00Z', updatedAt: '2026-05-01T09:00:00Z',
  openCount: 0, inProgressCount: 0, blockedCount: 0,
  myOutboxOpenCount: 0, myOutboxInProgressCount: 0, myOutboxBlockedCount: 0,
}));

const SPACES = {
  items: [{
    id: SPACE, name: 'Acme', slug: 'acme', kind: 'regular', myRole: 'member', adminAccess: false,
    canCreateProject: true, memberCount: 2, memberLimit: null, pendingInvitations: 0, projectCount: 2,
    projectQuota: null, storageUsedBytes: 0, storageQuotaBytes: null,
  }],
  ownedCount: 0, ownedLimit: null, canCreate: true, cannotCreateReason: null,
};

async function list(pick: () => IssueSummary[]): Promise<Response> {
  await listGate.pass();
  if (failLists > 0) {
    failLists -= 1;
    return json({ error: 'internal' }, 500);
  }
  const items = pick();
  return json({
    items, total: items.length, hasMore: world.hasMore, nextCursor: world.hasMore ? 'cursor-2' : null,
  });
}

async function answer(method: string, url: URL, body: string): Promise<Response> {
  const path = url.pathname;
  const empty = { items: [], total: 0, hasMore: false, nextCursor: null };
  switch (path) {
    case '/api/auth/me': return json(USER);
    case '/api/auth/config': return json({ authMode: 'local', signupEnabled: false, emailEnabled: false });
    case '/api/v1/me/ui-prefs':
      return json({ issueModalViews: modalViews, density: 'normal', navLayout: 'columns' });
    case '/api/v1/me/spaces': return json(SPACES);
    case '/api/v1/me/notification-counts': return json({ reviewMechanicEnabled: true });
    case '/api/v1/me/assigned-to': return json(empty);
    case '/api/v1/projects': return json({ ...empty, items: PROJECTS, total: PROJECTS.length });
    case '/api/v1/reminders':
      return json({
        ringingTaskCount: 0,
        reminders: world.reminders.map((id, i) => ({
          id: `rem-${id}`, issueId: id, issueTitle: titleOf(id), issueStatus: 'closed',
          projectId: PROJECT, issueType: 'task', issuePriority: 2, snoozeCount: 0, state: 'armed',
          remindAt: new Date(Date.now() + (i + 1) * DAY).toISOString(),
        })),
      });
    case '/api/v1/search/lookup-id-batch': {
      const ids = (JSON.parse(body) as { ids: string[] }).ids;
      return json({
        items: world.codes.filter((it) => ids.includes(it.id)).map((it) => ({
          kind: 'issue', id: it.id, projectId: it.projectId, projectName: 'Demo', title: it.title,
          snippet: '', score: 1, exactMatch: true, status: it.status, priority: it.priority,
          type: it.type, pinned: false, assignee: it.assignee, updatedAt: it.updatedAt,
        })),
      });
    }
    case '/api/v1/me/created-by': return list(() => world.delegated);
    case '/api/v1/issues': {
      const q = url.searchParams.get('q');
      if (q === null) return list(() => world.all);
      const hit = known.get(q);
      return json({ ...empty, items: hit ? [hit] : [], total: hit ? 1 : 0 });
    }
    case '/api/v1/issues/tree': return json({ items: world.tree });
    default:
  }

  const scoped = /^\/api\/v1\/projects\/[^/]+\/(components|issues)(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(path);
  if (scoped) {
    const [, resource, id, section] = scoped;
    if (resource === 'components') return id ? json({ error: 'not_found' }, 404) : json(COMPONENTS);
    if (!id) return list(() => world.project);
    if (id === 'tree') return json({ items: world.tree });
    if (section === 'review' && method === 'POST') {
      await markGate.pass();
      if (markStatus !== 200) return json({ error: 'review_flag_cleared', message: 'refused' }, markStatus);
      reviewed.set(id, new Date().toISOString());
      Object.assign(world, afterMark.shift());
      return json(detail(id));
    }
    if (section === 'comments') {
      if (method !== 'POST') return json(comments);
      await commentGate.pass();
      return json({
        id: 'c-1', issueId: id, author: USER.username, authorUserId: USER.id, authorType: 'human',
        body: (JSON.parse(body) as { body: string }).body, version: 1,
        createdAt: new Date().toISOString(), mentions: [],
      }, 201);
    }
    if (section === 'dependencies') return json({ outgoing: [], incoming: [] });
    if (section === 'activity') return json({ items: [] });
    if (section === undefined) {
      if (method === 'PATCH') {
        const patch = JSON.parse(body) as Record<string, unknown>;
        if ('reviewRequired' in patch) {
          if (patch.reviewRequired === false) flagOff.add(id);
          Object.assign(world, afterMark.shift());
        } else {
          edits.push({ id, patch });
          await editGate.pass();
          if (editStatus !== 200) return json({ error: 'forbidden', message: 'refused' }, editStatus);
        }
      }
      const card = detail(id);
      return card ? json(card) : json({ error: 'issue_not_found' }, 404);
    }
  }
  if (path.endsWith('/watchers')) return json([]);
  if (path.endsWith('/attachments')) return json({ items: [], total: 0 });
  return json({ error: 'not_found' }, 404);
}

// ─────────────────────────── The page ───────────────────────────

let qc: QueryClient;
let go: ReturnType<typeof useNavigate>;
/** Every history entry the page made, the first address included. */
let journal: Array<{ url: string; type: string }>;

function Journal() {
  const location = useLocation();
  const type = useNavigationType();
  go = useNavigate();
  useEffect(() => {
    journal.push({ url: `${location.pathname}${location.search}`, type });
    // One entry per navigation: `location` is a new object for each.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location]);
  return null;
}

const address = () => journal[journal.length - 1].url;

const PATHS = [
  '/', '/issues/:id',
  '/projects/:alias', '/projects/:alias/issues/:id',
  '/spaces/:space', '/spaces/:space/issues/:id',
  '/projects/:alias/components/:cid', '/projects/:alias/components/:cid/issues/:id',
];

function mount(at: string) {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(uiPrefsKey(USER.id), { issueModalViews: modalViews, density: 'normal', navLayout: 'columns' });
  render(
    <MantineProvider forceColorScheme="dark">
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[at]}>
          <AuthProvider>
            <Journal />
            <Routes>
              {PATHS.map((path) => <Route key={path} path={path} element={<Shell />} />)}
            </Routes>
          </AuthProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MantineProvider>,
  );
}

/** Ids of the rows the Tasks column draws, top to bottom. */
function shown(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.col-tasks [data-issue-id]')].map(
    (el) => el.dataset.issueId!,
  );
}

/** Ids the mounted list query holds, whatever the column draws of it. */
function loaded(): string[] {
  const ids: string[] = [];
  for (const q of qc.getQueryCache().findAll({ queryKey: ['tasks'], type: 'active' })) {
    const data = q.state.data as { pages?: Array<{ items: IssueSummary[] }> } | undefined;
    for (const page of data?.pages ?? []) ids.push(...page.items.map((it) => it.id));
  }
  return ids;
}

/** Everything already answered is on screen, effects and their renders included. */
async function flush() {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
}

/** No request is on its way and the last answers are on screen. */
async function settled() {
  await flush();
  await waitFor(() => expect(qc.isFetching() + qc.isMutating()).toBe(0));
  await flush();
}

async function reread(queryKey: readonly unknown[] = ['tasks']) {
  await act(async () => { await qc.invalidateQueries({ queryKey }); });
  await settled();
}

const markButton = () => screen.findByTestId('mark-reviewed');
const cardShows = (id: string) =>
  within(document.querySelector<HTMLElement>('.col-details')!).findByDisplayValue(titleOf(id));

/** Opens the page and waits for the card and the rows. */
async function open(at: string, id: string, expected: string[]) {
  mount(at);
  await cardShows(id);
  await waitFor(() => expect(shown()).toEqual(expected));
  await markButton();
  await settled();
}

async function press() {
  fireEvent.click(await markButton());
  await flush();
}

/** The tasks the marks were sent for, in the order they were sent. */
const markedIds = () =>
  requests
    .filter((r) => r.method === 'POST' && r.url.pathname.endsWith('/review'))
    .map((r) => r.url.pathname.split('/').at(-2));
const marks = () => markedIds().length;

/** Press the button and let every answer land. */
async function mark() {
  const before = marks();
  await press();
  await waitFor(() => expect(marks()).toBe(before + 1));
  await settled();
}

/** The history entries made since `from`. */
const since = (from: number) => journal.slice(from);

const typeChip = (name: string) =>
  within(screen.getByRole('radiogroup', { name: 'Type' })).getByRole('radio', { name });
const viewButton = (name: string) => screen.getByRole('button', { name: `View: ${name}` });
const store = (key: string, value: string) => window.localStorage.setItem(key, value);

function treeRow(id: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`.col-tasks .task-tree-node-row[data-issue-id="${id}"]`);
  if (!el) throw new Error(`no tree row ${id}`);
  return el;
}

const fold = (id: string) =>
  fireEvent.click(within(treeRow(id)).getByRole('button', { name: 'Collapse' }));

/** Remembers the tasks so that their cards and ancestors can be read. */
function know(...items: IssueSummary[][]) {
  for (const it of items.flat()) known.set(it.id, it);
}

beforeEach(() => {
  window.localStorage.clear();
  store('skein.layout.task-filters-collapsed', 'false');
  store('skein.tasks.filtersLayout', 'chips');
  world = { delegated: [], all: [], project: [], tree: [], codes: [], reminders: [], hasMore: false };
  afterMark = [];
  known = new Map();
  reviewed = new Map();
  flagOff = new Set();
  requests = [];
  journal = [];
  markStatus = 200;
  failLists = 0;
  modalViews = [];
  editStatus = 200;
  edits = [];
  comments = [];
  editGate = new Gate();
  commentGate = new Gate();
  markGate = new Gate();
  listGate = new Gate();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://app.test');
      const method = init?.method ?? 'GET';
      requests.push({ method, url });
      return answer(method, url, typeof init?.body === 'string' ? init.body : '');
    }),
  );
  // jsdom has none and the column makes one when there is a next page. It
  // never fires: the next page must not load by itself.
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  });
});

afterEach(() => {
  editGate.release();
  commentGate.release();
  markGate.release();
  listGate.release();
  cleanup();
  qc.clear();
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

/** A, B, C under the lens; a mark takes B out. */
function threeRows(b: Partial<IssueSummary> = {}) {
  const abc = rows(A, row(B, b), C);
  know(abc);
  world.delegated = abc;
  afterMark = [{ delegated: without(abc, B) }];
  return abc;
}

describe('the mark opens the neighbour', () => {
  test('one mark, one read of the shown list, one history entry', async () => {
    const [a, b, x, c] = rows(A, B, X, C);
    know([a, b, x, c]);
    world.delegated = [a, b, c];
    // The task between B and C exists only outside the lens.
    world.all = [a, b, x, c];
    afterMark = [{ delegated: [a, c], all: [a, x, c] }];
    await open(`/issues/${B}${Q}`, B, [A, B, C]);

    const entries = journal.length;
    const sent = requests.length;
    listGate.hold();
    await press();
    await waitFor(() => expect(listGate.waiting).toBe(1));
    await flush();
    expect(marks()).toBe(1);
    expect(address()).toBe(`/issues/${B}${Q}`);

    listGate.release();
    await waitFor(() => expect(address()).toBe(`/issues/${C}${Q}`));
    await settled();
    expect(since(entries)).toEqual([{ url: `/issues/${C}${Q}`, type: 'PUSH' }]);
    expect(await cardShows(C)).toBeTruthy();
    expect(marks()).toBe(1);

    // The one request left out: a card looking its own project up by its id.
    const looksCardUp = (url: URL) =>
      url.pathname === '/api/v1/issues' && [B, C].includes(url.searchParams.get('q') ?? '');
    const listReads = requests
      .slice(sent)
      .filter((r) => r.method === 'GET' && !looksCardUp(r.url))
      .map((r) => r.url.pathname)
      .filter((p) =>
        /^\/api\/v1\/(issues|issues\/tree|search|me\/(created-by|assigned-to|assigned-by))$/.test(p)
        || /^\/api\/v1\/projects\/[^/]+\/issues(\/tree)?$/.test(p));
    expect(listReads).toEqual(['/api/v1/me/created-by']);
  });

  test('two marks in a row: the last row hands over to the one above, the only one closes the card', async () => {
    const ab = rows(A, B);
    know(ab);
    world.delegated = ab;
    afterMark = [{ delegated: without(ab, B) }, { delegated: [] }];
    await open(`/issues/${B}${Q}`, B, [A, B]);

    await mark();
    expect(address()).toBe(`/issues/${A}${Q}`);
    await cardShows(A);

    await mark();
    expect(address()).toBe(`/${Q}`);
    expect(markedIds()).toEqual([B, A]);
  });
});

describe('the visible order of the tree', () => {
  /** The list's own order is R1, R2, K1; the tree draws K1 under R1. */
  function family() {
    const all = rows(R1, R2, row(K1, { parentIdCurrent: R1 }));
    know(all);
    world.delegated = all;
    afterMark = [{ delegated: without(all, R1) }];
  }

  beforeEach(() => store('skein.tasks.view', 'tree'));

  test('an open parent hands over to its first child', async () => {
    family();
    await open(`/issues/${R1}${Q}`, R1, [R1, K1, R2]);
    await mark();
    expect(address()).toBe(`/issues/${K1}${Q}`);
    // The parent is back as a context row and is still not the answer.
    await waitFor(() => expect(treeRow(R1).className).toContain('is-context'));
  });

  test('a folded parent hands over to the next root, though its child is shown afterwards', async () => {
    family();
    await open(`/issues/${R1}${Q}`, R1, [R1, K1, R2]);
    fold(R1);
    await waitFor(() => expect(shown()).toEqual([R1, R2]));
    await mark();
    expect(address()).toBe(`/issues/${R2}${Q}`);
    await waitFor(() => expect(shown()).toContain(K1));
  });

  test('a context row is not a neighbour: the match under it is', async () => {
    const all = rows(M, row(P, { type: 'epic' }), row(K3, { parentIdCurrent: P }));
    know(all);
    world.delegated = without(all, P);
    afterMark = [{ delegated: without(all, P, M) }];
    await open(`/issues/${M}${Q}`, M, [M, P, K3]);
    expect(treeRow(P).className).toContain('is-context');
    await mark();
    expect(address()).toBe(`/issues/${K3}${Q}`);
  });

  test('a wider link lens on «All projects» follows the same rule', async () => {
    store('skein.tasks.tree.__cross__.depTypes', JSON.stringify(['blocks', 'parent-child']));
    family();
    await open(`/issues/${R1}${Q}`, R1, [R1, K1, R2]);
    await mark();
    expect(address()).toBe(`/issues/${K1}${Q}`);
  });

  test('inside a project a wider link lens keeps the row on screen, and the card stays', async () => {
    store('skein.tasks.tree.demo.depTypes', JSON.stringify(['blocks', 'parent-child']));
    const abc = rows(A, B, C);
    know(abc);
    world.project = abc;
    world.tree = abc.map((item) => ({ item, depth: 0, parentRef: null, isReference: false }));
    afterMark = [{ project: without(abc, B) }];
    const at = `/projects/demo/issues/${B}${Q}`;
    await open(at, B, [A, B, C]);
    await mark();
    expect(loaded()).toEqual([A, C]);
    expect(shown()).toEqual([A, B, C]);
    expect(address()).toBe(at);
  });

  test('a card whose row is folded away has no neighbours', async () => {
    const all = rows(R1, R2, row(K1, { parentIdCurrent: R1 }));
    know(all);
    world.delegated = all;
    afterMark = [{ delegated: without(all, K1) }];
    await open(`/issues/${K1}${Q}`, K1, [R1, K1, R2]);
    fold(R1);
    await waitFor(() => expect(shown()).toEqual([R1, R2]));
    await mark();
    expect(loaded()).toEqual([R1, R2]);
    expect(address()).toBe(`/issues/${K1}${Q}`);
  });

  test('a card shown only as a context row has no neighbours', async () => {
    const all = rows(row(P, { type: 'bug' }), row(K3, { parentIdCurrent: P }), M);
    know(all);
    world.delegated = all;
    afterMark = [{ delegated: without(all, P, K3) }];
    await open(`/issues/${P}${Q}`, P, [P, K3, M]);
    fireEvent.click(typeChip('task'));
    await waitFor(() => expect(treeRow(P).className).toContain('is-context'));
    await settled();
    expect(shown()).toEqual([P, K3, M]);
    await mark();
    expect(shown()).toEqual([M]);
    expect(address()).toBe(`/issues/${P}${Q}`);
  });

  test('a folded column goes by the loaded list, not by the tree it would draw', async () => {
    store('skein.tasks.tree.__cross__.expanded', JSON.stringify([R1]));
    family();
    await open(`/issues/${R1}${Q}`, R1, [R1, K1, R2]);
    fireEvent.click(
      within(document.querySelector<HTMLElement>('.col-tasks-header')!)
        .getByRole('button', { name: 'Collapse Tasks column' }),
    );
    await waitFor(() => expect(document.querySelector('.col-tasks-collapsed')).not.toBeNull());
    await mark();
    expect(address()).toBe(`/issues/${R2}${Q}`);
  });
});

describe('the visible order of the board', () => {
  beforeEach(() => store('skein.tasks.view', 'kanban'));

  test('column by column, a repeated card once, only the cards the board shows', async () => {
    store('skein.tasks.kanbanAxis', 'component');
    store('skein.tasks.kanbanProjectFocus', PROJECT);
    const fresh = rows(
      row(A, { componentIds: [COMP_X, COMP_Y] }),
      row(B, { componentIds: [COMP_Y] }),
      row(C, { componentIds: [COMP_X] }),
      row(D),
      row(F, { componentIds: [COMP_X], projectId: OTHER_PROJECT }),
    );
    const old = row(E, {
      componentIds: [COMP_X],
      updatedAt: new Date(Date.now() - (KANBAN_CLOSED_WINDOW_DAYS + 5) * DAY).toISOString(),
    });
    const all = [...fresh, old];
    know(all);
    world.delegated = all;
    afterMark = [{ delegated: without(all, C) }];
    await open(`/issues/${C}${Q}`, C, [A, C, A, B, D]);
    await mark();
    expect(address()).toBe(`/issues/${B}${Q}`);
  });

  test('a board without cards has no order, and the card stays', async () => {
    store('skein.tasks.kanbanAxis', 'status');
    threeRows();
    await open(`/issues/${B}${Q}`, B, []);
    expect(loaded()).toEqual([A, B, C]);
    await mark();
    expect(loaded()).toEqual([A, C]);
    expect(address()).toBe(`/issues/${B}${Q}`);
  });
});

describe('the card is not a row of the visible list', () => {
  /** The column's own list changes only after the screen's own list did. */
  async function markWithScreenFirst(screenKey: readonly unknown[], gone: () => void) {
    listGate.hold();
    await press();
    await waitFor(() => expect(listGate.waiting).toBe(1));
    await act(async () => { await qc.invalidateQueries({ queryKey: screenKey }); });
    await flush();
    gone();
    listGate.release();
    await settled();
    expect(loaded()).toEqual([A, C]);
  }

  /** Paste codes into the search box. */
  async function paste(...ids: string[]) {
    fireEvent.paste(screen.getByLabelText('Search tasks'), {
      clipboardData: { getData: () => ids.join(' ') },
    });
    await waitFor(() => expect(shown()).toEqual(ids));
    await settled();
  }

  test('a card the filter leaves out of the list', async () => {
    const all = rows(A, row(B, { type: 'bug' }), C);
    know(all);
    world.delegated = all;
    afterMark = [{ delegated: without(all, B) }];
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    fireEvent.click(typeChip('task'));
    await waitFor(() => expect(shown()).toEqual([A, C]));
    await settled();
    await mark();
    expect(loaded()).toEqual([A, C]);
    expect(address()).toBe(`/issues/${B}${Q}`);
  });

  test('a rooted subtree', async () => {
    threeRows();
    const epic = row(E, { type: 'epic' });
    const [b, n] = rows(B, N);
    const nodes: IssueTreeNode[] = [
      { item: epic, depth: 0, parentRef: null, isReference: false },
      ...[b, n].map((item) => ({
        item, depth: 1, parentRef: { id: E, edgeType: 'parent-child' as const }, isReference: false,
      })),
    ];
    know([epic, n]);
    world.codes = [epic];
    world.tree = nodes;
    afterMark = [{ ...afterMark[0], tree: nodes.filter((node) => node.item.id !== B) }];
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    await paste(E);
    fireEvent.click(screen.getByRole('button', { name: `Expand the subtree of epic ${E}` }));
    await waitFor(() => expect(shown()).toEqual([E, B, N]));
    await settled();
    expect(loaded()).toEqual([A, B, C]);

    await markWithScreenFirst(['issues', 'tree'], () => expect(shown()).toEqual([E, N]));
    expect(address()).toBe(`/issues/${B}${Q}`);
  });

  test('pasted codes', async () => {
    threeRows();
    const pasted = rows(B, N);
    know([pasted[1]]);
    world.codes = pasted;
    afterMark = [{ ...afterMark[0], codes: without(pasted, B) }];
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    await paste(B, N);
    expect(loaded()).toEqual([A, B, C]);

    await markWithScreenFirst(['lookup-id-batch'], () => expect(shown()).toEqual([N]));
    expect(address()).toBe(`/issues/${B}${Q}`);
  });

  test('the Reminders lens', async () => {
    store('skein.tasks.statusFilter', 'all');
    const abc = rows(A, B, C);
    know(abc, rows(N));
    world.all = abc;
    world.reminders = [B, N];
    afterMark = [{ all: without(abc, B), reminders: [N] }];
    const reminders = () =>
      [...document.querySelectorAll('.budilnik-row')].map((el) => el.getAttribute('aria-label'));
    const at = `/issues/${B}?lens=budilnik`;
    mount(at);
    await cardShows(B);
    await waitFor(() => expect(reminders()).toHaveLength(2));
    expect(reminders()[0]).toContain(titleOf(B));
    await settled();
    expect(loaded()).toEqual([A, B, C]);

    await markWithScreenFirst(remindersListKey, () => {
      expect(reminders()).toHaveLength(1);
      expect(reminders()[0]).toContain(titleOf(N));
    });
    expect(address()).toBe(at);
  });
});

describe('when the step is taken', () => {
  test('by the order before the mark and the list read after it, not by a list that came in between', async () => {
    const [b, c, d] = rows(B, C, D);
    know([b, c, d]);
    world.delegated = [b, c, d];
    await open(`/issues/${B}${Q}`, B, [B, C, D]);
    const entries = journal.length;

    // 1. The mark is on its way; a read started by something else lands.
    markGate.hold();
    await press();
    await waitFor(() => expect(markGate.waiting).toBe(1));
    world.delegated = [d];
    await act(async () => { await qc.invalidateQueries({ queryKey: ['tasks'] }); });
    await flush();
    expect(shown()).toEqual([D]);
    expect(address()).toBe(`/issues/${B}${Q}`);

    // 2. The mark went through; the read it started is still on its way.
    listGate.hold();
    markGate.release();
    await waitFor(() => expect(listGate.waiting).toBe(1));
    await flush();
    expect(address()).toBe(`/issues/${B}${Q}`);

    // 3. That read lands with the same rows.
    listGate.release();
    await waitFor(() => expect(address()).toBe(`/issues/${D}${Q}`));
    await settled();
    expect(since(entries)).toEqual([{ url: `/issues/${D}${Q}`, type: 'PUSH' }]);
  });

  test('another read that failed while the mark was on its way does not cancel it', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    markGate.hold();
    await press();
    await waitFor(() => expect(markGate.waiting).toBe(1));
    failLists = 1;
    await act(async () => { await qc.invalidateQueries({ queryKey: ['tasks'] }); });
    await flush();
    expect(failLists).toBe(0);
    expect(since(entries)).toEqual([]);

    markGate.release();
    await waitFor(() => expect(address()).toBe(`/issues/${C}${Q}`));
    await settled();
    expect(since(entries)).toEqual([{ url: `/issues/${C}${Q}`, type: 'PUSH' }]);
  });

  test('once, though the list was invalidated again while it was read', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    listGate.hold();
    await press();
    await waitFor(() => expect(listGate.waiting).toBe(1));
    act(() => { void qc.invalidateQueries({ queryKey: ['tasks'] }); });
    await waitFor(() => expect(listGate.waiting).toBe(2));

    // A row patched in place marks the list fresh, so the next invalidation
    // is an event of its own and not only one more read.
    act(() => {
      qc.setQueriesData({ queryKey: ['tasks'], type: 'active' }, (data: unknown) => data);
      void qc.invalidateQueries({ queryKey: ['tasks'] });
    });
    await waitFor(() => expect(listGate.waiting).toBe(3));
    await flush();
    expect(since(entries)).toEqual([]);

    listGate.release();
    await waitFor(() => expect(address()).toBe(`/issues/${C}${Q}`));
    await settled();
    expect(since(entries)).toEqual([{ url: `/issues/${C}${Q}`, type: 'PUSH' }]);
  });

  test('the last loaded row with a next page: the row that moved into its place', async () => {
    const [a, b, n] = rows(A, B, N);
    know([a, b, n]);
    world.delegated = [a, b];
    world.hasMore = true;
    // The page that moved up was the last one: what counts is the press.
    afterMark = [{ delegated: [a, n], hasMore: false }];
    await open(`/issues/${B}${Q}`, B, [A, B]);
    await mark();
    expect(address()).toBe(`/issues/${N}${Q}`);
  });

  test('the last row of a list loaded whole: the row above, not a new row in its place', async () => {
    const [a, b, n] = rows(A, B, N);
    know([a, b, n]);
    world.delegated = [a, b];
    // Pages that appear only with the new read do not count.
    afterMark = [{ delegated: [a, n], hasMore: true }];
    await open(`/issues/${B}${Q}`, B, [A, B]);
    await mark();
    expect(shown()).toEqual([A, N]);
    expect(address()).toBe(`/issues/${A}${Q}`);
  });
});

describe('the selection does not change', () => {
  test('the mark was refused, even if the task leaves the list later', async () => {
    const abc = threeRows();
    markStatus = 422;
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    await mark();
    world.delegated = without(abc, B);
    await reread();
    expect(shown()).toEqual([A, C]);
    expect(since(entries)).toEqual([]);
  });

  test('the mark was refused after another read had taken the task out of the list', async () => {
    const abc = threeRows();
    markStatus = 422;
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    markGate.hold();
    await press();
    await waitFor(() => expect(markGate.waiting).toBe(1));
    world.delegated = without(abc, B);
    await act(async () => { await qc.invalidateQueries({ queryKey: ['tasks'] }); });
    await flush();
    expect(shown()).toEqual([A, C]);

    markGate.release();
    await settled();
    expect(since(entries)).toEqual([]);
    await reread();
    expect(since(entries)).toEqual([]);
    expect(marks()).toBe(1);
  });

  test('the mark was made before the list was read for the first time', async () => {
    threeRows();
    listGate.hold();
    mount(`/issues/${B}${Q}`);
    await cardShows(B);
    await waitFor(() => expect(listGate.waiting).toBe(1));
    const entries = journal.length;
    await press();
    await waitFor(() => expect(marks()).toBe(1));
    await flush();

    listGate.release();
    await waitFor(() => expect(shown()).toEqual([A, C]));
    await settled();
    expect(marks()).toBe(1);
    expect(since(entries)).toEqual([]);
    expect(await cardShows(B)).toBeTruthy();
  });

  test('the task stayed in the list, even if it leaves later', async () => {
    store('skein.tasks.statusFilter', 'all');
    const abc = rows(A, B, C);
    know(abc);
    world.all = abc;
    await open(`/issues/${B}`, B, [A, B, C]);
    const entries = journal.length;
    await mark();
    expect(shown()).toEqual([A, B, C]);
    expect(since(entries)).toEqual([]);
    world.all = without(abc, B);
    await reread();
    expect(shown()).toEqual([A, C]);
    expect(since(entries)).toEqual([]);
  });

  test('the list could not be read again, even if the next read succeeds', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    failLists = 1;
    await mark();
    expect(failLists).toBe(0);
    expect(since(entries)).toEqual([]);
    await reread();
    expect(shown()).toEqual([A, C]);
    expect(since(entries)).toEqual([]);
  });
});

describe('the user moved on before the step was taken', () => {
  const HERE = `/issues/${B}${Q}`;
  const IN_PROJECT = `/projects/demo/issues/${B}${Q}`;
  const visit = async (to: string) => { await act(async () => { await go(to); }); };
  const openRow = (id: string) =>
    fireEvent.click(document.querySelector<HTMLElement>(`.col-tasks [data-issue-id="${id}"]`)!);

  const moves: Array<[string, () => Promise<void>, string]> = [
    ['opened another card', async () => { openRow(A); await flush(); }, `/issues/${A}${Q}`],
    ['opened another card and came back', async () => {
      openRow(A);
      await flush();
      openRow(B);
      await flush();
    }, HERE],
    ['closed the card', async () => {
      fireEvent.click(document.querySelector<HTMLElement>('.details-header-close')!);
      await flush();
    }, `/${Q}`],
    ['went to another place with the same card', () => visit(IN_PROJECT), IN_PROJECT],
    ['changed the type filter', async () => { fireEvent.click(typeChip('task')); await flush(); }, HERE],
    ['changed the view', async () => { fireEvent.click(viewButton('Tree')); await flush(); }, HERE],
    ['changed the place and came back', async () => {
      await visit(IN_PROJECT);
      await flush();
      await visit(HERE);
      await flush();
    }, HERE],
    ['changed the filter and came back', async () => {
      fireEvent.click(typeChip('task'));
      await flush();
      fireEvent.click(typeChip('All'));
      await flush();
    }, HERE],
    ['changed the view and came back', async () => {
      fireEvent.click(viewButton('Tree'));
      await flush();
      fireEvent.click(viewButton('Cards'));
      await flush();
    }, HERE],
  ];

  describe.each([
    ['while the mark was on its way', () => markGate],
    ['while the list was being read', () => listGate],
  ])('%s', (_phase, gate) => {
    test.each(moves)('%s', async (_name, move, expected) => {
      const all = rows(A, row(B, { type: 'bug' }), C);
      know(all);
      world.delegated = all;
      world.project = without(all, B);
      afterMark = [{ delegated: without(all, B) }];
      await open(HERE, B, [A, B, C]);

      gate().hold();
      await press();
      await waitFor(() => expect(gate().waiting).toBe(1));
      await move();
      const entries = journal.length;
      expect(address()).toBe(expected);

      gate().release();
      await settled();
      await reread();
      expect(marks()).toBe(1);
      expect(shown()).toEqual([A, C]);
      expect(since(entries)).toEqual([]);
      expect(address()).toBe(expected);
    });
  });
});

describe('the user changed what the column shows while the list was read', () => {
  const pick = async (field: string, option: RegExp) => {
    fireEvent.click(await screen.findByRole('textbox', { name: field }));
    fireEvent.click(await screen.findByRole('option', { name: option }));
    await flush();
  };

  async function markAndHoldList() {
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    await pressAndHoldList();
  }

  /** The list lands, is read once more, and the address stays as it is. */
  async function landsWithoutStep() {
    const entries = journal.length;
    listGate.release();
    await settled();
    expect(since(entries)).toEqual([]);
    await reread();
    expect(since(entries)).toEqual([]);
    expect(marks()).toBe(1);
    expect(await cardShows(B)).toBeTruthy();
  }

  test('the Reminders lens', async () => {
    threeRows();
    await markAndHoldList();
    fireEvent.click(document.querySelector<HTMLElement>('.lens-toggle.budilnik')!);
    await waitFor(() => expect(document.querySelector('.col-tasks-budilnik')).not.toBeNull());
    await flush();
    expect(address()).toBe(`/issues/${B}?lens=budilnik`);
    await landsWithoutStep();
  });

  // In each of these the neighbours are still there and the marked task is
  // not: only the change itself keeps the card open.
  test.each<[string, Record<string, string>, () => Promise<void>]>([
    ['the columns of the board',
      { 'skein.tasks.view': 'kanban', 'skein.tasks.kanbanAxis': 'priority' },
      async () => {
        fireEvent.click(screen.getByRole('button', { name: 'View settings' }));
        await pick('Columns', /bug, feature, task, epic/);
        expect(window.localStorage.getItem('skein.tasks.kanbanAxis')).toBe('type');
      }],
    ['the project focus of the board',
      {
        'skein.tasks.view': 'kanban',
        'skein.tasks.kanbanAxis': 'priority',
        'skein.tasks.kanbanProjectFocus': PROJECT,
      },
      async () => {
        await pick('Project focus', /^other/);
        expect(window.localStorage.getItem('skein.tasks.kanbanProjectFocus')).toContain(OTHER_PROJECT);
      }],
    ['the link lens of the tree',
      { 'skein.tasks.view': 'tree' },
      async () => {
        await pick('Tree edges', /^blocks/);
        expect(window.localStorage.getItem('skein.tasks.tree.__cross__.depTypes')).toContain('blocks');
      }],
  ])('%s', async (_name, stored, change) => {
    for (const [key, value] of Object.entries(stored)) store(key, value);
    threeRows();
    await markAndHoldList();
    await change();
    expect(shown()).toEqual([A, B, C]);
    await landsWithoutStep();
    expect(shown()).toEqual([A, C]);
  });
});

describe('the focus after the step', () => {
  const $ = (selector: string) => document.querySelector<HTMLElement>(selector)!;
  const taskRow = (id: string) => $(`.col-tasks [data-issue-id="${id}"]`);

  /** Marks the open task the way a keyboard does: from the focused button. */
  async function markFocused() {
    const button = await markButton();
    act(() => button.focus());
    expect(document.activeElement).toBe(button);
    await mark();
  }

  test('in the pop-up window: the window itself', async () => {
    modalViews = ['cards'];
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    await markFocused();
    expect(address()).toBe(`/issues/${C}${Q}`);
    expect($('.details-modal')).toBeTruthy();
    expect(document.activeElement).toBe($('.details-modal'));
    expect($('.col-details').hasAttribute('tabindex')).toBe(false);
  });

  test('in the column: the pane of the new card', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    await markFocused();
    expect(address()).toBe(`/issues/${C}${Q}`);
    expect(document.activeElement).toBe($('.col-details'));
    expect($('.col-details').getAttribute('tabindex')).toBe('-1');
    expect($('.details-frame').hasAttribute('tabindex')).toBe(false);
  });

  test('in the mobile sheet: the sheet, under its own name', async () => {
    setViewportWidth(390);
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const name = $('.details-sheet').getAttribute('aria-label');
    await markFocused();
    expect(address()).toBe(`/issues/${C}${Q}`);
    expect(document.activeElement).toBe($('.details-sheet'));
    expect($('.details-sheet').getAttribute('aria-label')).toBe(name);
    expect($('.col-details').hasAttribute('tabindex')).toBe(false);
  });

  test('moved by the user while the list was read: it stays', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    listGate.hold();
    await press();
    await waitFor(() => expect(listGate.waiting).toBe(1));
    act(() => taskRow(A).focus());
    expect(document.activeElement).toBe(taskRow(A));
    listGate.release();
    await waitFor(() => expect(address()).toBe(`/issues/${C}${Q}`));
    await settled();
    expect(document.activeElement).toBe(taskRow(A));
  });

  test('a card opened from its row does not take the focus', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(taskRow(C));
    expect(await cardShows(C)).toBeTruthy();
    await settled();
    expect(document.activeElement).toBe(document.body);
  });

  test.each([
    ['the column', []],
    ['the pop-up window', ['cards']],
  ])('the last task closed in %s: the header of the Tasks column', async (_, views) => {
    modalViews = views;
    const only = rows(B);
    know(only);
    world.delegated = only;
    afterMark = [{ delegated: [] }];
    await open(`/issues/${B}${Q}`, B, [B]);
    const header = $('.col-tasks-header');
    // jsdom focuses an inert element, a browser does not.
    let inert: boolean | null = null;
    header.addEventListener('focus', () => { inert = header.closest('[inert]') !== null; });
    await markFocused();
    expect(address()).toBe(`/${Q}`);
    expect(document.activeElement).toBe($('.col-tasks-header'));
    expect(inert).toBe(false);
  });

  test('a page opened without a card does not take the focus', async () => {
    threeRows();
    mount(`/${Q}`);
    await waitFor(() => expect(shown()).toEqual([A, B, C]));
    await settled();
    expect(document.activeElement).toBe(document.body);
  });

  /** B alone in the list; a mark empties it. */
  async function openOnly() {
    const only = rows(B);
    know(only);
    world.delegated = only;
    afterMark = [{ delegated: [] }];
    await open(`/issues/${B}${Q}`, B, [B]);
  }

  test('the last task closed after the user moved the focus out of the card: it stays', async () => {
    await openOnly();
    await pressAndHoldList();
    const search = screen.getByLabelText('Search tasks');
    act(() => search.focus());
    listGate.release();
    await waitFor(() => expect(address()).toBe(`/${Q}`));
    await settled();
    expect(search.isConnected).toBe(true);
    expect(document.activeElement).toBe(search);
  });

  test('the last task closed with the focus on its pane: the header of the Tasks column', async () => {
    await openOnly();
    const pane = $('.col-details');
    act(() => pane.focus());
    expect(document.activeElement).toBe(pane);
    await mark();
    expect(address()).toBe(`/${Q}`);
    expect(document.activeElement).toBe($('.col-tasks-header'));
  });

  test('the last task closed beside a folded Tasks column: the folded column', async () => {
    await openOnly();
    fireEvent.click(
      within($('.col-tasks-header')).getByRole('button', { name: 'Collapse Tasks column' }),
    );
    await waitFor(() => expect($('.col-tasks-collapsed')).not.toBeNull());
    await markFocused();
    expect(address()).toBe(`/${Q}`);
    expect(document.activeElement).toBe($('.col-tasks-collapsed'));
  });

  test('the last task closed in the mobile sheet: the Tasks column', async () => {
    setViewportWidth(390);
    const only = rows(B);
    know(only);
    world.delegated = only;
    afterMark = [{ delegated: [] }];
    await open(`/issues/${B}${Q}`, B, [B]);
    await markFocused();
    expect(address()).toBe(`/${Q}`);
    expect($('.details-sheet')).toBeNull();
    expect([$('.col-tasks-header'), $('.zone-tab-active')]).toContain(document.activeElement);
  });
});

/** A comment the signed-in user can edit and delete. */
const ownComment = (): CommentDTO => ({
  id: 'c-9', issueId: B, author: USER.username, authorUserId: USER.id, authorType: 'human',
  authorKind: 'human', body: 'first', createdAt: '2026-10-02T10:00:00Z',
  updatedAt: '2026-10-02T10:00:00Z', version: 1, mentions: [],
});

/** Presses the button and stops where the list is being read again. */
async function pressAndHoldList() {
  listGate.hold();
  await press();
  await waitFor(() => expect(listGate.waiting).toBe(1));
}

async function landList(expected: string[]) {
  listGate.release();
  await waitFor(() => expect(shown()).toEqual(expected));
  await flush();
}

/** No step was taken, and the next read of the list takes none either. */
async function stays(entries: number) {
  expect(since(entries)).toEqual([]);
  await reread();
  expect(since(entries)).toEqual([]);
  expect(await cardShows(B)).toBeTruthy();
}

describe('the card holds text the server does not have', () => {
  const composer = () => screen.getByLabelText<HTMLTextAreaElement>('Add comment');
  const type = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });

  /** Opens the empty description for editing and types into it. */
  function describeAs(value: string): HTMLElement {
    fireEvent.click(screen.getByRole('button', { name: 'Add description' }));
    const editor = screen.getByRole('textbox', { name: 'Description' });
    type(editor, value);
    return editor;
  }

  test('a comment typed before the mark', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    type(composer(), 'half a thought');
    await mark();
    expect(shown()).toEqual([A, C]);
    await stays(entries);
    expect(composer().value).toBe('half a thought');

    // The step is gone for good, not put off until the text is.
    type(composer(), '');
    await stays(entries);
  });

  test('a comment typed while the list was read', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    await pressAndHoldList();
    type(composer(), 'half a thought');
    await landList([A, C]);
    await stays(entries);
    expect(composer().value).toBe('half a thought');
  });

  test('a description not saved yet: it is saved to the marked task', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    await pressAndHoldList();
    // Whether the save waits for its timer or for the answer, it is not there yet.
    editGate.hold();
    const editor = describeAs('new text');
    await landList([A, C]);
    expect(since(entries)).toEqual([]);

    fireEvent.blur(editor);
    await waitFor(() => expect(editGate.waiting).toBe(1));
    editGate.release();
    await settled();
    expect(edits).toEqual([{ id: B, patch: { description: 'new text' } }]);
    await stays(entries);
  });

  test('a description the server refused', async () => {
    editStatus = 403;
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    fireEvent.blur(describeAs('new text'));
    await waitFor(() => expect(edits).toHaveLength(1));
    await settled();
    await mark();
    expect(shown()).toEqual([A, C]);
    await stays(entries);
    expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Description' }).value).toBe('new text');
  });

  test('text in an open form of the card', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    fireEvent.click(screen.getByRole('button', { name: /add reminder/i }));
    type(screen.getByLabelText('Reminder note'), 'look again');
    await mark();
    expect(shown()).toEqual([A, C]);
    await stays(entries);
  });

  test('the only task of the list: the card stays open', async () => {
    const only = rows(B);
    know(only);
    world.delegated = only;
    afterMark = [{ delegated: [] }];
    await open(`/issues/${B}${Q}`, B, [B]);
    const entries = journal.length;
    type(composer(), 'half a thought');
    await mark();
    expect(shown()).toEqual([]);
    await stays(entries);
    expect(composer().value).toBe('half a thought');
  });

  test('the old title typed back while the new one is being saved', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    await pressAndHoldList();
    editGate.hold();
    const title = screen.getByDisplayValue(titleOf(B));
    type(title, 'Another title');
    fireEvent.blur(title);
    await waitFor(() => expect(editGate.waiting).toBe(1));
    type(title, titleOf(B));
    await landList([A, C]);
    expect(since(entries)).toEqual([]);

    editGate.release();
    await settled();
    await stays(entries);
  });

  test('a title erased and never sent', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    await pressAndHoldList();
    const title = screen.getByDisplayValue<HTMLTextAreaElement>(titleOf(B));
    type(title, '');
    // Leaving the field saves at once, as the timer does later.
    fireEvent.blur(title);
    await flush();
    await landList([A, C]);
    await reread();
    expect(since(entries)).toEqual([]);
    expect(edits).toEqual([]);
    expect(title.isConnected).toBe(true);
    expect(title.value).toBe('');
  });

  test('a comment posted before the list arrived: the step is taken', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    commentGate.hold();
    type(composer(), 'a whole thought');
    fireEvent.click(screen.getByRole('button', { name: 'Post' }));
    await waitFor(() => expect(commentGate.waiting).toBe(1));
    await pressAndHoldList();
    commentGate.release();
    await waitFor(() => expect(composer().value).toBe(''));
    listGate.release();
    await waitFor(() => expect(address()).toBe(`/issues/${C}${Q}`));
    expect(await cardShows(C)).toBeTruthy();
  });

  test('an edited comment deleted by someone else: the step is taken', async () => {
    comments = [ownComment()];
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const block = document.querySelector<HTMLElement>('.comment-block')!;
    fireEvent.click(within(block).getByRole('button', { name: 'Edit' }));
    type(screen.getByLabelText('Edit comment'), 'second');

    comments = [{ ...ownComment(), body: '', deletedAt: '2026-10-02T11:00:00Z', version: 2 }];
    await reread(issueCommentsKey(B));
    expect(screen.getByText('comment deleted')).toBeTruthy();
    expect(screen.queryByLabelText('Edit comment')).toBeNull();

    await mark();
    expect(address()).toBe(`/issues/${C}${Q}`);
  });

  test('a description saved before the list arrived: the step is taken', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    await pressAndHoldList();
    editGate.hold();
    fireEvent.blur(describeAs('new text'));
    await waitFor(() => expect(editGate.waiting).toBe(1));
    expect(document.querySelector('.inline-edit-saving')).not.toBeNull();
    editGate.release();
    await waitFor(() =>
      expect(document.querySelector('.inline-edit-saving, .inline-edit-dirty')).toBeNull(),
    );
    listGate.release();
    await waitFor(() => expect(address()).toBe(`/issues/${C}${Q}`));
    expect(await cardShows(C)).toBeTruthy();
  });
});

describe('a dialog or a menu of the card is open', () => {
  const openMove = async () => {
    fireEvent.click(screen.getByRole('button', { name: `Move ${B} to a different epic` }));
    return screen.findByRole('dialog', { name: 'Move issue' });
  };

  test('a dialog opened while the list was read', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    await pressAndHoldList();
    const dialog = await openMove();
    await landList([A, C]);
    await stays(entries);

    // The step is gone for good, not put off until the dialog is closed.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await stays(entries);
  });

  test('the form of a new link, nothing typed yet', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    await pressAndHoldList();
    fireEvent.click(screen.getByRole('button', { name: 'Add dependency' }));
    expect(screen.getByLabelText<HTMLInputElement>('Issue id to depend on').value).toBe('');
    await landList([A, C]);
    await stays(entries);
  });

  test('the status menu opened while the list was read', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    await pressAndHoldList();
    fireEvent.click(screen.getByRole('button', { name: 'Status: closed' }));
    await screen.findByRole('menu');
    await landList([A, C]);
    await stays(entries);
    expect(screen.getByRole('menu')).toBeTruthy();
  });

  test('the only task of the list: the card stays open', async () => {
    const only = rows(B);
    know(only);
    world.delegated = only;
    afterMark = [{ delegated: [] }];
    await open(`/issues/${B}${Q}`, B, [B]);
    const entries = journal.length;
    await pressAndHoldList();
    await openMove();
    await landList([]);
    await stays(entries);
  });

  test('a dialog closed before the list arrived: the step is taken', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    await pressAndHoldList();
    const dialog = await openMove();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await flush();
    listGate.release();
    await waitFor(() => expect(address()).toBe(`/issues/${C}${Q}`));
    expect(await cardShows(C)).toBeTruthy();
  });
});

describe('what of the card holds it open', () => {
  const DATE = '2027-01-15T10:30';
  const fill = (label: string, value: string) => {
    const field = screen.getByLabelText<HTMLInputElement | HTMLTextAreaElement>(label);
    fireEvent.change(field, { target: { value } });
    expect(field.value).toBe(value);
  };
  const inComment = (name: string) =>
    fireEvent.click(
      within(document.querySelector<HTMLElement>('.comment-block')!).getByRole('button', { name }),
    );
  const snooze = () =>
    fireEvent.click(
      within(document.querySelector<HTMLElement>('.reminder-row')!).getByRole('button', { name: /^Snooze/ }),
    );
  const addReminder = () => fireEvent.click(screen.getByRole('button', { name: /add reminder/i }));

  const withComment = () => { threeRows(); comments = [ownComment()]; };
  const withReminder = () => { threeRows(); world.reminders = [B]; };
  const withEpic = () => {
    const epic: EpicRollup = {
      totalChildren: 0, openChildren: 0, inProgressChildren: 0, closedChildren: 0,
      blockedChildren: 0, standingChildren: 0, eligibleForClose: false,
    };
    threeRows({ type: 'epic', ...{ epic } });
  };

  test.each<[string, () => void, () => void | Promise<unknown>]>([
    ['a changed comment', withComment, () => { inComment('Edit'); fill('Edit comment', 'second'); }],
    ['the question before a comment is deleted', withComment, () => {
      inComment('Delete');
      return screen.findByRole('dialog', { name: 'Delete comment?' });
    }],
    ['the dialog of the close outcome', () => { threeRows(); }, () => {
      fireEvent.click(
        screen.getByRole('button', { name: `Change the close outcome of ${B} — currently done` }),
      );
      return screen.findByRole('dialog', { name: `Change the close outcome of ${B}` });
    }],
    ['the form of a new child task', withEpic, () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add child' }));
      return screen.findByRole('dialog', { name: 'Add child' });
    }],
    ['a snooze with a reason only', withReminder, () => { snooze(); fill('Snooze reason', 'later'); }],
    ['a snooze with a date only', withReminder, () => { snooze(); fill('Snooze until a date', DATE); }],
    ['a new reminder with a date only', () => { threeRows(); }, () => {
      addReminder();
      fill('When it rings', DATE);
    }],
  ])('%s: the card stays', async (_name, prepare, hold) => {
    prepare();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    await pressAndHoldList();
    await hold();
    await landList([A, C]);
    await stays(entries);
  });

  test.each<[string, () => void, () => void, string]>([
    ['an empty form of a new reminder', () => { threeRows(); }, addReminder, 'Reminder note'],
    ['an empty snooze', withReminder, snooze, 'Snooze reason'],
    ['a comment opened for editing and not changed', withComment, () => inComment('Edit'), 'Edit comment'],
  ])('%s: the step is taken', async (_name, prepare, show, field) => {
    prepare();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    await pressAndHoldList();
    show();
    expect(screen.getByLabelText(field)).toBeTruthy();
    listGate.release();
    await waitFor(() => expect(address()).toBe(`/issues/${C}${Q}`));
    expect(await cardShows(C)).toBeTruthy();
  });
});

describe('the answer to a mark belongs to the card it was made on', () => {
  /** Marks B, opens A while the answer is on its way, then lets it land. */
  async function answerAfterOpeningA() {
    const abc = rows(row(A, { version: 3 }), row(B, { version: 7 }), C);
    know(abc);
    world.delegated = abc;
    afterMark = [{ delegated: without(abc, B) }];
    await open(`/issues/${B}${Q}`, B, [A, B, C]);

    // Every state the entry of A goes through: a wrong one may be replaced
    // by the next read before the test looks.
    const statesOfA: IssueDetail[] = [];
    const unsubscribe = qc.getQueryCache().subscribe((e) => {
      const [key, id] = [JSON.stringify(e.query.queryKey), JSON.stringify(issueDetailKey(A))];
      if (key === id && e.query.state.data) statesOfA.push(e.query.state.data as IssueDetail);
    });
    markGate.hold();
    await press();
    await waitFor(() => expect(markGate.waiting).toBe(1));
    fireEvent.click(document.querySelector<HTMLElement>(`.col-tasks [data-issue-id="${A}"]`)!);
    await cardShows(A);
    await flush();
    markGate.release();
    await settled();
    unsubscribe();

    expect(statesOfA.length).toBeGreaterThan(0);
    for (const state of statesOfA) {
      expect(state).toMatchObject({ id: A, version: 3 });
      expect(state.reviewedAt ?? null).toBeNull();
    }
    expect(await cardShows(A)).toBeTruthy();
    expect(screen.queryByTestId('review-mark-done')).toBeNull();
    return qc.getQueryData<IssueDetail>(issueDetailKey(B));
  }

  test('the mark went through', async () => {
    const b = await answerAfterOpeningA();
    expect(reviewed.get(B)).toBeTruthy();
    expect(b).toMatchObject({ id: B, version: 7, reviewedAt: reviewed.get(B) });
  });

  test('the mark was refused', async () => {
    markStatus = 422;
    const b = await answerAfterOpeningA();
    expect(b).toMatchObject({ id: B, version: 7 });
    expect(b?.reviewedAt ?? null).toBeNull();
  });
});

describe('only the button of this card, and only once', () => {
  test('a mark made in another tab', async () => {
    const abc = threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    world.delegated = without(abc, B);
    reviewed.set(B, new Date().toISOString());
    await act(async () => {
      invalidateForSignal(qc, { areas: ['unreviewed'], sentAt: new Date().toISOString() });
    });
    await settled();
    expect(await screen.findByTestId('review-mark-done')).toBeTruthy();
    expect(shown()).toEqual([A, C]);
    expect(since(entries)).toEqual([]);
  });

  test('the «needs review» flag was turned off', async () => {
    threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    const entries = journal.length;
    fireEvent.click(screen.getByTestId('review-required-switch'));
    await waitFor(() => expect(shown()).toEqual([A, C]));
    await settled();
    expect(flagOff.has(B)).toBe(true);
    expect(since(entries)).toEqual([]);
  });

  test('the opened neighbour leaves the list by itself', async () => {
    const abc = threeRows();
    await open(`/issues/${B}${Q}`, B, [A, B, C]);
    await mark();
    expect(address()).toBe(`/issues/${C}${Q}`);
    const entries = journal.length;
    world.delegated = without(abc, B, C);
    await reread();
    expect(shown()).toEqual([A]);
    expect(since(entries)).toEqual([]);
  });
});

describe('the step keeps the place', () => {
  const places: Array<[string, string, 'project' | 'delegated']> = [
    ['a project', '/projects/demo', 'project'],
    ['a component', `/projects/demo/components/${COMP_X}`, 'project'],
    ['a space', `/spaces/${SPACE}-acme`, 'delegated'],
  ];

  test.each(places)('%s: to the neighbour', async (_name, place, source) => {
    const abc = rows(...[A, B, C].map((id) => row(id, { componentIds: [COMP_X] })));
    know(abc);
    world[source] = abc;
    afterMark = [{ [source]: without(abc, B) }];
    await open(`${place}/issues/${B}${Q}`, B, [A, B, C]);
    await mark();
    expect(address()).toBe(`${place}/issues/${C}${Q}`);
  });

  test.each(places)('%s: closing the only one', async (_name, place, source) => {
    const only = rows(row(B, { componentIds: [COMP_X] }));
    know(only);
    world[source] = only;
    afterMark = [{ [source]: [] }];
    await open(`${place}/issues/${B}${Q}`, B, [B]);
    await mark();
    expect(address()).toBe(`${place}${Q}`);
  });
});
