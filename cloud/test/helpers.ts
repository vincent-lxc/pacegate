export const POLICIES_NONE: Record<string, string> = {};

export function mockKvStore(initial: Record<string, string>): KVNamespace {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get: async (key: string, type?: string) => {
      const val = map.get(key) ?? null;
      if (val === null) return null;
      if (type === "json") return JSON.parse(val);
      return val;
    },
    put: async (key: string, value: string) => {
      map.set(key, String(value));
    },
  } as unknown as KVNamespace;
}
