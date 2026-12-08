/**
 * sk-36 / sk-98 / sk-966 — the banner the Tasks column's tree shows over an
 * empty body when the layered tree answered 422 `tree_too_large`.
 *
 * Three cases, because the server names what was over the limit:
 *
 *   - the project forest (`anchored` false): the walk across the selected
 *     link types is too large — the lens is shown, it is the lever;
 *   - an epic subtree whose hierarchy is too large (`exceeded` null): the
 *     subtree itself has more tasks than the limit. Since sk-966 the subtree
 *     is walked across parent-child only, so the link types cannot shrink
 *     it and the lens is not offered as a remedy;
 *   - an epic subtree that fits, with too many rows for the other link types
 *     (`exceeded` = `'links'`): the subtree is not what is large, the links
 *     are — the lens is shown, switching types off is the lever.
 */

import { useTranslation } from 'react-i18next';
import type { DepType } from '../../api/dependencies';

export interface TreeTooLargeBannerProps {
  /** The tree is rooted at an epic (sk-98 anchored mode). */
  anchored: boolean;
  /** `useLayeredTree().tooLargeExceeded`. */
  exceeded: string | null;
  /** The link types switched on. */
  lens: Iterable<DepType>;
}

export function TreeTooLargeBanner({ anchored, exceeded, lens }: TreeTooLargeBannerProps) {
  const { t } = useTranslation('tasks');
  const linksOver = anchored && exceeded === 'links';
  const message = !anchored
    ? t('treeTooLarge')
    : linksOver
      ? t('treeTooLargeAnchoredLinks')
      : t('treeTooLargeAnchored');
  const showLens = !anchored || linksOver;
  return (
    <div className="col-error tasks-tree-toolarge" role="alert" aria-live="polite">
      {message}
      {showLens ? (
        <>
          {' '}
          <span style={{ color: 'var(--ink-2)' }}>
            {t('activeLens', { lens: [...lens].sort().join(', ') })}
          </span>
        </>
      ) : null}
    </div>
  );
}
