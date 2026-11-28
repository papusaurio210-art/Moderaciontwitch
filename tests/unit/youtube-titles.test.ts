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
    [valley, { title: 'Gerudo Valley (Full Version)' }], [example, { title: 'Ejemplo de YouTube' }],
  ]));
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('preserves the API restriction diagnosis when the fallback fails', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: URL, options: RequestInit) => {
    if (url.hostname !== 'www.googleapis.com') return new Response(null, { status: 403 });
    expect(new Headers(options.headers).get('X-Goog-Api-Key')).toBe(apiKey);
    return Response.json({ error: { details: [{ reason: 'API_KEY_HTTP_REFERRER_BLOCKED' }] } }, { status: 403 });
  }));
  const titles = await lookupYouTubeTitles([valley], ` ${apiKey}\n`);
  expect(titles.get(valley)).toEqual({ issue: 'restricted-key', detail: 'HTTP 403 (API_KEY_HTTP_REFERRER_BLOCKED)' });
});

it('keeps the Google status and reason without exposing the provider message', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: URL) => url.hostname === 'www.googleapis.com'
    ? Response.json({ error: { status: 'INVALID_ARGUMENT', message: 'Texto del proveedor que no debe mostrarse' } }, { status: 400 })
    : new Response(null, { status: 403 })));
  expect((await lookupYouTubeTitles([valley], apiKey)).get(valley)).toEqual({ issue: 'request', detail: 'HTTP 400 (INVALID_ARGUMENT)' });
});

it('updates both existing queued and current tracks without replacing newer playback state', async () => {
  const track = (videoId: string): MusicTrack => ({ kind: 'youtube', id: crypto.randomUUID(), videoId, resumeAt: 0, title: `YouTube · ${videoId}` });
  const queued = track(example), current = track(valley);
  const playback: MusicPlayback = { track: current, position: 42, phase: 'paused', run: crypto.randomUUID(), startedAt: null };
  let saved = JSON.stringify({ queue: [queued], current: { ...playback, session: null }, requested: false, issue: '', volume: .65 });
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
});
