import { useEffect, useRef, useState } from 'react';
import { hasMusicTitle, type MusicPlayback, type MusicPlaybackCommand, type MusicPlayerCommand } from '../shared/music';

interface YouTubePlayer {
  playVideo(): void; pauseVideo(): void; setVolume(volume: number): void; getCurrentTime(): number; destroy(): void;
  getVideoData?(): { video_id?: string; title?: string } | undefined;
}
interface PlayerEvent { target: YouTubePlayer }
interface PlayerOptions {
  events: {
    onReady(event: PlayerEvent): void;
    onStateChange(event: PlayerEvent & { data: number }): void;
    onError(event: PlayerEvent & { data: number }): void;
    onAutoplayBlocked(event: PlayerEvent): void;
  };
}
export interface YouTubeApi { Player: new (node: HTMLIFrameElement, options: PlayerOptions) => YouTubePlayer }
const browser = window as Window & { YT?: YouTubeApi; onYouTubeIframeAPIReady?: () => void };
let loading: Promise<YouTubeApi> | undefined;

export function loadYouTube() {
  if (browser.YT?.Player) return Promise.resolve(browser.YT);
  if (loading) return loading;
  loading = new Promise<YouTubeApi>((resolve, reject) => {
    const script = document.createElement('script');
    const previous = browser.onYouTubeIframeAPIReady;
    const finish = () => {
      clearTimeout(timeout);
      browser.onYouTubeIframeAPIReady = previous;
      script.remove();
    };
    const fail = () => { finish(); reject(new Error('No se pudo conectar con el reproductor de YouTube.')); };
    const timeout = window.setTimeout(fail, 12000);
    browser.onYouTubeIframeAPIReady = () => {
      if (!browser.YT?.Player) { fail(); return; }
      finish(); resolve(browser.YT); previous?.();
    };
    script.src = 'https://www.youtube.com/iframe_api';
    script.onerror = fail;
    document.head.appendChild(script);
  }).finally(() => { loading = undefined; });
  return loading;
}

type ReportPhase = Extract<MusicPlayerCommand, { t: 'music.report' }>['phase'];
const reportStates: Partial<Record<number, ReportPhase>> = { 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering' };

export function YouTubeMusic({ api, playback, volume, send }: {
  api: YouTubeApi; playback: MusicPlayback; volume: number; send: (command: MusicPlayerCommand) => void;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const player = useRef<YouTubePlayer | null>(null);
  const initialPosition = useRef(playback.position);
  const latestVolume = useRef(volume);
  latestVolume.current = volume;
  const latestPlayback = useRef(playback);
  latestPlayback.current = playback;
  const syncPlayback = useRef<(() => void) | null>(null);
  const [ready, setReady] = useState(false);
  const { playerCommand, track, phase } = playback;
  const videoId = track.kind === 'youtube' ? track.videoId : '';

  useEffect(() => { if (ready) player.current?.setVolume(Math.round(volume * 100)); }, [volume, ready]);
  useEffect(() => { syncPlayback.current?.(); }, [playerCommand, phase]);
  useEffect(() => {
    const container = slot.current!;
    let disposed = false;
    let inView = false;
    let hasPlayed = false;
    let appliedCommand: string | undefined;
    let pendingAction: MusicPlaybackCommand['action'] | undefined;
    let playerState: number | undefined;
    let readyPlayer: YouTubePlayer | null = null;
    let titleSent = false;
    const report = (phase: ReportPhase, target?: YouTubePlayer, code?: number) => {
      if (disposed) return;
      const position = target?.getCurrentTime();
      send({ t: 'music.report', run: latestPlayback.current.run, commandId: appliedCommand === 'initial' ? undefined : appliedCommand, phase, code,
        position: position !== undefined && Number.isFinite(position) ? Math.min(86400, Math.max(0, position)) : undefined });
    };
    const reportTitle = (target: YouTubePlayer) => {
      if (titleSent || hasMusicTitle(latestPlayback.current.track)) return;
      try {
        const data = target.getVideoData?.();
        const title = data?.title?.trim().slice(0, 180);
        if (title && data?.video_id === videoId) {
          titleSent = true;
          send({ t: 'music.player-title', run: latestPlayback.current.run, videoId, title });
        }
      } catch { /* The title lookup can still complete on the Worker. */ }
    };
    const applyPlayback = () => {
      if (disposed || !readyPlayer) return;
      const { playerCommand, phase } = latestPlayback.current;
      const id = playerCommand?.id ?? 'initial';
      const action = playerCommand?.action ?? (phase === 'paused' ? undefined : 'play');
      if (appliedCommand === id || !action) return;
      if (action === 'play' && !hasPlayed && (!inView || document.visibilityState !== 'visible')) return;
      appliedCommand = id;
      if (action === 'pause' && playerState === 2) { pendingAction = undefined; report('paused', readyPlayer); return; }
      if (action === 'play' && playerState === 1) { pendingAction = undefined; report('playing', readyPlayer); return; }
      pendingAction = action;
      if (action === 'pause') readyPlayer.pauseVideo(); else readyPlayer.playVideo();
    };
    syncPlayback.current = applyPlayback;
    const iframe = document.createElement('iframe');
    const params = new URLSearchParams({ enablejsapi: '1', origin: location.origin, playsinline: '1', start: String(Math.floor(initialPosition.current)) });
    iframe.title = 'Reproductor de YouTube';
    iframe.allow = 'autoplay; encrypted-media; fullscreen';
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.src = `https://www.youtube.com/embed/${videoId}?${params}`;
    container.replaceChildren(iframe);
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.intersectionRatio >= .5;
      applyPlayback();
    }, { threshold: .5 });
    observer.observe(iframe);
    document.addEventListener('visibilitychange', applyPlayback);
    const timeout = window.setTimeout(() => report('blocked'), 12000);
    try {
      player.current = new api.Player(iframe, { events: {
        onReady({ target }) {
          if (disposed) return;
          clearTimeout(timeout);
          setReady(true);
          readyPlayer = target;
          target.setVolume(Math.round(latestVolume.current * 100));
          reportTitle(target);
          applyPlayback();
        },
        onStateChange({ target, data }) {
          if (disposed) return;
          playerState = data;
          const phase = reportStates[data];
          reportTitle(target);
          if (pendingAction === 'pause' && (phase === 'playing' || phase === 'buffering')) return;
          if (pendingAction === 'play' && phase === 'paused') return;
          if (phase === 'playing') {
            hasPlayed = true;
            pendingAction = undefined;
            appliedCommand ??= 'initial';
          } else if (phase === 'paused') {
            if (!hasPlayed && pendingAction !== 'pause') return;
            pendingAction = undefined;
          }
          if (phase) report(phase, target);
        },
        onError({ target, data }) { clearTimeout(timeout); report(data === 153 ? 'blocked' : 'failed', target, data); },
        onAutoplayBlocked({ target }) { report('blocked', target); },
      } });
    } catch { clearTimeout(timeout); report('blocked'); }
    return () => {
      disposed = true;
      clearTimeout(timeout);
      observer.disconnect();
      document.removeEventListener('visibilitychange', applyPlayback);
      syncPlayback.current = null;
      player.current?.destroy();
      player.current = null;
      container.replaceChildren();
    };
  }, [api, send, videoId]);

  return <div className="music-youtube-live">
    <div className="music-youtube-frame" ref={slot} />
    {ready && phase === 'blocked' && <button className="primary-button" onClick={() => player.current?.playVideo()}>Reproducir en este navegador</button>}
  </div>;
}
