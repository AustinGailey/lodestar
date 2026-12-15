/**
 * Contract check: the Agent SDK driver's local types against the published typings of the pinned SDK.
 *
 * `src/runtime/drivers/agent-sdk.ts` never imports the SDK; it writes out the part of the surface it
 * uses. This file imports both and fails to compile when they no longer fit. It is types only: it
 * emits nothing, runs nothing, and needs neither the platform binary nor a key. It is compiled by
 * `npm run check:agent-sdk` (its own install root, see `docs/runtime.md`), never by `npm run check`.
 *
 * Each comparison goes in the direction the value flows: what the driver hands to the SDK must be
 * assignable to what the SDK accepts, what the SDK hands to the driver must be assignable to what the
 * driver reads. Assignability alone does not notice a renamed optional key (the old name is then just
 * an extra property), so every key the driver names must also be a declared key on the SDK side. Where
 * the SDK's type has an index signature (the tool result), the index signature is taken off first:
 * with it, every name would count as declared. Comparing arguments one position at a time does not
 * notice a parameter the SDK newly requires either, so each call is also checked for its length.
 *
 * `Parameters<>` and `ReturnType<>` read only the last overload of a function, while a call resolves
 * to the first overload that accepts its arguments. So what `query`, `tool` and `createSdkMcpServer`
 * return, and what `query` yields, are taken from the driver's three calls made on the real module
 * (`callQuery`, `callTool`, `callServer` below): the compiler resolves them as it resolves the driver's.
 * Those arrows are declared and never called (`noEmit`, and nothing imports this file at run time).
 *
 * No `@ts-expect-error` or `@ts-ignore` belongs in this file. The comparisons are generic in the
 * local type so that `drift.ts` can feed them deliberately wrong copies and prove they fail.
 */
import type {
  HookCallback,
  HookCallbackMatcher,
  Options,
  PreToolUseHookInput,
  PreToolUseHookSpecificOutput,
  SDKMessage,
  SDKResultError,
  SDKResultMessage,
  SDKResultSuccess,
  SyncHookJSONOutput,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  AgentSdkModule,
  PreToolUseInput,
  PreToolUseOutput,
  SdkMessage,
  SdkOptions,
  SdkToolResult,
} from '../../src/runtime/drivers/agent-sdk.ts';

/** The real module, as the driver's dynamic import would get it. */
export type Sdk = typeof import('@anthropic-ai/claude-agent-sdk');

// ---- Helpers ----

export type Expect<T extends true> = T;
/** True only when every member is `true`. */
export type All<T extends readonly boolean[]> = [T[number]] extends [true] ? true : false;
export type IsAny<T> = 0 extends 1 & T ? true : false;
export type NotAny<T> = IsAny<T> extends true ? false : true;
/** False for `never`: a type inferred from something that no longer has the expected shape. */
export type NotNever<T> = [T] extends [never] ? false : true;
export type Assignable<From, To> = [From] extends [To] ? true : false;
export type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
/** Every key the local type names is a declared key of the SDK's type. */
export type KeysDeclared<Local, Remote> = [Exclude<keyof Local, keyof Remote>] extends [never] ? true : false;
/** `T` without its index signatures: only the keys it names. */
export type Named<T> = { [K in keyof T as string extends K ? never : number extends K ? never : symbol extends K ? never : K]: T[K] };
/**
 * A call with the driver's arguments is a complete call. The driver's argument list, typed position
 * by position as the SDK types it, must be a valid argument list for the SDK: false when the SDK
 * requires a parameter past the ones the driver passes, and when it no longer takes one of them.
 */
export type CallComplete<LArgs extends readonly unknown[], RArgs extends readonly unknown[]> = Assignable<
  { [K in keyof LArgs]: K extends keyof RArgs ? RArgs[K] : never },
  RArgs
>;
/**
 * Each argument the driver passes is one the SDK takes at that position, for every position the
 * driver passes. Positions in `Skip` are compared another way.
 */
export type ArgsAssignable<LArgs extends readonly unknown[], RArgs extends readonly unknown[], Skip = never> = All<
  [...{ [K in keyof LArgs]: K extends Skip ? true : K extends keyof RArgs ? Assignable<LArgs[K], RArgs[K]> : false }]
>;
/** An interface as a plain object type (an interface is not assignable to a type with an index signature). */
export type Plain<T> = { [K in keyof T]: T[K] };

// ---- The driver's three calls, resolved by the compiler against the real module ----

type LocalToolArgs = Parameters<AgentSdkModule['tool']>;
/** `sdk.query({ prompt, options })`, as the driver's `for await` makes it. */
const callQuery = (s: Sdk, params: { prompt: string; options: Options }) => s.query(params);
/** `sdk.tool(name, description, shape, handler)`, as `buildSdkOptions` makes it. */
const callTool = (
  s: Sdk,
  name: LocalToolArgs[0],
  description: LocalToolArgs[1],
  shape: LocalToolArgs[2],
  handler: (args: Record<string, unknown>) => Promise<Plain<SdkToolResult>>,
) => s.tool(name, description, shape, handler);
/** `sdk.createSdkMcpServer({ name, version, tools })`, with what `tool` returned. */
const callServer = (s: Sdk, options: { name: string; version: string; tools: Array<SdkToolCallReturn> }) =>
  s.createSdkMcpServer(options);
/** What the driver's `tool` call returns: the overload the call resolves to, not the last one. */
export type SdkToolCallReturn = ReturnType<typeof callTool>;
/** What the driver's `createSdkMcpServer` call returns. */
export type SdkServerCallReturn = ReturnType<typeof callServer>;

// ---- The SDK's side resolved: nothing the comparisons use is `any` ----

type SdkTool = Sdk['tool'];
type SdkToolArgs = Parameters<SdkTool>;
type SdkToolHandler = SdkToolArgs[3];
/** What a tool handler must resolve to (`CallToolResult`, from the SDK's own import of the MCP typings). */
export type SdkHandlerResult = Awaited<ReturnType<SdkToolHandler>>;
/** The text item of a tool result's content, the only kind the driver writes. */
type SdkTextContent = Extract<SdkHandlerResult['content'][number], { type: 'text' }>;
type SdkServer = ReturnType<Sdk['createSdkMcpServer']>;
type SdkServerArgs = Parameters<Sdk['createSdkMcpServer']>;
type SdkServerOptions = SdkServerArgs[0];
type SdkQueryArgs = Parameters<Sdk['query']>;
type SdkQueryParams = SdkQueryArgs[0];
/** What the driver's `query` call returns: the overload the call resolves to, not the last one. */
export type SdkQueryReturn = ReturnType<typeof callQuery>;
/**
 * What a `for await` over the return yields; `never` when the return is not an async iterable. A
 * generator's return value is not part of it: `for await` throws that away.
 */
export type YieldOf<R> = R extends AsyncIterable<infer M> ? M : never;
type SdkYield = YieldOf<SdkQueryReturn>;
/**
 * What the driver's PreToolUse hook is called with: the PreToolUse member of the input union a matcher's
 * hook receives, not the exported `PreToolUseHookInput` alias.
 */
type SdkHookInput = Parameters<HookCallbackMatcher['hooks'][number]>[0];
export type SdkPreToolUseInput = Extract<SdkHookInput, { hook_event_name: 'PreToolUse' }>;

export type SdkTypesResolved = All<
  [
    NotAny<Sdk>,
    NotAny<Sdk['query']>,
    NotAny<SdkTool>,
    NotAny<Sdk['createSdkMcpServer']>,
    NotAny<Options>,
    NotAny<NonNullable<Options['hooks']>>,
    NotAny<NonNullable<Options['mcpServers']>[string]>,
    NotAny<HookCallbackMatcher>,
    NotAny<HookCallback>,
    NotAny<Parameters<HookCallback>[0]>,
    NotAny<PreToolUseHookInput>,
    NotAny<PreToolUseHookInput['mcp_server']>,
    NotAny<SdkHookInput>,
    NotAny<SdkPreToolUseInput>,
    NotAny<SyncHookJSONOutput>,
    NotAny<PreToolUseHookSpecificOutput>,
    NotAny<SdkToolHandler>,
    NotAny<Parameters<SdkTool>[2]>,
    NotAny<SdkHandlerResult>,
    NotAny<SdkHandlerResult['content']>,
    NotAny<SdkTextContent>,
    NotAny<SdkServer>,
    NotAny<SdkServer['instance']>,
    NotAny<SdkToolCallReturn>,
    NotAny<SdkServerCallReturn>,
    NotAny<SdkServerOptions>,
    NotAny<SdkQueryParams>,
    NotAny<SdkQueryReturn>,
    NotAny<SdkYield>,
    // Without this, a `query` that stops returning an async iterable makes `SdkYield` `never`, and
    // every comparison from `never` holds.
    NotNever<SdkYield>,
    NotAny<SDKMessage>,
    NotAny<SDKResultMessage>,
    NotAny<SDKResultSuccess>,
    NotAny<SDKResultError>,
    // A named SDK type that has become `never` would let every comparison from it hold, and every
    // comparison to it fail only in `drift.ts`.
    NotNever<Options>,
    NotNever<NonNullable<Options['hooks']>>,
    NotNever<HookCallbackMatcher>,
    NotNever<HookCallback>,
    NotNever<SdkHookInput>,
    NotNever<PreToolUseHookInput>,
    NotNever<SdkPreToolUseInput>,
    NotNever<SyncHookJSONOutput>,
    NotNever<PreToolUseHookSpecificOutput>,
    NotNever<SdkHandlerResult>,
    NotNever<SdkTextContent>,
    NotNever<SdkServerOptions>,
    NotNever<SdkQueryParams>,
    NotNever<SdkToolCallReturn>,
    NotNever<SdkServerCallReturn>,
    NotNever<SDKMessage>,
    NotNever<SDKResultMessage>,
    NotNever<SDKResultSuccess>,
    NotNever<SDKResultError>,
  ]
>;

// ---- The module exports the three functions the driver calls ----

export type ModuleMatches<LModule> = KeysDeclared<LModule, Named<Sdk>>;

// ---- Session options: driver -> SDK ----

type HooksOf<L> = L extends { hooks: infer H } ? H : never;
type MatcherOf<L> = HooksOf<L> extends { PreToolUse: Array<infer M> } ? M : never;

/**
 * `mcpServers` is left out of the assignability check on purpose: the driver types its values as
 * `unknown` because it only passes through what `createSdkMcpServer` returned (`ServerMatches`).
 */
export type OptionsMatch<LOptions> = All<
  [
    Assignable<Omit<LOptions, 'mcpServers'>, Options>,
    KeysDeclared<LOptions, Named<Options>>,
    KeysDeclared<HooksOf<LOptions>, Named<NonNullable<Options['hooks']>>>,
    Assignable<MatcherOf<LOptions>, HookCallbackMatcher>,
    KeysDeclared<MatcherOf<LOptions>, Named<HookCallbackMatcher>>,
  ]
>;

/**
 * `query` takes `{ prompt: string, options }` as its one argument and nothing the driver does not know
 * about is required. `RArgs` is the SDK's parameter list; only `drift.ts` passes another one.
 */
export type QueryParamsMatch<LParams, RArgs extends readonly unknown[] = SdkQueryArgs> = All<
  [
    KeysDeclared<LParams, Named<SdkQueryParams>>,
    Assignable<{ prompt: string; options: Options }, SdkQueryParams>,
    CallComplete<[LParams], RArgs>,
  ]
>;

// ---- PreToolUse hook: SDK -> driver (input), driver -> SDK (output) ----

/**
 * What the hook receives can be read as the driver's input. `RInput` is the PreToolUse member of the
 * SDK's hook input union; only `drift.ts` passes another one. The exported alias is held to it too.
 */
export type HookInputMatches<LInput, RInput = SdkPreToolUseInput> = All<
  [
    NotNever<RInput>,
    Assignable<RInput, LInput>,
    KeysDeclared<LInput, Named<RInput>>,
    Assignable<PreToolUseHookInput, LInput>,
    KeysDeclared<LInput, Named<PreToolUseHookInput>>,
  ]
>;

type SpecificOf<L> = L extends { hookSpecificOutput: infer S } ? S : never;

export type HookOutputMatches<LOutput> = All<
  [
    Assignable<LOutput, SyncHookJSONOutput>,
    KeysDeclared<LOutput, Named<SyncHookJSONOutput>>,
    Assignable<SpecificOf<LOutput>, PreToolUseHookSpecificOutput>,
    KeysDeclared<SpecificOf<LOutput>, Named<PreToolUseHookSpecificOutput>>,
    Assignable<LOutput, Awaited<ReturnType<HookCallback>>>,
  ]
>;

// ---- Tools and the in-process server: driver -> SDK ----

type LocalTool = AgentSdkModule['tool'];
type LocalHandler = Parameters<LocalTool>[3];

/**
 * The handler's result is a valid `CallToolResult`, key by key. `CallToolResult` and its content items
 * have an index signature, so a renamed key (`isError`, `text`) would still be assignable: the keys the
 * driver names are checked against the SDK's named keys only.
 */
export type ToolResultMatches<LResult> = All<
  [
    Assignable<Plain<LResult>, SdkHandlerResult>,
    KeysDeclared<LResult, Named<SdkHandlerResult>>,
    Assignable<ContentOf<LResult>, SdkHandlerResult['content'][number]>,
    KeysDeclared<ContentOf<LResult>, Named<SdkTextContent>>,
  ]
>;
type ContentOf<L> = L extends { content: Array<infer C> } ? C : never;

/**
 * `tool(name, description, shape, handler)`: each argument the driver passes is one the SDK takes, and
 * the four of them are a complete call. `RArgs` is the SDK's parameter list; only `drift.ts` passes
 * another one.
 */
export type ToolCallMatches<LTool extends (...args: never[]) => unknown, RArgs extends readonly unknown[] = SdkToolArgs> = All<
  [
    CallComplete<Parameters<LTool>, RArgs>,
    // Every position but the handler's (compared below, from the SDK's side), however many the driver passes.
    ArgsAssignable<Parameters<LTool>, RArgs, '3'>,
    // The SDK calls the handler with the parsed arguments: the driver's handler must accept them.
    Assignable<Parameters<SdkToolHandler>[0], Parameters<Extract<Parameters<LTool>[3], (...args: never[]) => unknown>>[0]>,
  ]
>;

/** The file header of the driver relies on this: the handler is not told the host's id for the call. */
export type HandlerExtraIsUnknown = Same<Parameters<SdkToolHandler>[1], unknown>;

/** `RArgs` is the SDK's parameter list for `createSdkMcpServer`; only `drift.ts` passes another one. */
export type ServerMatches<LServerOptions, RArgs extends readonly unknown[] = SdkServerArgs> = All<
  [
    CallComplete<[LServerOptions], RArgs>,
    KeysDeclared<LServerOptions, Named<SdkServerOptions>>,
    Assignable<Omit<LServerOptions, 'tools'>, Omit<SdkServerOptions, 'tools'>>,
    // What `tool` returns is an element of `tools`, and what the server call returns is an `mcpServers` value.
    Assignable<ReturnType<SdkTool>, NonNullable<SdkServerOptions['tools']>[number]>,
    Assignable<SdkServer, NonNullable<Options['mcpServers']>[string]>,
  ]
>;

/**
 * What the driver's `tool` call resolves to returning is a `tools` element. `RReturn` is that return;
 * only `drift.ts` passes another one (from a module with an overload added in front).
 */
export type ToolReturnMatches<RReturn = SdkToolCallReturn> = All<
  [NotAny<RReturn>, NotNever<RReturn>, Assignable<RReturn, NonNullable<SdkServerOptions['tools']>[number]>]
>;

/**
 * What the driver's `createSdkMcpServer` call resolves to returning is an `mcpServers` value. `RReturn`
 * is that return; only `drift.ts` passes another one.
 */
export type ServerReturnMatches<RReturn = SdkServerCallReturn> = All<
  [NotAny<RReturn>, NotNever<RReturn>, Assignable<RReturn, NonNullable<Options['mcpServers']>[string]>]
>;

// ---- Messages: SDK -> driver ----

/**
 * What `query` returns is what the driver's local `query` declares: an async iterable, which the
 * driver consumes with `for await`. `RReturn` is the SDK's return type; only `drift.ts` passes another
 * one. The not-`never` line stops a return that is no longer an async iterable from passing
 * `MessagesMatch` vacuously.
 */
export type QueryReturnMatches<LReturn, RReturn = SdkQueryReturn> = All<
  [Assignable<RReturn, LReturn>, Assignable<RReturn, AsyncIterable<unknown>>, NotNever<YieldOf<RReturn>>]
>;

/** Everything the driver's `query` call yields can be read as the driver's message type. */
export type MessagesMatch<LMessage> = All<[Assignable<SdkYield, LMessage>, Assignable<SDKMessage, LMessage>]>;

/** A subtype the driver branches on is still one the SDK's result messages can carry. */
export type ResultSubtypeKnown<S extends string> = Assignable<S, SDKResultMessage['subtype']>;

/**
 * `RYield` is what the driver's `query` call yields; only `drift.ts` passes another one. The result
 * must be among the yielded messages: a generator's return value never reaches the driver's loop.
 */
export type ResultMessagesMatch<RYield = SdkYield> = All<
  [
    // What the driver's loop gets with `type: 'result'` is exactly success or error.
    Same<Extract<RYield, { type: 'result' }>, SDKResultMessage>,
    // Only result messages have `type: 'result'`, and they are exactly success or error.
    Same<Extract<SDKMessage, { type: 'result' }>, SDKResultMessage>,
    Same<SDKResultSuccess['subtype'], 'success'>,
    Same<SDKResultSuccess['is_error'], boolean>,
    Same<SDKResultSuccess['result'], string>,
    Same<SDKResultError['errors'], string[]>,
    ResultSubtypeKnown<'success'>,
    Assignable<'error_max_turns', SDKResultError['subtype']>,
  ]
>;

// ---- The contract: every line must hold for the driver's types as they are ----

export type Contract = [
  Expect<SdkTypesResolved>,
  Expect<ModuleMatches<AgentSdkModule>>,
  Expect<OptionsMatch<SdkOptions>>,
  Expect<QueryParamsMatch<Parameters<AgentSdkModule['query']>[0]>>,
  Expect<HookInputMatches<PreToolUseInput>>,
  Expect<HookOutputMatches<PreToolUseOutput>>,
  Expect<ToolResultMatches<SdkToolResult>>,
  Expect<ToolResultMatches<Awaited<ReturnType<LocalHandler>>>>,
  Expect<ToolCallMatches<LocalTool>>,
  Expect<HandlerExtraIsUnknown>,
  Expect<ServerMatches<Parameters<AgentSdkModule['createSdkMcpServer']>[0]>>,
  Expect<ToolReturnMatches>,
  Expect<ServerReturnMatches>,
  Expect<QueryReturnMatches<ReturnType<AgentSdkModule['query']>>>,
  Expect<MessagesMatch<SdkMessage>>,
  Expect<ResultMessagesMatch>,
];
