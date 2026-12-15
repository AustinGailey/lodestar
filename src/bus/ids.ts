import { transact } from './bus.ts';
import { identityOf, type Agent } from './agents.ts';

const num = (id: string) => Number(id.replace(/^OPP-/, ''));
export const formatId = (n: number) => `OPP-${String(n).padStart(4, '0')}`;

/**
 * Reserve the next free opportunity id. Ids already on main (`knownIds`) and
 * ids reserved on the bus are both skipped, so two agents creating
 * opportunities at the same time can never get the same number.
 */
export function reserveId(repo: string, agent: Agent, knownIds: string[], title: string): string {
  let id = '';
  transact(repo, `reserve id by ${agent.id}`, identityOf(agent), (view) => {
    const reserved = view.list('ids').map((p) => p.replace(/^ids\//, ''));
    const max = Math.max(0, ...[...knownIds, ...reserved].map(num));
    id = formatId(max + 1);
    const record = { id, agent: agent.id, title, at: new Date().toISOString() };
    return [{ path: `ids/${id}`, content: JSON.stringify(record, null, 2) + '\n' }];
  });
  return id;
}
