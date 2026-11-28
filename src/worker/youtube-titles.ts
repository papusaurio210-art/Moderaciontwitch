import type { YouTubeTitleIssue } from '../shared/music';

const normalizeTitle = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 180) || undefined : undefined;
type TitleFailure = { issue: YouTubeTitleIssue; detail?: string };
type TitleResult = { title: string } | TitleFailure;
type Metadata = { data: unknown } | TitleFailure;

function googleIssue(reasons: string[], status: number): YouTubeTitleIssue {
  if (status === 429 || ['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'RATE_LIMIT_EXCEEDED', 'QUOTA_EXCEEDED'].some(reason => reasons.includes(reason))) return 'quota';
  if (reasons.includes('API_KEY_INVALID') || reasons.includes('keyInvalid')) return 'invalid-key';
  if (reasons.includes('SERVICE_DISABLED') || reasons.includes('accessNotConfigured')) return 'disabled-api';
  if (reasons.some(reason => reason.startsWith('API_KEY_') && reason.endsWith('_BLOCKED')) || reasons.includes('ipRefererBlocked')) return 'restricted-key';
  return 'request';
}

function googleFailure(data: unknown, status: number): TitleFailure {
  const error = (data as { error?: { errors?: { reason?: unknown }[]; details?: { reason?: unknown }[]; status?: unknown } } | undefined)?.error;
  const entries = [error?.details, error?.errors].flatMap(value => Array.isArray(value) ? value : []);
  const reasons = [...entries.map(entry => entry?.reason), error?.status].filter((reason): reason is string =>
    typeof reason === 'string' && /^[A-Za-z][A-Za-z0-9_]{1,63}$/.test(reason) && !/^(AIza|ya29)/.test(reason));
  return { issue: googleIssue(reasons, status), detail: `HTTP ${status}${reasons.length ? ` (${reasons[0]})` : ''}` };
}

async function metadata(url: URL, headers?: HeadersInit): Promise<Metadata> {
  const signal = AbortSignal.timeout(3500);
  try {
    const response = await fetch(url, { headers, signal, redirect: 'error' });
    const data: unknown = await response.json().catch(() => undefined);
    if (signal.aborted) return { issue: 'request', detail: 'Se agotó el tiempo de espera de YouTube.' };
    return response.ok && data ? { data } : googleFailure(data, response.status);
  } catch {
    return { issue: 'request', detail: signal.aborted ? 'Se agotó el tiempo de espera de YouTube.' : 'El Worker no recibió una respuesta de YouTube.' };
  }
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
