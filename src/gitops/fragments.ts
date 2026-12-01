/**
 * `soulInclude` fragments: shared soul text kept once in `fragments/<name>.md`
 * and appended to a persona's soul when the bundle is built. Resolution happens
 * at bundle time only; the runtime never sees the key.
 *
 * A fragment is plain text: no nesting, at most FRAGMENT_MAX_BYTES, not empty,
 * and it must not end inside an open code fence (anything after it, such as the
 * next fragment, would then not be read).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { endsInOpenFence } from "../soul/proactive";

export const FRAGMENT_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const FRAGMENT_MAX_BYTES = 65536;

/** Every fragment of a repository, by name, validated. */
export function readFragments(repo: string): Map<string, string> {
  const dir = join(repo, "fragments");
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const file of readdirSync(dir).sort()) {
    const name = file.slice(0, -3);
    if (!file.endsWith(".md") || !FRAGMENT_NAME_RE.test(name) || !statSync(join(dir, file)).isFile()) continue;
    const text = readFileSync(join(dir, file), "utf8");
    if (Buffer.byteLength(text) > FRAGMENT_MAX_BYTES) throw new Error(`fragment '${name}': is larger than ${FRAGMENT_MAX_BYTES} bytes`);
    if (text.trim() === "") throw new Error(`fragment '${name}': is empty`);
    if (endsInOpenFence(text)) throw new Error(`fragment '${name}': ends inside an open code fence`);
    out.set(name, text);
  }
  return out;
}

/** The authored soul followed by each named fragment, in listed order. Throws a message naming the persona. */
export function includeFragments(persona: string, soul: unknown, include: unknown, fragments: Map<string, string>): string {
  if (!Array.isArray(include)) throw new Error(`persona '${persona}': soulInclude must be a list of fragment names`);
  if (typeof soul !== "string") throw new Error(`persona '${persona}': soul must be a string to use soulInclude`);
  const seen = new Set<string>();
  let out = soul.trimEnd();
  for (const n of include) {
    if (typeof n !== "string" || !FRAGMENT_NAME_RE.test(n)) {
      throw new Error(`persona '${persona}': soulInclude entries are fragment names matching ${FRAGMENT_NAME_RE.source}`);
    }
    if (seen.has(n)) throw new Error(`persona '${persona}': soulInclude lists '${n}' twice`);
    seen.add(n);
    const text = fragments.get(n);
    if (text === undefined) throw new Error(`persona '${persona}': soulInclude names fragment '${n}', but this repository has no fragments/${n}.md`);
    out += `\n\n${text.trimEnd()}`;
  }
  return `${out}\n`;
}

/** One warning per fragment that no persona includes. */
export function unusedFragmentWarnings(fragments: Map<string, string>, used: Set<string>): string[] {
  return [...fragments.keys()].filter((n) => !used.has(n)).map((n) => `fragment '${n}' is not included by any persona`);
}
