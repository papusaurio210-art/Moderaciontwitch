const normalizeTitle = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 180) || undefined : undefined;

async function metadata(url: URL, headers?: HeadersInit): Promise<unknown> {
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(3500), redirect: 'error' });
    if (response.ok) return await response.json();
  } catch { /* A metadata failure should leave the track available to play. */ }
}

export async function lookupYouTubeTitles(videoIds: string[], key?: string) {
  const titles = new Map<string, string | undefined>(videoIds.map(id => [id, undefined]));
  if (key) {
    for (let offset = 0; offset < videoIds.length; offset += 50) {
      const batch = videoIds.slice(offset, offset + 50);
      const url = new URL('https://www.googleapis.com/youtube/v3/videos');
      url.search = new URLSearchParams({ part: 'snippet', id: batch.join(','), fields: 'items(id,snippet(title))' }).toString();
      const data = await metadata(url, { 'X-Goog-Api-Key': key }) as { items?: { id: string; snippet?: { title?: unknown } }[] } | undefined;
      if (!Array.isArray(data?.items)) continue;
      for (const item of data.items) if (titles.has(item.id)) titles.set(item.id, normalizeTitle(item.snippet?.title));
    }
  }

  const missing = videoIds.filter(id => !titles.get(id));
  for (let offset = 0; offset < missing.length; offset += 4) {
    await Promise.all(missing.slice(offset, offset + 4).map(async id => {
      const url = new URL('https://www.youtube.com/oembed');
      url.search = new URLSearchParams({ url: `https://www.youtube.com/watch?v=${id}`, format: 'json' }).toString();
      const data = await metadata(url) as { title?: unknown } | undefined;
      titles.set(id, normalizeTitle(data?.title));
    }));
  }
  return titles;
}
