import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { checkRelativePath, modeError } from "../contracts/index.js";
import type { ModeErrorCode } from "../contracts/index.js";

export const missing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";
// Permission failures (EACCES/EPERM) as a skip reason for `entry`; null for every other error, which must still propagate.
export const denied = (error: unknown, entry: string): string | null => {
  if (!(error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM"))) return null;
  const at = "path" in error && typeof error.path === "string" && error.path !== entry ? ` at ${error.path}` : "";
  return `Permission denied (${error.code})${at}; skipped`;
};
export const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
export const hashPattern = /^[0-9a-f]{64}$/;
export const commitPattern = /^[0-9a-f]{40}$/;

export const requireValue = (condition: unknown, code: ModeErrorCode, message: string,
  details: Readonly<Record<string, unknown>> = {}): void => {
  if (!condition) throw modeError(code, message, details);
};

export const within = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return !rel || !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
};

export const absolute = (path: string): string => {
  requireValue(isAbsolute(path), "E_PATH", "Expected an explicit absolute path", { path });
  return resolve(path);
};

// Process-lifetime memo of path checks that SUCCEEDED, so a tree walk does not re-lstat/re-realpath the same ancestors
// for every file (realpath alone is one readlink per component, i.e. O(depth^2) syscalls per file; ~44k per hook run).
// Trade-off, deliberately limited to one process (a hook lives 1-3s): once a prefix has been seen as a real,
// non-symlink entry, a later swap of that prefix for a symlink *within the same process* is not noticed; every new
// process re-verifies from scratch. Failures and missing entries are never cached (a missing path may be created next).
const verifiedSteps = new Map<string, Promise<string>>();
const verifiedPaths = new Map<string, Promise<string>>();
export const clearSafePathCache = (): void => { verifiedSteps.clear(); verifiedPaths.clear(); };

const memoOk = (memo: Map<string, Promise<string>>, key: string, compute: () => Promise<string>): Promise<string> => {
  const hit = memo.get(key);
  if (hit) return hit;
  const pending = compute();
  memo.set(key, pending);
  pending.catch(() => { if (memo.get(key) === pending) memo.delete(key); });
  return pending;
};

const verifiedStep = (next: string): Promise<string> => memoOk(verifiedSteps, next, async () => {
  const info = await lstat(next);
  requireValue(!info.isSymbolicLink(), "E_PATH", "Symlink path is not allowed", { path: next });
  return await realpath(next);
});

const walkSafe = async (target: string, allowMissing: boolean): Promise<string> => {
  const root = parse(target).root;
  const walked = await target.slice(root.length).split(sep).filter(Boolean).reduce(async (pending, part) => {
    const parent = await pending;
    const next = join(parent, part);
    try { return await verifiedStep(next); }
    catch (error) { if (!allowMissing || !missing(error)) throw error; }
    return next;
  }, Promise.resolve(root));
  try { return await realpath(walked); }
  catch (error) { if (allowMissing && missing(error)) return walked; throw error; }
};

export const safePath = async (path: string, allowMissing = false): Promise<string> => {
  const target = absolute(path);
  // Only the strict form is memoized as a whole: a missing-tolerant call must re-observe what exists.
  return allowMissing ? walkSafe(target, true) : memoOk(verifiedPaths, target, () => walkSafe(target, false));
};

export const childPath = (root: string, path: string, allowRoot = false): string => {
  checkRelativePath(path, allowRoot);
  const child = resolve(root, path);
  requireValue(within(root, child), "E_PATH", "Path escapes its resource root", { path });
  return child;
};

export const ensureDirectory = async (path: string): Promise<string> => {
  const target = await safePath(path, true);
  await mkdir(target, { recursive: true, mode: 0o700 });
  await safePath(target);
  requireValue((await lstat(target)).isDirectory(), "E_PATH", "Expected a directory", { path });
  return target;
};

export const regularBytes = async (path: string, limit: number): Promise<{ readonly bytes: Buffer; readonly executable: boolean }> => {
  await safePath(dirname(path));
  requireValue((await lstat(path)).isFile(), "E_PATH", "Expected a regular resource file", { path });
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const before = await handle.stat();
    requireValue(before.isFile(), "E_PATH", "Expected a regular resource file", { path });
    requireValue(before.size <= limit, "E_LIMIT", "File exceeds byte limit", { path, limit });
    const bytes = await handle.readFile();
    const after = await handle.stat();
    requireValue(bytes.length <= limit, "E_LIMIT", "File exceeds byte limit", { path, limit });
    requireValue(before.size === after.size && before.ino === after.ino && before.dev === after.dev
      && (before.mode & 0o111) === (after.mode & 0o111), "E_INTEGRITY", "File changed while reading", { path });
    return { bytes, executable: (after.mode & 0o111) !== 0 };
  } finally { await handle.close(); }
};

export const utf8 = (bytes: Uint8Array): string => {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw modeError("E_INTEGRITY", "Resource contains invalid UTF-8"); }
};

export const exists = async (path: string): Promise<boolean> => {
  try { await lstat(path); return true; }
  catch (error) { if (missing(error)) return false; throw error; }
};

export const removeTemporary = async (path: string): Promise<void> => {
  // Only tool-created staging directories reach this cleanup; never follow links.
  const writable = async (directory: string): Promise<void> => {
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return;
    await chmod(directory, 0o700);
    await (await readdir(directory)).reduce(async (pending, name) => {
      await pending;
      await writable(join(directory, name));
    }, Promise.resolve());
  };
  if (!await exists(path)) return;
  await writable(path);
  await rm(path, { recursive: true, force: true });
};
