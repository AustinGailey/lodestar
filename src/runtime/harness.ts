/**
 * The run loop for one Buddy (docs/runtime.md).
 *
 * `runBuddy` opens the dispatcher for the Buddy's skills, hands a driver a session and closes up
 * afterwards. A driver is where the model is. It gets tool descriptions and a `dispatch` function
 * (and a `refuse` to report a call that is not one of the Buddy's skills) and nothing else, so it
 * has no way to reach a skill except through governance. A driver hands every attempt to one of the
 * two, once, and checks nothing itself (`inputProblem` is the dispatcher's own check, for a driver
 * that must answer its host before the call reaches it).
 *
 * `turnDriver` is the loop for a model that answers one turn at a time:
 *   model turn -> for each tool call: dispatch (before, MCP callTool, after) -> next turn
 * It stops with a `TurnLimitError` when the model has not finished within the turn cap.
 */
import { openDispatcher, type ToolDescriptor } from './dispatcher.ts';
import { UNREADABLE_TOOL, type Governance, type ToolCall, type ToolOutcome } from './governance.ts';
import type { BuddyManifest } from './manifest.ts';
import type { Skill } from './skills.ts';

export interface RunSession {
  buddy: BuddyManifest;
  prompt: string;
  tools: readonly ToolDescriptor[];
  maxTurns: number;
  dispatch(call: ToolCall): Promise<ToolOutcome>;
  /** The dispatcher's own input check, without asking the policy, running or recording anything. */
  inputProblem(call: Pick<ToolCall, 'tool' | 'input'>): string | undefined;
  /** Records an attempt that cannot be a skill call (a host tool, an unreadable call). Nothing runs. */
  refuse(call: ToolCall, reason: string): Promise<ToolOutcome>;
}

export interface ModelDriver {
  /** Runs the model until it gives its final answer, and returns that answer. */
  run(session: RunSession): Promise<string>;
}

export type TranscriptEntry =
  | { role: 'user'; text: string }
  | { role: 'assistant'; toolCalls: ToolCall[] }
  | { role: 'tool'; call: ToolCall; outcome: ToolOutcome };

export type ModelTurn = { toolCalls: Array<{ tool: string; input: unknown }> } | { final: string };

export type NextTurn = (transcript: readonly TranscriptEntry[], session: RunSession) => ModelTurn | Promise<ModelTurn>;

export class TurnLimitError extends Error {
  constructor(buddy: string, maxTurns: number) {
    super(`Buddy "${buddy}" did not finish within ${maxTurns} turn${maxTurns === 1 ? '' : 's'}; the run was stopped`);
    this.name = 'TurnLimitError';
  }
}

export function turnDriver(next: NextTurn): ModelDriver {
  return {
    async run(session) {
      const transcript: TranscriptEntry[] = [{ role: 'user', text: session.prompt }];
      let calls = 0;
      for (let turn = 1; turn <= session.maxTurns; turn++) {
        const step = await next(transcript, session);
        if ('final' in step) return step.final;
        // Every entry is an attempt and goes to the dispatcher as given, also one that names no tool.
        const toolCalls = step.toolCalls.map((c: { tool?: unknown; input?: unknown } | null | undefined) => ({
          id: `call-${++calls}`,
          tool: typeof c?.tool === 'string' && c.tool ? c.tool : UNREADABLE_TOOL,
          input: c?.input,
        }));
        transcript.push({ role: 'assistant', toolCalls });
        for (const call of toolCalls) transcript.push({ role: 'tool', call, outcome: await session.dispatch(call) });
      }
      throw new TurnLimitError(session.buddy.name, session.maxTurns);
    },
  };
}

export interface RunOptions {
  buddy: BuddyManifest;
  skills: readonly Skill[];
  driver: ModelDriver;
  prompt: string;
  /** Leave it out and every tool call is denied. */
  governance?: Governance;
  /** Overrides the manifest's `max_turns`. */
  maxTurns?: number;
}

export interface RunResult {
  final: string;
}

export async function runBuddy(opts: RunOptions): Promise<RunResult> {
  const maxTurns = opts.maxTurns ?? opts.buddy.max_turns;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error('maxTurns must be a whole number of 1 or more');
  const dispatcher = await openDispatcher({ buddy: opts.buddy, skills: opts.skills, governance: opts.governance });
  try {
    const final = await opts.driver.run({
      buddy: opts.buddy,
      prompt: opts.prompt,
      tools: dispatcher.tools,
      maxTurns,
      dispatch: (call) => dispatcher.dispatch(call),
      inputProblem: (call) => dispatcher.inputProblem(call),
      refuse: (call, reason) => dispatcher.refuse(call, reason),
    });
    return { final };
  } finally {
    await dispatcher.close();
  }
}
