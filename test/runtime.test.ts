import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { loadEchoBuddy } from '../src/runtime/buddies/echo/index.ts';
import { openDispatcher } from '../src/runtime/dispatcher.ts';
import {
  AGENT_SDK_INSTALL,
  AGENT_SDK_PACKAGE,
  AGENT_SDK_VERSION,
  AgentSdkMissingError,
  AgentSdkRunError,
  UNREADABLE_TOOL,
  HOOK_TIMEOUT_SECONDS,
  buildSdkOptions,
  createAgentSdkDriver,
  preToolUseDecision,
  qualifiedToolName,
  toSdkToolResult,
  type AgentSdkModule,
  type PreToolUseInput,
  type PreToolUseOutput,
  type SdkOptions,
  type SdkToolResult,
} from '../src/runtime/drivers/agent-sdk.ts';
import { scriptedDriver } from '../src/runtime/drivers/scripted.ts';
import { AuditRecorder, allowListPolicy, type Governance, type ToolCall, type ToolOutcome } from '../src/runtime/governance.ts';
import { TurnLimitError, runBuddy, type TranscriptEntry } from '../src/runtime/harness.ts';
import { parseBuddyManifest } from '../src/runtime/manifest.ts';
import { defineSkill, type Skill } from '../src/runtime/skills.ts';

/** A skill that counts how often its handler really ran. */
function counted(name = 'echo'): { skill: Skill; runs: () => number } {
  let runs = 0;
  const skill = defineSkill({ name, description: 'Returns the text it is given.' }, { text: z.string() }, ({ text }) => {
    runs++;
    return text;
  });
  return { skill, runs: () => runs };
}

const buddyWith = (skills: string[]) => parseBuddyManifest(`name: tester\nsystem_prompt: test\nskills: [${skills.join(', ')}]\n`);

/** Records the order of governance calls around an allow-list. */
function spy(allowed: string[]) {
  const log: string[] = [];
  const policy = allowListPolicy(allowed);
  const governance: Governance = {
    before(call) {
      log.push(`before ${call.id} ${call.tool} ${JSON.stringify(call.input)}`);
      return policy.before(call);
    },
    after(call, outcome) {
      log.push(`after ${call.id} ${call.tool} ${outcome.status}`);
    },
  };
  return { governance, log };
}

const lastOutcome = (transcript: readonly TranscriptEntry[]): ToolOutcome => {
  const last = transcript.at(-1);
  assert.ok(last && last.role === 'tool', 'the transcript ends with a tool result');
  return last.outcome;
};
/** Calls one tool, then answers with what came back. */
const callThenReport = (tool: string, input: unknown) =>
  scriptedDriver([{ toolCalls: [{ tool, input }] }, (t) => ({ final: JSON.stringify(lastOutcome(t)) })]);

test('runtime: the echo Buddy runs end to end against its stub MCP tool', async () => {
  const { buddy, skills } = loadEchoBuddy();
  const audit = new AuditRecorder(allowListPolicy(buddy.skills));
  const driver = scriptedDriver([
    (transcript, session) => {
      assert.deepEqual(transcript, [{ role: 'user', text: 'Repeat: north star' }]);
      assert.deepEqual(session.tools.map((t) => t.name), ['echo'], 'the model is offered the manifest skills only');
      return { toolCalls: [{ tool: 'echo', input: { text: 'north star' } }] };
    },
    (transcript) => {
      const outcome = lastOutcome(transcript);
      assert.equal(outcome.status, 'ok');
      return { final: `The tool said: ${outcome.status === 'ok' ? outcome.text : ''}` };
    },
  ]);
  const result = await runBuddy({ buddy, skills, governance: audit, driver, prompt: 'Repeat: north star' });
  assert.equal(result.final, 'The tool said: north star');
  assert.deepEqual(audit.entries, [
    { call: { id: 'call-1', tool: 'echo', input: { text: 'north star' } }, outcome: { status: 'ok', text: 'north star' } },
  ]);
});

test('runtime: before and after fire once per call, in order, with the tool name and input', async () => {
  const { skill, runs } = counted();
  const { governance, log } = spy(['echo']);
  const driver = scriptedDriver([
    { toolCalls: [{ tool: 'echo', input: { text: 'a' } }, { tool: 'echo', input: { text: 'b' } }] },
    { final: 'done' },
  ]);
  await runBuddy({ buddy: buddyWith(['echo']), skills: [skill], governance, driver, prompt: 'go' });
  assert.deepEqual(log, [
    'before call-1 echo {"text":"a"}',
    'after call-1 echo ok',
    'before call-2 echo {"text":"b"}',
    'after call-2 echo ok',
  ]);
  assert.equal(runs(), 2);
});

test('runtime: a policy denial keeps the handler from running and the model gets the reason', async () => {
  const { skill, runs } = counted();
  const { governance, log } = spy([]);
  const result = await runBuddy({
    buddy: buddyWith(['echo']),
    skills: [skill],
    governance,
    driver: callThenReport('echo', { text: 'x' }),
    prompt: 'go',
  });
  assert.deepEqual(JSON.parse(result.final), { status: 'denied', reason: '"echo" is not on the allow-list' });
  assert.equal(runs(), 0);
  assert.deepEqual(log, ['before call-1 echo {"text":"x"}', 'after call-1 echo denied']);
});

test('runtime: with no policy every call is denied', async () => {
  const { skill, runs } = counted();
  const bare = await runBuddy({ buddy: buddyWith(['echo']), skills: [skill], driver: callThenReport('echo', { text: 'x' }), prompt: 'go' });
  assert.deepEqual(JSON.parse(bare.final), { status: 'denied', reason: 'no governance policy is configured' });

  const audit = new AuditRecorder();
  const recorded = await runBuddy({
    buddy: buddyWith(['echo']),
    skills: [skill],
    governance: audit,
    driver: callThenReport('echo', { text: 'x' }),
    prompt: 'go',
  });
  assert.deepEqual(JSON.parse(recorded.final), { status: 'denied', reason: 'no policy is configured' });
  assert.equal(runs(), 0);
});

test('runtime: a policy that throws, or answers unclearly, is a denial', async () => {
  const { skill, runs } = counted();
  const throwing: Governance = {
    before: () => {
      throw new Error('policy store unreachable');
    },
    after: () => {},
  };
  const thrown = await runBuddy({
    buddy: buddyWith(['echo']),
    skills: [skill],
    governance: throwing,
    driver: callThenReport('echo', { text: 'x' }),
    prompt: 'go',
  });
  assert.deepEqual(JSON.parse(thrown.final), { status: 'denied', reason: 'the policy failed: policy store unreachable' });

  for (const answer of [undefined, null, true, 'allow', {}, { allow: 'yes' }, { allow: 1 }]) {
    const vague = { before: () => answer, after: () => {} } as unknown as Governance;
    const result = await runBuddy({
      buddy: buddyWith(['echo']),
      skills: [skill],
      governance: vague,
      driver: callThenReport('echo', { text: 'x' }),
      prompt: 'go',
    });
    assert.equal(JSON.parse(result.final).status, 'denied', `answer ${JSON.stringify(answer)} is a denial`);
  }
  assert.equal(runs(), 0);
});

test('runtime: a tool outside the Buddy manifest is denied, even when the policy would allow it', async () => {
  const echo = counted('echo');
  const other = counted('shout');
  const audit = new AuditRecorder(allowListPolicy(['echo', 'shout', 'made_up']));
  for (const tool of ['shout', 'made_up']) {
    const result = await runBuddy({
      buddy: buddyWith(['echo']),
      skills: [echo.skill, other.skill],
      governance: audit,
      driver: callThenReport(tool, { text: 'x' }),
      prompt: 'go',
    });
    assert.deepEqual(JSON.parse(result.final), {
      status: 'denied',
      reason: `"${tool}" is not a skill in the manifest of Buddy "tester"`,
    });
  }
  assert.equal(other.runs(), 0, 'an implemented skill the manifest does not list never runs');
  assert.equal(echo.runs(), 0);
});

test('runtime: input that fails the skill schema is denied and the handler does not run', async () => {
  const { skill, runs } = counted();
  for (const input of [{ text: 42 }, {}, { text: 'ok', extra: true }, 'text', null, [1]]) {
    const result = await runBuddy({
      buddy: buddyWith(['echo']),
      skills: [skill],
      governance: allowListPolicy(['echo']),
      driver: callThenReport('echo', input),
      prompt: 'go',
    });
    const outcome = JSON.parse(result.final);
    assert.equal(outcome.status, 'denied', `input ${JSON.stringify(input)} is denied`);
    assert.match(outcome.reason, /does not match the schema of "echo"/);
  }
  assert.equal(runs(), 0);
});

test('runtime: denied calls are still recorded by the audit recorder', async () => {
  const { skill, runs } = counted();
  const audit = new AuditRecorder(allowListPolicy(['echo']));
  const driver = scriptedDriver([
    {
      toolCalls: [
        { tool: 'made_up', input: {} },
        { tool: 'echo', input: { text: 7 } },
        { tool: 'echo', input: { text: 'fine' } },
      ],
    },
    { final: 'done' },
  ]);
  await runBuddy({ buddy: buddyWith(['echo']), skills: [skill], governance: audit, driver, prompt: 'go' });
  assert.deepEqual(
    audit.entries.map((e) => [e.call.id, e.call.tool, e.outcome.status]),
    [
      ['call-1', 'made_up', 'denied'],
      ['call-2', 'echo', 'denied'],
      ['call-3', 'echo', 'ok'],
    ],
  );
  assert.equal(runs(), 1);

  const none = new AuditRecorder();
  await runBuddy({ buddy: buddyWith(['echo']), skills: [skill], governance: none, driver: callThenReport('echo', { text: 'x' }), prompt: 'go' });
  assert.deepEqual(none.entries.map((e) => e.outcome.status), ['denied'], 'recorded with no policy too');
});

test('runtime: a failing skill and a failing after-hook reach the model as errors, not as results', async () => {
  const failing = defineSkill({ name: 'echo', description: 'Always fails.' }, { text: z.string() }, () => {
    throw new Error('disk on fire');
  });
  const audit = new AuditRecorder(allowListPolicy(['echo']));
  const failed = await runBuddy({
    buddy: buddyWith(['echo']),
    skills: [failing],
    governance: audit,
    driver: callThenReport('echo', { text: 'x' }),
    prompt: 'go',
  });
  const outcome = JSON.parse(failed.final);
  assert.equal(outcome.status, 'error');
  assert.match(outcome.message, /disk on fire/);
  assert.deepEqual(audit.entries.map((e) => e.outcome.status), ['error']);

  const { skill } = counted();
  const deaf: Governance = {
    before: () => ({ allow: true }),
    after: () => {
      throw new Error('audit store unreachable');
    },
  };
  const withheld = await runBuddy({
    buddy: buddyWith(['echo']),
    skills: [skill],
    governance: deaf,
    driver: callThenReport('echo', { text: 'secret' }),
    prompt: 'go',
  });
  assert.doesNotMatch(withheld.final, /secret/);
  assert.match(JSON.parse(withheld.final).message, /withheld.*audit store unreachable/);
});

test('runtime: a model that never finishes is stopped at the turn cap with a clear error', async () => {
  const { skill, runs } = counted();
  const forever = scriptedDriver(() => ({ toolCalls: [{ tool: 'echo', input: { text: 'again' } }] }));
  await assert.rejects(
    runBuddy({ buddy: buddyWith(['echo']), skills: [skill], governance: allowListPolicy(['echo']), driver: forever, prompt: 'go', maxTurns: 3 }),
    (err: unknown) => err instanceof TurnLimitError && /did not finish within 3 turns/.test(err.message),
  );
  assert.equal(runs(), 3);

  const { buddy, skills } = loadEchoBuddy();
  await assert.rejects(
    runBuddy({ buddy, skills, governance: allowListPolicy(['echo']), driver: forever, prompt: 'go' }),
    new RegExp(`did not finish within ${buddy.max_turns} turns`),
    'the manifest cap applies when none is passed',
  );
  await assert.rejects(runBuddy({ buddy, skills, driver: forever, prompt: 'go', maxTurns: 0 }), /maxTurns/);
});

test('runtime: manifests are checked, and a Buddy cannot list a skill that has no implementation', async () => {
  assert.throws(() => parseBuddyManifest('name: Bad Name\nsystem_prompt: x\n'), /Buddy manifest is not valid: name/);
  assert.throws(() => parseBuddyManifest('name: a\nsystem_prompt: x\nskills: [echo, echo]\n'), /listed twice/);
  assert.throws(() => parseBuddyManifest('name: a\nsystem_prompt: x\ntools_allowed: all\n'), /not valid/);
  assert.deepEqual(parseBuddyManifest('name: a\nsystem_prompt: x\n').skills, [], 'no skills listed means no tools');
  await assert.rejects(openDispatcher({ buddy: buddyWith(['echo']), skills: [] }), /lists the skill "echo", which has no implementation/);
});

// ---- The Agent SDK driver, without the SDK ----

const hookInput = (over: Partial<PreToolUseInput> = {}): PreToolUseInput => ({
  hook_event_name: 'PreToolUse',
  tool_name: qualifiedToolName('echo'),
  tool_input: { text: 'x' },
  tool_use_id: 'toolu_1',
  ...over,
});

test('agent-sdk driver: the PreToolUse mapping denies everything outside the manifest and never asks', () => {
  const allowed = new Set([qualifiedToolName('echo')]);
  const decision = (input: unknown) => preToolUseDecision(input, allowed).hookSpecificOutput.permissionDecision;
  assert.equal(decision(hookInput()), 'allow');
  assert.equal(decision(hookInput({ mcp_server: { name: 'lodestar', source: 'sdk' } })), 'allow');
  const refused: unknown[] = [
    hookInput({ tool_name: 'Bash' }),
    hookInput({ tool_name: 'Read' }),
    hookInput({ tool_name: 'echo' }),
    hookInput({ tool_name: qualifiedToolName('shout') }),
    hookInput({ tool_name: 'mcp__other__echo' }),
    hookInput({ mcp_server: { name: 'lodestar', source: 'project' } }),
    hookInput({ mcp_server: { name: 'other', source: 'sdk' } }),
    { hook_event_name: 'PostToolUse', tool_name: qualifiedToolName('echo') },
    { tool_name: qualifiedToolName('echo') },
    {},
    null,
    'PreToolUse',
  ];
  for (const input of refused) {
    const out = preToolUseDecision(input, allowed).hookSpecificOutput;
    assert.equal(out.permissionDecision, 'deny', `denied: ${JSON.stringify(input)}`);
    assert.equal(out.hookEventName, 'PreToolUse');
    assert.ok(out.permissionDecisionReason.length > 0);
  }
  assert.equal(preToolUseDecision(hookInput(), new Set()).hookSpecificOutput.permissionDecision, 'deny', 'a Buddy with no skills');
});

test('agent-sdk driver: outcomes map to MCP tool results, and only ok is not an error', () => {
  assert.deepEqual(toSdkToolResult({ status: 'ok', text: 'hi' }), { content: [{ type: 'text', text: 'hi' }] });
  assert.deepEqual(toSdkToolResult({ status: 'denied', reason: 'no' }), {
    content: [{ type: 'text', text: 'Denied by governance: no' }],
    isError: true,
  });
  assert.equal(toSdkToolResult({ status: 'error', message: 'boom' }).isError, true);
});

test('agent-sdk driver: a missing SDK fails when the driver is created, naming the install command', async () => {
  // The real dynamic import: the SDK is an optional peer and is not installed for tests.
  await assert.rejects(createAgentSdkDriver(), (err: unknown) => {
    assert.ok(err instanceof AgentSdkMissingError);
    assert.ok(err.message.includes(AGENT_SDK_INSTALL));
    assert.ok(AGENT_SDK_INSTALL.includes(`${AGENT_SDK_PACKAGE}@${AGENT_SDK_VERSION}`));
    assert.ok(AGENT_SDK_INSTALL.includes('@anthropic-ai/sdk'), 'the SDK peer is in the install line');
    return true;
  });
  await assert.rejects(createAgentSdkDriver({ load: async () => ({ query() {} }) }), AgentSdkMissingError, 'a package with another shape');
});

test('agent-sdk driver: package.json pins the SDK as an optional peer, at the version the driver names', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.peerDependencies[AGENT_SDK_PACKAGE], AGENT_SDK_VERSION, 'an exact pin');
  assert.equal(pkg.peerDependenciesMeta[AGENT_SDK_PACKAGE].optional, true);
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    assert.equal(pkg[field]?.[AGENT_SDK_PACKAGE], undefined, `not in ${field}`);
    assert.equal(pkg[field]?.['@anthropic-ai/sdk'], undefined, `@anthropic-ai/sdk is not in ${field}`);
  }
  const source = readFileSync(new URL('../src/runtime/drivers/agent-sdk.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from\s+['"]@anthropic-ai\//, 'no static import of the SDK');
});

test('agent-sdk contract: its install root pins the version the driver names, and its job installs typings only', () => {
  // Files only: no network, no install. `npm run check:agent-sdk` is the check itself (docs/runtime.md).
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const root = JSON.parse(read('package.json'));
  const nested = JSON.parse(read('contract/agent-sdk/package.json'));
  const lock = JSON.parse(read('contract/agent-sdk/package-lock.json'));

  // One version in four places: the driver, the root peer pin, the nested package and its lockfile.
  assert.equal(root.peerDependencies[AGENT_SDK_PACKAGE], AGENT_SDK_VERSION);
  assert.equal(nested.devDependencies[AGENT_SDK_PACKAGE], AGENT_SDK_VERSION, 'contract/agent-sdk/package.json pins the same version');
  assert.equal(lock.packages[''].devDependencies[AGENT_SDK_PACKAGE], AGENT_SDK_VERSION, 'the lockfile was refreshed after the pin changed');
  assert.equal(lock.packages[`node_modules/${AGENT_SDK_PACKAGE}`].version, AGENT_SDK_VERSION, 'the lockfile resolves the same version');

  // The nested root holds the SDK and its `@anthropic-ai/sdk` peer, both exact, and nothing else.
  assert.deepEqual(Object.keys(nested.devDependencies).sort(), [AGENT_SDK_PACKAGE, '@anthropic-ai/sdk']);
  for (const version of Object.values(nested.devDependencies)) assert.match(String(version), /^\d+\.\d+\.\d+$/, 'an exact version');
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies', 'scripts', 'workspaces']) {
    assert.equal(nested[field], undefined, `the contract root has no ${field}`);
  }
  assert.equal(nested.private, true);
  assert.equal(root.workspaces, undefined, 'the contract root is not a workspace of the repo');

  // Every package comes from the public npm registry, and the platform binaries are optional, so
  // `--omit=optional` leaves them out.
  const entries = Object.entries(lock.packages as Record<string, { resolved?: string; optional?: boolean }>).filter(([path]) => path !== '');
  assert.ok(entries.length > 1);
  for (const [path, entry] of entries) {
    assert.match(entry.resolved ?? '', /^https:\/\/registry\.npmjs\.org\//, `${path} resolves on the public registry`);
    if (/claude-agent-sdk-/.test(path)) assert.equal(entry.optional, true, `${path} is optional`);
  }
  assert.ok(entries.some(([path]) => /claude-agent-sdk-/.test(path)), 'the lockfile names the platform packages, as optional');

  // The script installs in the nested root only, and is not part of `npm run check`.
  const script: string = root.scripts['check:agent-sdk'];
  const install = script.split('&&')[0] ?? '';
  assert.match(install, /^npm ci /, 'from the committed lockfile');
  for (const flag of ['--omit=optional', '--ignore-scripts', '--prefix contract/agent-sdk']) assert.ok(install.includes(flag), `the install carries ${flag}`);
  assert.match(script, /&& tsc -p contract\/agent-sdk$/);
  for (const name of ['check', 'typecheck', 'test', 'validate']) assert.doesNotMatch(root.scripts[name], /agent-sdk/, `${name} does not run the contract check`);
  assert.deepEqual(JSON.parse(read('tsconfig.json')).include, ['src', 'test'], 'the root typecheck never sees contract/');

  // The contract compiles with third-party typings checked and with no directive of its own; the
  // self-test has one directive per mismatch.
  assert.equal(JSON.parse(read('contract/agent-sdk/tsconfig.json')).compilerOptions.skipLibCheck, false);
  assert.doesNotMatch(read('contract/agent-sdk/contract.ts'), /^\s*\/\/\s*@ts-/m, 'contract.ts has no @ts- directive');
  const drift = read('contract/agent-sdk/drift.ts').split('\n');
  const directives = drift.flatMap((line, i) => (/^\/\/ @ts-expect-error /.test(line) ? [i] : []));
  assert.ok(directives.length >= 7, 'at least the seven classes of mismatch');
  for (const i of directives) assert.match(drift[i + 1] ?? '', /^export type D\d+ = Expect</, 'one directive, one mismatch');
  assert.equal(drift.filter((line) => /^export type D\d+ = /.test(line)).length, directives.length, 'no mismatch without its directive');
  assert.doesNotMatch(drift.join('\n'), /@ts-ignore|@ts-nocheck/);

  // The CI job: read-only token, `pull_request` only, no secret and no key, the same install line,
  // and a step that fails on a platform package or on missing typings.
  const ciText = read('.github/workflows/ci.yml');
  const ci = parseYaml(ciText);
  assert.deepEqual(ci.permissions, { contents: 'read' });
  assert.ok('pull_request' in ci.on);
  assert.ok(!('pull_request_target' in ci.on));
  const job = ci.jobs['agent-sdk-contract'];
  assert.equal(job.permissions, undefined, 'the job does not widen the workflow permissions');
  assert.equal(job.env, undefined);
  const steps: Array<{ run?: string; env?: unknown; with?: Record<string, unknown> }> = job.steps;
  for (const step of steps) assert.equal(step.env, undefined, 'no step sets an environment variable');
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|API_KEY|TOKEN/i);
  assert.ok(steps.some((step) => step.run === 'npm run check:agent-sdk'));
  const guard = steps.find((step) => step.run?.includes('claude-agent-sdk-*'))?.run ?? '';
  assert.ok(guard.includes('sdk.d.ts') && guard.includes('exit 1'), 'the guard also fails when the typings are missing');
});

interface FakeStep {
  /** The skill name. The hook sees it qualified, as the SDK names an MCP tool. */
  tool: string;
  args: unknown;
  /** The hook input as given: a tool name the SDK did not qualify, or no readable input at all. */
  raw?: unknown;
  /** Goes straight to the tool handler, as if the host had not run the hook. */
  skipHook?: true;
}

/**
 * Stands in for the SDK: keeps what it was given, then plays a model that makes each scripted call.
 * Like the real one, it runs the PreToolUse hook on the raw input, and for a call the hook allows
 * its MCP server checks the input against the tool's shape (dropping unknown fields) before the
 * handler: input that fails never reaches the handler.
 */
function fakeSdk(script: FakeStep[], end: { subtype: string; is_error?: boolean; result?: string; errors?: string[] }) {
  const registered = new Map<string, { shape: z.ZodRawShape; handler: (args: Record<string, unknown>) => Promise<SdkToolResult> }>();
  const seen: { options?: SdkOptions; prompt?: string; results: SdkToolResult[]; hookAnswers: string[]; hookReasons: string[] } = {
    results: [],
    hookAnswers: [],
    hookReasons: [],
  };
  const sdk: AgentSdkModule = {
    tool(name, _description, shape, handler) {
      registered.set(name, { shape, handler });
      return { name };
    },
    createSdkMcpServer: (options) => ({ type: 'sdk', ...options }),
    async *query({ prompt, options }) {
      seen.options = options;
      seen.prompt = prompt;
      const hook = options.hooks.PreToolUse[0]!.hooks[0]!;
      let n = 0;
      for (const step of script) {
        n++;
        let allowed = step.skipHook === true;
        if (!step.skipHook) {
          const input = 'raw' in step ? step.raw : hookInput({ tool_name: qualifiedToolName(step.tool), tool_input: step.args, tool_use_id: `toolu_${n}` });
          const answer = (await hook(input)).hookSpecificOutput;
          seen.hookAnswers.push(answer.permissionDecision);
          seen.hookReasons.push(answer.permissionDecisionReason);
          allowed = answer.permissionDecision === 'allow';
        }
        const tool = registered.get(step.tool);
        if (allowed && tool) {
          const parsed = z.object(tool.shape).safeParse(step.args);
          if (parsed.success) seen.results.push(await tool.handler(parsed.data as Record<string, unknown>));
          else seen.results.push({ content: [{ type: 'text', text: 'MCP error -32602: Input validation error' }], isError: true });
        }
        yield { type: 'assistant' };
      }
      yield { type: 'result', ...end };
    },
  };
  return { sdk, seen };
}

test('agent-sdk driver: tool calls go through the same dispatcher, and the session is locked down', async () => {
  const { skill, runs } = counted();
  const other = counted('shout');
  const { governance, log } = spy(['echo']);
  const { sdk, seen } = fakeSdk(
    [
      { tool: 'echo', args: { text: 'hello' } },
      { tool: 'echo', args: { text: 5 } },
      { tool: 'shout', args: { text: 'x' } },
    ],
    { subtype: 'success', is_error: false, result: 'all done' },
  );
  const driver = await createAgentSdkDriver({ load: async () => sdk, model: 'test-model' });
  const result = await runBuddy({ buddy: buddyWith(['echo']), skills: [skill, other.skill], governance, driver, prompt: 'say hello', maxTurns: 5 });

  assert.equal(result.final, 'all done');
  assert.equal(seen.prompt, 'say hello');
  assert.deepEqual(log, [
    'before sdk-call-1 echo {"text":"hello"}',
    'after sdk-call-1 echo ok',
    'before toolu_2 echo {"text":5}',
    'after toolu_2 echo denied',
    'before toolu_3 mcp__lodestar__shout {"text":"x"}',
    'after toolu_3 mcp__lodestar__shout denied',
  ]);
  assert.equal(runs(), 1, 'the skill ran once, in the dispatcher pass the handler made');
  assert.deepEqual(seen.hookAnswers, ['allow', 'deny', 'deny'], 'the hook turns down what would not reach a handler');
  assert.equal(other.runs(), 0);
  assert.deepEqual(seen.results, [{ content: [{ type: 'text', text: 'hello' }] }], 'the handler returns the outcome of its dispatcher pass');
  assert.match(seen.hookReasons[1]!, /Denied by governance: the input does not match the schema of "echo"/);

  const o = seen.options!;
  assert.deepEqual(o.tools, [], 'built-in tools are off');
  assert.deepEqual(o.allowedTools, ['mcp__lodestar__echo'], 'only the manifest skills are pre-approved');
  assert.deepEqual(Object.keys(o.mcpServers), ['lodestar'], 'one MCP server: ours');
  assert.deepEqual((o.mcpServers.lodestar as { tools: unknown[] }).tools, [{ name: 'echo' }], 'which serves the manifest skills only');
  assert.equal(o.strictMcpConfig, true);
  assert.deepEqual(o.settingSources, []);
  assert.deepEqual(o.plugins, []);
  assert.deepEqual(o.skills, []);
  assert.equal(o.permissionMode, 'dontAsk');
  assert.equal(o.persistSession, false);
  assert.equal(o.maxTurns, 5);
  assert.equal(o.model, 'test-model');
  assert.equal(o.systemPrompt, 'test');
  assert.equal(o.hooks.PreToolUse.length, 1);
  assert.equal('matcher' in o.hooks.PreToolUse[0]!, false, 'no matcher: the hook covers every tool');
  assert.equal(o.hooks.PreToolUse[0]!.onFailure, 'block');
  assert.equal(o.hooks.PreToolUse[0]!.timeout, HOOK_TIMEOUT_SECONDS, 'an explicit hook timeout, in seconds');
});

test('agent-sdk driver: with no policy every call is denied, and SDK error results become clear errors', async () => {
  const { skill, runs } = counted();
  const denied = fakeSdk([{ tool: 'echo', args: { text: 'x' } }], { subtype: 'success', is_error: false, result: 'ok' });
  await runBuddy({ buddy: buddyWith(['echo']), skills: [skill], driver: await createAgentSdkDriver({ load: async () => denied.sdk }), prompt: 'go' });
  assert.equal(runs(), 0);
  assert.deepEqual(denied.seen.hookAnswers, ['allow'], 'the hook does not ask the policy; the handler does');
  assert.deepEqual(denied.seen.results, [{ content: [{ type: 'text', text: 'Denied by governance: no governance policy is configured' }], isError: true }]);

  const capped = fakeSdk([], { subtype: 'error_max_turns' });
  await assert.rejects(
    runBuddy({ buddy: buddyWith(['echo']), skills: [skill], driver: await createAgentSdkDriver({ load: async () => capped.sdk }), prompt: 'go', maxTurns: 2 }),
    TurnLimitError,
  );
  const broken = fakeSdk([], { subtype: 'error_during_execution', errors: ['no credentials'] });
  await assert.rejects(
    runBuddy({ buddy: buddyWith(['echo']), skills: [skill], driver: await createAgentSdkDriver({ load: async () => broken.sdk }), prompt: 'go' }),
    /ended with error_during_execution: no credentials/,
  );
});

test('agent-sdk driver: a call the hook denies is recorded by the dispatcher, once, and runs nothing', async () => {
  const { skill, runs } = counted();
  // A policy that would allow anything: a refused call still cannot run.
  const audit = new AuditRecorder({ before: () => ({ allow: true }), after: () => {} });
  const { sdk, seen } = fakeSdk(
    [
      { tool: 'Bash', args: {}, raw: hookInput({ tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'toolu_a' }) },
      { tool: 'echo', args: {}, raw: hookInput({ tool_name: 'echo', tool_input: { text: 'bare name' }, tool_use_id: 'toolu_b' }) },
      { tool: 'echo', args: {}, raw: hookInput({ tool_input: { text: 'x' }, tool_use_id: 'toolu_c', mcp_server: { name: 'other', source: 'project' } }) },
      { tool: 'echo', args: {}, raw: null },
      { tool: 'echo', args: { text: 'hello' } },
    ],
    { subtype: 'success', is_error: false, result: 'done' },
  );
  const driver = await createAgentSdkDriver({ load: async () => sdk });
  await runBuddy({ buddy: buddyWith(['echo']), skills: [skill], governance: audit, driver, prompt: 'go' });

  assert.deepEqual(seen.hookAnswers, ['deny', 'deny', 'deny', 'deny', 'allow']);
  assert.equal(runs(), 1, 'only the allowed call ran; the bare name "echo" did not reach the skill');
  assert.deepEqual(
    audit.entries.map((e) => [e.call.id, e.call.tool, e.outcome.status]),
    [
      ['toolu_a', 'Bash', 'denied'],
      ['toolu_b', 'echo', 'denied'],
      ['toolu_c', 'mcp__lodestar__echo', 'denied'],
      ['sdk-call-1', UNREADABLE_TOOL, 'denied'],
      ['sdk-call-2', 'echo', 'ok'],
    ],
    'one record per attempt: a hook refusal under the id the host gave the call, a handler pass under the driver\'s own',
  );
  assert.deepEqual(audit.entries[0]!.call.input, { command: 'ls' }, 'with the input the model sent');
  const first = audit.entries[0]!.outcome;
  assert.ok(first.status === 'denied' && /"Bash" is not a skill in this Buddy's manifest/.test(first.reason));

  // With no policy the hook still denies.
  const bare = fakeSdk([{ tool: 'Bash', args: {}, raw: hookInput({ tool_name: 'Bash' }) }], { subtype: 'success', is_error: false, result: 'done' });
  await runBuddy({ buddy: buddyWith(['echo']), skills: [skill], driver: await createAgentSdkDriver({ load: async () => bare.sdk }), prompt: 'go' });
  assert.deepEqual(bare.seen.hookAnswers, ['deny']);
});

test('dispatcher: refuse asks and tells the policy once and never runs the skill', async () => {
  const { skill, runs } = counted();
  const { governance, log } = spy(['echo']);
  const dispatcher = await openDispatcher({ buddy: buddyWith(['echo']), skills: [skill], governance });
  try {
    const outcome = await dispatcher.refuse({ id: 'r1', tool: 'echo', input: { text: 'hi' } }, 'turned down by the host');
    assert.deepEqual(outcome, { status: 'denied', reason: 'turned down by the host' });
    assert.deepEqual(log, ['before r1 echo {"text":"hi"}', 'after r1 echo denied']);
    assert.equal(runs(), 0, 'the policy allows "echo", and it still did not run');
  } finally {
    await dispatcher.close();
  }
  const failing = await openDispatcher({
    buddy: buddyWith(['echo']),
    skills: [skill],
    governance: { before: () => { throw new Error('down'); }, after: () => { throw new Error('disk full'); } },
  });
  try {
    const outcome = await failing.refuse({ id: 'r2', tool: 'Bash', input: {} }, 'no');
    assert.equal(outcome.status, 'error', 'a refusal that could not be recorded says so');
    assert.equal(runs(), 0);
  } finally {
    await failing.close();
  }
});

// ---- One dispatcher pass and one audit record per attempt, on both drivers ----

/** The echo skill, or one that always throws; either way it counts its runs. */
function skillSet(failing = false) {
  let runs = 0;
  const echo = defineSkill({ name: 'echo', description: 'Returns the text it is given.' }, { text: z.string() }, ({ text }) => {
    runs++;
    if (failing) throw new Error('disk on fire');
    return text;
  });
  const shout = defineSkill({ name: 'shout', description: 'Not in the manifest.' }, { text: z.string() }, ({ text }) => {
    runs++;
    return text.toUpperCase();
  });
  return { skills: [echo, shout], runs: () => runs };
}

const throwingPolicy: Governance = {
  before: () => {
    throw new Error('policy store unreachable');
  },
  after: () => {},
};

interface AttemptCase {
  name: string;
  tool: string;
  input: unknown;
  /** The policy inside the recorder. Default: allows "echo", "shout" and "made_up". `null`: none. */
  policy?: Governance | null;
  failing?: true;
  status: ToolOutcome['status'];
  /** How often a skill handler really ran. */
  runs: 0 | 1;
  /** The tool name on the SDK driver's record, when it is not the skill name. */
  sdkTool?: string;
  /** On the SDK driver the PreToolUse hook turns this one down, so no handler is reached. */
  hook?: 'deny';
}

/** Every way one attempt can end. Each case runs on both drivers. */
const ATTEMPTS: AttemptCase[] = [
  { name: 'allowed, valid input', tool: 'echo', input: { text: 'hi' }, status: 'ok', runs: 1 },
  { name: 'denied by the policy', tool: 'echo', input: { text: 'hi' }, policy: allowListPolicy([]), status: 'denied', runs: 0 },
  { name: 'no policy', tool: 'echo', input: { text: 'hi' }, policy: null, status: 'denied', runs: 0 },
  { name: 'the policy throws', tool: 'echo', input: { text: 'hi' }, policy: throwingPolicy, status: 'denied', runs: 0 },
  { name: 'a field of the wrong type', tool: 'echo', input: { text: 123, hook: 'deny' }, status: 'denied', runs: 0, hook: 'deny' },
  { name: 'a required field missing', tool: 'echo', input: {}, status: 'denied', runs: 0, hook: 'deny' },
  { name: 'an unknown field', tool: 'echo', input: { text: 'hi', extra: 1, hook: 'deny' }, status: 'denied', runs: 0, hook: 'deny' },
  { name: 'input that is not an object', tool: 'echo', input: 'hi', status: 'denied', runs: 0, hook: 'deny' },
  { name: 'input that is a list', tool: 'echo', input: [1], status: 'denied', runs: 0, hook: 'deny' },
  { name: 'no input', tool: 'echo', input: null, status: 'denied', runs: 0, hook: 'deny' },
  { name: 'bad input and a policy that denies', tool: 'echo', input: { text: 1, hook: 'deny' }, policy: allowListPolicy([]), status: 'denied', runs: 0, hook: 'deny' },
  { name: 'an unknown tool', tool: 'made_up', input: { text: 'hi', hook: 'deny' }, status: 'denied', runs: 0, sdkTool: 'mcp__lodestar__made_up', hook: 'deny' },
  { name: 'a skill outside the manifest', tool: 'shout', input: { text: 'hi', hook: 'deny' }, status: 'denied', runs: 0, sdkTool: 'mcp__lodestar__shout', hook: 'deny' },
  { name: 'the skill throws', tool: 'echo', input: { text: 'hi' }, failing: true, status: 'error', runs: 1 },
];

const recorderFor = (c: { policy?: Governance | null }) =>
  new AuditRecorder(c.policy === null ? undefined : (c.policy ?? allowListPolicy(['echo', 'shout', 'made_up'])));

test('scripted driver: every attempt, however it ends, is one dispatcher pass and one audit record', async () => {
  for (const c of ATTEMPTS) {
    const { skills, runs } = skillSet(c.failing);
    const audit = recorderFor(c);
    const result = await runBuddy({ buddy: buddyWith(['echo']), skills, governance: audit, driver: callThenReport(c.tool, c.input), prompt: 'go' });
    assert.equal(audit.entries.length, 1, `${c.name}: one record`);
    const entry = audit.entries[0]!;
    assert.deepEqual(entry.call, { id: 'call-1', tool: c.tool, input: c.input }, `${c.name}: recorded as the model sent it`);
    assert.equal(entry.outcome.status, c.status, `${c.name}: ${c.status}`);
    assert.deepEqual(JSON.parse(result.final), entry.outcome, `${c.name}: the model gets the recorded outcome`);
    assert.equal(runs(), c.runs, `${c.name}: skill runs`);
  }

  // Attempts only this driver can make: an entry that names no tool, and no entry at all.
  for (const entry of [null, {}, { tool: 7, input: { text: 'x' } }, { tool: '', input: 1 }]) {
    const { skills, runs } = skillSet();
    const audit = recorderFor({});
    const driver = scriptedDriver([{ toolCalls: [entry as unknown as { tool: string; input: unknown }] }, { final: 'done' }]);
    await runBuddy({ buddy: buddyWith(['echo']), skills, governance: audit, driver, prompt: 'go' });
    assert.deepEqual(
      audit.entries.map((e) => [e.call.id, e.call.tool, e.outcome.status]),
      [['call-1', UNREADABLE_TOOL, 'denied']],
      `an entry with no tool name is one denied record: ${JSON.stringify(entry)}`,
    );
    assert.equal(runs(), 0);
  }
});

test('agent-sdk driver: every attempt, however it ends, is one dispatcher pass and one audit record', async () => {
  const done = { subtype: 'success', is_error: false, result: 'done' };
  for (const c of ATTEMPTS) {
    const { skills, runs } = skillSet(c.failing);
    const audit = recorderFor(c);
    const { sdk, seen } = fakeSdk([{ tool: c.tool, args: c.input }], done);
    await runBuddy({ buddy: buddyWith(['echo']), skills, governance: audit, driver: await createAgentSdkDriver({ load: async () => sdk }), prompt: 'go' });
    assert.equal(audit.entries.length, 1, `${c.name}: one record`);
    const entry = audit.entries[0]!;
    // The hook turns down, and records, a name that is not a skill and input the dispatcher refuses.
    // Everything else reaches the handler, whose dispatcher pass decides and records.
    const byHook = c.hook === 'deny';
    assert.deepEqual(seen.hookAnswers, [byHook ? 'deny' : 'allow'], `${c.name}: the hook's answer`);
    assert.deepEqual(entry.call, { id: byHook ? 'toolu_1' : 'sdk-call-1', tool: c.sdkTool ?? c.tool, input: c.input }, `${c.name}: recorded as the model sent it`);
    assert.equal(entry.outcome.status, c.status, `${c.name}: ${c.status}`);
    assert.equal(runs(), c.runs, `${c.name}: skill runs`);
    // What the model reads is the recorded outcome: through the handler, or as the hook's reason.
    if (byHook) {
      assert.deepEqual(seen.results, [], `${c.name}: no handler ran`);
      assert.ok(entry.outcome.status === 'denied' && seen.hookReasons[0]!.includes(entry.outcome.reason), `${c.name}: the model reads the recorded reason`);
    } else {
      assert.deepEqual(seen.results, [toSdkToolResult(entry.outcome)], `${c.name}: the handler returns the recorded outcome`);
    }
  }

  // Attempts only this driver's host can make. None of them can run a skill, whatever the policy says.
  const hostOnly: Array<{ name: string; step: FakeStep; id: string; tool: string; input: unknown }> = [
    { name: 'a built-in tool', step: { tool: 'Bash', args: {}, raw: hookInput({ tool_name: 'Bash', tool_input: { command: 'ls' } }) }, id: 'toolu_1', tool: 'Bash', input: { command: 'ls' } },
    { name: 'a bare skill name', step: { tool: 'echo', args: {}, raw: hookInput({ tool_name: 'echo' }) }, id: 'toolu_1', tool: 'echo', input: { text: 'x' } },
    {
      name: "another server's tool",
      step: { tool: 'echo', args: {}, raw: hookInput({ mcp_server: { name: 'other', source: 'project' } }) },
      id: 'toolu_1',
      tool: 'mcp__lodestar__echo',
      input: { text: 'x' },
    },
    { name: 'an unreadable hook input', step: { tool: 'echo', args: {}, raw: null }, id: 'sdk-call-1', tool: UNREADABLE_TOOL, input: undefined },
    { name: 'a hook input with no tool name', step: { tool: 'echo', args: {}, raw: { hook_event_name: 'PreToolUse', tool_input: { a: 1 } } }, id: 'sdk-call-1', tool: UNREADABLE_TOOL, input: { a: 1 } },
  ];
  for (const h of hostOnly) {
    const { skills, runs } = skillSet();
    const audit = new AuditRecorder({ before: () => ({ allow: true }), after: () => {} });
    const { sdk, seen } = fakeSdk([h.step], done);
    await runBuddy({ buddy: buddyWith(['echo']), skills, governance: audit, driver: await createAgentSdkDriver({ load: async () => sdk }), prompt: 'go' });
    assert.deepEqual(
      audit.entries.map((e) => [e.call, e.outcome.status]),
      [[{ id: h.id, tool: h.tool, input: h.input }, 'denied']],
      `${h.name}: one denied record`,
    );
    assert.equal(runs(), 0, `${h.name}: nothing ran`);
    assert.deepEqual(seen.results, [], `${h.name}: no handler ran`);
  }

  // A handler the host reaches without the hook is still governed: the same pass, the same record.
  for (const c of ATTEMPTS.filter((c) => c.hook !== 'deny')) {
    const { skills, runs } = skillSet(c.failing);
    const audit = recorderFor(c);
    const { sdk, seen } = fakeSdk([{ tool: c.tool, args: c.input, skipHook: true }], done);
    await runBuddy({ buddy: buddyWith(['echo']), skills, governance: audit, driver: await createAgentSdkDriver({ load: async () => sdk }), prompt: 'go' });
    assert.deepEqual(audit.entries.map((e) => [e.call, e.outcome.status]), [[{ id: 'sdk-call-1', tool: 'echo', input: c.input }, c.status]], `no hook, ${c.name}: one record`);
    assert.equal(runs(), c.runs, `no hook, ${c.name}: skill runs`);
    assert.deepEqual(seen.results, [toSdkToolResult(audit.entries[0]!.outcome)]);
  }
});

test('agent-sdk driver: many attempts in one run give as many records, each with its own result', async () => {
  const { skills, runs } = skillSet();
  const audit = recorderFor({});
  const steps: FakeStep[] = [
    { tool: 'echo', args: { text: 123 } },
    { tool: 'echo', args: {} },
    { tool: 'echo', args: { text: 'hi', extra: 1 } },
    { tool: 'echo', args: { text: 'hi' } },
    { tool: 'echo', args: { text: 'again' } },
    { tool: 'echo', args: { text: 'hi' } },
  ];
  const { sdk, seen } = fakeSdk(steps, { subtype: 'success', is_error: false, result: 'done' });
  await runBuddy({ buddy: buddyWith(['echo']), skills, governance: audit, driver: await createAgentSdkDriver({ load: async () => sdk }), prompt: 'go', maxTurns: 10 });
  assert.deepEqual(
    audit.entries.map((e) => [e.call.id, e.call.input, e.outcome.status]),
    [
      ['toolu_1', { text: 123 }, 'denied'],
      ['toolu_2', {}, 'denied'],
      ['toolu_3', { text: 'hi', extra: 1 }, 'denied'],
      ['sdk-call-1', { text: 'hi' }, 'ok'],
      ['sdk-call-2', { text: 'again' }, 'ok'],
      ['sdk-call-3', { text: 'hi' }, 'ok'],
    ],
    'six attempts, six records: the unknown field is refused by the hook, not dropped',
  );
  assert.equal(runs(), 3);
  assert.deepEqual(seen.results.map((r) => r.content[0]!.text), ['hi', 'again', 'hi']);
});

/** A fake SDK whose `query` is a script that drives the hook and the handlers by hand. */
function handSdk(play: (hook: (input: unknown) => Promise<PreToolUseOutput>, handler: (name: string) => (args: Record<string, unknown>) => Promise<SdkToolResult>) => Promise<void>): AgentSdkModule {
  const kept = new Map<string, (args: Record<string, unknown>) => Promise<SdkToolResult>>();
  return {
    tool(name, _d, _s, handler) {
      kept.set(name, handler);
      return { name };
    },
    createSdkMcpServer: (o) => ({ type: 'sdk', ...o }),
    async *query({ options }) {
      await play(options.hooks.PreToolUse[0]!.hooks[0]!, (name) => kept.get(name)!);
      yield { type: 'result', subtype: 'success', is_error: false, result: 'done' };
    },
  };
}

test('agent-sdk driver: overlapping calls to one tool each get their own result and their own record', async () => {
  // Slower for shorter text, so the calls finish in another order than they started.
  let running = 0;
  let most = 0;
  const slow = defineSkill({ name: 'echo', description: 'Returns the text, after a while.' }, { text: z.string() }, async ({ text }) => {
    most = Math.max(most, ++running);
    await new Promise((r) => setTimeout(r, 30 - text.length * 5));
    running--;
    return `echo of ${text}`;
  });
  const texts = ['a', 'bb', 'ccc', 'dddd', 'a'];
  const got: Array<{ text: string; result: SdkToolResult }> = [];
  const finished: string[] = [];
  const sdk = handSdk(async (hook, handler) => {
    // Every hook first, then every handler at once.
    for (const [n, text] of texts.entries()) {
      const answer = await hook(hookInput({ tool_input: { text }, tool_use_id: `toolu_${n}` }));
      assert.equal(answer.hookSpecificOutput.permissionDecision, 'allow');
    }
    await Promise.all(
      texts.map(async (text) => {
        const result = await handler('echo')({ text });
        finished.push(text);
        got.push({ text, result });
      }),
    );
  });
  const audit = recorderFor({});
  await runBuddy({ buddy: buddyWith(['echo']), skills: [slow], governance: audit, driver: await createAgentSdkDriver({ load: async () => sdk }), prompt: 'go' });

  assert.ok(most > 1, 'the calls really overlapped');
  assert.notDeepEqual(finished, texts, 'and finished in another order than they started');
  for (const g of got) assert.deepEqual(g.result, { content: [{ type: 'text', text: `echo of ${g.text}` }] }, `the call with "${g.text}" got its own result`);
  assert.equal(audit.entries.length, texts.length, 'one record per call');
  assert.deepEqual(audit.entries.map((e) => e.call.id).sort(), ['sdk-call-1', 'sdk-call-2', 'sdk-call-3', 'sdk-call-4', 'sdk-call-5'], 'each under its own id');
  for (const e of audit.entries) {
    assert.deepEqual(e.outcome, { status: 'ok', text: `echo of ${(e.call.input as { text: string }).text}` }, 'each record holds its own input and its own result');
  }
});

test('agent-sdk driver: nothing passes from the hook to the handler, so no call can read another call\'s result', async () => {
  // A skill whose answer changes with every run, and whose input has a default the SDK's server fills in.
  let tickets = 0;
  const ticket = defineSkill({ name: 'ticket', description: 'Hands out a ticket.' }, { who: z.string(), note: z.string().default('none') }, ({ who }) => `ticket ${++tickets} for ${who}`);
  const ticketInput = (who: string, id: string) => hookInput({ tool_name: qualifiedToolName('ticket'), tool_input: { who }, tool_use_id: id });
  const out: string[] = [];
  const sdk = handSdk(async (hook, handler) => {
    // The hook allows a call whose handler the host never reaches (interrupted, refused by the host).
    assert.equal((await hook(ticketInput('alice', 'toolu_a'))).hookSpecificOutput.permissionDecision, 'allow');
    // The next call, with the default filled in as the SDK's server does.
    assert.equal((await hook(ticketInput('bob', 'toolu_b'))).hookSpecificOutput.permissionDecision, 'allow');
    out.push((await handler('ticket')({ who: 'bob', note: 'none' })).content[0]!.text);
    // Two calls with equal input, and one the hook never saw.
    await hook(ticketInput('bob', 'toolu_c'));
    out.push((await handler('ticket')({ who: 'bob', note: 'none' })).content[0]!.text);
    out.push((await handler('ticket')({ who: 'carol', note: 'none' })).content[0]!.text);
  });
  const audit = new AuditRecorder(allowListPolicy(['ticket']));
  await runBuddy({ buddy: buddyWith(['ticket']), skills: [ticket], governance: audit, driver: await createAgentSdkDriver({ load: async () => sdk }), prompt: 'go' });

  assert.deepEqual(out, ['ticket 1 for bob', 'ticket 2 for bob', 'ticket 3 for carol'], 'alice\'s call never ran, and nobody got a ticket made for another call');
  assert.equal(tickets, 3);
  assert.deepEqual(
    audit.entries.map((e) => [e.call.id, e.call.input, e.outcome]),
    [
      ['sdk-call-1', { who: 'bob', note: 'none' }, { status: 'ok', text: 'ticket 1 for bob' }],
      ['sdk-call-2', { who: 'bob', note: 'none' }, { status: 'ok', text: 'ticket 2 for bob' }],
      ['sdk-call-3', { who: 'carol', note: 'none' }, { status: 'ok', text: 'ticket 3 for carol' }],
    ],
    'every run of the skill has its record, with the text the model received; the call that never ran has none',
  );
});

test('agent-sdk driver: a result that could not be recorded is withheld, and the driver keeps no state between calls', async () => {
  const { skills } = skillSet();
  const deaf: Governance = {
    before: () => ({ allow: true }),
    after: () => {
      throw new Error('audit store unreachable');
    },
  };
  const { sdk, seen } = fakeSdk([{ tool: 'echo', args: { text: 'secret' } }], { subtype: 'success', is_error: false, result: 'done' });
  await runBuddy({ buddy: buddyWith(['echo']), skills, governance: deaf, driver: await createAgentSdkDriver({ load: async () => sdk }), prompt: 'go' });
  assert.equal(seen.results.length, 1);
  assert.equal(seen.results[0]!.isError, true);
  assert.match(seen.results[0]!.content[0]!.text, /withheld.*audit store unreachable/);
  assert.doesNotMatch(JSON.stringify(seen.results), /secret/);

  // A dispatcher that throws (it never should) still gives the model an error, not a result.
  const { sdk: bare } = fakeSdk([], { subtype: 'success', is_error: false, result: 'done' });
  const kept: Array<(args: Record<string, unknown>) => Promise<SdkToolResult>> = [];
  buildSdkOptions(
    { ...bare, tool: (_n, _d, _s, handler) => kept.push(handler) },
    {
      buddy: buddyWith(['echo']),
      prompt: 'go',
      maxTurns: 1,
      tools: [{ name: 'echo', description: 'd', input: { text: z.string() } }],
      dispatch: async () => {
        throw new Error('dispatcher gone');
      },
      inputProblem: () => undefined,
      refuse: async () => ({ status: 'denied', reason: 'no' }),
    },
    'test-model',
  );
  assert.deepEqual(await kept[0]!({ text: 'x' }), { content: [{ type: 'text', text: 'The tool failed: the call could not be dispatched: dispatcher gone' }], isError: true });

  const source = readFileSync(new URL('../src/runtime/drivers/agent-sdk.ts', import.meta.url), 'utf8');
  assert.equal(source.match(/session\.dispatch\(/g)?.length, 1, 'one dispatch call site in the SDK driver: the tool handler');
  assert.doesNotMatch(source, /safeParse|\.parse\(/, 'the SDK driver checks no input itself');
  const body = source.slice(source.indexOf('export function buildSdkOptions'), source.indexOf('// ---- Loading and running'));
  assert.doesNotMatch(body, /new Map<[^>]*>\(\)|\.push\(|\.splice\(|\[\] *;|new Set\(\)/, 'no list or map that calls could share');
});

test('agent-sdk driver: a success result that carries an API error is an error, never the answer', async () => {
  const { skill } = counted();
  const run = async (end: Parameters<typeof fakeSdk>[1]) => {
    const { sdk } = fakeSdk([], end);
    return runBuddy({ buddy: buddyWith(['echo']), skills: [skill], driver: await createAgentSdkDriver({ load: async () => sdk }), prompt: 'go' });
  };
  await assert.rejects(run({ subtype: 'success', is_error: true, result: 'API Error: 401 invalid credentials' }), (err: unknown) => {
    assert.ok(err instanceof AgentSdkRunError);
    assert.match(err.message, /ended on an error, not an answer: API Error: 401/);
    return true;
  });
  await assert.rejects(run({ subtype: 'success', result: 'looks fine' }), AgentSdkRunError, 'a result that does not say is_error: false is not trusted');
  await assert.rejects(run({ subtype: 'success', is_error: false }), AgentSdkRunError, 'no result text');
  assert.equal((await run({ subtype: 'success', is_error: false, result: 'fine' })).final, 'fine');
});

test('runtime: only the dispatcher holds the MCP client', () => {
  const dir = new URL('../src/runtime/', import.meta.url);
  const read = (rel: string) => readFileSync(new URL(rel, dir), 'utf8');
  for (const rel of ['harness.ts', 'governance.ts', 'manifest.ts', 'drivers/scripted.ts', 'drivers/agent-sdk.ts', 'buddies/echo/index.ts']) {
    assert.doesNotMatch(read(rel), /connectSkills|\.callTool\(|@modelcontextprotocol/, `${rel} does not touch the MCP client`);
  }
  assert.match(read('dispatcher.ts'), /connectSkills\(/);
  assert.equal(read('dispatcher.ts').match(/\.callTool\(/g)?.length, 1, 'one call site');
});
