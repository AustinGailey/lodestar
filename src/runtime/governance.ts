/**
 * The governance seam: every tool call a Buddy makes is asked about before it runs and reported
 * after it ends. The dispatcher (dispatcher.ts) is the only caller, for every model driver.
 *
 * Deny is the default. A call runs only when a policy answers exactly `{ allow: true }`. No policy,
 * a policy that throws and an answer of any other shape are all a denial.
 */

export interface ToolCall {
  /** Unique within a run. */
  id: string;
  /** The skill name, as in the Buddy manifest. */
  tool: string;
  /** As the model sent it. Not yet checked against the skill's schema when `before` sees it. */
  input: unknown;
}

/** The tool name recorded for an attempt that names no tool. */
export const UNREADABLE_TOOL = '(unreadable tool call)';

export type Decision = { allow: true } | { allow: false; reason: string };

export type ToolOutcome =
  /** The skill ran and returned text. */
  | { status: 'ok'; text: string }
  /** The skill did not run. */
  | { status: 'denied'; reason: string }
  /** The skill ran and failed, or its result was withheld. */
  | { status: 'error'; message: string };

export interface Governance {
  /** Asked once per call, before anything runs. */
  before(call: ToolCall): Decision | Promise<Decision>;
  /** Told once per call how it ended, denied calls included. */
  after(call: ToolCall, outcome: ToolOutcome): void | Promise<void>;
}

export const allow = (): Decision => ({ allow: true });
export const deny = (reason: string): Decision => ({ allow: false, reason });

/** Allows the named tools and nothing else. */
export function allowListPolicy(tools: Iterable<string>): Governance {
  const allowed = new Set(tools);
  return {
    before: (call) => (allowed.has(call.tool) ? allow() : deny(`"${call.tool}" is not on the allow-list`)),
    after: () => {},
  };
}

export interface AuditEntry {
  call: ToolCall;
  outcome: ToolOutcome;
}

/**
 * Keeps every call and how it ended in memory, around an optional policy. With no policy it denies
 * every call and still records it. Nothing is kept when the process ends: the persistent log is
 * `PersistentAudit` in src/vault/audit.ts (docs/vault.md).
 */
export class AuditRecorder implements Governance {
  readonly entries: AuditEntry[] = [];
  readonly #policy: Governance | undefined;

  constructor(policy?: Governance) {
    this.#policy = policy;
  }

  before(call: ToolCall): Decision | Promise<Decision> {
    if (!this.#policy) return deny('no policy is configured');
    return this.#policy.before(call);
  }

  async after(call: ToolCall, outcome: ToolOutcome): Promise<void> {
    this.entries.push({ call, outcome });
    await this.#policy?.after(call, outcome);
  }
}
