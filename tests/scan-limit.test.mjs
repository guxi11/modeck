import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const { collectFacts } = await import(pathToFileURL(join(dist, "core/facts.js")).href);
const { LIMITS } = await import(pathToFileURL(join(dist, "contracts/index.js")).href);

const sandbox = async () => {
  const root = await realpath(await mkdtemp(join(await realpath(tmpdir()), "modeck-scan-")));
  await mkdir(join(root, "project"));
  return { root, project: join(root, "project"), state: join(root, "state"), done: () => rm(root, { recursive: true, force: true }) };
};
const fill = async (directory, count, prefix) => {
  await mkdir(directory, { recursive: true });
  const names = Array.from({ length: count }, (_, index) => join(directory, `${prefix}${String(index).padStart(6, "0")}.txt`));
  for (let start = 0; start < names.length; start += 500) await Promise.all(names.slice(start, start + 500).map(name => writeFile(name, "")));
};

test(".claude/worktrees is another checkout: skipped, and its files do not count against the budget", async () => {
  const { project, state, done } = await sandbox();
  try {
    await writeFile(join(project, "package.json"), "{}");
    await mkdir(join(project, ".claude/worktrees/wt1/src"), { recursive: true });
    await writeFile(join(project, ".claude/worktrees/wt1/src/a.ts"), "");
    await writeFile(join(project, ".claude/settings.json"), "{}");
    const facts = await collectFacts({ cwd: project, stateRoot: state });
    assert.deepEqual([...facts.files], [".claude/settings.json", "package.json"]);
    assert.deepEqual([...facts.excluded], []);
  } finally { await done(); }
});

test("file-count limit degrades: keeps the sorted prefix and reports why, instead of failing", async () => {
  const { project, state, done } = await sandbox();
  try {
    await fill(join(project, "a"), LIMITS.scanFiles, "f");
    await writeFile(join(project, "z.md"), "");
    const facts = await collectFacts({ cwd: project, stateRoot: state });
    assert.equal(facts.files.length, LIMITS.scanFiles);
    assert.ok(facts.files.every(path => path.startsWith("a/")), "traversal is sorted, so the kept part is deterministic");
    assert.equal(facts.excluded.length, 1);
    assert.match(facts.excluded[0].reason, /File count limit reached; remaining paths not scanned/);
    const again = await collectFacts({ cwd: project, stateRoot: state });
    assert.deepEqual([...again.files], [...facts.files]);
  } finally { await done(); }
});

test("depth stays a hard error", async () => {
  const { project, state, done } = await sandbox();
  try {
    const deep = join(project, ...Array.from({ length: LIMITS.scanDepth + 2 }, () => "d"));
    await mkdir(deep, { recursive: true }).catch(() => undefined);
    await assert.rejects(collectFacts({ cwd: project, stateRoot: state }), { code: "E_SCAN_LIMIT" });
  } finally { await done(); }
});
