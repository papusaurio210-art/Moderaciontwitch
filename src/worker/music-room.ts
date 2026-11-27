import { musicPosition, musicQueueLimit, youtubeVideoId, type MusicKind, type MusicPlayback, type MusicSnapshot, type MusicTrack } from '../shared/music';
import type { MediaFile, Role, ServerMessage } from '../shared/model';
import type { musicEditMessage, musicPlayerMessage } from './validation';
import type { z } from 'zod';
import { HttpError } from './http';

type Edit = z.infer<typeof musicEditMessage>;
type Report = Extract<z.infer<typeof musicPlayerMessage>, { t: 'music.report' }>;
type Current = MusicPlayback & { session: string | null; blockedCode?: number };
type State = Pick<MusicSnapshot, 'queue' | 'requested' | 'volume' | 'issue'> & { current: Current | null };
export interface MusicPeer { socket: WebSocket; role: Role; session: string; player?: MusicKind }

const initial: State = { queue: [], current: null, requested: false, volume: .65, issue: '' };
const youtubeFailures: Record<number, string> = {
  2: 'el enlace no es válido', 5: 'YouTube no pudo reproducir el video', 100: 'el video es privado o ya no está disponible',
  101: 'el video tiene deshabilitada la reproducción insertada', 150: 'el video tiene deshabilitada la reproducción insertada',
};

export async function youtubeTrack(link: string): Promise<MusicTrack> {
  const videoId = youtubeVideoId(link);
  if (!videoId) throw new HttpError(400, 'Pega un enlace HTTPS de un video individual de YouTube.');
  const url = new URL('https://www.youtube.com/oembed');
  url.searchParams.set('url', `https://www.youtube.com/watch?v=${videoId}`);
  url.searchParams.set('format', 'json');
  let title = `YouTube · ${videoId}`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: 'error' });
    if (response.ok) {
      const data = await response.json<{ title?: unknown }>();
      if (typeof data.title === 'string' && data.title.trim()) title = data.title.trim().slice(0, 180);
    }
  } catch { /* The player can still validate and play the link if metadata is unavailable. */ }
  return { id: crypto.randomUUID(), kind: 'youtube', videoId, title, resumeAt: 0 };
}

export class MusicRoom {
  private state: State;

  constructor(private sql: SqlStorage, private peers: () => MusicPeer[], private send: (socket: WebSocket, message: ServerMessage) => void) {
    sql.exec('CREATE TABLE IF NOT EXISTS music (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL)');
    const row = sql.exec<{ state: string }>('SELECT state FROM music WHERE id=1').toArray()[0];
    this.state = row ? JSON.parse(row.state) : initial;
    const current = this.state.current;
    if (current?.session && !peers().some(peer => peer.session === current.session && peer.player === current.track.kind)) {
      this.state = { ...this.state, current: { ...current, session: null, phase: 'waiting', startedAt: null, run: crypto.randomUUID() } };
      sql.exec('UPDATE music SET state=? WHERE id=1', JSON.stringify(this.state));
    }
  }

  private players(peers: MusicPeer[]) {
    const currentSession = this.state.current?.session;
    function choose(kind: MusicKind) {
      return (peers.find(peer => peer.player === kind && peer.session === currentSession)
        ?? peers.find(peer => peer.player === kind))?.session ?? null;
    }
    return { audio: choose('audio'), youtube: choose('youtube') };
  }

  private snapshot(peer: MusicPeer, players: ReturnType<MusicRoom['players']>, requestId?: string) {
    const { queue, current, requested, volume } = this.state;
    const ownsAudio = players.audio === peer.session, ownsYouTube = players.youtube === peer.session;
    const visible = current && (peer.role === 'editor' || (ownsAudio && current.track.kind === 'audio'));
    const playback: MusicPlayback | null = visible ? { track: current.track, phase: current.phase, run: current.run,
      position: current.position, startedAt: current.startedAt } : null;
    const issue = current?.phase === 'blocked' ? current.blockedCode === 153
      ? 'YouTube rechazó la identificación del reproductor (153). Puedes reintentar o saltar la pista.'
      : current.track.kind === 'youtube' ? 'YouTube está esperando que la streamer pulse Reproducir en su navegador.'
        : 'OBS bloqueó el inicio del audio. Reintenta o revisa la fuente de navegador.' : this.state.issue;
    this.send(peer.socket, { t: 'music.state', requestId, music: { queue: peer.role === 'editor' ? queue : [],
      current: playback, requested, volume, issue: peer.role === 'editor' ? issue : '', ownsAudio, ownsYouTube,
      available: { audio: !!players.audio, youtube: !!players.youtube } } });
  }

  sendTo(peer: MusicPeer) { this.snapshot(peer, this.players(this.peers())); }

  references(mediaId: string) {
    const { queue, current } = this.state;
    return [...queue, ...(current ? [current.track] : [])].some(track => track.kind === 'audio' && track.mediaId === mediaId);
  }

  private save(next: State, requester?: WebSocket, requestId?: string, excluded?: WebSocket) {
    if (next !== this.state) {
      this.sql.exec('INSERT OR REPLACE INTO music VALUES (1, ?)', JSON.stringify(next));
      this.state = next;
    }
    const peers = this.peers().filter(peer => peer.socket !== excluded);
    const players = this.players(peers);
    for (const peer of peers) this.snapshot(peer, players, requester === peer.socket ? requestId : undefined);
  }

  private reconcile(next: State, peers: MusicPeer[], now: number): State {
    if (!next.requested) return next;
    const players = this.players(peers);
    let { queue, current } = next;
    if (current) {
      const session = players[current.track.kind];
      if (session && current.session === session) return next;
      const stopped = { ...current, position: musicPosition(current, now), startedAt: null };
      if (session) return { ...next, current: { ...stopped, session, phase: 'loading', run: crypto.randomUUID() } };
      if (current.track.kind === 'youtube' && players.audio && queue.some(track => track.kind === 'audio')) {
        queue = [{ ...current.track, resumeAt: stopped.position }, ...queue];
        current = null;
      } else {
        if (current.phase === 'waiting') return next;
        return { ...next, current: { ...stopped, session: null, phase: 'waiting', run: crypto.randomUUID() } };
      }
    }
    const index = queue.findIndex(track => !!players[track.kind]);
    if (index === -1) return next;
    const track = queue[index];
    return { ...next, queue: queue.filter((_, i) => i !== index), current: { track, run: crypto.randomUUID(),
      session: players[track.kind], phase: 'loading', position: track.resumeAt, startedAt: null } };
  }

  playerChanged(excluded?: WebSocket) {
    this.save(this.reconcile(this.state, this.peers().filter(peer => peer.socket !== excluded), Date.now()), undefined, undefined, excluded);
  }

  edit(ws: WebSocket, msg: Edit, media: MediaFile[], resolved?: MusicTrack) {
    const state = this.state;
    let next = state;
    const now = Date.now();
    switch (msg.t) {
      case 'music.youtube':
      case 'music.enqueue': {
        if (state.queue.length + Number(!!state.current) >= musicQueueLimit) throw new HttpError(409, 'La cola admite hasta 100 pistas.');
        const file = msg.t === 'music.enqueue' ? media.find(file => file.id === msg.mediaId && file.mime.startsWith('audio/')) : undefined;
        const track: MusicTrack | undefined = file ? { kind: 'audio', id: crypto.randomUUID(), mediaId: file.id,
          title: file.name, duration: file.duration, resumeAt: 0 } : resolved;
        if (!track) throw new HttpError(404, 'El archivo de audio ya no está disponible.');
        next = { ...state, queue: [...state.queue, track] };
        break;
      }
      case 'music.move':
      case 'music.remove': {
        const index = state.queue.findIndex(track => track.id === msg.id);
        if (index === -1) throw new HttpError(409, 'La pista ya salió de la cola.');
        const queue = [...state.queue];
        const [track] = queue.splice(index, 1);
        if (msg.t === 'music.move') queue.splice(Math.max(0, Math.min(queue.length, index + msg.direction)), 0, track);
        next = { ...state, queue };
        break;
      }
      case 'music.volume': next = { ...state, volume: msg.volume }; break;
      case 'music.control': {
        const current = state.current;
        if (msg.run && msg.run !== current?.run) throw new HttpError(409, 'La pista actual cambió.');
        if (msg.action === 'pause') {
          next = { ...state, requested: false, current: current && { ...current, phase: 'paused', session: null,
            position: musicPosition(current, now), startedAt: null, run: crypto.randomUUID() } };
        } else if (msg.action === 'skip') {
          next = { ...state, current: null, issue: '' };
        } else if (msg.action === 'retry' && current) {
          next = { ...state, requested: true, issue: '', current: { ...current, phase: 'waiting', session: null,
            position: musicPosition(current, now), startedAt: null, run: crypto.randomUUID() } };
        } else next = { ...state, requested: true, issue: '' };
        break;
      }
    }
    this.save(this.reconcile(next, this.peers(), now), ws, msg.requestId);
  }

  report(session: string, msg: Report) {
    const state = this.state, current = state.current;
    if (!state.requested || !current || current.session !== session || current.run !== msg.run) return;
    const now = Date.now();
    const position = msg.position ?? musicPosition(current, now);
    let next: State;
    switch (msg.phase) {
      case 'playing':
        if (current.phase === 'playing') return;
        next = { ...state, current: { ...current, phase: 'playing', position, startedAt: now } };
        break;
      case 'buffering':
        if (current.phase !== 'playing') return;
        next = { ...state, current: { ...current, phase: 'loading', position, startedAt: null } };
        break;
      case 'paused':
        if (current.phase !== 'playing') return;
        next = { ...state, requested: false, current: { ...current, phase: 'paused', position, startedAt: null,
          session: null, run: crypto.randomUUID() } };
        break;
      case 'blocked':
        if (current.phase === 'blocked' && current.blockedCode === msg.code) return;
        next = { ...state, current: { ...current, phase: 'blocked', position, startedAt: null, blockedCode: msg.code } };
        break;
      case 'failed': {
        const reason = current.track.kind === 'youtube' ? youtubeFailures[msg.code ?? -1] ?? 'YouTube no pudo reproducir el video'
          : 'OBS no pudo leer el archivo de audio';
        next = { ...state, current: null, issue: `Se saltó «${current.track.title}» porque ${reason}.` };
        break;
      }
      case 'ended': next = { ...state, current: null }; break;
    }
    this.save(this.reconcile(next, this.peers(), now));
  }
}
