import type { YouTubeTitleIssue } from '../shared/music';

const normalizeTitle = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 180) || undefined : undefined;
type TitleResult = { title: string } | { issue: YouTubeTitleIssue };
type Metadata = { data: unknown } | { issue: YouTubeTitleIssue };

function googleIssue(data: unknown, status: number): YouTubeTitleIssue {
  const error = (data as { error?: { errors?: { reason?: string }[]; details?: { reason?: string }[] } } | undefined)?.error;
  const reasons = new Set([...(error?.errors ?? []), ...(error?.details ?? [])].map(entry => entry.reason));
  if (status === 429 || ['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'RATE_LIMIT_EXCEEDED', 'QUOTA_EXCEEDED'].some(r => reasons.has(r))) return 'quota';
  if (reasons.has('API_KEY_INVALID') || reasons.has('keyInvalid')) return 'invalid-key';
  if (reasons.has('SERVICE_DISABLED') || reasons.has('accessNotConfigured')) return 'disabled-api';
  if ([...reasons].some(reason => reason?.startsWith('API_KEY_') && reason.endsWith('_BLOCKED')) || reasons.has('ipRefererBlocked')) return 'restricted-key';
  return 'request';
}

async function metadata(url: URL, headers?: HeadersInit): Promise<Metadata> {
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(3500), redirect: 'error' });
    const data: unknown = await response.json().catch(() => undefined);
    return response.ok && data ? { data } : { issue: googleIssue(data, response.status) };
  } catch { /* A metadata failure should leave the track available to play. */ }
  return { issue: 'request' };
}

export async function lookupYouTubeTitles(videoIds: string[], key?: string) {
  const apiKey = key?.trim();
  const titles = new Map<string, TitleResult>(videoIds.map(id => [id, { issue: apiKey ? 'unavailable' : 'missing-key' }]));
  if (apiKey) {
    for (let offset = 0; offset < videoIds.length; offset += 50) {
      const batch = videoIds.slice(offset, offset + 50);
      const url = new URL('https://www.googleapis.com/youtube/v3/videos');
      url.search = new URLSearchParams({ part: 'snippet', id: batch.join(','), fields: 'items(id,snippet(title))' }).toString();
      const result = await metadata(url, { 'X-Goog-Api-Key': apiKey });
      if ('issue' in result) {
        for (const id of batch) titles.set(id, result);
        continue;
      }
      const data = result.data as { items?: { id: string; snippet?: { title?: unknown } }[] };
      if (!Array.isArray(data.items)) continue;
      for (const item of data.items) {
        const title = normalizeTitle(item?.snippet?.title);
        if (title && batch.includes(item.id)) titles.set(item.id, { title });
      }
    }
  }

  const missing = videoIds.filter(id => !('title' in titles.get(id)!));
  for (let offset = 0; offset < missing.length; offset += 4) {
    await Promise.all(missing.slice(offset, offset + 4).map(async id => {
      const url = new URL('https://www.youtube.com/oembed');
      url.search = new URLSearchParams({ url: `https://www.youtube.com/watch?v=${id}`, format: 'json' }).toString();
      const result = await metadata(url);
      if ('data' in result) {
        const title = normalizeTitle((result.data as { title?: unknown }).title);
        if (title) titles.set(id, { title });
      }
    }));
  }
  return titles;
}
