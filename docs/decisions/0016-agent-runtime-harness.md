# 0016: Agent runtime: skills are MCP tools, one governance dispatcher, the Agent SDK is an optional peer

- **Status:** accepted
- **Date:** 2026-12-15
- **Opportunity:** OPP-0017
- **Decided by:** the builder (builder-f717) proposed the plan on the bus; the reviewer (reviewer-5a7d)
  approved it with eight conditions and picked both open choices (optional peer, deny by default). The
  plan check was `auto` at the autopilot level, so no human decided this. A human can veto it.

## Context
The Buddies need a shared runtime: something that takes a Buddy, gives a model its tools and makes sure
every tool call is governed. Nothing of the kind existed. The credential vault and the persistent audit
log are a separate item (OPP-0016), so this item also had to define the seam they will plug into.

## Decision
- **A Buddy is a manifest plus skills; a skill is one MCP tool plus a manifest entry.** Manifests are
  yaml checked by zod (`src/runtime/manifest.ts`). Skills are registered on a real in-process MCP server
  and called through a real MCP client over an in-memory transport, so a skill written here works behind
  any MCP host. That is what makes the Skill Catalog portable.
- **One dispatcher, for every driver.** `src/runtime/dispatcher.ts` is the only path from a model to a
  skill and the only holder of the MCP client. Each call goes `before()` -> MCP `callTool` -> `after()`.
  `before` and `after` fire exactly once per call, denied calls included, so a recorder sees every
  attempt.
- **Deny by default, fail closed.** A call runs only when a policy answers exactly `{ allow: true }`.
  No policy, a policy that throws or answers unclearly, a tool outside the Buddy's manifest and input
  that fails the skill's schema are all denials, and the handler is not invoked. The Buddy manifest's
  `skills` list is the allow-list: only those skills are registered, so the others do not exist for the
  model. If the `after` hook fails, the result is withheld from the model.
- **The model sits behind `ModelDriver`.** A driver gets tool descriptions and a `dispatch` function,
  nothing that can run a skill except through it. Two drivers: a scripted one (tests, offline) and a
  Claude Agent SDK one.
- **The Agent SDK is an optional peer dependency, pinned exactly, loaded by dynamic import.**
  `@anthropic-ai/claude-agent-sdk` 0.3.347 ships a native binary per platform (313 MB unpacked on
  linux-x64). Most people who install Lodestar use the backlog CLI and never run a Buddy, and CI should
  not download it. So it is in `peerDependencies` at an exact version with `optional: true`, no file
  imports it statically, and `createAgentSdkDriver` fails with the install command when it is absent.
  The SDK also peers on `@anthropic-ai/sdk` (>=0.93): the install line names it; it is not a dependency.
- **In the SDK driver the tool handler is the governance point; the PreToolUse hook is a second
  layer.** This is condition 1 of the approved plan. Each skill is registered on the SDK's in-process
  MCP server with a handler that calls `dispatch` once: input check, policy, the skill and the record,
  in the dispatcher, for that call. Nothing is handed from the hook to the handler and the driver
  keeps no state between calls, so overlapping calls cannot read each other's results.
  The hook has no matcher, so the host calls it for every tool the model reaches for. It runs nothing
  and does not ask the policy (`before` fires once per call, in the dispatcher). It denies, and records
  once with the dispatcher's `refuse`, the calls that would never reach a handler: a name that is not
  one of the Buddy's skills on our own server (`Bash`, a bare or foreign name, an unreadable call), and
  input the dispatcher's own check (`inputProblem`) refuses, which the SDK's MCP server would reject
  before the handler or trim. A call the hook allows has no record from the hook: the handler's pass
  writes it. One attempt is one record on both drivers, and no driver judges input itself.
- **Two designs were tried and dropped.** Running the skill from the handler with no input check in
  the hook: input that failed the SDK's own check never reached the dispatcher and went unrecorded.
  Running the whole pass in the hook and having the handler deliver its result: the hand-off could not
  be keyed by call (the handler's second argument is untyped in the pinned version), so a result left
  by one call could be delivered to another. The lesson: do not pass anything between hook and handler.
- **Only what the pinned typings state is relied on.** `onFailure: 'block'` blocks a call whose hook
  throws or returns invalid output. The typings do not say what happens to a call whose hook has not
  answered within its `timeout` (60 seconds here), so nothing depends on it: such a call, if the host
  runs it, still gets the whole dispatcher pass in the handler. The limits (input parsed by the SDK's
  server before the handler, ids on records, a possible second record) are listed in `docs/runtime.md`.
  The session is locked as well: `tools: []` (no built-in tools), `settingSources: []`,
  `strictMcpConfig`, no plugins or SDK skills, `permissionMode: 'dontAsk'`. The hook never answers
  `ask`. PostToolUse is not used: `after` already fires in the dispatcher.
- **An SDK result is an answer only when it says it is not an error.** The SDK can end a turn with
  `subtype: 'success'` and `is_error: true`, the API error's text in `result`. The driver returns
  `result` only when `is_error` is exactly `false`; anything else is an `AgentSdkRunError`.
- **`@modelcontextprotocol/sdk` is a regular dependency** (`^1.32.2`, caret like the others). It brings
  94 packages, about 20 MB on disk (`node_modules` goes from 71 MB to 91 MB), most of it the HTTP server
  side that the in-memory transport does not use.

## Consequences
- The SDK path is not run in CI. It is covered offline by a stand-in module that checks the options
  the driver builds and, checking input before the handler as the real SDK does, that every attempt
  makes one dispatcher pass and that overlapping calls each get their own result and record. A renamed SDK option shows up only in
  the manual smoke run (`docs/runtime.md`), until OPP-0068 adds a typings check (it did: see the
  amendment below). Bump the pin on purpose.
- The driver describes the SDK surface it uses with local types, read from the published typings of
  the pinned version. They must be re-read on every bump (now by the contract check, see the amendment).
- The audit recorder is in memory. The `Governance` interface is the seam for the vault and the
  persistent log (OPP-0016) and may widen then.
- Out of scope here: a CLI command, real connectors, the product Buddies, spend tracking (OPP-0050),
  remote MCP transports.

## Amendment (OPP-0068), 2026-12-15: a typings contract check, in its own install root

- **Decided by:** the builder (builder-d068) proposed the plan on the bus; the reviewer (reviewer-5a7d)
  approved it with eight conditions and chose an amendment here over a new record, so that whoever
  bumps the pin reads one record. The plan check was `auto` at the autopilot level. A human can veto it.
- **What stays true.** The SDK path is still not run in CI: no model call, no key, no platform binary.
  The SDK stays an optional peer, pinned exactly, loaded by dynamic import, and
  `npm ci && npm run check` still work with it absent.
- **What is added.** `npm run check:agent-sdk` (CI job `agent-sdk-contract`) typechecks the driver's
  local types against the published typings of the pinned version. `contract/agent-sdk/contract.ts`
  compares them piece by piece, in the direction each value flows, and requires every key the driver
  names to be declared on the SDK side (for the tool result, with the SDK's index signature taken off)
  and the arguments of each of the three calls to be a complete call. `contract/agent-sdk/drift.ts` feeds the same comparisons
  deliberately wrong copies, one `@ts-expect-error` per mismatch, so the same compile proves the check
  can fail. A renamed, removed or retyped option, field or export now fails a check before a bump merges.
- **Why its own install root.** The platform binary is an optional dependency of the SDK, so
  `npm ci --omit=optional --ignore-scripts` installs the typings without it (about 72 MB; the binary alone is about 313 MB
  on linux-x64). At the repo root that flag skips the SDK itself, because the root lists it as an optional
  peer, and prunes the platform package `tsx` needs. So `contract/agent-sdk/` has its own
  `package.json` and committed lockfile (the SDK and `@anthropic-ai/sdk`, both exact), is not a
  workspace, and the root install, lockfile and `npm run check` are untouched. A test in
  `npm run check` reads the files and fails when the nested pin, its lockfile, `AGENT_SDK_VERSION` and
  the root peer pin disagree.
- **Why not a direct "the module is assignable to `AgentSdkModule`".** It does not hold, by design of
  the local types: they use `unknown` for values the driver only passes through, and the tool result
  is an interface while `CallToolResult` has an index signature. The driver's types were left as they
  are; tightening them is a separate choice.
- **What it does not cover.** It is type-level only. Behaviour that changes behind an unchanged type
  is invisible to it, so the manual smoke run stays in the bump procedure (`docs/runtime.md`).
- **`skipLibCheck: false` in the contract's tsconfig stays.** With it on, an import the SDK's typings
  cannot resolve would turn into `any` and pass. Turning it on later is a weaker check: it needs its
  own reviewed PR that says why, never a quiet fallback.
- **In CI** the job keeps the workflow's `contents: read` token, runs on `pull_request` (never
  `pull_request_target`), sets no secret and no key, and fails when a `claude-agent-sdk-*` platform
  package is installed or the SDK's typings are missing.
