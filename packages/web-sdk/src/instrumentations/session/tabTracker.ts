import { type Config, genShortID } from '@grafana/faro-core';
import type { InternalMetas } from '@grafana/faro-core/internal';

// A new window can inherit a snapshot of the opener's sessionStorage. Keep the
// live ID in memory and only pass it to the next document during navigation.
export function trackTabId({ app, globalObjectKey }: Config, internal: InternalMetas): () => void {
  const key = 'com.grafana.faro.tab:' + JSON.stringify([globalObjectKey, app.name, app.namespace, app.environment]);
  let current: { sessionId: string; tabId: string } | undefined;

  function takeHandoff() {
    try {
      const raw = window.sessionStorage.getItem(key);
      if (raw) {
        window.sessionStorage.removeItem(key);
        // A popup can copy even a pending handoff. Only the next document in
        // this window can identify the outgoing history entry on activation.
        const { sessionId, tabId, entryId } = JSON.parse(raw);
        const fromId = window.navigation?.activation?.from?.id;
        if (!fromId || fromId !== entryId) {
          return;
        }
        if (typeof sessionId === 'string' && typeof tabId === 'string' && /^[a-zA-Z0-9]{10}$/.test(tabId)) {
          current = { sessionId, tabId };
        }
      }
    } catch {
      // Disabled storage or a malformed handoff only costs continuity.
    }
  }

  function saveHandoff() {
    if (current) {
      try {
        const entryId = window.navigation?.currentEntry?.id;
        if (entryId) {
          window.sessionStorage.setItem(key, JSON.stringify({ ...current, entryId }));
        }
      } catch {
        // The next document will generate a fresh ID.
      }
    }
  }

  function onPageShow(event: PageTransitionEvent) {
    if (event.persisted) {
      takeHandoff();
    }
  }

  takeHandoff();
  window.addEventListener('pagehide', saveHandoff, true);
  window.addEventListener('pageshow', onPageShow, true);
  internal.captureSession = (session) => {
    if (!session.id || session.attributes?.['tab_id'] !== undefined) {
      return session;
    }
    if (current?.sessionId !== session.id) {
      current = { sessionId: session.id, tabId: genShortID() };
    }
    return { ...session, attributes: { ...session.attributes, tab_id: current.tabId } };
  };

  return () => {
    delete internal.captureSession;
    window.removeEventListener('pagehide', saveHandoff, true);
    window.removeEventListener('pageshow', onPageShow, true);
  };
}
