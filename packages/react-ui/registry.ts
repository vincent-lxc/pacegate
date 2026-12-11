import { useEffect, useSyncExternalStore } from "react";
import type { FeatureEvalAssignment, FeatureEvalRating, FeatureEvalRegistration } from "../shared/contracts";
import { fetchFeatureEvalAssignments } from "./api";

const registrations = new Map<string, FeatureEvalRegistration>();
const assignments = new Map<string, FeatureEvalAssignment>();
const listeners = new Set<() => void>();

let lastFetchedAt = 0;
let inFlight: Promise<FeatureEvalAssignment[]> | null = null;
const ASSIGNMENTS_TTL_MS = 60_000;
const EMPTY_ASSIGNMENTS_TTL_MS = 5_000;

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Registers a feature's evaluation quick tags and context collector with the generic eval UI. */
export function registerFeatureEval(registration: FeatureEvalRegistration): void {
  registrations.set(registration.featureKey, registration);
}

export function getFeatureEvalRegistration(featureKey: string): FeatureEvalRegistration | undefined {
  return registrations.get(featureKey);
}

/** Resolves quick tag keys for the active rating, falling back to flat `quickTags` for legacy registrations. */
export function resolveFeatureEvalQuickTags(
  registration: FeatureEvalRegistration | undefined,
  rating: FeatureEvalRating,
): readonly string[] {
  if (!registration) return [];
  const grouped = registration.quickTagsByRating?.[rating];
  if (grouped !== undefined) return grouped;
  return registration.quickTags;
}

export function setFeatureEvalAssignments(items: readonly FeatureEvalAssignment[]): void {
  assignments.clear();
  for (const item of items) {
    assignments.set(item.featureKey, item);
  }
  lastFetchedAt = Date.now();
  notify();
}

export async function loadFeatureEvalAssignments(force = false): Promise<FeatureEvalAssignment[]> {
  const now = Date.now();
  const ttl = assignments.size > 0 ? ASSIGNMENTS_TTL_MS : EMPTY_ASSIGNMENTS_TTL_MS;
  if (!force && now - lastFetchedAt < ttl) {
    return [...assignments.values()];
  }
  if (inFlight && !force) return inFlight;

  lastFetchedAt = now;
  const req = fetchFeatureEvalAssignments(force)
    .then((items) => {
      assignments.clear();
      for (const item of items) assignments.set(item.featureKey, item);
      lastFetchedAt = Date.now();
      notify();
      return items;
    })
    .catch(() => [...assignments.values()])
    .finally(() => {
      if (inFlight === req) inFlight = null;
    });
  inFlight = req;
  return req;
}

export function getFeatureEvalAssignment(featureKey: string): FeatureEvalAssignment | null {
  return assignments.get(featureKey) ?? null;
}

/** Returns null unless this signed-in account has the feature's `evalMode` explicitly enabled by Admin. */
export function useFeatureEvalAssignment(
  featureKey: string,
  options?: { autoLoad?: boolean },
): FeatureEvalAssignment | null {
  const item = useSyncExternalStore(
    subscribe,
    () => getFeatureEvalAssignment(featureKey),
    () => null,
  );
  const autoLoad = options?.autoLoad !== false;
  useEffect(() => {
    if (!autoLoad) return;
    void loadFeatureEvalAssignments(false);
  }, [autoLoad, featureKey]);
  return item;
}

export function resetFeatureEvalRegistryForTest(): void {
  assignments.clear();
  lastFetchedAt = 0;
  inFlight = null;
  notify();
}
