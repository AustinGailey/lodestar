/**
 * The Claude Agent SDK driver: a real model behind the same dispatcher as the scripted driver.
 *
 * The SDK is an optional peer dependency (decision 0016). Nothing here imports it statically:
 * `createAgentSdkDriver` loads it with a dynamic import and fails with the install command when it
 * is absent, so `npm ci && npm run check` work without it. The types below are the small part of
 * the SDK's surface this file uses, written out locally and checked against the published typings
 * of the pinned version (`AGENT_SDK_VERSION`). `npm run check:agent-sdk` makes that comparison
 * (`contract/agent-sdk/`, its own install root; CI job `agent-sdk-contract`).
 *
 * The tool handler is the governance point, as on the scripted path. Each skill is registered on the
 * in-process MCP server with a handler that makes one call: `session.dispatch`. The dispatcher
 * checks the input, asks the policy, runs the skill and writes the record, once, for that call, and
 * the handler returns that outcome to the model. No skill can run any other way, and nothing is
 * handed from the hook to the handler: there is no state shared between calls.
 *
 * The PreToolUse hook is a second layer. It runs nothing and it never asks the policy (the policy's
 * `before` fires once per call, in the dispatcher). It turns down, and records with
 * `session.refuse`, exactly the calls that would never reach a handler:
 *  - any name that is not one of the Buddy's skills on our own server (`Bash`, a bare skill name,
 *    another server's tool, an unreadable call);
 *  - input the dispatcher's own check (`session.inputProblem`) refuses. The hook sees the input as
 *    the model sent it. The SDK's MCP server would reject some of it before the handler (a wrong
 *    type, a missing field) and may drop an unknown field; here both are recorded denials.
 * Every other call it allows without a record: the handler's dispatcher pass writes that one. So a
 * call the hook allows has one record, and a call it denies has one record.
 *
 * What the pinned typings do not promise, and this file does not rely on:
 *  - The handler's `extra` argument is `unknown`, so the handler does not know the host's id for
 *    the call. Its records carry the driver's own ids (`sdk-call-N`); hook refusals carry the
 *    host's `tool_use_id`.
 *  - The handler gets the input after the SDK's server has parsed it against the skill's shape
 *    (defaults filled in). The dispatcher checks that again, strictly, and records it as received.
 *  - `onFailure: 'block'` blocks a call whose hook throws or returns invalid output. What happens
 *    to a call whose hook has not answered within `timeout` is not stated. If the host lets such a
 *    call through it still gets the whole dispatcher pass in the handler, so nothing runs without
 *    the policy and a record; what is lost is only the hook's check of the raw input.
 *
 * The session is locked down as well: no built-in tools, no settings from disk, no MCP server or
 * plugin but ours. The hook never answers 'ask'.
 */
import type { z } from 'zod';
import { UNREADABLE_TOOL, type ToolOutcome } from '../governance.ts';
import { TurnLimitError, type ModelDriver, type RunSession } from '../harness.ts';

/** Must equal the version pinned in package.json `peerDependencies` and in `contract/agent-sdk/package.json`. */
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
      hooks: Array<(input: unknown, toolUseID?: string, options?: { signal: AbortSignal }) => Promise<PreToolUseOutput>>;
      /** Seconds. */
      timeout: number;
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

/** Seconds the host gives the PreToolUse hook. The hook runs no skill, so this is ample. */
export const HOOK_TIMEOUT_SECONDS = 60;
const ALLOW_REASON = 'a skill in the Buddy manifest; the governance dispatcher in the tool handler decides whether it runs';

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
  return answer('allow', ALLOW_REASON);
}

/** A dispatcher outcome as the MCP tool result the model reads. */
export function toSdkToolResult(outcome: ToolOutcome): SdkToolResult {
  if (outcome.status === 'ok') return { content: [{ type: 'text', text: outcome.text }] };
  const text = outcome.status === 'denied' ? `Denied by governance: ${outcome.reason}` : `The tool failed: ${outcome.message}`;
  return { content: [{ type: 'text', text }], isError: true };
}

/**
 * The locked-down session options for one run. Each tool handler makes the one dispatcher pass for
 * its call; the PreToolUse hook refuses what would never reach a handler (see the file header).
 */
export function buildSdkOptions(sdk: AgentSdkModule, session: RunSession, model: string): SdkOptions {
  let calls = 0;
  const nextId = () => `sdk-call-${++calls}`;
  const skillOf = new Map(session.tools.map((t) => [qualifiedToolName(t.name), t.name]));
  const allowed = new Set(skillOf.keys());
  const deny = (permissionDecisionReason: string): PreToolUseOutput => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason },
  });

  const tools = session.tools.map((t) =>
    sdk.tool(t.name, t.description, t.input, async (args) => {
      // The governance point: check, policy, the skill and the record, once, for this call.
      try {
        return toSdkToolResult(await session.dispatch({ id: nextId(), tool: t.name, input: args }));
      } catch (err) {
        // The dispatcher does not throw. If it ever does, the model gets an error, never a result.
        return toSdkToolResult({ status: 'error', message: `the call could not be dispatched: ${err instanceof Error ? err.message : String(err)}` });
      }
    }),
  );

  // Runs no skill and keeps nothing. If it throws, the host blocks the call (`onFailure: 'block'`).
  const preToolUse = async (input: unknown): Promise<PreToolUseOutput> => {
    const gate = preToolUseDecision(input, allowed);
    const i = (input && typeof input === 'object' ? input : {}) as Partial<PreToolUseInput>;
    // The host's own id for the call, so a refusal can be matched to the SDK transcript.
    const id = () => (typeof i.tool_use_id === 'string' && i.tool_use_id ? i.tool_use_id : nextId());
    const name = typeof i.tool_name === 'string' && i.tool_name ? i.tool_name : UNREADABLE_TOOL;
    const skill = gate.hookSpecificOutput.permissionDecision === 'allow' ? skillOf.get(name) : undefined;
    if (skill === undefined) {
      // Not one of our skills: recorded under the name the model used, and nothing runs.
      const reason = gate.hookSpecificOutput.permissionDecision === 'deny' ? gate.hookSpecificOutput.permissionDecisionReason : 'the tool name could not be read';
      await session.refuse({ id: id(), tool: name, input: i.tool_input }, reason);
      return deny(reason);
    }
    // Input the dispatcher would refuse may never reach the handler, or reach it changed: record it here.
    const problem = session.inputProblem({ tool: skill, input: i.tool_input });
    if (problem !== undefined) {
      await session.refuse({ id: id(), tool: skill, input: i.tool_input }, problem);
      return deny(`Denied by governance: ${problem}`);
    }
    return gate; // allowed, not recorded: the handler's dispatcher pass decides and records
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
      // No matcher: the hook sees every tool. If it throws, the call is blocked.
      PreToolUse: [{ hooks: [preToolUse], timeout: HOOK_TIMEOUT_SECONDS, onFailure: 'block' }],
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
