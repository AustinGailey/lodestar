/** GitHub Issues as a sync target. */
import { api, paginate } from '../github.ts';
import { keyOf, MANAGED_LABEL, type Desired, type Tracked, type Tracker } from './tracker.ts';

// North Star pillar colors (docs/vision.md p35), so labels read like the diagram.
const PILLAR_COLORS: Record<string, string> = {
  'existing-systems': 'd73a4a',
  'agility-accessibility': 'fbca04',
  'risks-opportunities': '0e8a16',
  'golden-path': '1d76db',
  'security-stability': '8250df',
  governance: '6e7781',
};

const colorFor = (label: string) =>
  label === MANAGED_LABEL ? '000000' : label.startsWith('pillar:') ? (PILLAR_COLORS[label.slice(7)] ?? 'ededed') : 'c5def5';

interface Issue {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  labels: { name: string }[];
  pull_request?: unknown;
}

export function githubIssues(token: string, repo: string): Tracker {
  const base = `/repos/${repo}`;
  return {
    async list() {
      // Match on the body marker, not the label: a human removing the label must not cause a duplicate.
      const issues = await paginate<Issue>(token, `${base}/issues?state=all`);
      return issues.flatMap((i): Tracked[] => {
        const key = keyOf(i.body);
        if (i.pull_request || !key) return [];
        return [{ key, ref: String(i.number), title: i.title, body: i.body ?? '', labels: i.labels.map((l) => l.name), open: i.state === 'open' }];
      });
    },
    async ensureLabels(labels) {
      // GitHub label names are case-insensitive.
      const have = new Set((await paginate<{ name: string }>(token, `${base}/labels`)).map((l) => l.name.toLowerCase()));
      for (const name of labels.filter((l) => !have.has(l.toLowerCase()))) {
        await api(token, `${base}/labels`, { method: 'POST', body: JSON.stringify({ name, color: colorFor(name) }) });
      }
    },
    async create(item: Desired) {
      const issue = (await api(token, `${base}/issues`, {
        method: 'POST',
        body: JSON.stringify({ title: item.title, body: item.body, labels: item.labels }),
      })) as Issue;
      return String(issue.number);
    },
    async update(ref, item, labels) {
      await api(token, `${base}/issues/${ref}`, {
        method: 'PATCH',
        body: JSON.stringify({ title: item.title, body: item.body, labels }),
      });
    },
    async close(ref, comment, reason) {
      await api(token, `${base}/issues/${ref}/comments`, { method: 'POST', body: JSON.stringify({ body: comment }) });
      await api(token, `${base}/issues/${ref}`, { method: 'PATCH', body: JSON.stringify({ state: 'closed', state_reason: reason }) });
    },
  };
}
