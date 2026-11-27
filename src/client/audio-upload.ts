import { maxAudioBytes } from '../shared/music';
import type { MediaFile } from '../shared/model';

const mimeByExtension: Record<string, string> = { mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg' };
export const audioFileAccept = '.mp3,.wav,.ogg,.oga,.opus,audio/mpeg,audio/wav,audio/ogg';

async function audioDuration(file: File) {
  const url = URL.createObjectURL(file), element = document.createElement('audio');
  element.preload = 'metadata';
  try {
    const duration = await new Promise<number>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('No se pudo leer la duración del audio.')), 12000);
      element.onloadedmetadata = () => { clearTimeout(timer); resolve(element.duration); };
      element.onerror = () => { clearTimeout(timer); reject(new Error('El navegador no pudo leer este archivo de audio.')); };
      element.src = url;
    });
    if (!Number.isFinite(duration) || duration <= 0 || duration > 86400) throw new Error('El audio debe durar entre 0 y 24 horas.');
    return duration;
  } finally {
    element.onloadedmetadata = null;
    element.onerror = null;
    element.removeAttribute('src');
    element.load();
    URL.revokeObjectURL(url);
  }
}

export async function uploadAudio(file: File, roomId: string, editorKey: string) {
  const mime = mimeByExtension[file.name.split('.').at(-1)?.toLowerCase() ?? ''];
  if (!mime) throw new Error('Usa un archivo MP3, WAV u OGG.');
  if (file.size > maxAudioBytes) throw new Error('El audio supera el límite de 50 MB.');
  const duration = await audioDuration(file);
  const response = await fetch(`/api/rooms/${roomId}/media`, { method: 'POST', body: file, headers: {
    Authorization: `Bearer ${editorKey}`, 'Content-Type': mime, 'X-File-Name': encodeURIComponent(file.name), 'X-Media-Duration': String(duration),
  } });
  const data = await response.json() as MediaFile & { error?: string };
  if (!response.ok) throw new Error(data.error ?? 'No se pudo subir el audio.');
  return data;
}
