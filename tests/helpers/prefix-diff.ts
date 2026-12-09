/**
 * Compares two raw Messages API request bodies by what the provider's prompt
 * cache matches: the tool list, then the system blocks, then the messages. Used
 * by the channel session integration case and its unit-level companion.
 */

export interface RawBody {
  tools?: Array<{ name: string }>;
  system?: Array<{ type?: string; text?: string; cache_control?: unknown }> | string;
  messages: Array<{ role: string; content: unknown }>;
}

/** The CLI's billing header is system block 0: its `cch` value is a per-request hash. The provider's cache ignores it (measured), so the comparison masks it. */
const BILLING = /^x-anthropic-billing-header:/;
const maskCch = (text: string): string => text.replace(/cch=[0-9a-f]+/, "cch=*");

export const stripCacheControl = (x: unknown): unknown =>
  Array.isArray(x)
    ? x.map(stripCacheControl)
    : x && typeof x === "object"
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).filter(([k]) => k !== "cache_control").map(([k, v]) => [k, stripCacheControl(v)]))
      : x;

const systemBlocks = (b: RawBody): Array<{ text: string; cache: boolean }> =>
  typeof b.system === "string"
    ? [{ text: b.system, cache: false }]
    : (b.system ?? []).map((s) => ({ text: BILLING.test(s.text ?? "") ? maskCch(s.text ?? "") : (s.text ?? ""), cache: !!s.cache_control }));

/** Where the request marks cache breakpoints: system blocks by index, messages by index and block. */
export function cacheMarks(b: RawBody): string[] {
  const out: string[] = [];
  if (Array.isArray(b.system)) b.system.forEach((s, i) => s.cache_control && out.push(`system.${i}`));
  b.messages.forEach((m, i) => {
    if (Array.isArray(m.content)) (m.content as Array<{ cache_control?: unknown }>).forEach((c, j) => c.cache_control && out.push(`messages.${i}.${j}`));
  });
  return out;
}

function firstLineDiff(a: string, b: string): string {
  const x = a.split("\n"), y = b.split("\n");
  let i = 0;
  while (i < x.length && i < y.length && x[i] === y[i]) i++;
  const show = (l: string[]) => JSON.stringify(l.slice(i, i + 3).join("\n").slice(0, 240));
  return `first difference at line ${i + 1}: ${show(x)} vs ${show(y)}`;
}

/** What differs in the tool list and the system prompt of two requests, as readable lines. Empty means byte-identical (billing hash masked). */
export function prefixDiff(a: RawBody, b: RawBody): string[] {
  const out: string[] = [];
  const ta = JSON.stringify(a.tools ?? []), tb = JSON.stringify(b.tools ?? []);
  if (ta !== tb) {
    const na = (a.tools ?? []).map((t) => t.name), nb = (b.tools ?? []).map((t) => t.name);
    out.push(`tools differ: ${na.length} vs ${nb.length}; only first: [${na.filter((n) => !nb.includes(n))}]; only second: [${nb.filter((n) => !na.includes(n))}]`);
  }
  const sa = systemBlocks(a), sb = systemBlocks(b);
  if (sa.length !== sb.length) out.push(`system block count ${sa.length} vs ${sb.length}`);
  for (let i = 0; i < Math.min(sa.length, sb.length); i++) {
    if (sa[i]!.text !== sb[i]!.text) out.push(`system block ${i} differs (${sa[i]!.text.length} vs ${sb[i]!.text.length} chars): ${firstLineDiff(sa[i]!.text, sb[i]!.text)}`);
  }
  return out;
}

/** How many leading messages of `prev` are the leading messages of `next` (cache_control ignored). */
export function sharedMessagePrefix(prev: RawBody, next: RawBody): number {
  let k = 0;
  while (k < prev.messages.length && k < next.messages.length && JSON.stringify(stripCacheControl(prev.messages[k])) === JSON.stringify(stripCacheControl(next.messages[k]))) k++;
  return k;
}
