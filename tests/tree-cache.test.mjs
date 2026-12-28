import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const load = async name => import(pathToFileURL(join(dist, name)).href);
const { snapshotLocal, whole } = await load("resources/tree.js");
const { snapshotCached } = await load("resources/stamp.js");
const { clearSafePathCache } = await load("resources/fs.js");

const skill = "---\nname: demo\ndescription: demo skill\n---\nbody\n";
const settle = () => new Promise(resolve => setTimeout(resolve, 2300)); // stamps are only written for trees quiet > 2s

const sandbox = async () => {
  const base = await realpath(await mkdtemp(join(await realpath(tmpdir()), "modeck-treecache-")));
  const cache = join(base, "cache");
  process.env.MODECK_CACHE = cache;
  delete process.env.MODECK_NO_CACHE;
  clearSafePathCache();
  const tree = join(base, "skill");
  await mkdir(join(tree, "sub/deep"), { recursive: true });
  await writeFile(join(tree, "SKILL.md"), skill);
  await writeFile(join(tree, "sub/a.txt"), "alpha");
  await writeFile(join(tree, "sub/deep/b.sh"), "#!/bin/sh\n", { mode: 0o755 });
  return { base, cache, tree, done: () => rm(base, { recursive: true, force: true }) };
};
const stamps = async cache => readdir(join(cache, "trees")).catch(() => []);

test("concurrent snapshotLocal is deterministic and matches a second walk", async () => {
  const { tree, done } = await sandbox();
  try {
    const [first, second] = await Promise.all([snapshotLocal(tree, "skill"), snapshotLocal(tree, "skill")]);
    assert.equal(first.treeDigest, second.treeDigest);
    assert.deepEqual(first.entries.map(entry => entry.path), ["SKILL.md", "sub", "sub/a.txt", "sub/deep", "sub/deep/b.sh"]);
    assert.equal(first.entries.find(entry => entry.path === "sub/deep/b.sh").executable, true);
  } finally { await done(); }
});

test("snapshotLocal still rejects symlinks and sensitive names under concurrent walking", async () => {
  const { base, tree, done } = await sandbox();
  try {
    await symlink(join(base, "cache"), join(tree, "link"));
    await assert.rejects(snapshotLocal(tree, "skill"), { code: "E_PATH" });
    await rm(join(tree, "link"));
    await writeFile(join(tree, "sub/.env"), "X=1");
    await assert.rejects(snapshotLocal(tree, "skill"), { code: "E_INTEGRITY" });
  } finally { await done(); }
});

test("a stamped tree is a partial hit with the same digest; whole() restores every file", async () => {
  const { cache, tree, done } = await sandbox();
  try {
    await settle();
    const fresh = await snapshotCached(tree, "skill");
    assert.equal(fresh.load, undefined);
    assert.equal((await stamps(cache)).length, 1);
    const hit = await snapshotCached(tree, "skill");
    assert.equal(typeof hit.load, "function");
    assert.equal(hit.treeDigest, fresh.treeDigest);
    assert.deepEqual([...hit.files.keys()], ["SKILL.md"]);
    const complete = await whole(hit);
    assert.equal(complete.files.size, 3);
    assert.equal(complete.treeDigest, fresh.treeDigest);
  } finally { await done(); }
});

test("any content, mode or new-file change misses the stamp", async () => {
  const { cache, tree, done } = await sandbox();
  try {
    await settle();
    const before = await snapshotCached(tree, "skill");
    await snapshotCached(tree, "skill"); // hit
    await writeFile(join(tree, "sub/a.txt"), "alphb"); // same size, new content
    const edited = await snapshotCached(tree, "skill");
    assert.equal(edited.load, undefined);
    assert.notEqual(edited.treeDigest, before.treeDigest);
    await chmod(join(tree, "sub/a.txt"), 0o755);
    const moded = await snapshotCached(tree, "skill");
    assert.equal(moded.load, undefined);
    await writeFile(join(tree, "sub/new.txt"), "n");
    assert.equal((await snapshotCached(tree, "skill")).load, undefined);
    assert.ok((await stamps(cache)).length <= 1);
  } finally { await done(); }
});

test("a freshly edited tree is never stamped", async () => {
  const { cache, tree, done } = await sandbox();
  try {
    await snapshotCached(tree, "skill");
    assert.deepEqual(await stamps(cache), []);
  } finally { await done(); }
});

test("the resource entry file is re-hashed on a hit, and a corrupt stamp is ignored", async () => {
  const { cache, tree, done } = await sandbox();
  try {
    await settle();
    const fresh = await snapshotCached(tree, "skill");
    const [name] = await stamps(cache);
    await writeFile(join(cache, "trees", name), "{not json");
    const recovered = await snapshotCached(tree, "skill");
    assert.equal(recovered.load, undefined);
    assert.equal(recovered.treeDigest, fresh.treeDigest);
    assert.equal((await snapshotCached(tree, "skill")).load === undefined, false); // rewritten, hits again
  } finally { await done(); }
});

test("MODECK_NO_CACHE disables stamps; rules are never stamped", async () => {
  const { cache, tree, base, done } = await sandbox();
  try {
    await settle();
    process.env.MODECK_NO_CACHE = "1";
    assert.equal((await snapshotCached(tree, "skill")).load, undefined);
    assert.deepEqual(await stamps(cache), []);
    delete process.env.MODECK_NO_CACHE;
    await writeFile(join(base, "rule.md"), "rule\n");
    assert.equal((await snapshotCached(join(base, "rule.md"), "rule")).load, undefined);
    assert.deepEqual(await stamps(cache), []);
  } finally { await done(); }
});
