import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * Atomically write text to a file via a same-directory temporary file + rename.
 * Falls back to a direct write only if Windows refuses an in-place rename (EPERM/EBUSY/EXDEV).
 */
export function writeFileAtomic(path: string, data: string, options?: { mode?: number }): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
  let written = false;
  try {
    writeFileSync(temp, data, options?.mode !== undefined ? { encoding: "utf8", mode: options.mode } : "utf8");
    written = true;
    renameSync(temp, path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (written && (code === "EPERM" || code === "EBUSY" || code === "EXDEV" || code === "EACCES")) {
      try {
        unlinkSync(temp);
      } catch {
        // Best-effort cleanup of temporary file.
      }
      writeFileSync(path, data, options?.mode !== undefined ? { encoding: "utf8", mode: options.mode } : "utf8");
      return;
    }
    if (written) {
      try {
        unlinkSync(temp);
      } catch {
        // Best-effort cleanup of temporary file.
      }
    }
    throw error;
  }
}
