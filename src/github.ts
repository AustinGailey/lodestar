/** Minimal GitHub REST client shared by the review gate and the issues sync. */
export async function api(token: string, path: string, init: RequestInit = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...init.headers,
    },
  });
  if (!res.ok) throw new Error(`GitHub ${init.method ?? 'GET'} ${path}: ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json();
}

/** GET every page of a list endpoint (`path` may already carry a query string). */
export async function paginate<T>(token: string, path: string): Promise<T[]> {
  const all: T[] = [];
  const sep = path.includes('?') ? '&' : '?';
  for (let page = 1; ; page++) {
    const items = (await api(token, `${path}${sep}per_page=100&page=${page}`)) as T[];
    all.push(...items);
    if (items.length < 100) return all;
  }
}
