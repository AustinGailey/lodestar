# The agent runtime: Buddies, skills and governed tool calls

`src/runtime/` runs a Buddy: a model with a small set of tools, where every tool call passes a
governance check. Design choices are in [decision 0016](decisions/0016-agent-runtime-harness.md).

```
model (driver) --tool call--> dispatcher: before() -> MCP callTool -> after() --result--> model
```

| Piece | File | What it is |
|---|---|---|
| Buddy manifest | `manifest.ts` | yaml: `name`, `system_prompt`, `skills` (the allow-list), `max_turns` |
| Skill | `skills.ts` | one MCP tool (zod input, a handler) plus its manifest entry (`name`, `description`) |
| Governance | `governance.ts` | `before(call)` answers allow or deny; `after(call, outcome)` hears how it ended |
| Dispatcher | `dispatcher.ts` | the only path to a skill and the only holder of the MCP client |
| Harness | `harness.ts` | `runBuddy`, the turn loop and its turn cap |
| Drivers | `drivers/` | `scripted.ts` (no model) and `agent-sdk.ts` (Claude Agent SDK) |
| Example | `buddies/echo/` | the echo Buddy and its stub `echo` skill |

## Deny by default

A tool call runs only when a policy answers exactly `{ allow: true }`. It is denied, and the skill's
handler is not invoked, when:

- no governance was passed, or the policy threw or gave an unclear answer;
- the tool is not in the Buddy manifest's `skills` (implemented or not);
- the input does not match the skill's schema (unknown fields are refused too).

Checking the input, asking the policy, running the skill and writing the record happen in the
dispatcher only; a driver passes each attempt in once. `before` and `after` fire
once per call, denied calls included, so `AuditRecorder` records every attempt. The model gets a denial as a tool result with the reason. A run that does not finish within
`max_turns` stops with a `TurnLimitError`.

`AuditRecorder` keeps its record in memory. The record that outlives the process, with an agent id and
the connector scope on every row, is `PersistentAudit`: see [the vault and audit log](vault.md).

## Run the example offline

```ts
import { loadEchoBuddy } from './src/runtime/buddies/echo/index.ts';
import { scriptedDriver } from './src/runtime/drivers/scripted.ts';
import { AuditRecorder, allowListPolicy } from './src/runtime/governance.ts';
import { runBuddy } from './src/runtime/harness.ts';

const { buddy, skills } = loadEchoBuddy();
const audit = new AuditRecorder(allowListPolicy(buddy.skills));
const driver = scriptedDriver([
  { toolCalls: [{ tool: 'echo', input: { text: 'hello' } }] },
  (transcript) => ({ final: JSON.stringify(transcript.at(-1)) }),
]);
console.log(await runBuddy({ buddy, skills, governance: audit, driver, prompt: 'Repeat: hello' }), audit.entries);
```

`test/runtime.test.ts` does the same and runs in `npm run check`, with no network and no key.

## Run it with a real model (manual, not in CI)

The Claude Agent SDK is an optional peer dependency, so `npm ci` does not install it. It downloads a
native binary (about 313 MB on linux-x64) and a run calls the Claude API, which costs money.

```bash
npm install --no-save @anthropic-ai/claude-agent-sdk@0.3.347 @anthropic-ai/sdk
```

`@anthropic-ai/sdk` is a peer of the Agent SDK; it is named here and is not a dependency of Lodestar.
Credentials come from your environment, as the SDK documents. Then swap the driver:

```ts
import { createAgentSdkDriver } from './src/runtime/drivers/agent-sdk.ts';
const driver = await createAgentSdkDriver(); // fails here, with the install command, when the SDK is absent
```

The model defaults to `claude-opus-5-5`; pass `{ model }` for another. The session has no built-in
tools, reads no user, project or local settings from disk (the SDK still reads the machine's
managed-policy settings, which cannot be turned off from here), loads no MCP server or plugin but the
runtime's own.

Each skill is registered on the runtime's in-process MCP server with a handler that makes one call:
the dispatcher's `dispatch`. That handler is the governance point, the same one the scripted driver
uses: the input check, the policy, the skill and the record happen there, once, for that call, and the
model reads the recorded outcome. Nothing is handed from one call to another.

A PreToolUse hook with no matcher is a second layer. It runs nothing, keeps nothing and does not ask
the policy. It turns down, and records with the dispatcher's `refuse`, the calls that would never
reach a handler:

| The model reaches for | PreToolUse hook | Tool handler | Records |
|---|---|---|---|
| a manifest skill, input that matches its schema | `allow`, no record | `dispatch`: policy, the skill, the record | 1, from the handler |
| a manifest skill, input the dispatcher's check refuses (wrong type, missing or unknown field) | `refuse`, then `deny` with the reason | not reached | 1, from the hook |
| anything else (`Bash`, a bare or foreign name, an unreadable call) | `refuse`, then `deny` with the reason | none exists | 1, from the hook |

So `AuditRecorder` holds one entry per attempt on this path too, and `before` and `after` fire once
per attempt. A policy denial, a failing skill and a result that could not be recorded all reach the
model as an error result from the handler.

What is and is not guaranteed, from the typings of the pinned SDK version:

- **Guaranteed by this code:** no skill runs except inside a handler's `dispatch`, so never without the
  input check, the policy and a record. Overlapping calls share no state: each gets its own result.
- **Guaranteed by the SDK's typings:** with `onFailure: 'block'`, a call whose hook throws or returns
  invalid output is blocked, and the session does not start on a host that does not honour that.
- **Not stated by the typings, so not relied on:** what the host does with a call whose hook has not
  answered within the hook timeout (set here to 60 seconds; the hook runs no skill). If the host lets
  such a call through, it still gets the whole dispatcher pass in the handler. What is lost is the
  hook's check of the input as the model sent it: the SDK's MCP server parses the input against the
  skill's shape before the handler, so it would turn down a wrong type or a missing field without a
  record, and may drop an unknown field before the dispatcher sees it. And if the hook had already
  recorded a refusal for that call, a call the host runs anyway is recorded a second time.
- **Ids and input on a record:** the handler is not told the host's id for the call (its second
  argument is untyped), so a handler's record carries the driver's own id (`sdk-call-N`) and the input
  as the SDK's server delivered it (defaults filled in). A hook refusal carries the host's
  `tool_use_id` and the input as the model sent it.

A result the SDK marks as an error (`is_error`, for instance an API error whose text arrives where the
answer would be) makes `runBuddy` reject with `AgentSdkRunError`; it is never returned as the answer.

This path has not been run against a real model yet: after the first smoke run, record what you saw.

## The SDK contract check (typings only, in CI)

The driver never imports the SDK: it writes out, as local types, the part of the SDK's surface it uses.
`npm run check:agent-sdk` compares those local types with the published typings of the pinned version
and fails when they no longer fit. CI runs it as the job `agent-sdk-contract`. It is not part of
`npm run check`, which still runs with the SDK absent.

```bash
npm ci                     # the root install, as always (the check uses its `tsc`)
npm run check:agent-sdk    # installs contract/agent-sdk, then `tsc -p contract/agent-sdk`
```

- **Its own install root.** `contract/agent-sdk/` has its own `package.json` and committed
  `package-lock.json` with two exact pins: the SDK and its peer `@anthropic-ai/sdk`. The script installs
  it with `npm ci --omit=optional --ignore-scripts --prefix contract/agent-sdk`. The platform binary is
  an optional dependency of the SDK, so `--omit=optional` leaves it out: about 72 MB of JavaScript and
  typings, a few seconds, no install script run, no key. The flag cannot be used at the repo root:
  there it skips the SDK itself (an optional peer) and prunes the platform package `tsx` needs. The
  script writes nothing at the root, and `contract/agent-sdk/node_modules` is ignored by git.
- **`contract.ts`** imports the real package and the driver's local types and compares them piece by
  piece, in the direction each value flows: the session options, the hook matcher and the hook's
  output must be accepted by the SDK; the SDK's PreToolUse input and its messages must be readable as
  the driver's types; `tool`, `createSdkMcpServer` and `query` must take what the driver passes. Every
  key the driver names must also be a declared key on the SDK side, because a renamed optional key is
  otherwise just an extra property. The tool result has an index signature on the SDK side, which would
  make every name count as declared, so its keys are compared with the index signature taken off. Each
  of the three calls is also checked for its length: the arguments the driver passes must be a complete
  call, so a parameter the SDK newly requires, or one it no longer takes, fails. What the three calls
  return, and what `query` yields, are not read off the named SDK types (`ReturnType<>` sees only a
  function's last overload, and the exported `SDKMessage` need not be what `query` yields): the file
  makes the driver's three calls on the real module in arrows that are never called, and compares
  what the compiler resolves them to. So an overload added in front of the real one, a result message
  that is no longer yielded (only returned from the generator), or a yielded result retyped while
  `SDKMessage` stays the same all fail. The hook input is likewise the PreToolUse member of the union
  the hook receives, not only the exported alias. Declared keys are compared with the SDK side's index
  signatures taken off everywhere, and the named SDK types must not be `never`, so this file fails
  itself and not only through `drift.ts`. It first asserts that none of the SDK types it uses resolved to
  `any`, and it compiles with `skipLibCheck: false`, so an import the SDK's typings cannot resolve is
  an error and not a silent pass. It carries no `@ts-expect-error`.
- **`drift.ts`** is the self-test. It feeds the same comparisons deliberately wrong copies of the local
  types (a renamed option, a renamed matcher key, a renamed or retyped hook field, a renamed tool result
  key, a value the SDK does not take) or a changed copy of the SDK's parameter list (one more required
  parameter, one fewer, an overload in front that captures the driver's call, a result that is no longer
  yielded), one `@ts-expect-error` per mismatch. A comparison that stops noticing its mismatch leaves
  an unused directive, which is a compile error, so one `tsc` run proves the check can fail.
- **The CI job** uses the workflow's read-only token and sets no secret and no key. After the check it
  fails if any `claude-agent-sdk-*` platform package is under the nested `node_modules`, or if the
  SDK's `sdk.d.ts` is missing there.
- `test/runtime.test.ts` (in `npm run check`, files only) holds the pins together: the version in
  `contract/agent-sdk/package.json` and its lockfile must equal `AGENT_SDK_VERSION` and the root peer pin.

**What it does not cover.** The check is type-level only. It catches an option, field or export that
was renamed, removed or retyped. It cannot catch behaviour that changed behind an unchanged type, and
it never runs the SDK. The manual smoke run above stays part of every bump.

Four things the check accepts on purpose, because the driver's types are written that way: the
driver types `mcpServers` values and the returns of `tool` and `createSdkMcpServer` as `unknown` (it
only passes them through, so the check compares the SDK's own return with the SDK's own option); the
tool result is compared as a plain object type (an interface is not assignable to a type with an index
signature, which `CallToolResult` has); a tool handler whose `args` are typed more narrowly than the
driver's `Record<string, unknown>` still passes, because the SDK types the parsed arguments loosely, so
the check cannot tell (that would be a mistake in the driver's own type, not SDK drift); and the
nested root has its own copies of `zod` and `@modelcontextprotocol/sdk`, compared structurally with the
root's. If those copies drift far enough apart the check can fail for a reason that is not SDK drift:
it fails loudly, and the fix is to refresh the nested lockfile.

`skipLibCheck: false` stays. If a bump brings an error inside third-party typings, turning it on is a
weaker check and goes through its own reviewed PR that says why (decision 0016, amendment).

### Bumping the SDK version

1. Change the three pins to the new exact version: `AGENT_SDK_VERSION` in
   `src/runtime/drivers/agent-sdk.ts`, `peerDependencies` in `package.json`, `devDependencies` in
   `contract/agent-sdk/package.json` (and the version in the install lines of this guide).
2. Refresh the nested lockfile: `npm install --package-lock-only --ignore-scripts --prefix contract/agent-sdk`.
3. `npm run check:agent-sdk`. Where it fails, read the new typings and change the driver's local types
   and code to match; never silence a line.
4. `npm run check`.
5. The manual smoke run with a real model (above). The contract check does not replace it.

## Add a skill or a Buddy

Copy `buddies/echo/`. A skill is `defineSkill(manifest, zodShape, handler)`; a Buddy lists the skills it
may call. Names are lowercase snake_case. A Buddy that lists a skill with no implementation does not start.
