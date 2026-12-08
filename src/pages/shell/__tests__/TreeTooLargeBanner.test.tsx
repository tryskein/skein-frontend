/**
 * sk-966 — the tree_too_large banner says what was over the limit.
 *
 * An epic subtree is walked across parent-child only, so «the subtree is
 * too large» must be said only when its tasks are; when the server says the
 * link rows are over (`exceeded: 'links'`) the banner must not claim the
 * subtree's size, and it offers the lens — the link types — as the lever.
 * Which message is shown is asserted by its dictionary key, not its wording.
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import i18n from '../../../i18n/config';
import type { DepType } from '../../../api/dependencies';
import { TreeTooLargeBanner } from '../TreeTooLargeBanner';

afterEach(() => cleanup());

const LENS: DepType[] = ['related', 'parent-child', 'blocks'];
const lensLine = () => i18n.t('tasks:activeLens', { lens: 'blocks, parent-child, related' });

describe('TreeTooLargeBanner', () => {
  test.each([
    ['project forest', false, null, 'tasks:treeTooLarge', true],
    ['epic subtree, hierarchy over', true, null, 'tasks:treeTooLargeAnchored', false],
    ['epic subtree, links over', true, 'links', 'tasks:treeTooLargeAnchoredLinks', true],
  ] as const)('%s', (_name, anchored, exceeded, key, lens) => {
    render(<TreeTooLargeBanner anchored={anchored} exceeded={exceeded} lens={LENS} />);
    const alert = screen.getByRole('alert');
    const text = alert.textContent ?? '';
    expect(text.startsWith(i18n.t(key))).toBe(true);
    expect(text.includes(lensLine())).toBe(lens);
  });
});
