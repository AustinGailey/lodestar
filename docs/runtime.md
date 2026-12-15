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

## Add a skill or a Buddy

Copy `buddies/echo/`. A skill is `defineSkill(manifest, zodShape, handler)`; a Buddy lists the skills it
may call. Names are lowercase snake_case. A Buddy that lists a skill with no implementation does not start.
