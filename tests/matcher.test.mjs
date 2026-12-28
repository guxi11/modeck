import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const { hookGroup, parseEvent } = await import(pathToFileURL(join(dist, "integration/hooks.js")).href);
const { agentDefinitions } = await import(pathToFileURL(join(dist, "contracts/index.js")).href);

const group = agent => hookGroup(agent, "/r/dist/bin/modeck.mjs", "/c", "/s", "/usr/bin/node");

test("claude subscribes to startup, clear and compact only", () => {
  assert.equal(group("claude").matcher, "^(startup|clear|compact)$");
});

test("the hook command text is unchanged by the matcher change", () => {
  assert.equal(group("claude").hooks[0].command,
    "'/usr/bin/node' '/r/dist/bin/modeck.mjs' 'hook' '--agent' 'claude' '--config' '/c' '--state' '/s'");
});

test("agents without a measured reason keep their full matcher; copilot has none", () => {
  assert.equal(group("codex").matcher, `^(${agentDefinitions.codex.hook.sources.join("|")})$`);
  assert.match(group("codex").matcher, /resume/);
  assert.match(group("codebuddy").matcher, /fork/);
  assert.equal("matcher" in group("copilot"), false);
});

test("a hook still registered by an older modeck keeps working for resume and fork events", () => {
  for (const source of ["startup", "resume", "clear", "compact", "fork"]) {
    const event = parseEvent({ hook_event_name: "SessionStart", cwd: "/tmp", session_id: "s1", source }, "claude");
    assert.equal(event.source, source);
  }
});
