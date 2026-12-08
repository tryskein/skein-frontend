/**
 * sk-966 — the filters row follows the body: an anchored subtree is drawn as
 * a tree whatever the header holds, so the row gets the tree's view and with
 * it the link-type lens, the control that clears an epic subtree's «too many
 * links» answer. Outside an anchored subtree the row keeps the shown view.
 */

import { describe, expect, test } from 'vitest';
import type { ViewMode } from '../../api/issues';
import { filtersViewFor } from '../filtersView';

describe('filtersViewFor', () => {
  const views: ViewMode[] = ['cards', 'tree', 'kanban'];

  test.each(views)('anchored subtree with the header on %s → tree', (view) => {
    expect(filtersViewFor(view, true)).toBe('tree');
  });

  test.each(views)('not anchored, shown view %s → unchanged', (view) => {
    expect(filtersViewFor(view, false)).toBe(view);
  });
});
