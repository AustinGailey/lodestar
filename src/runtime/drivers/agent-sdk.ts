/**
 * The Claude Agent SDK driver: a real model behind the same dispatcher as the scripted driver.
 *
 * The SDK is an optional peer dependency (decision 0014). Nothing here imports it statically:
 * `createAgentSdkDriver` loads it with a dynamic import and fails with the install command when it
 * is absent, so `npm ci && npm run check` work without it. The types below are the small part of
 * the SDK's surface this file uses, written out locally and checked against the published typings
 * of the pinned version (`AGENT_SDK_VERSION`).
 *
 * The PreToolUse hook is the one funnel. The host calls it for every tool the model reaches for,
 * before the host or the SDK's MCP server looks at the input, so the whole dispatcher pass happens
 * there, on the input exactly as the model sent it:
 *  - a name that is one of the Buddy's skills on our own server: `session.dispatch`. The dispatcher
 *    checks the input, asks the policy, runs the skill and writes the record. The hook answers
 *    `allow` only when that pass ended `ok`; a denial or a failure is answered `deny`, with the
 *    reason as the text the model reads.
 *  - any other name (`Bash`, a bare skill name, another server's tool, an unreadable call):
 *    `session.refuse`, which records the attempt and runs nothing.
 * So one hook call is one dispatcher pass and one audit record, whatever the host does afterwards.
 *
 * The SDK tool handlers run no skill. A handler only hands the model the result its hook pass
 * already produced. The SDK's MCP server checks the input against the skill's shape before it calls
 * a handler, and drops unknown fields; neither matters here, because the dispatcher has already
 * judged the raw input, and a handler is reached only for a call that passed. A handler reached
 * with no result waiting (the hook did not run for it) records a refusal and runs nothing.
 *
 * The session is locked down as well: no built-in tools, no settings from disk, no MCP server or
 * plugin but ours. The hook never answers 'ask'; if it fails, the host blocks the call.
 */
import type { z } from 'zod';
import { UNREADABLE_TOOL, type ToolOutcome } from '../governance.ts';
import { TurnLimitError, type ModelDriver, type RunSession } from '../harness.ts';

/** Must equal the version pinned in package.json `peerDependencies`. */
export const AGENT_SDK_VERSION = '0.3.347';
export const AGENT_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
/** The SDK peers on `@anthropic-ai/sdk` (>=0.93); it is installed alongside, never a dependency here. */
export const AGENT_SDK_INSTALL = `npm install --no-save ${AGENT_SDK_PACKAGE}@${AGENT_SDK_VERSION} @anthropic-ai/sdk`;
export const DEFAULT_MODEL = 'claude-opus-5-5';
/** The key of our in-process MCP server. The model sees each skill as `mcp__lodestar__<skill>`. */
export const SDK_SERVER_NAME = 'lodestar';

export { UNREADABLE_TOOL };

export const qualifiedToolName = (skill: string) => `mcp__${SDK_SERVER_NAME}__${skill}`;

// ---- The part of the SDK this driver uses (structural, no import of the package) ----

export interface SdkToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface PreToolUseInput {
  hook_event_name: 'PreToolUse';
  tool_name: string;
  tool_input: unknown;
  tool_use_id: string;
  mcp_server?: { name: string; source: string };
}

export interface PreToolUseOutput {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'allow' | 'deny';
    permissionDecisionReason: string;
  };
}

export interface SdkOptions {
  model: string;
  systemPrompt: string;
  maxTurns: number;
  tools: string[];
  allowedTools: string[];
  mcpServers: Record<string, unknown>;
  strictMcpConfig: true;
  settingSources: [];
  plugins: [];
  skills: [];
  permissionMode: 'dontAsk';
  persistSession: false;
  hooks: {
    PreToolUse: Array<{
      hooks: Array<(input: unknown) => Promise<PreToolUseOutput>>;
      onFailure: 'block';
    }>;
  };
}

export interface SdkMessage {
  type: string;
  subtype?: string;
  /** On a `success` result: true when `result` holds an API error's text, not an answer. */
  is_error?: unknown;
  result?: unknown;
  errors?: unknown;
}

export interface AgentSdkModule {
  query(params: { prompt: string; options: SdkOptions }): AsyncIterable<SdkMessage>;
  tool(
    name: string,
    description: string,
    inputSchema: z.ZodRawShape,
    handler: (args: Record<string, unknown>) => Promise<SdkToolResult>,
  ): unknown;
  createSdkMcpServer(options: { name: string; version?: string; tools?: unknown[] }): unknown;
}

// ---- Pure mappings (unit-tested without the SDK) ----

/**
 * The PreToolUse answer for one tool call. `allowed` holds qualified names (`qualifiedToolName`).
 * Anything that is not plainly one of the Buddy's own skills on our own server is denied.
 */
export function preToolUseDecision(input: unknown, allowed: ReadonlySet<string>): PreToolUseOutput {
  const answer = (permissionDecision: 'allow' | 'deny', permissionDecisionReason: string): PreToolUseOutput => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason },
  });
  if (!input || typeof input !== 'object') return answer('deny', 'the hook input could not be read');
  const i = input as Partial<PreToolUseInput>;
  if (i.hook_event_name !== 'PreToolUse' || typeof i.tool_name !== 'string') return answer('deny', 'the hook input could not be read');
  if (!allowed.has(i.tool_name)) return answer('deny', `"${i.tool_name}" is not a skill in this Buddy's manifest`);
  // When the host says where the tool comes from, it must be our in-process server.
  if (i.mcp_server !== undefined && (i.mcp_server?.source !== 'sdk' || i.mcp_server?.name !== SDK_SERVER_NAME)) {
    return answer('deny', `"${i.tool_name}" is not served by the runtime's own MCP server`);
  }
  return answer('allow', 'a skill in the Buddy manifest; the governance dispatcher decides whether it runs');
}

/** JSON with object keys in order, so two inputs with the same content give the same text. */
export function canonical(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(Object.keys(o).sort().map((k) => [k, walk(o[k])]));
    }
    return v;
  };
  try {
    return JSON.stringify(walk(value)) ?? 'undefined';
  } catch {
    return '(not JSON)';
  }
}

/** A dispatcher outcome as the MCP tool result the model reads. */
export function toSdkToolResult(outcome: ToolOutcome): SdkToolResult {
  if (outcome.status === 'ok') return { content: [{ type: 'text', text: outcome.text }] };
  const text = outcome.status === 'denied' ? `Denied by governance: ${outcome.reason}` : `The tool failed: ${outcome.message}`;
  return { content: [{ type: 'text', text }], isError: true };
}

/** The text the model reads for an outcome. */
const outcomeText = (outcome: ToolOutcome) => toSdkToolResult(outcome).content[0]!.text;

/**
 * The locked-down session options for one run. The PreToolUse hook makes the one dispatcher pass
 * for every attempt; the tool handlers only deliver its result (see the file header).
 */
export function buildSdkOptions(sdk: AgentSdkModule, session: RunSession, model: string): SdkOptions {
  let calls = 0;
  const nextId = () => `sdk-call-${++calls}`;
  /** Results of passes that ended `ok`, waiting for the handler of the same call to deliver them. */
  const waiting: Array<{ tool: string; key: string; text: string }> = [];
  const skillOf = new Map(session.tools.map((t) => [qualifiedToolName(t.name), t.name]));
  const allowed = new Set(skillOf.keys());
  const answer = (permissionDecision: 'allow' | 'deny', permissionDecisionReason: string): PreToolUseOutput => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason },
  });

  const tools = session.tools.map((t) =>
    sdk.tool(t.name, t.description, t.input, async (args) => {
      // Never runs the skill. The same call's result if it is here, else the oldest one for this
      // tool (the SDK may have filled in defaults, so the input can differ from what the hook saw).
      const key = canonical(args);
      let at = waiting.findIndex((w) => w.tool === t.name && w.key === key);
      if (at < 0) at = waiting.findIndex((w) => w.tool === t.name);
      if (at >= 0) return { content: [{ type: 'text', text: waiting.splice(at, 1)[0]!.text }] };
      const reason = 'the call reached the tool handler without a result from the PreToolUse hook, so nothing ran';
      return toSdkToolResult(await session.refuse({ id: nextId(), tool: t.name, input: args }, reason));
    }),
  );

  // If this throws, the host blocks the call (`onFailure: 'block'`).
  const preToolUse = async (input: unknown): Promise<PreToolUseOutput> => {
    const gate = preToolUseDecision(input, allowed);
    const i = (input && typeof input === 'object' ? input : {}) as Partial<PreToolUseInput>;
    // The host's own id for the call, so a record can be matched to the SDK transcript.
    const id = typeof i.tool_use_id === 'string' && i.tool_use_id ? i.tool_use_id : nextId();
    const name = typeof i.tool_name === 'string' && i.tool_name ? i.tool_name : UNREADABLE_TOOL;
    const skill = gate.hookSpecificOutput.permissionDecision === 'allow' ? skillOf.get(name) : undefined;
    if (skill === undefined) {
      // Not one of our skills: recorded under the name the model used, and nothing runs.
      const reason = gate.hookSpecificOutput.permissionDecision === 'deny' ? gate.hookSpecificOutput.permissionDecisionReason : 'the tool name could not be read';
      await session.refuse({ id, tool: name, input: i.tool_input }, reason);
      return answer('deny', reason);
    }
    // The whole pass, on the input as the model sent it: schema, policy, the skill, the record.
    const outcome = await session.dispatch({ id, tool: skill, input: i.tool_input });
    if (outcome.status !== 'ok') return answer('deny', outcomeText(outcome));
    waiting.push({ tool: skill, key: canonical(i.tool_input), text: outcome.text });
    return answer('allow', 'governance allowed this call and recorded it; the tool hands back its result');
  };
  return {
    model,
    systemPrompt: session.buddy.system_prompt,
    maxTurns: session.maxTurns,
    tools: [], // no built-in tools
    allowedTools: [...allowed],
    mcpServers: { [SDK_SERVER_NAME]: sdk.createSdkMcpServer({ name: SDK_SERVER_NAME, version: '0.0.1', tools }) },
    strictMcpConfig: true, // no MCP server from any configuration file
    settingSources: [], // no settings from disk
    plugins: [],
    skills: [],
    permissionMode: 'dontAsk', // nothing prompts; what is not pre-approved is denied
    persistSession: false,
    hooks: {
      // No matcher: the hook sees every tool. If it fails, the call is blocked.
      PreToolUse: [{ hooks: [preToolUse], onFailure: 'block' }],
    },
  };
}

// ---- Loading and running ----

export class AgentSdkMissingError extends Error {
  constructor(detail: string) {
    super(
      `The Claude Agent SDK driver needs ${AGENT_SDK_PACKAGE}@${AGENT_SDK_VERSION}, an optional dependency that is not installed or could not be loaded (${detail}). ` +
        `Install it with: ${AGENT_SDK_INSTALL}`,
    );
    this.name = 'AgentSdkMissingError';
  }
}

/** The run ended without an answer: an API error, an SDK error result, or no result at all. */
export class AgentSdkRunError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentSdkRunError';
  }
}

async function loadAgentSdk(): Promise<unknown> {
  // A variable, so neither the compiler nor a bundler resolves the package ahead of time.
  const specifier: string = AGENT_SDK_PACKAGE;
  return import(specifier);
}

export interface AgentSdkDriverOptions {
  model?: string;
  /** Replaces the dynamic import. For tests. */
  load?: () => Promise<unknown>;
}

/** Loads the SDK now, so a missing install fails here and not in the middle of a run. */
export async function createAgentSdkDriver(opts: AgentSdkDriverOptions = {}): Promise<ModelDriver> {
  let loaded: unknown;
  try {
    loaded = await (opts.load ?? loadAgentSdk)();
  } catch (err) {
    throw new AgentSdkMissingError(err instanceof Error ? err.message : String(err));
  }
  const m = loaded as Partial<AgentSdkModule> | null;
  if (!m || typeof m.query !== 'function' || typeof m.tool !== 'function' || typeof m.createSdkMcpServer !== 'function') {
    throw new AgentSdkMissingError('the installed package does not export query, tool and createSdkMcpServer');
  }
  const sdk = m as AgentSdkModule;
  const model = opts.model ?? DEFAULT_MODEL;

  return {
    async run(session: RunSession): Promise<string> {
      for await (const msg of sdk.query({ prompt: session.prompt, options: buildSdkOptions(sdk, session, model) })) {
        if (msg.type !== 'result') continue;
        if (msg.subtype === 'success') {
          // `success` with `is_error: true` carries an API error's text in `result`. Only a result
          // that plainly says it is not an error is an answer.
          if (msg.is_error === false && typeof msg.result === 'string') return msg.result;
          const detail = typeof msg.result === 'string' && msg.result ? `: ${msg.result}` : '';
          throw new AgentSdkRunError(`the Agent SDK run of Buddy "${session.buddy.name}" ended on an error, not an answer${detail}`);
        }
        if (msg.subtype === 'error_max_turns') throw new TurnLimitError(session.buddy.name, session.maxTurns);
        const errors = Array.isArray(msg.errors) ? msg.errors.filter((e) => typeof e === 'string').join('; ') : '';
        throw new AgentSdkRunError(`the Agent SDK run of Buddy "${session.buddy.name}" ended with ${msg.subtype ?? 'no result'}${errors ? `: ${errors}` : ''}`);
      }
      throw new AgentSdkRunError(`the Agent SDK run of Buddy "${session.buddy.name}" ended without a result`);
    },
  };
}
