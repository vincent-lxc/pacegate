import { useSyncExternalStore } from "react";
import en from "./locales/en.json";
import zh from "./locales/zh.json";
import { activeHarnessLocale, subscribeHarnessLocale } from "./transport";

export type LifecycleLocaleKey = keyof typeof en;
type LifecycleLocalePack = Record<LifecycleLocaleKey, string>;

const EN_PACK: LifecycleLocalePack = en;
const ZH_PACK: LifecycleLocalePack = zh;

function packFor(tag: string): LifecycleLocalePack {
  return tag.trim().toLowerCase().startsWith("zh") ? ZH_PACK : EN_PACK;
}

/** Subscribes React views to live host UI locale changes without modifying host locale bundles. */
export function useLifecycleLocale(): string {
  return useSyncExternalStore(subscribeHarnessLocale, activeHarnessLocale, () => "en");
}

export function tLifecycle(key: LifecycleLocaleKey, params?: Record<string, string | number>): string {
  const template = packFor(activeHarnessLocale())[key] ?? EN_PACK[key] ?? String(key);
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : `{${name}}`,
  );
}
