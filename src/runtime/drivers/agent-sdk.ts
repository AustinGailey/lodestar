/**
 * The Claude Agent SDK driver: a real model behind the same dispatcher as the scripted driver.
 *
 * The SDK is an optional peer dependency (decision 0014). Nothing here imports it statically:
 * `createAgentSdkDriver` loads it with a dynamic import and fails with the install command when it
 * is absent, so `npm ci && npm run check` work without it. The types below are the small part of
 * the SDK's surface this file uses, written out locally and checked against the published typings
 * of the pinned version (`AGENT_SDK_VERSION`).
 *
 * Two layers keep the model inside the Buddy's manifest:
 *  1. Every skill is exposed as an in-process MCP tool whose handler calls `session.dispatch`, the
 *     same dispatcher the scripted path uses. Governance is enforced there, in the handler.
 *  2. The session is locked down: no built-in tools, no settings from disk, no MCP server or
 *     plugin but ours, and a PreToolUse hook on every tool that denies any name outside the
 *     manifest. The hook never answers 'ask', and its 'allow' skips no check: layer 1 still runs.
 *
 * Every attempt reaches the one dispatcher exactly once: a call the hook allows through its handler
 * (`session.dispatch`), a call the hook denies through `session.refuse`, which records it and runs
 * nothing. So governance and the audit record see what the model reached for, `Bash` included.
 */
import type { z } from 'zod';
import type { ToolOutcome } from '../governance.ts';
import { TurnLimitError, type ModelDriver, type RunSession } from '../harness.ts';

/** Must equal the version pinned in package.json `peerDependencies`. */
export const AGENT_SDK_VERSION = '0.3.347';
export const AGENT_SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
/** The SDK peers on `@anthropic-ai/sdk` (>=0.93); it is installed alongside, never a dependency here. */
export const AGENT_SDK_INSTALL = `npm install --no-save ${AGENT_SDK_PACKAGE}@${AGENT_SDK_VERSION} @anthropic-ai/sdk`;
export const DEFAULT_MODEL = 'claude-opus-5-5';
/** The key of our in-process MCP server. The model sees each skill as `mcp__lodestar__<skill>`. */
export const SDK_SERVER_NAME = 'lodestar';

/** The tool name recorded for a hook call whose input names no tool. */
export const UNREADABLE_TOOL = '(unreadable tool call)';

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
  return answer('allow', 'a skill in the Buddy manifest; the governance dispatcher decides when it runs');
}

/** A dispatcher outcome as the MCP tool result the model reads. */
export function toSdkToolResult(outcome: ToolOutcome): SdkToolResult {
  if (outcome.status === 'ok') return { content: [{ type: 'text', text: outcome.text }] };
  const text = outcome.status === 'denied' ? `Denied by governance: ${outcome.reason}` : `The tool failed: ${outcome.message}`;
  return { content: [{ type: 'text', text }], isError: true };
}

/** The locked-down session options for one run. Every skill handler goes through `session.dispatch`. */
export function buildSdkOptions(sdk: AgentSdkModule, session: RunSession, model: string): SdkOptions {
  let calls = 0;
  const nextId = () => `sdk-call-${++calls}`;
  const tools = session.tools.map((t) =>
    sdk.tool(t.name, t.description, t.input, async (args) =>
      toSdkToolResult(await session.dispatch({ id: nextId(), tool: t.name, input: args })),
    ),
  );
  const allowed = new Set(session.tools.map((t) => qualifiedToolName(t.name)));
  const preToolUse = async (input: unknown): Promise<PreToolUseOutput> => {
    const answer = preToolUseDecision(input, allowed);
    if (answer.hookSpecificOutput.permissionDecision === 'allow') return answer; // its handler dispatches it
    // Denied here, so no handler will run: the dispatcher records the attempt. The call stays denied
    // whatever happens there, and a failure to record blocks it too (`onFailure: 'block'`).
    const i = (input && typeof input === 'object' ? input : {}) as Partial<PreToolUseInput>;
    const tool = typeof i.tool_name === 'string' && i.tool_name ? i.tool_name : UNREADABLE_TOOL;
    await session.refuse({ id: nextId(), tool, input: i.tool_input }, answer.hookSpecificOutput.permissionDecisionReason);
    return answer;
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
