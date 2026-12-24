/**
 * sk-1272 — does the open card hold text the server does not have yet?
 *
 * After a review mark the card may be replaced by the next one on its own
 * (`useNextAfterReview.ts`), and typed text must not go with it. The text
 * lives in the local state of each form, so every form reports its own with
 * {@link useUnsavedText}, and the column that replaces the card looks at the
 * registry at the moment of the step.
 *
 * Without a provider the hook does nothing: the card is mounted on its own
 * too, and there nothing replaces it.
 */

import { createContext, useContext, useId, useLayoutEffect } from 'react';

/** The mounted fields that hold unsaved text right now, by field. */
export type UnsavedTextRegistry = Set<string>;

const RegistryContext = createContext<UnsavedTextRegistry | null>(null);

/** Give it one registry for the life of the card's host. */
export const UnsavedTextProvider = RegistryContext.Provider;

/**
 * Report that the calling field holds text that would be lost with it.
 *
 * A layout effect, so that the reader, a plain effect, sees the text of the
 * same commit.
 */
export function useUnsavedText(unsaved: boolean): void {
  const registry = useContext(RegistryContext);
  const id = useId();
  useLayoutEffect(() => {
    if (registry === null || !unsaved) return;
    registry.add(id);
    return () => {
      registry.delete(id);
    };
  }, [registry, id, unsaved]);
}
