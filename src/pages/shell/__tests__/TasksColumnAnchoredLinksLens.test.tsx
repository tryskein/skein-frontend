/**
 * sk-966 — an epic subtree with too many links stays recoverable from the
 * Tasks column whatever view the header holds.
 *
 * The anchored subtree is drawn as a tree even with Cards picked in the
 * header, and its «too many links of the selected types» banner asks the
 * reader to switch link types off. The real `TasksColumn` runs here with the
 * header on Cards: the link-type lens must be in its filters row, and
 * switching the offending type off must send the rooted request without it
 * and clear the banner once the server answers.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MantineProvider } from '@mantine/core';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import i18n from '../../../i18n/config';

import type { FetchIssueTreeArgs, IssueSummary, IssueTreeResponse, ListIssuesParams, ListIssuesResult } from '../../../api/issues';
import { BusinessError } from '../../../api/client';

const P = 'proj-uuid-1';

const listIssuesSpy = vi.fn<(projectId: string, params?: ListIssuesParams) => Promise<ListIssuesResult>>();
const fetchIssueTreeSpy = vi.fn<(args: FetchIssueTreeArgs) => Promise<IssueTreeResponse>>();

vi.mock('../../../api/issues', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/issues')>();
  return {
    ...actual,
    listIssues: (...args: [string, ListIssuesParams?]) => listIssuesSpy(...args),
    fetchIssueTree: (args: FetchIssueTreeArgs) => fetchIssueTreeSpy(args),
  };
});

vi.mock('../../../api/search', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/search')>();
  return { ...actual, lookupIdBatch: vi.fn(async () => ({ items: [] })) };
});

vi.mock('../../../lib/useProjectsList', () => ({
  projectsListQueryKey: ['projects', 'list', 'shell'],
  useProjectsList: () => ({ data: { items: [] }, isLoading: false, isError: false }),
  useProjectsInfinite: () => ({
    items: [], total: 0, isLoading: false, isFetching: false, isFetchingNextPage: false,
    isError: false, hasNextPage: false, fetchNextPage: () => {},
  }),
}));

vi.mock('../../../lib/useProjectByHandle', () => ({
  useProjectByHandle: (handle: string | null) =>
    handle === null
      ? { project: null, isLoading: false, isUnresolved: false }
      : { project: { id: P, idPrefix: handle, name: 'demo' }, isLoading: false, isUnresolved: false },
}));

vi.mock('../../../lib/useReminders', () => ({
  useRingingIssueIds: () => new Set<string>(),
  useRingingTaskCount: () => 0,
  useRemindersList: () => ({ reminders: [], ringingTaskCount: 0, isLoading: false, error: null }),
}));

vi.mock('../../../api/components', () => ({ listComponents: async () => [] }));
vi.mock('../../../api/projects', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../api/projects')>();
  return { ...actual, listMembers: async () => [] };
});
vi.mock('../../../api/users', () => ({
  listUserDirectory: async () => ({ items: [], hasMore: false }),
}));

vi.mock('../../../auth/AuthContext', () => ({
  useAuthOptional: () => null,
  useAuth: () => ({ user: { id: 'u-1', username: 'ann', role: 'user' }, logout: () => Promise.resolve() }),
}));

vi.mock('@microsoft/signalr', () => {
  const HubConnectionState = { Disconnected: 'Disconnected', Connecting: 'Connecting', Connected: 'Connected', Reconnecting: 'Reconnecting' } as const;
  const LogLevel = { Trace: 0, Debug: 1, Information: 2, Warning: 3, Error: 4, Critical: 5, None: 6 } as const;
  class FakeConn {
    state: string = HubConnectionState.Disconnected;
    on = vi.fn();
    onclose = vi.fn();
    onreconnecting = vi.fn();
    onreconnected = vi.fn();
    invoke = vi.fn((_m: string, ids: unknown) => Promise.resolve({ accepted: Array.isArray(ids) ? ids : [], rejected: [] }));
    stop = vi.fn(() => { this.state = HubConnectionState.Disconnected; return Promise.resolve(); });
    start = vi.fn(() => { this.state = HubConnectionState.Connected; return Promise.resolve(); });
  }
  class HubConnectionBuilder {
    withUrl() { return this; }
    withAutomaticReconnect() { return this; }
    configureLogging() { return this; }
    build() { return new FakeConn(); }
  }
  return { HubConnectionBuilder, HubConnectionState, LogLevel };
});

const { LiveEventsProvider } = await import('../../../hooks/useLiveEvents');
const { LayoutProvider } = await import('../../../lib/useLayoutState');
const { TasksUiStateProvider, useTasksUiState } = await import('../../../lib/useTasksUiState');
const { TasksColumn } = await import('../TasksColumn');
const { resetTasksColumnTreeClockForTests } = await import('../../../lib/tasksColumnTreeClock');

function issue(n: number): IssueSummary {
  return {
    id: `demo-${n}`, projectId: P, version: 1, title: `title demo-${n}`, type: 'epic', priority: 2,
    status: 'open', pinned: false, assignee: null, parentIdCurrent: null, createdBy: 'u-2',
    componentIds: [], labels: [], isBlocked: false,
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', rowSeq: 40,
  } as IssueSummary;
}

const epicOnly: IssueTreeResponse = {
  items: [{ item: issue(1), depth: 0, isReference: false } as unknown as IssueTreeResponse['items'][number]],
};

const tooManyLinks = () =>
  new BusinessError(422, 'too many links', 'tree_too_large', { limit: 1000, exceeded: 'links' });

let qc: QueryClient;
let ui: ReturnType<typeof useTasksUiState> | null = null;
function UiState() {
  ui = useTasksUiState();
  return null;
}

function column() {
  return (
    <MantineProvider forceColorScheme="light">
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/projects/demo']}>
          <LiveEventsProvider>
            <Routes>
              <Route
                path="/projects/:alias"
                element={
                  <LayoutProvider>
                    <TasksUiStateProvider>
                      <UiState />
                      <TasksColumn width={468} collapsed={false} outboxMode={false} onMeMode={false} budilnikMode={false} />
                    </TasksUiStateProvider>
                  </LayoutProvider>
                }
              />
            </Routes>
          </LiveEventsProvider>
        </MemoryRouter>
      </QueryClientProvider>
    </MantineProvider>
  );
}

async function advance(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

class NoopIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() { return []; }
}

beforeEach(() => {
  vi.useFakeTimers();
  resetTasksColumnTreeClockForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = NoopIntersectionObserver;
  window.localStorage.clear();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  listIssuesSpy.mockReset();
  fetchIssueTreeSpy.mockReset();
  listIssuesSpy.mockImplementation(async () => ({ items: [issue(1)], total: 1, hasMore: false, nextCursor: null }));
  // The server of the case: the epic's subtree fits, its related links do not.
  fetchIssueTreeSpy.mockImplementation(async (args) => {
    if (args.rootId === 'demo-1' && args.types?.includes('related')) throw tooManyLinks();
    return epicOnly;
  });
});

afterEach(() => {
  cleanup();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('sk-966 — the anchored subtree offers the link-type lens with the header on Cards', () => {
  test('switching the over-limit link type off reads the subtree without it and clears the banner', async () => {
    window.localStorage.setItem('skein.tasks.view', 'cards');
    window.localStorage.setItem('skein.tasks.tree.demo.depTypes', JSON.stringify(['related', 'parent-child']));
    await act(async () => { render(column()); });
    await advance(300);
    expect(ui!.view).toBe('cards');

    await act(async () => { ui!.setTreeRootAnchor({ id: 'demo-1', projectId: P }); });
    await advance(500);
    const linksMessage = i18n.t('tasks:treeTooLargeAnchoredLinks');
    expect(screen.getByRole('alert').textContent).toContain(linksMessage);

    // The filters row of the anchored tree carries the lens.
    const toggle = document.querySelector('.task-filters-toggle');
    if (toggle && toggle.getAttribute('aria-expanded') === 'false') {
      await act(async () => { fireEvent.click(toggle); });
    }
    const lens = screen.getByRole('textbox', { name: i18n.t('filters:labels.depTypes') });

    await act(async () => { fireEvent.click(lens); });
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: /^related/ })); });
    await advance(500);

    const rooted = fetchIssueTreeSpy.mock.calls.map(([args]) => args).filter((a) => a.rootId === 'demo-1');
    expect(rooted.at(-1)?.types).not.toContain('related');
    expect(screen.queryByText(linksMessage)).toBeNull();
    expect(screen.queryByText('title demo-1')).not.toBeNull();
  });
});
