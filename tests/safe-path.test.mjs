import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const { safePath, clearSafePathCache } = await import(pathToFileURL(join(dist, "resources/fs.js")).href);

const sandbox = async () => {
  const root = await realpath(await mkdtemp(join(await realpath(tmpdir()), "modeck-safepath-")));
  clearSafePathCache();
  return { root, done: () => rm(root, { recursive: true, force: true }) };
};

test("safePath returns the canonical path and is stable across repeated calls", async () => {
  const { root, done } = await sandbox();
  try {
    await mkdir(join(root, "a/b/c"), { recursive: true });
    const first = await safePath(join(root, "a/b/c"));
    assert.equal(first, join(root, "a/b/c"));
    assert.equal(await safePath(join(root, "a/b/c")), first);
    assert.equal(await safePath(join(root, "a/b")), join(root, "a/b"));
  } finally { await done(); }
});

test("safePath rejects a symlinked component and never caches the failure", async () => {
  const { root, done } = await sandbox();
  try {
    await mkdir(join(root, "real"));
    await symlink(join(root, "real"), join(root, "link"));
    await assert.rejects(safePath(join(root, "link")), { code: "E_PATH" });
    await assert.rejects(safePath(join(root, "link")), { code: "E_PATH" });
    // Replacing the link by a real directory must be seen at once: failures are not memoized.
    await rm(join(root, "link"));
    await mkdir(join(root, "link"));
    assert.equal(await safePath(join(root, "link")), join(root, "link"));
  } finally { await done(); }
});

test("safePath does not memoize missing paths, so a path created later is verified", async () => {
  const { root, done } = await sandbox();
  try {
    const target = join(root, "later/dir");
    await assert.rejects(safePath(target), { code: "ENOENT" });
    assert.equal(await safePath(target, true), target);
    await mkdir(target, { recursive: true });
    assert.equal(await safePath(target), target);
  } finally { await done(); }
});

test("safePath memoizes successes for the process: a later swap is only noticed after clearSafePathCache", async () => {
  const { root, done } = await sandbox();
  try {
    await mkdir(join(root, "d/inner"), { recursive: true });
    await safePath(join(root, "d/inner"));
    await rename(join(root, "d"), join(root, "moved"));
    await symlink(join(root, "moved"), join(root, "d"));
    // Documented trade-off: same process, already verified prefix.
    assert.equal(await safePath(join(root, "d/inner")), join(root, "d/inner"));
    clearSafePathCache();
    await assert.rejects(safePath(join(root, "d/inner")), { code: "E_PATH" });
  } finally { await done(); }
});

test("safePath in parallel resolves every caller to the same answer", async () => {
  const { root, done } = await sandbox();
  try {
    await mkdir(join(root, "x/y"), { recursive: true });
    await Promise.all(Array.from({ length: 5 }, (_, index) => writeFile(join(root, "x/y", `f${index}`), "")));
    const results = await Promise.all(Array.from({ length: 50 }, () => safePath(join(root, "x/y"))));
    assert.deepEqual(new Set(results), new Set([join(root, "x/y")]));
  } finally { await done(); }
});
