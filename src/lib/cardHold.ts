/**
 * sk-1272 — is the user in the middle of something in the open card?
 *
 * After a review mark the card may be replaced by the next one on its own
 * (`useNextAfterReview.ts`). Two things must not be left behind by that:
 *
 *   - text the server does not have yet: it would go with the card;
 *   - an open dialog or menu of the card: it stays on screen, because the
 *     panel is not remounted, and would then act on the next task.
 *
 * Both live in the local state of the controls, so every control reports its
 * own with {@link useCardHold}, and the column that replaces the card looks
 * at the registry at the moment of the step.
 *
 * Without a provider the hook does nothing: the card and its dialogs are
 * mounted on their own too, and there nothing replaces the card.
 */

import { createContext, useContext, useId, useLayoutEffect } from 'react';

/** The mounted controls that hold the card right now, by control. */
export type CardHolds = Set<string>;

const CardHoldContext = createContext<CardHolds | null>(null);

/** Give it one registry for the life of the card's host. */
export const CardHoldProvider = CardHoldContext.Provider;

/**
 * Report that the calling control holds the card: it has unsaved text, or
 * its dialog or menu is open.
 *
 * A layout effect, so that the reader, a plain effect, sees the state of the
 * same commit.
 */
export function useCardHold(held: boolean): void {
  const holds = useContext(CardHoldContext);
  const id = useId();
  useLayoutEffect(() => {
    if (holds === null || !held) return;
    holds.add(id);
    return () => {
      holds.delete(id);
    };
  }, [holds, id, held]);
}
