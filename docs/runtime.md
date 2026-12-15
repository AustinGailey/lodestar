# The agent runtime: Buddies, skills and governed tool calls

`src/runtime/` runs a Buddy: a model with a small set of tools, where every tool call passes a
governance check. Design choices are in [decision 0014](decisions/0014-agent-runtime-harness.md).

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
dispatcher only; a driver passes each attempt in once, as the model sent it. `before` and `after` fire
once per call, denied calls included, so `AuditRecorder` records every attempt. The model gets a denial as a tool result with the reason. A run that does not finish within
`max_turns` stops with a `TurnLimitError`.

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

A PreToolUse hook with no matcher sees every tool the model reaches for, before the SDK looks at the
input, and makes the one dispatcher pass for it, on the input as the model sent it:

| The model reaches for | The hook calls | Hook answer | The model reads |
|---|---|---|---|
| a manifest skill, and the pass ends `ok` | `dispatch` (schema, policy, the skill, the record) | `allow` | the result, handed back by the tool handler |
| a manifest skill, and the pass ends denied or in an error | `dispatch` | `deny` | the recorded reason |
| anything else (`Bash`, a bare or foreign name, an unreadable call) | `refuse` (the record; nothing runs) | `deny` | the reason |

The SDK tool handlers run no skill: a handler only returns the result its hook pass produced, and one
reached with nothing waiting records a refusal. So `AuditRecorder` holds exactly one entry per attempt
on this path too, bad input and unknown fields included, under the SDK's own `tool_use_id`. A skill
runs inside the hook, so it must finish within the host's hook timeout; a hook that fails or times
out blocks the call.

A result the SDK marks as an error (`is_error`, for instance an API error whose text arrives where the
answer would be) makes `runBuddy` reject with `AgentSdkRunError`; it is never returned as the answer.

This path has not been run against a real model yet: after the first smoke run, record what you saw.

## Add a skill or a Buddy

Copy `buddies/echo/`. A skill is `defineSkill(manifest, zodShape, handler)`; a Buddy lists the skills it
may call. Names are lowercase snake_case. A Buddy that lists a skill with no implementation does not start.
