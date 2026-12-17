import type { Me } from "./api";

const channelName = "camelrun:session";
const caches = new Set<{ clear(): void }>();

/** Module-level lookups outlive their pages, but must never outlive their account. */
export function accountMap<K, V>() {
  const map = new Map<K, V>();
  caches.add(map);
  return map;
}

export function accountKey(me: Me) {
  return JSON.stringify([me.tenantId, me.team?.id, me.accountId ?? me.login ?? me.email]);
}

type Session = {
  controller: AbortController;
  checking?: Promise<void>;
  retry?: () => void;
  changed: (remote: boolean) => void;
  channel?: BroadcastChannel;
};
let active: Session | undefined;

function broadcast(message: string) {
  try {
    // Sign-in and invite pages don't have a signed-in shell listening yet.
    const channel = active?.channel ?? new BroadcastChannel(channelName);
    channel.postMessage(message);
    if (channel !== active?.channel) channel.close();
  } catch {
    // Storage events also work in browsers without BroadcastChannel.
  }
  try {
    localStorage.setItem(channelName, message);
  } catch {
    // A tab with both channels blocked still checks its cookie on return.
  }
}

/** Called only after a successful response that replaced the shared cookie. */
export function sessionChanged() {
  broadcast(crypto.randomUUID());
  active?.changed(false);
}

/** Attach this document's lifetime to reads, streams and update retries. */
export function accountSignal(signal?: AbortSignal | null) {
  const current = active?.controller.signal;
  if (!current) return signal;
  return signal ? AbortSignal.any([current, signal]) : current;
}

export function pendingAccountCheck() {
  active?.retry?.();
  return active?.checking;
}

/** The cookie is HttpOnly. Tabs can announce a change, but only /me establishes identity. */
export function watchAccount(me: Me, readMe: () => Promise<Me>, invalidate: () => void) {
  const key = accountKey(me);
  // Only opaque IDs go over the channel, including after a provider sign-in in another tab.
  const identity = JSON.stringify([me.tenantId, me.team?.id, me.accountId]);
  const controller = new AbortController();
  const session: Session = { controller, changed };
  active = session;

  function changed(remote: boolean) {
    if (controller.signal.aborted) return;
    controller.abort();
    caches.forEach(cache => cache.clear());
    invalidate();
    if (remote) location.reload();
  }
  function receive(message: unknown) {
    if (typeof message === "string" && message !== identity) changed(true);
  }
  function storage(event: StorageEvent) {
    if (event.key === channelName) receive(event.newValue);
  }
  try {
    session.channel = new BroadcastChannel(channelName);
    session.channel.onmessage = event => receive(event.data);
  } catch { /* Storage events still work. */ }
  window.addEventListener("storage", storage);
  broadcast(identity);

  function verify() {
    if (controller.signal.aborted || session.checking) return;
    session.retry = undefined;
    // The capture listener runs before the index, page polls and live streams.
    // Start /me before installing the barrier, so it cannot wait on itself.
    session.checking = readMe().then(current => {
      if (accountKey(current) !== key) changed(true);
    }).catch(error => {
      if (error?.status === 401 || error?.status === 403) changed(true);
      else {
        // Keep the old page through a network failure. The next read must try /me again.
        session.retry = verify;
        throw error;
      }
    }).finally(() => { session.checking = undefined; });
    // There may be no polls due on this visibility change.
    void session.checking.catch(() => {});
  }
  function onVisible() {
    if (document.visibilityState === "visible") verify();
    // A check sent before this visit may have used the old cookie.
    else if (session.checking) session.retry = verify;
  }
  function restore(event: PageTransitionEvent) {
    if (event.persisted) onVisible();
  }
  document.addEventListener("visibilitychange", onVisible, true);
  window.addEventListener("pageshow", restore);
  return () => {
    controller.abort();
    session.channel?.close();
    window.removeEventListener("storage", storage);
    document.removeEventListener("visibilitychange", onVisible, true);
    window.removeEventListener("pageshow", restore);
    if (active === session) active = undefined;
  };
}
