import { useEffect, useRef } from 'react';
import { mediaUrl } from '../shared/model';
import type { MusicPlayback, MusicPlayerCommand } from '../shared/music';
import type { RoomConnection } from './useRoom';

function AudioTrack({ src, playback, volume, send }: {
  src: string; playback: MusicPlayback; volume: number; send: (command: MusicPlayerCommand) => void;
}) {
  const audio = useRef<HTMLAudioElement>(null);
  const { run } = playback;
  const start = useRef(playback.position);
  const report = (phase: Extract<MusicPlayerCommand, { t: 'music.report' }>['phase']) => {
    const position = audio.current?.currentTime;
    send({ t: 'music.report', run, phase, position: position !== undefined && Number.isFinite(position) ? Math.min(86400, position) : undefined });
  };

  useEffect(() => { if (audio.current) audio.current.volume = volume; }, [volume]);
  useEffect(() => {
    const element = audio.current!;
    let disposed = false;
    const play = () => {
      if (start.current > 0) element.currentTime = Math.min(start.current, element.duration || start.current);
      void element.play().catch(error => {
        if (!disposed && error.name !== 'AbortError') send({ t: 'music.report', run,
          phase: error.name === 'NotAllowedError' ? 'blocked' : 'failed' });
      });
    };
    if (element.readyState >= 1) play(); else element.addEventListener('loadedmetadata', play, { once: true });
    return () => { disposed = true; element.removeEventListener('loadedmetadata', play); element.pause(); };
  }, [run, send]);

  return <audio ref={audio} src={src} preload="auto" onPlaying={() => report('playing')}
    onWaiting={() => report('buffering')} onEnded={() => report('ended')} onError={() => report('failed')} />;
}

export function OverlayMusic({ room }: { room: RoomConnection }) {
  const connected = room.status === 'connected' && room.role === 'viewer';
  const preview = new URLSearchParams(location.search).get('preview') === '1';
  const enabled = connected && !preview;
  const send = room.sendMusicPlayer;
  useEffect(() => {
    if (!enabled) return;
    send({ t: 'music.player', kind: 'audio', ready: true });
    return () => send({ t: 'music.player', kind: 'audio', ready: false });
  }, [enabled, send]);

  const music = room.music, current = music?.current;
  if (!enabled || !music?.ownsAudio || !current || current.track.kind !== 'audio' || !music.requested) return null;
  return <AudioTrack key={current.run} src={mediaUrl(room.state!.roomId, current.track.mediaId)} playback={current} volume={music.volume} send={send} />;
}
