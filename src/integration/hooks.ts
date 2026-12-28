import { isAbsolute } from "node:path";
import { agentDefinitions, isAgent, LIMITS, modeError } from "../contracts/index.js";
import type { Agent, AgentAdapter, EncodeHookRequest, HookEvent, HookReply } from "../contracts/index.js";
import { object } from "./fs.js";

export const encodeHook = ({ rendered }: EncodeHookRequest): HookReply => {
  const adapter = agentDefinitions[rendered.agent].hook;
  return adapter.output === "additionalContext" ? { additionalContext: rendered.text }
    : { hookSpecificOutput: { hookEventName: adapter.event, additionalContext: rendered.text } };
};
export const parseEvent = (value: unknown, agent?: Agent): HookEvent => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw modeError("E_HOOK_INPUT", "Invalid SessionStart event");
  }
  const raw = object(value);
  const adapter = agentDefinitions[agent ?? "claude"];
  const cwd = raw.cwd;
  const sessionId = adapter.hook.input === "copilot" ? raw.sessionId : raw.session_id;
  const eventName = adapter.hook.input === "copilot" ? adapter.hook.event : raw.hook_event_name;
  const resolvedCwd = adapter.hook.cwdFallback && cwd === undefined ? process.cwd() : cwd;
  if (eventName !== adapter.hook.event || typeof resolvedCwd !== "string" || !isAbsolute(resolvedCwd)
    || typeof sessionId !== "string" || !sessionId || sessionId.length > LIMITS.sessionIdChars
    || /\p{Cc}/u.test(sessionId) || typeof raw.source !== "string"
    || !(adapter.hook.sources as readonly string[]).includes(raw.source)) {
    throw modeError("E_HOOK_INPUT", "Invalid SessionStart event");
  }
  return { hook_event_name: "SessionStart", cwd: resolvedCwd, session_id: sessionId, source: raw.source };
};
const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;
// `previous`: the group an older modeck wrote before `matcherSources` narrowed the matcher. Only used to recognise an
// existing ownership record as ours (so it can be upgraded); new plans are always written with the current matcher.
export const hookGroup = (agent: Agent, cli: string, configRoot: string, stateRoot: string, node = process.execPath, previous = false) => {
  const adapter: AgentAdapter["hook"] = agentDefinitions[agent].hook;
  return {
    ...(adapter.matcher ? { matcher: `^(${((previous ? undefined : adapter.matcherSources) ?? adapter.sources).join("|")})$` } : {}),
    hooks: [{ type: "command", command: [node, cli, "hook", "--agent", agent,
      "--config", configRoot, "--state", stateRoot].map(quote).join(" "),
    timeout: LIMITS.hookTimeoutSeconds, ...adapter.commandOptions }],
  };
};

const hooksAt = (root: Record<string, unknown>, agent: Agent): Record<string, unknown> => {
  const adapter = agentDefinitions[agent].hook;
  if (adapter.nativeContainer === "events") return root;
  return root.hooks === undefined ? {} : object(root.hooks);
};
const rawCopilotEntries = new WeakMap<object, unknown>();
export const readHookGroups = (root: Record<string, unknown>, agent: Agent): readonly unknown[] => {
  const adapter = agentDefinitions[agent].hook;
  const hooks = hooksAt(root, agent);
  const entries = hooks[adapter.event] ?? [];
  if (!Array.isArray(entries)) throw modeError("E_INSTALL_CONFLICT", "Invalid SessionStart settings");
  if (adapter.nativeEntries === "groups") return entries;
  return entries.map(item => {
    const entry = object(item);
    const group = entry.type !== undefined && entry.type !== "command"
      || ["bash", "exec", "powershell"].some(key => Object.hasOwn(entry, key))
      ? { hooks: [entry] }
      : (() => {
        const { timeoutSec, timeout, ...handler } = entry;
        return { ...(typeof entry.matcher === "string" ? { matcher: entry.matcher } : {}),
          hooks: [{ ...handler, type: "command", ...((timeoutSec ?? timeout) === undefined ? {} : { timeout: timeoutSec ?? timeout }) }] };
      })();
    if (entry.type !== "command" || !Object.hasOwn(entry, "timeoutSec") || Object.hasOwn(entry, "timeout")
      || (adapter.matcher ? typeof entry.matcher !== "string" : Object.hasOwn(entry, "matcher"))) {
      Object.assign(group, { __modeckNativeShapeMismatch: true });
    }
    rawCopilotEntries.set(group, item);
    return group;
  });
};
export const writeHookGroups = (root: Record<string, unknown>, groups: readonly unknown[], agent: Agent,
  beforeRoot?: Record<string, unknown>): Record<string, unknown> => {
  const adapter = agentDefinitions[agent].hook;
  const current = hooksAt(root, agent);
  const previous = beforeRoot ? hooksAt(beforeRoot, agent) : {};
  const entries = adapter.nativeEntries === "groups" ? groups : groups.flatMap(item => {
    const group = object(item);
    const raw = rawCopilotEntries.get(item as object);
    if (raw !== undefined) return [raw];
    if (!Array.isArray(group.hooks)) return [];
    return group.hooks.map(value => {
      const handler = object(value);
      const { timeout, ...rest } = handler;
      return { ...rest, ...(group.matcher === undefined ? {} : { matcher: group.matcher }),
        ...(timeout === undefined ? {} : { [adapter.timeoutField]: timeout }) };
    });
  });
  const nextHooks = entries.length || Object.hasOwn(previous, adapter.event)
    ? { ...current, [adapter.event]: entries }
    : Object.fromEntries(Object.entries(current).filter(([key]) => key !== adapter.event));
  if (adapter.nativeContainer === "events") return nextHooks;
  const nextRoot = adapter.nativeContainer === "versioned-hooks" ? { ...root, version: 1 } : root;
  if (!Object.keys(nextHooks).length && !beforeRoot?.hooks && adapter.nativeContainer === "hooks") {
    return Object.fromEntries(Object.entries(nextRoot).filter(([key]) => key !== "hooks"));
  }
  return { ...nextRoot, hooks: nextHooks };
};
