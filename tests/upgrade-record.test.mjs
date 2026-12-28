import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const load = async name => import(pathToFileURL(join(root, "dist", name)).href);
const { planBind, applyBindPlan, loadRecord } = await load("integration/install.js");

const run = promisify(execFile);
const cwd = process.cwd();
const LEGACY = "^(startup|resume|clear|compact|fork)$";

const bound = async () => {
  const base = await realpath(await mkdtemp(join(await realpath(tmpdir()), "modeck-upgrade-")));
  const home = join(base, "home");
  const config = join(base, "config");
  await mkdir(join(home, ".claude"), { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);
  await mkdir(join(config, "rules"), { recursive: true });
  await writeFile(join(config, "modeck.yaml"), "resources:\n  rules:\n    chat: rules/chat.md\ndefaults: [ base ]\nmodes:\n  base:\n    rules: [ chat ]\n");
  await writeFile(join(config, "rules/chat.md"), "be terse\n");
  process.chdir(base); // planBind prepares context for the cwd; the repo's own .modes must not apply
  const request = { agent: "claude", targetHome: home, configRoot: config, stateRoot: join(base, "state"), runtimeRoot: root };
  await applyBindPlan({ plan: await planBind(request) });
  return { base, home, request, manifest: join(home, ".modeck/claude/install.json"), done: async () => {
    process.chdir(cwd);
    await run("chmod", ["-R", "u+w", base]); // the content store is published read-only
    await rm(base, { recursive: true, force: true });
  } };
};
const rewrite = async (path, edit) => {
  const value = JSON.parse(await readFile(path, "utf8"));
  edit(value);
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
};

test("a fresh bind registers the narrowed claude matcher and ships both bundle files", async () => {
  const { home, manifest, done } = await bound();
  try {
    const record = await loadRecord(home, "claude");
    assert.equal(record.hookGroup.matcher, "^(startup|clear|compact)$");
    assert.ok(record.files.some(file => file.path.endsWith("/dist/bin/modeck.mjs")));
    assert.ok(record.files.some(file => file.path.endsWith("/dist/bin/modeck-cli.mjs")));
    assert.ok(JSON.parse(await readFile(manifest, "utf8")).hookGroup.hooks[0].command.includes("modeck.mjs"));
  } finally { await done(); }
});

test("an ownership record written with the previous full matcher is still recognised as ours", async () => {
  const { home, manifest, done } = await bound();
  try {
    await rewrite(manifest, value => { value.hookGroup.matcher = LEGACY; });
    const record = await loadRecord(home, "claude");
    assert.equal(record.hookGroup.matcher, LEGACY);
  } finally { await done(); }
});

test("and re-binding upgrades such a record to the current matcher in place", async () => {
  const { home, request, manifest, done } = await bound();
  try {
    const settings = join(home, ".claude/settings.json");
    await rewrite(manifest, value => { value.hookGroup.matcher = LEGACY; });
    await rewrite(settings, value => { value.hooks.SessionStart[0].matcher = LEGACY; });
    const plan = await planBind(request);
    assert.deepEqual(plan.conflicts, []);
    await applyBindPlan({ plan });
    assert.equal((await loadRecord(home, "claude")).hookGroup.matcher, "^(startup|clear|compact)$");
    assert.equal(JSON.parse(await readFile(settings, "utf8")).hooks.SessionStart[0].matcher, "^(startup|clear|compact)$");
  } finally { await done(); }
});

test("a record with any other matcher is still rejected", async () => {
  const { home, manifest, done } = await bound();
  try {
    await rewrite(manifest, value => { value.hookGroup.matcher = "^(startup|resume)$"; });
    await assert.rejects(loadRecord(home, "claude"), { code: "E_INSTALL_CONFLICT" });
  } finally { await done(); }
});
