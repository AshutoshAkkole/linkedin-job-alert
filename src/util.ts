export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const pause = ([min, max]: [number, number]) => sleep(min + Math.random() * (max - min));

const ts = () => new Date().toLocaleString("en-IN", { hour12: false });
export const log = {
  info: (...a: unknown[]) => console.log(`[${ts()}]`, ...a),
  warn: (...a: unknown[]) => console.warn(`[${ts()}] ⚠`, ...a),
  error: (...a: unknown[]) => console.error(`[${ts()}] ✖`, ...a),
};

/** Lowercase, collapse punctuation and spaces: for fingerprints and keyword checks. */
export const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9+#.]+/g, " ").trim();

export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Run `fn` over `items` with at most `limit` calls in flight. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}
