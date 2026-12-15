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
- **In the SDK driver, the PreToolUse hook makes the dispatcher pass; tool handlers only deliver.**
  The hook has no matcher, so the host calls it for every tool the model reaches for, with the input as
  the model sent it and before the SDK's MCP server checks or trims that input. For a manifest skill on
  our own server the hook calls `dispatch`: schema check, policy, the skill and the record, in the
  dispatcher. It answers `allow` only when that pass ended `ok`, and `deny` with the recorded reason
  otherwise. The SDK tool handler runs no skill: it returns the result waiting for that call (matched by
  tool and input). A first version ran the skill from the handler; a call whose input failed the SDK's
  own check then never reached the dispatcher, and unknown fields were dropped before it saw them. With
  the pass in the hook, nothing the host does after the hook can lose an attempt or change its input.
  The session is locked as well: `tools: []` (no built-in tools), `settingSources: []`,
  `strictMcpConfig`, no plugins or SDK skills, `permissionMode: 'dontAsk'`. The hook never answers
  `ask`, and the host blocks the call if the hook fails. PostToolUse is not used: `after` already
  fires in the dispatcher. A skill therefore runs within the host's hook timeout.
- **An attempt that is not a skill call is still the dispatcher's to record.** `Bash`, a bare or
  foreign tool name, an unreadable hook input, and a handler reached with no result waiting are
  reported with the dispatcher's `refuse`: `before` and `after` fire once, the outcome is a denial,
  and nothing can run whatever the policy answers. Every attempt of both drivers therefore makes
  exactly one dispatcher pass and one record, and no driver checks input or decides anything itself.
- **An SDK result is an answer only when it says it is not an error.** The SDK can end a turn with
  `subtype: 'success'` and `is_error: true`, the API error's text in `result`. The driver returns
  `result` only when `is_error` is exactly `false`; anything else is an `AgentSdkRunError`.
- **`@modelcontextprotocol/sdk` is a regular dependency** (`^1.32.2`, caret like the others). It brings
  94 packages, about 20 MB on disk (`node_modules` goes from 71 MB to 91 MB), most of it the HTTP server
  side that the in-memory transport does not use.

## Consequences
- The SDK path is not run in CI. It is covered offline by a stand-in module that checks the options
  the driver builds and, checking input before the handler as the real SDK does, that every attempt
  makes one dispatcher pass. A renamed SDK option shows up only in
  the manual smoke run (`docs/runtime.md`), until OPP-0068 adds a typings check. Bump the pin on purpose.
- The driver describes the SDK surface it uses with local types, read from the published typings of
  the pinned version. They must be re-read on every bump.
- The audit recorder is in memory. The `Governance` interface is the seam for the vault and the
  persistent log (OPP-0016) and may widen then.
- Out of scope here: a CLI command, real connectors, the product Buddies, spend tracking (OPP-0050),
  remote MCP transports.
