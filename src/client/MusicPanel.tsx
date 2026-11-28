import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowUp, Headphones, Link2, Music2, Pause, Play, Plus, SkipForward, Trash2, Upload } from 'lucide-react';
import { hasMusicTitle, musicPosition, musicTitle, musicTitleIssue, youtubeVideoId, type MusicPlayback, type MusicTrack } from '../shared/music';
import { audioFileAccept, uploadAudio } from './audio-upload';
import type { RoomConnection } from './useRoom';
import { loadYouTube, YouTubeMusic, type YouTubeApi } from './YouTubeMusic';

const trackKind = { audio: 'Archivo de audio', youtube: 'YouTube' };
const phaseLabels: Record<MusicPlayback['phase'], string> = { waiting: 'En espera de reproductor', paused: 'En pausa',
  loading: 'Cargando', playing: 'Sonando', blocked: 'Reproducción bloqueada' };

function timestamp(seconds: number) {
  const minutes = Math.floor(seconds / 60), remainder = Math.floor(seconds % 60);
  return `${minutes}:${String(remainder).padStart(2, '0')}`;
}

function TrackTime({ playback, serverOffset }: { playback: MusicPlayback; serverOffset: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (playback.startedAt === null) return;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [playback.startedAt]);
  return <span>{timestamp(musicPosition(playback, now + serverOffset))}</span>;
}

function Volume({ volume, room }: { volume: number; room: RoomConnection }) {
  const [draft, setDraft] = useState<number | null>(null);
  useEffect(() => { if (!room.pending) setDraft(null); }, [room.pending]);
  const percent = draft ?? Math.round(volume * 100);
  return <label className="music-volume">Volumen <input type="range" min={0} max={100} value={percent}
    aria-label="Volumen de música" disabled={room.status !== 'connected'} onChange={event => {
      const value = Number(event.target.value);
      if (room.send({ t: 'music.volume', volume: value / 100 })) setDraft(value);
    }} /><output>{percent}%</output></label>;
}

export function MusicPanel({ room, editorKey }: { room: RoomConnection; editorKey: string }) {
  const { music, sendMusicPlayer } = room;
  const [url, setUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [api, setApi] = useState<YouTubeApi | null>(null);
  const [loadingYouTube, setLoadingYouTube] = useState(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const roomId = room.state!.roomId;
  const library = room.state!.media.filter(file => file.mime.startsWith('audio/'));
  const deleteFile = library.find(file => file.id === deleteId);
  const connected = room.status === 'connected';
  const ready = connected && !!api;
  const activeYouTube = ready && music?.ownsYouTube;
  const current = music?.current;
  const queue = music?.queue ?? [];
  const busy = !connected || !music || !!room.pending;

  useEffect(() => {
    if (!ready) return;
    sendMusicPlayer({ t: 'music.player', kind: 'youtube', ready: true });
    return () => sendMusicPlayer({ t: 'music.player', kind: 'youtube', ready: false });
  }, [ready, sendMusicPlayer]);
  useEffect(() => { if (!room.pending) setSubmitting(false); }, [room.pending]);
  useEffect(() => {
    if (music?.available.youtube && !music.ownsYouTube) setApi(null);
  }, [music]);

  async function enableYouTube() {
    setLoadingYouTube(true);
    try { setApi(await loadYouTube()); }
    catch (error) { room.setError(error instanceof Error ? error.message : 'No se pudo activar YouTube.'); }
    finally { setLoadingYouTube(false); }
  }

  function addYouTube(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!youtubeVideoId(url)) { room.setError('Pega un enlace HTTPS de un video individual de YouTube.'); return; }
    if (room.send({ t: 'music.youtube', url: url.trim() })) { setUrl(''); setSubmitting(true); }
  }

  async function upload(files: FileList) {
    setUploading(true);
    const failures: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const uploaded = await uploadAudio(file, roomId, editorKey);
        room.send({ t: 'music.enqueue', mediaId: uploaded.id });
      } catch (error) { failures.push(`${file.name}. ${error instanceof Error ? error.message : 'No se pudo subir el audio.'}`); }
    }
    if (failures.length) room.setError(failures.join(' '));
    if (fileInput.current) fileInput.current.value = '';
    setUploading(false);
  }

  const isInQueue = (mediaId: string) => [current?.track, ...queue].some(track => track?.kind === 'audio' && track.mediaId === mediaId);
  const status = current ? phaseLabels[current.phase] : music?.requested ? queue.length ? 'En espera de reproductor' : 'En espera de pistas' : 'En pausa';
  const waitingFor = (track: MusicTrack) => !music?.available[track.kind];
  const retryTitle = (track: MusicTrack) => track.kind === 'youtube' && !hasMusicTitle(track) &&
    (track.titleUnavailable || track.titleAttempts !== undefined) &&
    <button className="secondary-button" disabled={busy || !track.titleUnavailable}
      onClick={() => room.send({ t: 'music.youtube-title', id: track.id })}>{track.titleUnavailable ? 'Reintentar título' : 'Buscando título…'}</button>;

  return <main className="music-workspace">
    <div className="music-workspace-heading"><h1><Music2 size={23} />Música</h1></div>
    <div className="music-layout">
      <div className="music-column">
        <section className="music-card" aria-labelledby="music-current-title">
          <div className="music-section-heading"><h2 id="music-current-title">Reproducción</h2><span role="status" className="music-status">{status}</span></div>
          <div className="music-current"><Headphones size={24} /><div>
            <strong>{current ? musicTitle(current.track) : 'Ninguna pista seleccionada'}</strong>
            {current && <small>{trackKind[current.track.kind]} · <TrackTime playback={current} serverOffset={room.serverOffset} /></small>}
            {current?.track.kind === 'youtube' && <small role="status">{musicTitleIssue(current.track)}</small>}
          </div></div>
          <div className="music-transport">
            {music?.requested ? <button className="secondary-button" disabled={busy} onClick={() => room.send({ t: 'music.control', action: 'pause' })}><Pause size={15} />Pausar música</button>
              : <button className="primary-button" disabled={busy || (!current && !queue.length)}
                onClick={() => room.send({ t: 'music.control', action: 'play' })}><Play size={15} />Reproducir música</button>}
            <button className="secondary-button" disabled={busy || !current} onClick={() => room.send({ t: 'music.control', action: 'skip', run: current?.run })}><SkipForward size={15} />Saltar pista</button>
            {current?.phase === 'blocked' && <button className="secondary-button" disabled={busy}
              onClick={() => room.send({ t: 'music.control', action: 'retry', run: current.run })}>Reintentar</button>}
            {current && retryTitle(current.track)}
            <Volume volume={music?.volume ?? .65} room={room} />
          </div>
          {music?.issue && <p className="music-issue" role="status">{music.issue}</p>}
        </section>
        <section className="music-card" aria-labelledby="music-queue-title">
          <div className="music-section-heading"><h2 id="music-queue-title">Cola</h2><span>{queue.length} {queue.length === 1 ? 'pista' : 'pistas'}</span></div>
          {!queue.length ? <p className="music-empty">Aquí aparecerán los archivos y enlaces añadidos.</p> : <ol className="music-list">
            {queue.map((track, index) => <li key={track.id} className="music-row">
              <div><strong>{musicTitle(track)}</strong><small>{trackKind[track.kind]}{waitingFor(track) && ' · En espera de reproductor'}</small>
                {track.kind === 'youtube' && <small role="status">{musicTitleIssue(track)}</small>}</div>
              <div className="music-row-actions">
                {retryTitle(track)}
                <button className="icon-button" title="Subir en la cola" aria-label={`Subir ${musicTitle(track)} en la cola`} disabled={busy || index === 0}
                  onClick={() => room.send({ t: 'music.move', id: track.id, direction: -1 })}><ArrowUp size={16} /></button>
                <button className="icon-button" title="Bajar en la cola" aria-label={`Bajar ${musicTitle(track)} en la cola`} disabled={busy || index === queue.length - 1}
                  onClick={() => room.send({ t: 'music.move', id: track.id, direction: 1 })}><ArrowDown size={16} /></button>
                <button className="icon-button" title="Quitar de la cola" aria-label={`Quitar ${musicTitle(track)} de la cola`} disabled={busy}
                  onClick={() => room.send({ t: 'music.remove', id: track.id })}><Trash2 size={16} /></button>
              </div>
            </li>)}
          </ol>}
        </section>
      </div>
      <div className="music-column">
        <section className="music-card" aria-labelledby="music-youtube-title">
          <div className="music-section-heading"><h2 id="music-youtube-title">YouTube</h2>
            <span>{activeYouTube ? 'Activo aquí' : music?.available.youtube ? 'Activo en otro panel' : 'Desconectado'}</span></div>
          <form className="music-link" onSubmit={addYouTube}>
            <label className="music-field"><span>Enlace de un video</span><input required type="url" maxLength={2048} value={url}
              onChange={event => setUrl(event.target.value)} placeholder="https://youtu.be/…" /></label>
            <button className="secondary-button" disabled={busy || !url.trim()}><Link2 size={15} />{submitting ? 'Añadiendo…' : 'Añadir'}</button>
          </form>
          {api ? <button className="secondary-button" onClick={() => setApi(null)}>Desactivar YouTube aquí</button>
            : <button className="secondary-button" disabled={!connected || loadingYouTube || music?.available.youtube} onClick={() => void enableYouTube()}>
              <Play size={15} />{loadingYouTube ? 'Conectando con YouTube…' : 'Reproducir YouTube en esta computadora'}
            </button>}
          {activeYouTube && current?.track.kind === 'youtube' && current.phase !== 'waiting' &&
            <YouTubeMusic key={current.playerInstance ?? current.run} api={api!} playback={current} volume={music.volume} send={sendMusicPlayer} />}
          <p className="music-help">Actívalo en la computadora que transmite y deja Música abierta mientras OBS captura el audio del navegador. Las pistas nuevas de YouTube empiezan cuando el reproductor está visible.</p>
        </section>
        <section className="music-card" aria-labelledby="music-library-title">
          <div className="music-section-heading"><h2 id="music-library-title">Biblioteca de audio</h2>
            <span>{music?.available.audio ? 'Overlay conectado' : 'Overlay desconectado'}</span></div>
          <input hidden type="file" accept={audioFileAccept} multiple ref={fileInput} aria-label="Subir archivos de audio"
            onChange={event => event.target.files?.length && void upload(event.target.files)} />
          <button className="secondary-button" disabled={busy || uploading} onClick={() => fileInput.current?.click()}>
            <Upload size={15} />{uploading ? 'Subiendo audio…' : 'Subir audio y añadir a la cola'}</button>
          <p className="music-help">MP3, WAV u OGG · Hasta 50 MB por archivo</p>
          {!!library.length && <ul className="music-list">
            {library.map(file => <li className="music-row" key={file.id}><div><strong>{file.name}</strong>
              <small>{timestamp(file.duration ?? 0)}</small></div><div className="music-row-actions">
              <button className="icon-button" title="Añadir a la cola" aria-label={`Añadir ${file.name} a la cola`} disabled={busy}
                onClick={() => room.send({ t: 'music.enqueue', mediaId: file.id })}><Plus size={16} /></button>
              <button className="icon-button" title={isInQueue(file.id) ? 'En uso en la cola' : 'Eliminar archivo'} aria-label={`Eliminar ${file.name} de la biblioteca`}
                disabled={busy || isInQueue(file.id)} onClick={() => setDeleteId(file.id)}><Trash2 size={16} /></button>
            </div></li>)}
          </ul>}
        </section>
      </div>
    </div>
    {deleteFile && <div className="modal-backdrop" onMouseDown={() => setDeleteId(null)}>
      <section className="modal" role="dialog" aria-modal="true" aria-label="Eliminar archivo de audio" onMouseDown={event => event.stopPropagation()}>
        <h2>Eliminar archivo de audio</h2><p>{deleteFile.name}</p>
        <div className="music-transport"><button className="secondary-button" autoFocus onClick={() => setDeleteId(null)}>Cancelar</button>
          <button className="secondary-button" disabled={busy || isInQueue(deleteFile.id)} onClick={() => {
            if (room.send({ t: 'media.remove', id: deleteFile.id })) setDeleteId(null);
          }}>Eliminar</button></div>
      </section>
    </div>}
  </main>;
}
