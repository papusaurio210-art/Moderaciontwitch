import { hasMusicTitle, musicPosition, musicQueueLimit, musicTitle, youtubeVideoId, type MusicKind, type MusicPlayback, type MusicSnapshot, type MusicTrack } from '../shared/music';
import type { MediaFile, Role, ServerMessage } from '../shared/model';
import type { musicEditMessage, musicPlayerMessage } from './validation';
import type { z } from 'zod';
import { HttpError } from './http';
import { lookupYouTubeTitles } from './youtube-titles';

type Edit = z.infer<typeof musicEditMessage>;
type Report = Extract<z.infer<typeof musicPlayerMessage>, { t: 'music.report' }>;
type PlayerTitle = Extract<z.infer<typeof musicPlayerMessage>, { t: 'music.player-title' }>;
type Current = MusicPlayback & { session: string | null; blockedCode?: number };
type State = Pick<MusicSnapshot, 'queue' | 'requested' | 'volume' | 'issue'> & { current: Current | null };
export interface MusicPeer { socket: WebSocket; role: Role; session: string; player?: MusicKind }

const initial: State = { queue: [], current: null, requested: false, volume: .65, issue: '' };
const youtubeFailures: Record<number, string> = {
  2: 'el enlace no es válido', 5: 'YouTube no pudo reproducir el video', 100: 'el video es privado o ya no está disponible',
  101: 'el video tiene deshabilitada la reproducción insertada', 150: 'el video tiene deshabilitada la reproducción insertada',
};

export class MusicRoom {
  private state: State;
  private readonly titlesInFlight = new Set<string>();

  constructor(private sql: SqlStorage, private peers: () => MusicPeer[], private send: (socket: WebSocket, message: ServerMessage) => void,
    private youtubeApiKey?: string) {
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
    const playback: MusicPlayback | null = visible ? { track: current.track, phase: current.phase, run: current.run, playerInstance: current.playerInstance, playerCommand: current.playerCommand,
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

  private updateTracks(state: State, update: (track: MusicTrack) => MusicTrack): State {
    const { queue, current } = state;
    const tracks = queue.map(update);
    const track = current && update(current.track);
    if (track === (current?.track ?? null) && tracks.every((item, i) => item === queue[i])) return state;
    return { ...state, queue: tracks, current: current && track ? { ...current, track } : current };
  }

  async refreshYouTubeTitles() {
    const { queue, current } = this.state;
    const ids = [...new Set([...queue, ...(current ? [current.track] : [])].flatMap(track =>
      track.kind === 'youtube' && !hasMusicTitle(track) && !track.titleIssue && !this.titlesInFlight.has(track.videoId) ? [track.videoId] : []))];
    if (!ids.length) return;
    for (const id of ids) this.titlesInFlight.add(id);
    try {
      const titles = await lookupYouTubeTitles(ids, this.youtubeApiKey);
      const next = this.updateTracks(this.state, track => {
        if (track.kind !== 'youtube' || hasMusicTitle(track) || !titles.has(track.videoId)) return track;
        const result = titles.get(track.videoId)!;
        return 'title' in result ? { ...track, title: result.title, titleUnavailable: undefined, titleIssue: undefined, titleDetail: undefined, titleAttempts: undefined }
          : { ...track, title: '', titleUnavailable: true, titleIssue: result.issue, titleDetail: result.detail, titleAttempts: (track.titleAttempts ?? 0) + 1 };
      });
      if (next !== this.state) this.save(next);
    } finally {
      for (const id of ids) this.titlesInFlight.delete(id);
    }
  }

  reportTitle(session: string, { run, videoId, title }: PlayerTitle) {
    const current = this.state.current;
    if (!current || current.session !== session || current.run !== run || current.track.kind !== 'youtube' || current.track.videoId !== videoId) return;
    const next = this.updateTracks(this.state, track => track.kind === 'youtube' && track.videoId === videoId && !hasMusicTitle(track)
      ? { ...track, title, titleUnavailable: undefined, titleIssue: undefined, titleDetail: undefined, titleAttempts: undefined } : track);
    if (next !== this.state) this.save(next);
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
      if (session && current.session === session) {
        if (current.phase !== 'paused') return next;
        return { ...next, current: { ...current, phase: 'loading', playerCommand: { id: crypto.randomUUID(), action: 'play' } } };
      }
      const stopped = { ...current, position: musicPosition(current, now), startedAt: null };
      if (session) return { ...next, current: { ...stopped, session, phase: 'loading', run: crypto.randomUUID(), playerInstance: undefined, playerCommand: undefined } };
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

  edit(ws: WebSocket, msg: Edit, media: MediaFile[]) {
    const state = this.state;
    let next = state;
    const now = Date.now();
    switch (msg.t) {
      case 'music.youtube':
      case 'music.enqueue': {
        if (state.queue.length + Number(!!state.current) >= musicQueueLimit) throw new HttpError(409, 'La cola admite hasta 100 pistas.');
        const file = msg.t === 'music.enqueue' ? media.find(file => file.id === msg.mediaId && file.mime.startsWith('audio/')) : undefined;
        let track: MusicTrack;
        if (msg.t === 'music.youtube') {
          const videoId = youtubeVideoId(msg.url);
          if (!videoId) throw new HttpError(400, 'Pega un enlace HTTPS de un video individual de YouTube.');
          const known = [state.current?.track, ...state.queue].find(track => track?.kind === 'youtube' && track.videoId === videoId && hasMusicTitle(track));
          track = { id: crypto.randomUUID(), kind: 'youtube', videoId, title: known?.title ?? '', resumeAt: 0 };
        } else {
          if (!file) throw new HttpError(404, 'El archivo de audio ya no está disponible.');
          track = { kind: 'audio', id: crypto.randomUUID(), mediaId: file.id, title: file.name, duration: file.duration, resumeAt: 0 };
        }
        next = { ...state, queue: [...state.queue, track] };
        break;
      }
      case 'music.youtube-title': {
        const track = [state.current?.track, ...state.queue].find(track => track?.id === msg.id);
        if (track?.kind !== 'youtube') throw new HttpError(404, 'La pista de YouTube ya no está en la cola.');
        next = this.updateTracks(state, item => item.kind === 'youtube' && item.videoId === track.videoId && !hasMusicTitle(item)
          ? { ...item, titleUnavailable: undefined, titleIssue: undefined, titleDetail: undefined, titleAttempts: item.titleAttempts ?? 0 } : item);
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
          next = { ...state, requested: false, current: current && this.pause(current, musicPosition(current, now), true) };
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

  private pause(current: Current, position: number, fromPanel = false): Current {
    const paused = { ...current, position, phase: 'paused' as const, startedAt: null };
    if (paused.track.kind !== 'youtube') return { ...paused, session: null, run: crypto.randomUUID() };
    return fromPanel ? { ...paused, playerCommand: { id: crypto.randomUUID(), action: 'pause' } } : paused;
  }

  report(session: string, msg: Report) {
    const state = this.state, current = state.current;
    if (!current || current.session !== session || current.run !== msg.run) return;
    if (current.track.kind === 'youtube' && current.playerCommand?.id !== msg.commandId) return;
    const pausedYouTube = current.track.kind === 'youtube' && current.phase === 'paused';
    if (!state.requested && !(pausedYouTube && (msg.phase === 'playing' || msg.phase === 'paused'))) return;
    const now = Date.now();
    const position = msg.position ?? musicPosition(current, now);
    let next: State;
    switch (msg.phase) {
      case 'playing':
        if (current.phase === 'playing') return;
        next = { ...state, requested: true, current: { ...current, phase: 'playing', position, startedAt: now } };
        break;
      case 'buffering':
        if (current.phase !== 'playing') return;
        next = { ...state, current: { ...current, phase: 'loading', position, startedAt: null } };
        break;
      case 'paused':
        if (pausedYouTube) {
          if (position === current.position) return;
          next = { ...state, current: { ...current, position } };
        } else {
          if (current.phase !== 'playing' && !(current.track.kind === 'youtube' && current.phase === 'loading')) return;
          next = { ...state, requested: false, current: this.pause(current, position) };
        }
        break;
      case 'blocked':
        if (current.phase === 'blocked' && current.blockedCode === msg.code) return;
        next = { ...state, current: { ...current, phase: 'blocked', position, startedAt: null, blockedCode: msg.code } };
        break;
      case 'failed': {
        const reason = current.track.kind === 'youtube' ? youtubeFailures[msg.code ?? -1] ?? 'YouTube no pudo reproducir el video'
          : 'OBS no pudo leer el archivo de audio';
        next = { ...state, current: null, issue: `Se saltó «${musicTitle(current.track)}» porque ${reason}.` };
        break;
      }
      case 'ended': next = { ...state, current: null }; break;
    }
    this.save(this.reconcile(next, this.peers(), now));
  }
}
