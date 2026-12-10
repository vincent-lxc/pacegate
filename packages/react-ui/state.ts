import { useEffect, useSyncExternalStore } from "react";
import type { SessionLifecycleDecision, ThreadLifecycleSnapshot } from "../shared/contracts";
import { fetchLifecycleState, setBotLifecycleEnabled } from "./api";

const snapshots = new Map<string, ThreadLifecycleSnapshot>();
const lastHydrateAttempt = new Map<string, number>();
const inFlight = new Map<string, Promise<void>>();
const botEnabledMap = new Map<string, boolean>();
const botHydrateAttempt = new Map<string, number>();
const botInFlight = new Map<string, Promise<void>>();
const botSavingSet = new Set<string>();
const listeners = new Set<() => void>();

const HYDRATE_TTL_MS = 30_000;

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getThreadLifecycleSnapshot(threadId: string | undefined): ThreadLifecycleSnapshot | null {
  if (!threadId) return null;
  return snapshots.get(threadId) ?? null;
}

export function setThreadLifecycleSnapshot(snapshot: ThreadLifecycleSnapshot): void {
  snapshots.set(snapshot.threadId, snapshot);
  lastHydrateAttempt.set(snapshot.threadId, Date.now());
  notify();
}

/** Applies SSE `lifecycle.state`, `lifecycle.decision`, and `lifecycle.bot_toggle` runtime events into client state. */
export function applyLifecycleRuntimeEvent(event: {
  type?: string;
  threadId?: string;
  snapshot?: unknown;
  decision?: unknown;
  botId?: unknown;
  botEnabled?: unknown;
}): boolean {
  if (!event || typeof event !== "object") return false;
  if (event.type === "lifecycle.state" && event.snapshot && typeof event.snapshot === "object") {
    const snap = event.snapshot as ThreadLifecycleSnapshot;
    if (typeof snap.threadId === "string" && typeof snap.phase === "string") {
      setThreadLifecycleSnapshot(snap);
      return true;
    }
    return false;
  }
  if (event.type === "lifecycle.decision" && typeof event.threadId === "string" && event.decision && typeof event.decision === "object") {
    const prev = snapshots.get(event.threadId);
    if (prev) {
      snapshots.set(event.threadId, {
        ...prev,
        lastDecision: event.decision as SessionLifecycleDecision,
      });
      notify();
    }
    return true;
  }
  if (event.type === "lifecycle.bot_toggle" && typeof event.botId === "string" && typeof event.botEnabled === "boolean") {
    setBotLifecycleEnabledLocal(event.botId, event.botEnabled);
    return true;
  }
  return false;
}

export function getBotLifecycleEnabled(botId?: string): boolean {
  if (!botId) return true;
  return botEnabledMap.get(botId) ?? true;
}

export function isBotLifecycleSaving(botId?: string): boolean {
  if (!botId) return false;
  return botSavingSet.has(botId);
}

export function setBotLifecycleEnabledLocal(botId: string, enabled: boolean): void {
  if (!botId) return;
  if (enabled) {
    botEnabledMap.delete(botId);
  } else {
    botEnabledMap.set(botId, false);
  }
  botHydrateAttempt.set(botId, Date.now());
  notify();
}

export async function hydrateBotLifecycleEnabled(
  botId: string,
  threadId?: string,
  force = false,
): Promise<void> {
  if (!botId) return;
  const now = Date.now();
  if (!force && now - (botHydrateAttempt.get(botId) ?? 0) < HYDRATE_TTL_MS) {
    return;
  }
  const existing = botInFlight.get(botId);
  if (existing) return existing;

  botHydrateAttempt.set(botId, now);
  const task = fetchLifecycleState(threadId, { background: true, botId })
    .then((res) => {
      if (typeof res?.botEnabled === "boolean") {
        setBotLifecycleEnabledLocal(botId, res.botEnabled);
      }
      if (res?.snapshot && threadId) {
        snapshots.set(threadId, res.snapshot);
        notify();
      }
    })
    .catch(() => {})
    .finally(() => {
      botInFlight.delete(botId);
    });
  botInFlight.set(botId, task);
  return task;
}

export async function toggleBotLifecycleEnabled(
  botId: string,
  nextEnabled: boolean,
  threadId?: string,
): Promise<boolean> {
  if (!botId || botSavingSet.has(botId)) return getBotLifecycleEnabled(botId);
  const previous = getBotLifecycleEnabled(botId);
  botSavingSet.add(botId);
  setBotLifecycleEnabledLocal(botId, nextEnabled);
  try {
    const res = await setBotLifecycleEnabled(botId, nextEnabled, threadId);
    const resolved = typeof res?.botEnabled === "boolean" ? res.botEnabled : nextEnabled;
    setBotLifecycleEnabledLocal(botId, resolved);
    return resolved;
  } catch {
    setBotLifecycleEnabledLocal(botId, previous);
    return previous;
  } finally {
    botSavingSet.delete(botId);
    notify();
  }
}

export function useBotLifecycleEnabled(
  botId: string | undefined,
  threadId?: string,
  options?: { hydrate?: boolean },
): { enabled: boolean; saving: boolean } {
  const enabled = useSyncExternalStore(
    subscribe,
    () => getBotLifecycleEnabled(botId),
    () => getBotLifecycleEnabled(botId),
  );
  const saving = useSyncExternalStore(
    subscribe,
    () => isBotLifecycleSaving(botId),
    () => isBotLifecycleSaving(botId),
  );
  const hydrate = options?.hydrate !== false;
  useEffect(() => {
    if (!hydrate || !botId) return;
    void hydrateBotLifecycleEnabled(botId, threadId);
  }, [hydrate, botId, threadId]);
  return { enabled, saving };
}

export async function hydrateThreadLifecycle(threadId: string, force = false): Promise<void> {
  if (!threadId) return;
  const now = Date.now();
  if (!force && now - (lastHydrateAttempt.get(threadId) ?? 0) < HYDRATE_TTL_MS) {
    return;
  }
  const existing = inFlight.get(threadId);
  if (existing) return existing;

  lastHydrateAttempt.set(threadId, now);
  const task = fetchLifecycleState(threadId, { background: true })
    .then((res) => {
      let changed = false;
      if (res?.botId && typeof res.botEnabled === "boolean") {
        if (res.botEnabled) {
          botEnabledMap.delete(res.botId);
        } else {
          botEnabledMap.set(res.botId, false);
        }
        botHydrateAttempt.set(res.botId, Date.now());
        changed = true;
      }
      if (res?.snapshot) {
        snapshots.set(threadId, res.snapshot);
        changed = true;
      }
      if (changed) notify();
    })
    .catch(() => {})
    .finally(() => {
      inFlight.delete(threadId);
    });
  inFlight.set(threadId, task);
  return task;
}

export function useThreadLifecycle(
  threadId: string | undefined,
  options?: { hydrate?: boolean },
): ThreadLifecycleSnapshot | null {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => getThreadLifecycleSnapshot(threadId),
    () => null,
  );
  const hydrate = options?.hydrate !== false;
  useEffect(() => {
    if (!hydrate || !threadId) return;
    void hydrateThreadLifecycle(threadId);
  }, [hydrate, threadId]);
  return snapshot;
}

export function resetLifecycleClientStateForTest(): void {
  snapshots.clear();
  lastHydrateAttempt.clear();
  inFlight.clear();
  botEnabledMap.clear();
  botHydrateAttempt.clear();
  botInFlight.clear();
  botSavingSet.clear();
  notify();
}
