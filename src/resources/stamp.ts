import type { BigIntStats } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { LIMITS, parseJson, sha256 } from "../contracts/index.js";
import type { Kind, TreeEntry } from "../contracts/index.js";
import { compare, regularBytes, safePath } from "./fs.js";
import { limited } from "./limit.js";
import { snapshotLocal, treeDigest, validateEntries } from "./tree.js";
import type { FileData, Snapshot } from "./tree.js";

// A tree stamp lets an unchanged tree skip the read+hash pass: "this exact stat signature hashed to this tree digest".
//
// Why stat metadata is a sound proof here: every entry contributes (size, mtime ns, ctime ns, inode, mode). ctime cannot
// be set from user space (utimes only moves mtime) and moves on every content write, chmod, rename or unlink, so a tree
// whose signature matches was not written since the stamp. Trees edited within the last few seconds are never stamped
// (coarse-timestamp / same-tick writes). The stamp itself is re-validated structurally (entries must hash to the stamped
// digest) and the resource entry file is always re-read and re-hashed. The cache is advisory: deleting it, or setting
// MODECK_NO_CACHE=1, only costs time. Threat model is unchanged from the store itself: the same uid can already rewrite
// both the cache and the state directory.
const STAMP_VERSION = 1;
const QUIET_MS = 2_000;
const MAX_STAMP_BYTES = 4_194_304;
const MAX_STAMP_FILES = 256;
const ENTRY_FILES = ["SKILL.md", "content.md"];

type Stamp = { readonly v: number; readonly kind: Kind; readonly root: string; readonly sig: string;
  readonly treeDigest: string; readonly entries: readonly TreeEntry[] };

export const cacheDirectory = (): string | null => {
  if (process.env.MODECK_NO_CACHE === "1") return null;
  const configured = process.env.MODECK_CACHE;
  const base = configured ? configured : join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "modeck");
  return isAbsolute(base) ? join(base, "trees") : null;
};

const row = (path: string, info: BigIntStats): string =>
  [path, info.mode, info.size, info.mtimeNs, info.ctimeNs, info.ino, info.dev].join("\0");

// null = this tree cannot be signed (symlink, odd entry, limits, a race): the caller falls back to the full read.
const signature = async (root: string): Promise<{ readonly sig: string; readonly newest: number } | null> => {
  const io = limited(16);
  const rows: string[] = [];
  const counters = { entries: 0, newest: 0 };
  const note = (path: string, info: BigIntStats): void => {
    rows.push(row(path, info));
    counters.newest = Math.max(counters.newest, Number(info.mtimeNs / 1_000_000n), Number(info.ctimeNs / 1_000_000n));
  };
  const visit = async (relative: string, depth: number): Promise<boolean> => {
    if (depth > LIMITS.scanDepth) return false;
    const directory = relative ? join(root, relative) : root;
    const names = (await io(() => readdir(directory))).filter(name => name.toLowerCase() !== ".git");
    counters.entries += names.length;
    if (counters.entries > LIMITS.treeEntries) return false;
    const results = await Promise.all(names.map(async name => {
      const path = relative ? `${relative}/${name}` : name;
      const info = await io(() => lstat(join(root, path), { bigint: true }));
      if (info.isSymbolicLink()) return false;
      note(path, info);
      return info.isDirectory() ? visit(path, depth + 1) : info.isFile();
    }));
    return results.every(Boolean);
  };
  try {
    const top = await lstat(root, { bigint: true });
    if (!top.isDirectory()) return null;
    note(".", top);
    if (!await visit("", 0)) return null;
    return { sig: sha256(Buffer.from(`modeck-stamp-v${STAMP_VERSION}\n${root}\n${[...rows].sort(compare).join("\n")}`)),
      newest: counters.newest };
  } catch { return null; }
};

const stampFile = (dir: string, kind: Kind, root: string): string =>
  join(dir, `${sha256(Buffer.from(`${kind}\0${root}`)).slice(0, 40)}.json`);

const loadStamp = async (file: string, kind: Kind, root: string, sig: string): Promise<Stamp | null> => {
  try {
    if ((await stat(file)).size > MAX_STAMP_BYTES) return null;
    const value = parseJson(await readFile(file, "utf8")) as Partial<Stamp>;
    if (value.v !== STAMP_VERSION || value.kind !== kind || value.root !== root || value.sig !== sig
      || typeof value.treeDigest !== "string" || !Array.isArray(value.entries)) return null;
    validateEntries(value.entries);
    return treeDigest(value.entries) === value.treeDigest ? value as Stamp : null;
  } catch { return null; }
};

const prune = async (dir: string): Promise<void> => {
  const names = (await readdir(dir)).filter(name => name.endsWith(".json"));
  if (names.length <= MAX_STAMP_FILES) return;
  const dated = await Promise.all(names.map(async name => ({ name, at: (await stat(join(dir, name))).mtimeMs })));
  await Promise.all(dated.sort((a, b) => a.at - b.at).slice(0, names.length - MAX_STAMP_FILES / 2)
    .map(item => rm(join(dir, item.name), { force: true })));
};

const saveStamp = async (dir: string, file: string, stamp: Stamp): Promise<void> => {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(stamp), { mode: 0o600 });
    await rename(temporary, file);
    await prune(dir);
  } catch { /* advisory cache: a failed write only costs the next run time */ }
};

const entryFiles = async (root: string, entries: readonly TreeEntry[]): Promise<ReadonlyMap<string, FileData> | null> => {
  const wanted = entries.filter(entry => entry.kind === "file" && ENTRY_FILES.includes(entry.path));
  try {
    const read = await Promise.all(wanted.map(async entry => {
      const file = await regularBytes(join(root, entry.path), entry.path === "SKILL.md" ? LIMITS.textFileBytes : LIMITS.fileBytes);
      return entry.kind === "file" && sha256(file.bytes) === entry.digest && file.bytes.length === entry.bytes
        && file.executable === entry.executable ? { path: entry.path, ...file } : null;
    }));
    return read.every(item => item !== null) ? new Map(read.map(item => [item!.path, item!])) : null;
  } catch { return null; }
};

// snapshotLocal with a stat-verified shortcut for skill trees. A hit returns a partial snapshot (see Snapshot.load).
export const snapshotCached = async (root: string, kind: Kind): Promise<Snapshot> => {
  const dir = kind === "skill" ? cacheDirectory() : null;
  if (!dir) return snapshotLocal(root, kind);
  await safePath(root);
  // Signed before the read: a write racing the read can only make the stamp stale (a miss later), never wrongly fresh.
  const signed = await signature(root);
  if (!signed) return snapshotLocal(root, kind);
  const file = stampFile(dir, kind, root);
  const stamp = await loadStamp(file, kind, root, signed.sig);
  const files = stamp ? await entryFiles(root, stamp.entries) : null;
  if (stamp && files) return { entries: stamp.entries, files, treeDigest: stamp.treeDigest, load: () => snapshotLocal(root, kind) };
  const fresh = await snapshotLocal(root, kind);
  if (Date.now() - signed.newest > QUIET_MS) {
    await saveStamp(dir, file, { v: STAMP_VERSION, kind, root, sig: signed.sig, treeDigest: fresh.treeDigest, entries: fresh.entries });
  }
  return fresh;
};
