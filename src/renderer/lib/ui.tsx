import { createContext, useContext } from 'react';

export type ToastTone = 'info' | 'success' | 'error';

/**
 * Cross-view UI services owned by `App`:
 *  - overlay bookkeeping, so the shell can hide the native `WebContentsView`
 *    whenever a modal is on screen (the view is always painted above the DOM),
 *  - lightweight transient notifications.
 */
export interface UiApi {
  openOverlay(id: string): void;
  closeOverlay(id: string): void;
  notify(message: string, tone?: ToastTone): void;
}

const noop = (): void => {
  /* replaced by App's provider */
};

export const UiContext = createContext<UiApi>({
  openOverlay: noop,
  closeOverlay: noop,
  notify: noop,
});

export function useUi(): UiApi {
  return useContext(UiContext);
}
