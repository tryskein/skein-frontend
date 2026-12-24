/**
 * sk-1272 — which task to open after «Mark as reviewed» took the open one
 * out of the visible list.
 *
 * Pure: two orders in, one verdict out. `before` is the visible order at the
 * moment of the press, `hadMore` whether the server had further pages then,
 * `after` the visible order once the list was read again. What "visible order" is per view is decided where the rows are
 * drawn (`useTasksOutlet.tsx#VisibleList`); when to ask is decided by
 * `useNextAfterReview.ts`.
 */

export type NextAfterReview =
  /** The selection does not change. */
  | { readonly kind: 'keep' }
  /** Open this task. */
  | { readonly kind: 'open'; readonly id: string }
  /** Nothing is left in the list: close the card. */
  | { readonly kind: 'close' };

const KEEP: NextAfterReview = { kind: 'keep' };

export function nextAfterReview(
  before: readonly string[],
  after: readonly string[],
  id: string,
  hadMore: boolean,
): NextAfterReview {
  const index = before.indexOf(id);
  // A card that was not a row of the list has no neighbours in it, and one
  // that is still a row has not left it.
  if (index < 0 || after.includes(id)) return KEEP;
  if (after.length === 0) return { kind: 'close' };

  const remains = new Set(after);
  const below = before.slice(index + 1).find((x) => remains.has(x));
  if (below !== undefined) return { kind: 'open', id: below };

  const above = before.slice(0, index).reverse().find((x) => remains.has(x));
  // Not one of the old rows is left, only new ones: start from the top.
  if (above === undefined) return { kind: 'open', id: after[0] };

  // The last loaded row went away, and the list read again may have moved
  // the next page's first row into its place. Without a next page a new row
  // there is a coincidence, not the continuation of the list.
  if (hadMore && index === before.length - 1) {
    const follower = after[after.indexOf(above) + 1];
    if (follower !== undefined && !before.includes(follower)) {
      return { kind: 'open', id: follower };
    }
  }
  return { kind: 'open', id: above };
}
