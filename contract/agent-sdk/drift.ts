/**
 * The contract check's self-test: it must be able to fail.
 *
 * Each block below takes one of the driver's local types, changes one thing the way an SDK release
 * could (a renamed option, a retyped field, a value that is no longer allowed) and feeds it to the
 * same comparison `contract.ts` uses. Every such line sits under one `@ts-expect-error`: one directive,
 * one mismatch. If a comparison ever stops noticing its mismatch, the directive is unused, which is
 * itself a compile error, so the `tsc` run that checks the contract also proves the check has teeth.
 *
 * A directive is satisfied by any error on its line, so this file proves nothing on its own:
 * `contract.ts` carries no directive and must compile in the same run. The controls at the top show
 * that the helpers used to build the wrong copies leave a type that still passes when nothing changed.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentSdkModule,
  PreToolUseInput,
  PreToolUseOutput,
  SdkMessage,
  SdkOptions,
  SdkToolResult,
} from '../../src/runtime/drivers/agent-sdk.ts';
import type {
  Expect,
  HookInputMatches,
  HookOutputMatches,
  MessagesMatch,
  ModuleMatches,
  OptionsMatch,
  QueryParamsMatch,
  QueryReturnMatches,
  ResultSubtypeKnown,
  Sdk,
  ServerMatches,
  ToolCallMatches,
  ToolResultMatches,
} from './contract.ts';

/** `T` with the keys of `New` replaced, and `Drop` removed. */
type Change<T, New, Drop extends keyof T = never> = Omit<T, (keyof New & keyof T) | Drop> & New;

type Matcher = SdkOptions['hooks']['PreToolUse'][number];
type WithMatcher<M> = Change<SdkOptions, { hooks: { PreToolUse: M[] } }>;
type Specific = PreToolUseOutput['hookSpecificOutput'];
type WithSpecific<S> = { hookSpecificOutput: S };
type QueryParams = Parameters<AgentSdkModule['query']>[0];
type ServerOptions = Parameters<AgentSdkModule['createSdkMcpServer']>[0];
type LocalTool = AgentSdkModule['tool'];
type ToolArgs = Parameters<LocalTool>;
type ContentItem = SdkToolResult['content'][number];
/** The SDK's own parameter lists, to rebuild with a parameter added or taken away. */
type SdkToolArgs = Parameters<Sdk['tool']>;
type SdkServerArgs = Parameters<Sdk['createSdkMcpServer']>;
type SdkQueryArgs = Parameters<Sdk['query']>;
/** What the SDK's `query` returns (`Query`), and what the driver's local `query` declares. */
type SdkQueryReturn = ReturnType<Sdk['query']>;
type LocalQueryReturn = ReturnType<AgentSdkModule['query']>;

// ---- Controls: rebuilt with nothing changed, each still passes (no directive) ----

export type Controls = [
  Expect<OptionsMatch<Change<SdkOptions, { maxTurns: number }>>>,
  Expect<OptionsMatch<WithMatcher<Change<Matcher, { timeout: number }>>>>,
  Expect<HookInputMatches<Change<PreToolUseInput, { tool_use_id: string }>>>,
  Expect<HookOutputMatches<WithSpecific<Change<Specific, { permissionDecision: 'allow' | 'deny' }>>>>,
  Expect<ToolResultMatches<Change<SdkToolResult, { isError?: boolean }>>>,
  Expect<ToolCallMatches<(...args: ToolArgs) => unknown>>,
  Expect<ModuleMatches<Change<AgentSdkModule, { tool: LocalTool }>>>,
  Expect<ServerMatches<Change<ServerOptions, { version?: string }>>>,
  Expect<QueryParamsMatch<Change<QueryParams, { prompt: string }>>>,
  Expect<MessagesMatch<Change<SdkMessage, { subtype?: string }>>>,
  Expect<ResultSubtypeKnown<'error_max_turns'>>,
  Expect<ToolResultMatches<Change<SdkToolResult, { content: Array<Change<ContentItem, { text: string }>> }>>>,
  // The SDK's parameter lists passed explicitly, unchanged, and with one more optional parameter.
  Expect<ToolCallMatches<LocalTool, SdkToolArgs>>,
  Expect<ServerMatches<ServerOptions, SdkServerArgs>>,
  Expect<QueryParamsMatch<QueryParams, SdkQueryArgs>>,
  Expect<ServerMatches<ServerOptions, [...SdkServerArgs, transport?: string]>>,
  Expect<QueryParamsMatch<QueryParams, [...SdkQueryArgs, session?: string]>>,
  // The SDK's return type passed explicitly, and an async generator of its messages.
  Expect<QueryReturnMatches<LocalQueryReturn, SdkQueryReturn>>,
  Expect<QueryReturnMatches<LocalQueryReturn, AsyncGenerator<SDKMessage, void>>>,
  // The driver passing a fifth argument of the type the SDK takes there.
  Expect<ToolCallMatches<(...args: [...ToolArgs, extras: SdkToolArgs[4]]) => unknown>>,
];

// ---- Session options ----

// @ts-expect-error a renamed option: `maxTurns` -> `maxTurn`
export type D01 = Expect<OptionsMatch<Change<SdkOptions, { maxTurn: number }, 'maxTurns'>>>;

// @ts-expect-error a wrong `settingSources` value: 'disk' is not a setting source
export type D02 = Expect<OptionsMatch<Change<SdkOptions, { settingSources: ['disk'] }>>>;

// @ts-expect-error a value the option no longer takes: `permissionMode: 'never'`
export type D03 = Expect<OptionsMatch<Change<SdkOptions, { permissionMode: 'never' }>>>;

// @ts-expect-error a wrong field type: `maxTurns` as a string
export type D04 = Expect<OptionsMatch<Change<SdkOptions, { maxTurns: string }>>>;

// @ts-expect-error a renamed hook event: `PreToolUse` -> `BeforeToolUse`
export type D05 = Expect<OptionsMatch<Change<SdkOptions, { hooks: { BeforeToolUse: Matcher[] } }>>>;

// ---- The hook matcher ----

// @ts-expect-error a renamed hook-matcher key: `timeout` -> `timeoutSeconds`
export type D06 = Expect<OptionsMatch<WithMatcher<Change<Matcher, { timeoutSeconds: number }, 'timeout'>>>>;

// @ts-expect-error a wrong value for `onFailure`: 'deny' is not one of its values
export type D07 = Expect<OptionsMatch<WithMatcher<Change<Matcher, { onFailure: 'deny' }>>>>;

// ---- The hook's input ----

// @ts-expect-error a renamed hook input field: `tool_use_id` -> `toolUseId`
export type D08 = Expect<HookInputMatches<Change<PreToolUseInput, { toolUseId: string }, 'tool_use_id'>>>;

// @ts-expect-error a renamed optional hook input field: `mcp_server` -> `mcpServer`
export type D09 = Expect<HookInputMatches<Change<PreToolUseInput, { mcpServer?: { name: string; source: string } }, 'mcp_server'>>>;

// @ts-expect-error a wrong field type: `tool_name` as a number
export type D10 = Expect<HookInputMatches<Change<PreToolUseInput, { tool_name: number }>>>;

// @ts-expect-error a renamed field inside `mcp_server`: `source` -> `origin`
export type D11 = Expect<HookInputMatches<Change<PreToolUseInput, { mcp_server?: { name: string; origin: string } }>>>;

// ---- The hook's output ----

// @ts-expect-error a renamed output field: `permissionDecision` -> `decision`
export type D12 = Expect<HookOutputMatches<WithSpecific<Change<Specific, { decision: 'allow' | 'deny' }, 'permissionDecision'>>>>;

// @ts-expect-error a decision the SDK does not know: 'refuse'
export type D13 = Expect<HookOutputMatches<WithSpecific<Change<Specific, { permissionDecision: 'allow' | 'refuse' }>>>>;

// @ts-expect-error a renamed envelope: `hookSpecificOutput` -> `hookOutput`
export type D14 = Expect<HookOutputMatches<{ hookOutput: Specific }>>;

// ---- Tools, the server, the module ----

// @ts-expect-error a wrong tool result: content items with `value` where `text` is required
export type D15 = Expect<ToolResultMatches<Change<SdkToolResult, { content: Array<{ type: 'text'; value: string }> }>>>;

// @ts-expect-error a wrong field type in the tool result: `isError` as a string
export type D16 = Expect<ToolResultMatches<Change<SdkToolResult, { isError?: string }>>>;

// @ts-expect-error a renamed optional key in the tool result: `isError` -> `is_error`
export type D24 = Expect<ToolResultMatches<Change<SdkToolResult, { is_error?: boolean }, 'isError'>>>;

// @ts-expect-error a key the SDK's content item does not name: `annotation`
export type D25 = Expect<ToolResultMatches<Change<SdkToolResult, { content: Array<ContentItem & { annotation?: string }> }>>>;

// @ts-expect-error a handler that cannot take the parsed arguments the SDK passes
export type D17 = Expect<ToolCallMatches<(name: string, description: string, shape: ToolArgs[2], handler: (args: string) => Promise<SdkToolResult>) => unknown>>;

// @ts-expect-error an input schema that is not a zod shape
export type D18 = Expect<ToolCallMatches<(name: string, description: string, shape: { field: 'string' }, handler: ToolArgs[3]) => unknown>>;

// @ts-expect-error a renamed export: `createSdkMcpServer` -> `createMcpServer`
export type D19 = Expect<ModuleMatches<Change<AgentSdkModule, { createMcpServer: AgentSdkModule['createSdkMcpServer'] }, 'createSdkMcpServer'>>>;

// @ts-expect-error a renamed server option: `version` -> `serverVersion`
export type D20 = Expect<ServerMatches<Change<ServerOptions, { serverVersion?: string }, 'version'>>>;

// ---- A parameter the SDK newly requires, or no longer takes ----

// @ts-expect-error `tool` with its optional fifth parameter made required
export type D26 = Expect<ToolCallMatches<LocalTool, Required<SdkToolArgs>>>;

// @ts-expect-error `tool` without the handler parameter: the driver passes one argument too many
export type D27 = Expect<ToolCallMatches<LocalTool, [SdkToolArgs[0], SdkToolArgs[1], SdkToolArgs[2]]>>;

// @ts-expect-error the driver passing a fifth argument of a type the SDK does not take there
export type D34 = Expect<ToolCallMatches<(...args: [...ToolArgs, extras: number]) => unknown>>;

// @ts-expect-error a tool name the driver passes as a number
export type D35 = Expect<ToolCallMatches<(name: number, description: string, shape: ToolArgs[2], handler: ToolArgs[3]) => unknown>>;

// @ts-expect-error `createSdkMcpServer` with a required second parameter
export type D28 = Expect<ServerMatches<ServerOptions, [...SdkServerArgs, transport: string]>>;

// @ts-expect-error `query` with a required second parameter
export type D29 = Expect<QueryParamsMatch<QueryParams, [...SdkQueryArgs, session: string]>>;

// ---- The query and its messages ----

// @ts-expect-error `query` returning a promise of the query (an async `query`): not async-iterable
export type D30 = Expect<QueryReturnMatches<LocalQueryReturn, Promise<SdkQueryReturn>>>;

// @ts-expect-error `query` returning a synchronous iterable of messages
export type D31 = Expect<QueryReturnMatches<LocalQueryReturn, Iterable<SDKMessage>>>;

// @ts-expect-error `query` returning `Promise<void>`
export type D32 = Expect<QueryReturnMatches<LocalQueryReturn, Promise<void>>>;

// @ts-expect-error `query` returning `void`
export type D33 = Expect<QueryReturnMatches<LocalQueryReturn, void>>;

// @ts-expect-error a renamed query parameter: `prompt` -> `input`
export type D21 = Expect<QueryParamsMatch<Change<QueryParams, { input: string }, 'prompt'>>>;

// @ts-expect-error a message field read with the wrong type: `subtype` as a number
export type D22 = Expect<MessagesMatch<Change<SdkMessage, { subtype?: number }>>>;

// @ts-expect-error a result subtype the SDK does not have: 'error_turn_limit'
export type D23 = Expect<ResultSubtypeKnown<'error_turn_limit'>>;
