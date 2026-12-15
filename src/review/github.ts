/** Minimal GitHub REST calls for the CI side of the review gate. */
import type { Gate } from './review.ts';
import { api, paginate } from '../github.ts';

export const STATUS_CONTEXT = 'lodestar/review';

export async function openPulls(token: string, repo: string): Promise<{ number: number; sha: string }[]> {
  const pulls = await paginate<{ number: number; head: { sha: string } }>(token, `/repos/${repo}/pulls?state=open`);
  return pulls.map((p) => ({ number: p.number, sha: p.head.sha }));
}

export async function setStatus(token: string, repo: string, sha: string, gate: Gate, targetUrl?: string) {
  await api(token, `/repos/${repo}/statuses/${sha}`, {
    method: 'POST',
    body: JSON.stringify({
      state: gate.state,
      context: STATUS_CONTEXT,
      description: gate.description.slice(0, 140),
      ...(targetUrl ? { target_url: targetUrl } : {}),
    }),
  });
}
