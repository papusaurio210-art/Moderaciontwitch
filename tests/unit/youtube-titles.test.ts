import { afterEach, expect, it, vi } from 'vitest';
import { musicTitle, type MusicPlayback, type MusicTrack } from '../../src/shared/music';
import type { ServerMessage } from '../../src/shared/model';
import { MusicRoom } from '../../src/worker/music-room';
import { lookupYouTubeTitles } from '../../src/worker/youtube-titles';

const valley = 'yrprEACTJOA', example = 'M7lc1UVf-VE';
const apiKey = 'test-key';
afterEach(() => vi.unstubAllGlobals());

it('requests official titles in one batch and falls back to oEmbed for missing titles', async () => {
  const fetcher = vi.fn(async (url: URL, options: RequestInit) => {
    expect(options.redirect).toBe('manual');
    if (url.hostname === 'www.googleapis.com') {
      expect(url.searchParams.get('id')).toBe(`${valley},${example}`);
      expect(url.searchParams.has('key')).toBe(false);
      expect(new Headers(options.headers).get('X-Goog-Api-Key')).toBe(apiKey);
      return Response.json({ items: [{ id: valley, snippet: { title: ' Gerudo Valley (Full Version) ' } }] });
    }
    expect(url.searchParams.get('url')).toBe(`https://www.youtube.com/watch?v=${example}`);
    expect(options.headers).toBeUndefined();
    return Response.json({ title: 'Ejemplo de YouTube' });
  });
  vi.stubGlobal('fetch', fetcher);

  expect(await lookupYouTubeTitles([valley, example], apiKey)).toEqual(new Map([
    [valley, 'Gerudo Valley (Full Version)'], [example, 'Ejemplo de YouTube'],
  ]));
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('keeps the video in the results when neither provider returns a title', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: URL, options: RequestInit) => {
    if (url.hostname !== 'www.googleapis.com') return new Response(null, { status: 403 });
    expect(new Headers(options.headers).get('X-Goog-Api-Key')).toBe(apiKey);
    return Response.json({ error: { details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }] } }, { status: 403 });
  }));
  const titles = await lookupYouTubeTitles([valley], ` ${apiKey}\n`);
  expect(titles).toEqual(new Map([[valley, undefined]]));
});

it('handles redirects without forwarding the Google key', async () => {
  const fetcher = vi.fn(async (url: URL, options: RequestInit) => {
    expect(options.redirect).toBe('manual');
    if (url.hostname === 'www.googleapis.com') return Response.redirect('https://example.com/', 302);
    expect(options.headers).toBeUndefined();
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetcher);
  expect((await lookupYouTubeTitles([valley], apiKey)).get(valley)).toBeUndefined();
  expect(fetcher.mock.calls.map(([url]) => url.hostname)).toEqual(['www.googleapis.com', 'www.youtube.com']);
});

it('updates both existing queued and current tracks without replacing newer playback state', async () => {
  const track = (videoId: string): MusicTrack => ({ kind: 'youtube', id: crypto.randomUUID(), videoId, resumeAt: 0, title: `YouTube · ${videoId}` });
  const queued = track(example), current = track(valley);
  const playback: MusicPlayback = { track: current, position: 42, phase: 'paused', run: crypto.randomUUID(), startedAt: null };
  const previousFailure = { ...queued, title: '', titleUnavailable: true, titleIssue: 'request',
    titleDetail: 'El Worker no recibió una respuesta de YouTube.', titleAttempts: 5 };
  let saved = JSON.stringify({ queue: [previousFailure], current: { ...playback, session: null }, requested: false, issue: '', volume: .65 });
  const sql = { exec(query: string, data?: string) {
    if (query.startsWith('SELECT')) return { toArray: () => [{ state: saved }] };
    if (data) saved = data;
  } } as unknown as SqlStorage;
  const editor = {} as WebSocket;
  const sent: ServerMessage[] = [];
  const room = new MusicRoom(sql, () => [{ socket: editor, role: 'editor', session: 'editor' }], (_, message) => sent.push(message), apiKey);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [
    { id: valley, snippet: { title: 'Gerudo Valley (Full Version)' } }, { id: example, snippet: { title: 'Ejemplo de YouTube' } },
  ] })));

  expect(musicTitle(queued)).toBe('Buscando título…');
  const pending = room.refreshYouTubeTitles();
  room.edit(editor, { t: 'music.volume', volume: .31 }, []);
  await pending;

  expect(sent.at(-1)).toMatchObject({ t: 'music.state', music: { volume: .31, queue: [{ ...queued, title: 'Ejemplo de YouTube' }],
    current: { ...playback, track: { ...current, title: 'Gerudo Valley (Full Version)' } } } });
  expect(JSON.parse(saved).current.track.title).toBe('Gerudo Valley (Full Version)');
  expect(JSON.parse(saved).queue[0]).toEqual({ ...queued, title: 'Ejemplo de YouTube' });
});
