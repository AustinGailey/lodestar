# 0014: Agent runtime: skills are MCP tools, one governance dispatcher, the Agent SDK is an optional peer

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
  nothing that can run a skill. Two drivers: a scripted one (tests, offline) and a Claude Agent SDK one.
- **The Agent SDK is an optional peer dependency, pinned exactly, loaded by dynamic import.**
  `@anthropic-ai/claude-agent-sdk` 0.3.347 ships a native binary per platform (313 MB unpacked on
  linux-x64). Most people who install Lodestar use the backlog CLI and never run a Buddy, and CI should
  not download it. So it is in `peerDependencies` at an exact version with `optional: true`, no file
  imports it statically, and `createAgentSdkDriver` fails with the install command when it is absent.
  The SDK also peers on `@anthropic-ai/sdk` (>=0.93): the install line names it; it is not a dependency.
- **In the SDK driver, governance is in the tool handler; hooks are a second layer.** Each skill is an
  in-process SDK MCP tool whose handler calls the same dispatcher. On top of that the session is locked:
  `tools: []` (no built-in tools), `settingSources: []`, `strictMcpConfig`, no plugins or SDK skills,
  `permissionMode: 'dontAsk'`, and a PreToolUse hook with no matcher (every tool) that denies any name
  outside the manifest and blocks the call if the hook itself fails. The hook never answers `ask`, and
  its `allow` skips nothing because the handler still asks the policy. PostToolUse is not used: `after`
  already fires in the dispatcher, and a second call from a hook would report each call twice.
- **A call the SDK hook denies is still the dispatcher's to record.** No handler runs for it, so the
  hook reports it with the dispatcher's `refuse`: `before` and `after` fire once, the outcome is a
  denial, and nothing can run whatever the policy answers or the tool is called. Every attempt of
  both drivers therefore reaches one dispatcher exactly once, and the audit record is written in one
  place. If the report fails, the hook fails and the SDK blocks the call.
- **An SDK result is an answer only when it says it is not an error.** The SDK can end a turn with
  `subtype: 'success'` and `is_error: true`, the API error's text in `result`. The driver returns
  `result` only when `is_error` is exactly `false`; anything else is an `AgentSdkRunError`.
- **`@modelcontextprotocol/sdk` is a regular dependency** (`^1.32.2`, caret like the others). It brings
  94 packages, about 20 MB on disk (`node_modules` goes from 71 MB to 91 MB), most of it the HTTP server
  side that the in-memory transport does not use.

## Consequences
- The SDK path is not run in CI. It is covered offline by a stand-in module that checks the options
  the driver builds and that its handlers reach the dispatcher. A renamed SDK option shows up only in
  the manual smoke run (`docs/runtime.md`), until OPP-0068 adds a typings check. Bump the pin on purpose.
- The driver describes the SDK surface it uses with local types, read from the published typings of
  the pinned version. They must be re-read on every bump.
- The audit recorder is in memory. The `Governance` interface is the seam for the vault and the
  persistent log (OPP-0016) and may widen then.
- Out of scope here: a CLI command, real connectors, the product Buddies, spend tracking (OPP-0050),
  remote MCP transports.
