import { existsSync, readFileSync } from "node:fs";
import { lockfileV2Schema } from "./manifest-schema";

/**
 * True when the lock at `lockPath` is a version 2 lock. A version 2 lock is
 * written only by `slaude lock`, so every other writer must leave it as it is.
 * A missing, unreadable or version 1 lock is not version 2.
 */
export function isV2Lock(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  try {
    return lockfileV2Schema.safeParse(JSON.parse(readFileSync(lockPath, "utf8"))).success;
  } catch {
    return false;
  }
}
