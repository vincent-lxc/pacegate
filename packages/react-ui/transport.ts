export type HarnessApiFn = <T = unknown>(
  path: string,
  init?: RequestInit & { background?: boolean; timeoutMs?: number },
) => Promise<T>;

export interface HarnessUiHostBinding {
  api?: HarnessApiFn;
  activeLocale?: () => string;
  subscribeLocale?: (cb: () => void) => () => void;
}

let customApi: HarnessApiFn | null = null;
let fallbackLocale = "en";
const fallbackListeners = new Set<() => void>();

let localeGetter: () => string = () => fallbackLocale;
let localeSubscriber: (cb: () => void) => () => void = (cb) => {
  fallbackListeners.add(cb);
  return () => fallbackListeners.delete(cb);
};

async function defaultFetchApi<T = unknown>(
  path: string,
  init?: RequestInit & { background?: boolean; timeoutMs?: number },
): Promise<T> {
  const { timeoutMs, background: _bg, headers, ...rest } = init ?? {};
  const mergedHeaders = new Headers(headers ?? { "content-type": "application/json" });
  const res = await fetch(path, {
    ...rest,
    headers: mergedHeaders,
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : {};
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return data as T;
}

export function configureHarnessUi(binding: HarnessUiHostBinding): void {
  if (binding.api) customApi = binding.api;
  if (binding.activeLocale) localeGetter = binding.activeLocale;
  if (binding.subscribeLocale) localeSubscriber = binding.subscribeLocale;
}

export function resetHarnessUiForTest(): void {
  customApi = null;
  fallbackLocale = "en";
  localeGetter = () => fallbackLocale;
  localeSubscriber = (cb) => {
    fallbackListeners.add(cb);
    return () => fallbackListeners.delete(cb);
  };
  for (const l of fallbackListeners) l();
}

export function setHarnessLocale(tag: string): void {
  fallbackLocale = tag;
  for (const l of fallbackListeners) l();
}

export function activeHarnessLocale(): string {
  return localeGetter();
}

export function subscribeHarnessLocale(cb: () => void): () => void {
  return localeSubscriber(cb);
}

export function harnessApi<T = unknown>(
  path: string,
  init?: RequestInit & { background?: boolean; timeoutMs?: number },
): Promise<T> {
  return (customApi ?? defaultFetchApi)<T>(path, init);
}
