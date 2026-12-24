/**
 * sk-1272 — after «Mark as reviewed» takes the open task out of the visible
 * list, open the next one.
 *
 * The rule itself is `nextAfterReview.ts`; this hook decides WHEN to apply
 * it and when not to at all. One press of the button is one intent:
 *
 *   - the visible order is captured before the mark is sent;
 *   - the decision waits for the read of the list that the mark itself
 *     starts (`useIssueDetail.ts#invalidateUnreviewedSurfaces`). A read that
 *     ends while the mark is still on its way decides nothing, and this hook
 *     reads nothing on its own;
 *   - it then waits until the rows of that read are the rows on screen
 *     (`VisibleList.reads`), because the cache knows the answer earlier than
 *     the column draws it;
 *   - a refused mark, a failed or cancelled read, another card, place,
 *     filter or view drops the intent for good: coming back does not bring
 *     it back;
 *   - so does a card the user is busy with: unsaved text, an open dialog or
 *     menu (`cardHold.ts`). It is looked at when the step is due, not at the
 *     press: any of them may come or go while the list is being read.
 */

import { useCallback, useEffect, useReducer, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { nextAfterReview } from './nextAfterReview';
import { useVisibleList } from './useTasksOutlet';

/** Told once whether the mark went through. */
export type ReviewMarkOutcome = (marked: boolean) => void;

interface Intent {
  readonly markedId: string;
  readonly place: string;
  /** `VisibleList.context` at the press; it includes the list itself. */
  readonly context: string;
  readonly before: readonly string[];
  /** `VisibleList.hasMore` at the press, of the same list as `before`. */
  readonly hadMore: boolean;
  /** The mark went through. */
  marked: boolean;
  /** A full read of the list is running, the last one started. */
  reading: boolean;
  /** `dataUpdateCount` of the list right after that read succeeded. */
  landedAt: number | null;
  unsubscribe: () => void;
}

export interface UseNextAfterReviewArgs {
  issueId: string | null;
  /** Signature of the selected place (project, component, space). */
  place: string;
  /** Whether the open card has unsaved text or an open dialog or menu. */
  isCardHeld: () => boolean;
  openIssue: (id: string) => void;
  closeIssue: () => void;
}

/**
 * Returns the function to call right before a mark is sent. It answers with
 * the function to call with the mark's outcome, or `undefined` when the open
 * card is not a row of the visible list and there is nothing to follow.
 */
export function useNextAfterReview({
  issueId,
  place,
  isCardHeld,
  openIssue,
  closeIssue,
}: UseNextAfterReviewArgs): () => ReviewMarkOutcome | undefined {
  const qc = useQueryClient();
  const visible = useVisibleList();
  const intentRef = useRef<Intent | null>(null);
  // The intent lives in a ref and changes on cache events; this asks for the
  // render whose effect looks at it again.
  const [, lookAgain] = useReducer((n: number) => n + 1, 0);

  const drop = useCallback(() => {
    intentRef.current?.unsubscribe();
    intentRef.current = null;
  }, []);
  useEffect(() => drop, [drop]);

  // On every commit, without a dependency list: any of them may be the one
  // where the user moved away or the awaited rows arrived.
  useEffect(() => {
    const intent = intentRef.current;
    if (intent === null) return;
    if (
      visible === null
      || issueId !== intent.markedId
      || place !== intent.place
      || visible.context !== intent.context
    ) {
      drop();
      return;
    }
    if (!intent.marked || intent.landedAt === null) return;
    if (visible.reads < intent.landedAt) return;
    drop();
    if (visible.order === null || isCardHeld()) return;
    const next = nextAfterReview(intent.before, visible.order, intent.markedId, intent.hadMore);
    if (next.kind === 'open') openIssue(next.id);
    else if (next.kind === 'close') closeIssue();
  });

  return useCallback(() => {
    drop();
    if (issueId === null || visible === null) return undefined;
    if (visible.order === null || !visible.order.includes(issueId)) return undefined;

    const { listHash } = visible;
    const intent: Intent = {
      markedId: issueId,
      place,
      context: visible.context,
      before: visible.order,
      hadMore: visible.hasMore,
      marked: false,
      reading: false,
      landedAt: null,
      unsubscribe: () => {},
    };
    // The awaited read ended without an answer. Before the mark's outcome is
    // known it may have been an earlier read, so the outcome decides then.
    const readLost = () => {
      intent.reading = false;
      if (intent.marked) drop();
    };
    intent.unsubscribe = qc.getQueryCache().subscribe((e) => {
      if (e.query.queryHash !== listHash) return;
      if (e.type === 'removed') {
        drop();
        return;
      }
      if (e.type !== 'updated') return;
      // The read the mark started has landed; later ones change nothing.
      if (intent.marked && intent.landedAt !== null) return;
      const { action } = e;
      if (action.type === 'fetch') {
        intent.landedAt = null;
        const nextPage =
          (action.meta as { fetchMore?: unknown } | undefined)?.fetchMore !== undefined;
        // «Load more» replaces a running read and does not re-read the list.
        if (nextPage) readLost();
        else intent.reading = true;
      } else if (action.type === 'success' && action.manual !== true) {
        if (!intent.reading) return;
        intent.reading = false;
        intent.landedAt = e.query.state.dataUpdateCount;
        lookAgain();
      } else if (action.type === 'error') {
        readLost();
      } else if (action.type === 'setState' && e.query.state.fetchStatus === 'idle') {
        // Cancelled with the previous state restored, or reset.
        intent.landedAt = null;
        readLost();
      }
    });
    intentRef.current = intent;

    return (marked) => {
      if (intentRef.current !== intent) return;
      // By now the mark has started its read of the list
      // (`invalidateUnreviewedSurfaces` runs before the mark resolves), and
      // that read replaced any earlier one: what is known here is its state.
      if (!marked || (!intent.reading && intent.landedAt === null)) {
        drop();
        return;
      }
      intent.marked = true;
      lookAgain();
    };
  }, [qc, drop, issueId, place, visible]);
}
