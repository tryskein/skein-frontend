import type { ViewMode } from '../api/issues';

/**
 * sk-966 — the view the filters row of the Tasks column is drawn for.
 *
 * The filters row shows the controls of the body below it: the link-type
 * lens for a tree, the project focus for a board. An anchored subtree (an
 * epic opened as a tree) forces the body into the tree whatever view the
 * header holds, so the filters follow the body, not the header: otherwise
 * the link-type lens — the one control that clears an epic subtree's
 * «too many links» answer — disappears while the tree and its banner stay.
 * Outside an anchored subtree the row follows the view the body is drawn
 * in (`shownView`: the header's pick, or cards during a search).
 */
export function filtersViewFor(shownView: ViewMode, anchored: boolean): ViewMode {
  return anchored ? 'tree' : shownView;
}
