export const musicQueueLimit = 100;
export const audioTypes = ['audio/mpeg', 'audio/wav', 'audio/ogg'] as const;
export const maxAudioBytes = 50 * 1024 * 1024;

export type MusicKind = 'audio' | 'youtube';
export type YouTubeTitleIssue = 'missing-key' | 'invalid-key' | 'disabled-api' | 'restricted-key' | 'quota' | 'unavailable' | 'request';
export type MusicTrack = { id: string; title: string; resumeAt: number } & (
  { kind: 'audio'; mediaId: string; duration?: number } | { kind: 'youtube'; videoId: string; titleUnavailable?: boolean;
    titleIssue?: YouTubeTitleIssue; titleDetail?: string; titleAttempts?: number });
export type MusicPhase = 'waiting' | 'paused' | 'loading' | 'playing' | 'blocked';
export interface MusicPlaybackCommand { id: string; action: 'play' | 'pause' }
export interface MusicPlayback {
  track: MusicTrack; run: string; playerInstance?: string; phase: MusicPhase; position: number; startedAt: number | null;
  playerCommand?: MusicPlaybackCommand;
}
export interface MusicSnapshot {
  queue: MusicTrack[]; current: MusicPlayback | null; requested: boolean; volume: number; issue: string;
  available: Record<MusicKind, boolean>; ownsAudio: boolean; ownsYouTube: boolean;
}

export type MusicEditCommand =
  | { t: 'music.enqueue'; mediaId: string }
  | { t: 'music.youtube'; url: string }
  | { t: 'music.youtube-title'; id: string }
  | { t: 'music.remove'; id: string }
  | { t: 'music.move'; id: string; direction: -1 | 1 }
  | { t: 'music.control'; action: 'play' | 'pause' | 'skip' | 'retry'; run?: string }
  | { t: 'music.volume'; volume: number };
export type MusicPlayerCommand =
  | { t: 'music.player'; kind: MusicKind; ready: boolean }
  | { t: 'music.report'; run: string; commandId?: string; phase: 'playing' | 'buffering' | 'paused' | 'blocked' | 'ended' | 'failed'; position?: number; code?: number }
  | { t: 'music.player-title'; run: string; videoId: string; title: string };

export function youtubeVideoId(link: string): string | null {
  let url: URL;
  try { url = new URL(link.trim()); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  let id: string | null = null;
  if (url.hostname === 'youtu.be') id = url.pathname.match(/^\/([^/]+)\/?$/)?.[1] ?? null;
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.hostname)) {
    id = url.pathname === '/watch' ? url.searchParams.get('v') : url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)\/?$/)?.[1] ?? null;
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

export function hasMusicTitle(track: MusicTrack) {
  return !!track.title && (track.kind === 'audio' || track.title !== `YouTube · ${track.videoId}`);
}

export function musicTitle(track: MusicTrack) {
  if (track.kind === 'audio' || hasMusicTitle(track)) return track.title;
  return track.titleUnavailable ? 'Título no disponible' : 'Buscando título…';
}

const titleIssues: Record<YouTubeTitleIssue, string> = {
  'missing-key': 'Falta configurar la clave de YouTube en el Worker.',
  'invalid-key': 'Google rechazó la clave de YouTube como inválida.',
  'disabled-api': 'YouTube Data API v3 no está habilitada en el proyecto de la clave.',
  'restricted-key': 'Las restricciones de la clave impiden esta consulta desde Cloudflare.',
  quota: 'Se alcanzó la cuota de YouTube Data API.',
  unavailable: 'La API no devolvió datos para este video.',
  request: 'No se pudo consultar el título en YouTube.',
};

export function musicTitleIssue(track: MusicTrack) {
  if (track.kind !== 'youtube' || !track.titleIssue) return undefined;
  return [titleIssues[track.titleIssue], track.titleDetail, track.titleAttempts ? `Intento ${track.titleAttempts}` : undefined].filter(Boolean).join(' · ');
}

export function musicPosition(playback: MusicPlayback, now: number) {
  const position = playback.position + (playback.startedAt === null ? 0 : Math.max(0, now - playback.startedAt) / 1000);
  return playback.track.kind === 'audio' && playback.track.duration ? Math.min(playback.track.duration, position) : position;
}
