import { execFile } from "node:child_process";
import { constants } from "node:fs";
import type { Dirent } from "node:fs";
import { access, lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { checkRelativePath, LIMITS, modeError } from "../contracts/index.js";
import type { CollectFactsRequest, ProjectFacts } from "../contracts/index.js";
import { absolute, isMissing, readJsonFile, safePath, within } from "./files.js";
import { parseSelector } from "./validation.js";
import { compare, immutable } from "./values.js";
import { denied, regularBytes, utf8 } from "../resources/fs.js";

const execute = promisify(execFile);
const excluded = new Set([".git", "node_modules", "dist", "build", "coverage", ".next", ".turbo", ".cache", ".modeck"]);
// Agent-managed linked checkouts (Claude Code keeps one full worktree per task here). They are other checkouts, not part of
// this project's files, and one of them already holds as many files as the whole scan budget.
const linkedCheckouts = [".claude/worktrees"];

const gitMarker = async (directory: string): Promise<string | null> => {
  try {
    const marker = await lstat(join(directory, ".git"));
    if (!marker.isDirectory() && !marker.isFile()) throw modeError("E_PATH", "Unsafe Git marker", { path: directory });
    return directory;
  } catch (error) {
    if (!isMissing(error)) throw error;
    const parent = dirname(directory);
    return parent === directory ? null : gitMarker(parent);
  }
};

const boundaryFor = async (cwd: string): Promise<string> => {
  if (!await gitMarker(cwd)) return cwd;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  try {
    const { stdout } = await execute("git", ["-c", "core.hooksPath=/dev/null", "-C", cwd, "rev-parse", "--show-toplevel"], {
      env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
      timeout: 10_000, maxBuffer: LIMITS.jsonBytes, encoding: "utf8",
    });
    const root = await realpath(stdout.replace(/\r?\n$/, ""));
    if (!within(root, cwd)) throw modeError("E_PATH", "Git boundary does not contain cwd");
    return root;
  } catch (error) {
    throw modeError("E_CONFIG", "Cannot determine Git worktree boundary", { cwd, cause: String(error) });
  }
};

const selectorAt = async (cwd: string, boundary: string): Promise<ProjectFacts["selector"]> => {
  const path = join(cwd, ".modes");
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) throw modeError("E_SELECTOR", "Selector must be a regular file", { path });
    const { bytes } = await regularBytes(path, LIMITS.jsonBytes);
    let text: string;
    try { text = utf8(bytes).replace(/^\uFEFF/u, "").trim(); }
    catch { throw modeError("E_SELECTOR", "Selector must contain valid UTF-8", { path }); }
    try { return { path, value: parseSelector(text) }; }
    catch (error) { throw modeError("E_SELECTOR", error instanceof Error ? error.message : String(error), { path }); }
  } catch (error) {
    if (!isMissing(error)) throw error;
    return cwd === boundary ? null : selectorAt(dirname(cwd), boundary);
  }
};

type Excluded = ProjectFacts["excluded"][number];
// `truncated`: a size limit was reached; the walk stops and keeps what it has (sorted traversal, so the kept part is deterministic).
type Scan = { readonly files: readonly string[]; readonly entries: number; readonly excluded: readonly Excluded[]; readonly truncated?: true };
const truncate = (state: Scan, path: string, what: string): Scan =>
  ({ ...state, truncated: true, excluded: [...state.excluded, { path, reason: `${what} limit reached; remaining paths not scanned` }] });

// List a directory, or the skip reason when permission is denied; other errors propagate.
const listing = async (directory: string): Promise<{ readonly entries: readonly Dirent[] } | { readonly reason: string }> => {
  try {
    await safePath(directory);
    return { entries: (await readdir(directory, { withFileTypes: true })).sort((a, b) => compare(a.name, b.name)) };
  } catch (error) {
    const reason = denied(error, directory);
    if (reason === null) throw error;
    return { reason };
  }
};

const scanFiles = async (root: string, stateRoot: string): Promise<Scan> => {
  const walk = async (directory: string, depth: number, state: Scan): Promise<Scan> => {
    if (depth > LIMITS.scanDepth) throw modeError("E_SCAN_LIMIT", "Directory depth limit exceeded", { path: directory });
    const listed = await listing(directory);
    if ("reason" in listed) return { ...state, excluded: [...state.excluded, { path: directory, reason: listed.reason }] };
    const { entries } = listed;
    const count = state.entries + entries.length;
    // Size limits degrade (inject from the part already scanned) instead of failing the whole hook; they still bound the work.
    // Structural limits (depth, path length) stay errors.
    if (count > LIMITS.scanEntries) return truncate(state, directory, "Directory entry");
    return entries.reduce(async (pending, entry) => {
      const current = await pending;
      if (current.truncated) return current;
      const path = join(directory, entry.name);
      if (linkedCheckouts.some(link => path === join(root, link))) return current;
      if (entry.isSymbolicLink() || entry.name === ".git" || path === stateRoot || entry.isDirectory() && excluded.has(entry.name)) return current;
      const rel = relative(root, path).split(sep).join("/");
      if (rel.length > LIMITS.pathLength) throw modeError("E_SCAN_LIMIT", "Scanned path is too long", { path });
      checkRelativePath(rel, false);
      if (entry.isDirectory()) return walk(path, depth + 1, current);
      if (!entry.isFile()) return current;
      if (current.files.length >= LIMITS.scanFiles) return truncate(current, path, "File count");
      return { ...current, files: [...current.files, rel] };
    }, Promise.resolve({ ...state, entries: count }));
  };
  const scan = await walk(root, 0, { files: [], entries: 0, excluded: [] });
  return { ...scan, files: [...scan.files].sort(compare) };
};

const dependenciesAt = async (root: string): Promise<{ readonly dependencies: readonly string[]; readonly excluded: readonly Excluded[] }> => {
  const path = join(root, "package.json");
  try { await lstat(path); await access(path, constants.R_OK); }
  catch (error) {
    if (isMissing(error)) return { dependencies: [], excluded: [] };
    const reason = denied(error, path);
    if (reason === null) throw error;
    return { dependencies: [], excluded: [{ path, reason }] };
  }
  const { value } = await readJsonFile(path, LIMITS.jsonBytes, "E_CONFIG");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw modeError("E_CONFIG", "package.json must be an object", { path });
  const record = value as Record<string, unknown>;
  const names = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap(key => {
    const field = record[key];
    if (field === undefined) return [];
    if (!field || typeof field !== "object" || Array.isArray(field)
      || Object.values(field).some(version => typeof version !== "string")) {
      throw modeError("E_CONFIG", "Dependency field must be a string map", { path, field: key });
    }
    return Object.keys(field);
  });
  return { dependencies: [...new Set(names)].sort(compare), excluded: [] };
};

export const collectFacts = async ({ cwd, stateRoot, ignoreSelector = false }: CollectFactsRequest): Promise<ProjectFacts> => {
  try {
    const directory = await realpath(absolute(cwd));
    if (!(await lstat(directory)).isDirectory()) throw modeError("E_PATH", "cwd must be a directory", { cwd });
    const boundary = await boundaryFor(directory);
    const state = absolute(stateRoot);
    // An absent state directory is normal for this read-only operation.
    const canonicalState = await safePath(state).catch(error => {
      if (isMissing(error)) return state;
      throw error;
    });
    const stateInfo = await lstat(canonicalState).catch(error => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (stateInfo && !stateInfo.isDirectory()) throw modeError("E_PATH", "State root must be a directory", { path: canonicalState });
    const selector = ignoreSelector ? null : await selectorAt(directory, boundary);
    const scan = await scanFiles(boundary, canonicalState);
    const dependencies = await dependenciesAt(boundary);
    return immutable({ cwd: directory, boundary, selector, files: scan.files, dependencies: dependencies.dependencies,
      excluded: [...scan.excluded, ...dependencies.excluded] });
  } catch (error) {
    if (error instanceof Error && "code" in error && String(error.code).startsWith("E_")) throw error;
    throw modeError("E_IO", "Cannot collect project facts", { cwd, cause: String(error) });
  }
};
