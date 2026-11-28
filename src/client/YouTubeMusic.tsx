import { useEffect, useRef, useState } from 'react';
import type { MusicPlayback, MusicPlayerCommand } from '../shared/music';

interface YouTubePlayer {
  playVideo(): void; setVolume(volume: number): void; getCurrentTime(): number; destroy(): void;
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
  const [ready, setReady] = useState(false);
  const { run, track, phase } = playback;
  const videoId = track.kind === 'youtube' ? track.videoId : '';

  useEffect(() => { if (ready) player.current?.setVolume(Math.round(volume * 100)); }, [volume, ready]);
  useEffect(() => {
    const container = slot.current!;
    let disposed = false;
    let inView = false;
    let startRequested = false;
    let readyPlayer: YouTubePlayer | null = null;
    const startWhenVisible = () => {
      if (disposed || startRequested || !readyPlayer || !inView || document.visibilityState !== 'visible') return;
      startRequested = true;
      readyPlayer.playVideo();
    };
    const report = (phase: ReportPhase, target?: YouTubePlayer, code?: number) => {
      if (disposed) return;
      const position = target?.getCurrentTime();
      send({ t: 'music.report', run, phase, code, position: position !== undefined && Number.isFinite(position) ? Math.min(86400, Math.max(0, position)) : undefined });
    };
    const iframe = document.createElement('iframe');
    const params = new URLSearchParams({ enablejsapi: '1', origin: location.origin, playsinline: '1', start: String(Math.floor(initialPosition.current)) });
    iframe.title = 'Reproductor de YouTube';
    iframe.allow = 'autoplay; encrypted-media; fullscreen';
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.src = `https://www.youtube.com/embed/${videoId}?${params}`;
    container.replaceChildren(iframe);
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.intersectionRatio >= .5;
      startWhenVisible();
    }, { threshold: .5 });
    observer.observe(iframe);
    document.addEventListener('visibilitychange', startWhenVisible);
    const timeout = window.setTimeout(() => report('blocked'), 12000);
    try {
      player.current = new api.Player(iframe, { events: {
        onReady({ target }) {
          if (disposed) return;
          clearTimeout(timeout);
          setReady(true);
          readyPlayer = target;
          target.setVolume(Math.round(latestVolume.current * 100));
          startWhenVisible();
        },
        onStateChange({ target, data }) {
          const phase = reportStates[data];
          if (phase === 'playing') startRequested = true;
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
      document.removeEventListener('visibilitychange', startWhenVisible);
      player.current?.destroy();
      player.current = null;
      container.replaceChildren();
    };
  }, [api, run, send, videoId]);

  return <div className="music-youtube-live">
    <div className="music-youtube-frame" ref={slot} />
    {ready && phase === 'blocked' && <button className="primary-button" onClick={() => player.current?.playVideo()}>Reproducir en este navegador</button>}
  </div>;
}
