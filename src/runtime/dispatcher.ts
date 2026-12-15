/**
 * The dispatcher: the one path from a model to a skill, for every driver.
 *
 *   model asks for a tool -> before() -> MCP callTool -> after() -> result back to the model
 *
 * It fails closed. A call is denied, and the skill's handler is not invoked, when there is no
 * policy, the policy throws or answers anything but `{ allow: true }`, the tool is not in the
 * Buddy's manifest, or the input does not match the skill's schema (an unknown field included).
 *
 * Checking the input, asking the policy, running the skill and reporting the outcome happen here
 * and nowhere else. A driver passes every attempt in once, with the input as the model sent it, and
 * checks nothing itself. One attempt is one pass: `before` once, `after` once, whether the call
 * ran, was denied, had bad input, named an unknown tool or threw. So an audit recorder sees every
 * attempt, with the input as received.
 *
 * A driver whose host can turn a call down before it reaches the driver's tool handler (the Agent
 * SDK: `Bash`, another server's tool, input its MCP server would reject) reports such an attempt
 * with `refuse`: the same `before` and `after`, the same record, and no path to a skill. To know
 * which input that is, it asks `inputProblem`, the same check `dispatch` makes; it holds no state.
 * So the audit trail of every driver is written here.
 *
 * The MCP client lives in this module's closure and nowhere else.
 */
import { z } from 'zod';
import { deny, type Decision, type Governance, type ToolCall, type ToolOutcome } from './governance.ts';
import type { BuddyManifest } from './manifest.ts';
import { connectSkills, type Skill } from './skills.ts';

/** What a driver may know about a tool: enough to describe it to a model, nothing that runs it. */
export interface ToolDescriptor {
  name: string;
  description: string;
  input: z.ZodRawShape;
}

export interface Dispatcher {
  /** The Buddy's manifest skills, and only those. */
  tools: readonly ToolDescriptor[];
  dispatch(call: ToolCall): Promise<ToolOutcome>;
  /**
   * Why `dispatch` would turn this call down before it asks the policy's leave to run it: the tool
   * is not a manifest skill, or the input does not match the skill's schema. `undefined` when
   * neither. It asks no policy, runs nothing and records nothing; `dispatch` makes the same check.
   */
  inputProblem(call: Pick<ToolCall, 'tool' | 'input'>): string | undefined;
  /**
   * Records an attempt that cannot be a skill call. The policy is asked and told as for any call,
   * but its answer cannot let the call through: nothing runs, whatever the tool name.
   */
  refuse(call: ToolCall, reason: string): Promise<ToolOutcome>;
  close(): Promise<void>;
}

export interface DispatcherOptions {
  buddy: BuddyManifest;
  /** The implementations on hand. Only the ones the Buddy's manifest names are exposed. */
  skills: readonly Skill[];
  /** Leave it out and every call is denied. */
  governance?: Governance;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function ask(governance: Governance | undefined, call: ToolCall): Promise<Decision> {
  if (!governance) return deny('no governance policy is configured');
  try {
    const decision: unknown = await governance.before(call);
    if (decision && typeof decision === 'object') {
      const d = decision as { allow?: unknown; reason?: unknown };
      if (d.allow === true) return { allow: true };
      if (d.allow === false) return deny(typeof d.reason === 'string' && d.reason ? d.reason : 'denied by policy');
    }
    return deny('the policy gave no clear answer');
  } catch (err) {
    return deny(`the policy failed: ${message(err)}`);
  }
}

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((block: unknown) => {
      const b = block as { type?: unknown; text?: unknown };
      return b && b.type === 'text' && typeof b.text === 'string' ? b.text : '';
    })
    .filter(Boolean)
    .join('\n');
}

export async function openDispatcher(opts: DispatcherOptions): Promise<Dispatcher> {
  const { buddy, governance } = opts;
  const byName = new Map<string, Skill>();
  for (const skill of opts.skills) {
    if (byName.has(skill.manifest.name)) throw new Error(`skill "${skill.manifest.name}" is defined twice`);
    byName.set(skill.manifest.name, skill);
  }
  const exposed = buddy.skills.map((name) => {
    const skill = byName.get(name);
    if (!skill) throw new Error(`Buddy "${buddy.name}" lists the skill "${name}", which has no implementation`);
    return skill;
  });
  const schemas = new Map(exposed.map((s) => [s.manifest.name, z.object(s.input).strict()]));
  const connection = await connectSkills(exposed, `${buddy.name}-skills`);

  /** The checked input, or why the call cannot run. The one place input is judged. */
  const check = (call: Pick<ToolCall, 'tool' | 'input'>): { data: Record<string, unknown> } | { problem: string } => {
    const schema = schemas.get(call.tool);
    if (!schema) return { problem: `"${call.tool}" is not a skill in the manifest of Buddy "${buddy.name}"` };
    const input = schema.safeParse(call.input ?? {});
    if (input.success) return { data: input.data as Record<string, unknown> };
    const why = input.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
    return { problem: `the input does not match the schema of "${call.tool}" (${why})` };
  };

  const run = async (call: ToolCall): Promise<ToolOutcome> => {
    // The policy is asked about every call, also one the checks below will refuse.
    const decision = await ask(governance, call);
    if (!schemas.has(call.tool)) return { status: 'denied', reason: (check(call) as { problem: string }).problem };
    if (!decision.allow) return { status: 'denied', reason: decision.reason };
    const checked = check(call);
    if ('problem' in checked) return { status: 'denied', reason: checked.problem };
    try {
      const result = await connection.client.callTool({ name: call.tool, arguments: checked.data });
      const text = textOf(result.content);
      return result.isError ? { status: 'error', message: text || 'the skill failed' } : { status: 'ok', text };
    } catch (err) {
      return { status: 'error', message: message(err) };
    }
  };

  const report = async (call: ToolCall, outcome: ToolOutcome): Promise<ToolOutcome> => {
    if (!governance) return outcome;
    try {
      await governance.after(call, outcome);
      return outcome;
    } catch (err) {
      // Unrecorded results do not reach the model.
      return { status: 'error', message: `the result was withheld: the governance after-hook failed (${message(err)})` };
    }
  };

  return {
    tools: exposed.map((s) => ({ name: s.manifest.name, description: s.manifest.description, input: s.input })),
    async dispatch(call) {
      let outcome: ToolOutcome;
      try {
        outcome = await run(call);
      } catch (err) {
        // Nothing above should throw. If it does, the attempt is still reported.
        outcome = { status: 'error', message: `the call could not be dispatched: ${message(err)}` };
      }
      return report(call, outcome);
    },
    inputProblem(call) {
      const checked = check(call);
      return 'problem' in checked ? checked.problem : undefined;
    },
    async refuse(call, reason) {
      await ask(governance, call); // asked once, like every call; the answer cannot allow this one
      return report(call, { status: 'denied', reason });
    },
    close: () => connection.close(),
  };
}
