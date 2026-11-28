import { expect, test, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { createRoom, overlayUrl, panelUrl, socketRequest } from './helpers';
import type { ServerMessage } from '../../src/shared/model';

test.use({ launchOptions: {
  executablePath: process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined),
  args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'],
} });

function wav(seconds: number) {
  const sampleRate = 8000, size = Math.round(seconds * sampleRate) * 2;
  const buffer = Buffer.alloc(44 + size);
  buffer.write('RIFF', 0); buffer.writeUInt32LE(36 + size, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24); buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34); buffer.write('data', 36); buffer.writeUInt32LE(size, 40);
  for (let sample = 0; sample < size / 2; sample++) {
    buffer.writeInt16LE(Math.round(3500 * Math.sin(sample * 2 * Math.PI * 440 / sampleRate)), 44 + sample * 2);
  }
  return buffer;
}

async function openMusic(page: Page) {
  await page.getByRole('button', { name: 'Música', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Música', exact: true })).toBeVisible();
}

async function uploadMusic(page: Page, files: { name: string; duration: number }[]) {
  await page.getByLabel('Subir archivos de audio').setInputFiles(files.map(({ name, duration }) => ({ name, mimeType: 'audio/wav', buffer: wav(duration) })));
  const queue = page.getByRole('region', { name: 'Cola' });
  for (const file of files) await expect(queue.getByText(file.name, { exact: true })).toBeVisible();
}

async function fakeYouTube(page: Page) {
  await page.route('https://www.youtube.com/iframe_api', route => route.fulfill({ contentType: 'application/javascript', body: `
    window.YT = { Player: class {
      constructor(iframe, { events }) {
        this.events = events;
        this.video = new URL(iframe.src).pathname.split('/').at(-1);
        this.plays = 0;
        this.pauses = 0;
        window.testYouTube = this;
        queueMicrotask(() => events.onReady({ target: this }));
      }
      playVideo() { this.plays++; this.events.onStateChange({ target: this, data: 1 }); }
      pauseVideo() { this.pauses++; this.events.onStateChange({ target: this, data: 2 }); }
      nativeState(data) { this.events.onStateChange({ target: this, data }); }
      end() { this.events.onStateChange({ target: this, data: 0 }); }
      getCurrentTime() { return 1; }
      getVideoData() { return this.plays ? { video_id: this.video, title: 'Ejemplo de título del reproductor' } : undefined; }
      setVolume(value) { this.volume = value; }
      destroy() { if (window.testYouTube === this) delete window.testYouTube; }
    } };
    window.onYouTubeIframeAPIReady();
  ` }));
  await page.route('https://www.youtube.com/embed/**', route => route.fulfill({ contentType: 'text/html', body: 'YouTube player fixture' }));
}

test('plays uploaded audio in a single overlay and restores the queue when OBS reconnects', async ({ page, context, request }) => {
  const room = await createRoom(request);
  await page.goto(panelUrl(room));
  await openMusic(page);
  await uploadMusic(page, [{ name: 'Primera.wav', duration: 8 }, { name: 'Segunda.wav', duration: 2 }]);
  const queue = page.getByRole('region', { name: 'Cola' });
  await page.getByRole('button', { name: 'Subir Segunda.wav en la cola' }).click();
  await expect(queue.getByRole('listitem').first()).toContainText('Segunda.wav');
  await page.getByRole('button', { name: 'Subir Primera.wav en la cola' }).click();
  await page.getByRole('button', { name: 'Reproducir música' }).click();
  await expect(page.getByText('En espera de reproductor', { exact: true })).toBeVisible();

  const preview = await context.newPage();
  await preview.goto(`${overlayUrl(room)}&preview=1`);
  await expect(preview.getByTestId('overlay-stage')).toBeVisible();
  await expect(preview.locator('audio')).toHaveCount(0);

  const obs = await context.newPage();
  await obs.goto(overlayUrl(room));
  await expect(page.getByText('Sonando', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Reproducción' })).toContainText('Primera.wav');
  await expect.poll(() => obs.locator('audio').evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeGreaterThan(.25);
  await page.getByRole('slider', { name: 'Volumen de música' }).fill('38');
  await expect.poll(() => obs.locator('audio').evaluate((audio: HTMLAudioElement) => audio.volume)).toBe(.38);

  const secondOverlay = await context.newPage();
  await secondOverlay.goto(overlayUrl(room));
  await expect(secondOverlay.getByTestId('overlay-stage')).toBeVisible();
  await expect(secondOverlay.locator('audio')).toHaveCount(0);
  await secondOverlay.close();
  await obs.close();
  await expect(page.getByText('En espera de reproductor', { exact: true })).toBeVisible();
  await page.reload();
  await openMusic(page);
  await expect(page.getByRole('region', { name: 'Reproducción' })).toContainText('Primera.wav');
  await expect(queue).toContainText('Segunda.wav');

  const reconnected = await context.newPage();
  await reconnected.goto(overlayUrl(room));
  await expect(page.getByText('Sonando', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Pausar música' }).click();
  await expect(reconnected.locator('audio')).toHaveCount(0);
  await page.getByRole('button', { name: 'Reproducir música' }).click();
  await expect(reconnected.locator('audio')).toHaveCount(1);
  await page.getByRole('button', { name: 'Saltar pista' }).click();
  await expect(page.getByRole('region', { name: 'Reproducción' })).toContainText('Segunda.wav');
  await expect(page.getByText('En espera de pistas', { exact: true })).toBeVisible();
});

test('defers YouTube while the host is offline and advances through both players from the same queue', async ({ page, context, request }) => {
  const room = await createRoom(request);
  await page.goto(panelUrl(room));
  await openMusic(page);
  await page.getByRole('textbox', { name: 'Enlace de un video' }).fill('https://youtu.be/M7lc1UVf-VE');
  await page.getByRole('button', { name: 'Añadir', exact: true }).click();
  const queue = page.getByRole('region', { name: 'Cola' });
  await expect(queue).toContainText('YouTube · En espera de reproductor');
  await uploadMusic(page, [{ name: 'Fondo.wav', duration: 1 }]);

  const obs = await context.newPage();
  await obs.goto(overlayUrl(room));
  await expect(page.getByText('Overlay conectado', { exact: true })).toBeVisible();
  await page.bringToFront();
  await page.getByRole('button', { name: 'Reproducir música' }).click();
  await expect(page.getByRole('region', { name: 'Reproducción' })).toContainText('Fondo.wav');
  await expect(page.getByText('En espera de reproductor', { exact: true })).toBeVisible();

  const host = await context.newPage();
  await fakeYouTube(host);
  await host.goto(panelUrl(room));
  await openMusic(host);
  const frameRequest = host.waitForRequest(request => request.url().startsWith('https://www.youtube.com/embed/'));
  await host.getByRole('button', { name: 'Reproducir YouTube en esta computadora' }).click();
  await expect(host.getByTitle('Reproductor de YouTube')).toBeVisible();
  await expect(host.getByTitle('Reproductor de YouTube')).toHaveAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
  expect((await frameRequest).headers().referer).toBe(`${new URL(host.url()).origin}/`);
  await expect(page.getByText('Sonando', { exact: true })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Reproducción' })).toContainText('Ejemplo de título del reproductor');
  await expect(obs.locator('audio')).toHaveCount(0);
  await expect(page.getByText('Activo en otro panel', { exact: true })).toBeVisible();

  const iframe = await host.getByTitle('Reproductor de YouTube').elementHandle();
  expect(iframe).not.toBeNull();
  await page.getByRole('button', { name: 'Pausar música' }).click();
  await expect(host.getByRole('region', { name: 'Reproducción' })).toContainText('En pausa');
  await expect(host.getByRole('region', { name: 'Reproducción' })).toContainText('0:01');
  await expect(host.getByTitle('Reproductor de YouTube')).toBeVisible();
  await expect.poll(() => host.evaluate(() => (window as unknown as { testYouTube: { pauses: number } }).testYouTube.pauses)).toBe(1);
  expect(await iframe!.evaluate(frame => frame.isConnected)).toBe(true);
  await page.getByRole('button', { name: 'Reproducir música' }).click();
  await expect(host.getByText('Sonando', { exact: true })).toBeVisible();
  await expect.poll(() => host.evaluate(() => (window as unknown as { testYouTube: { plays: number } }).testYouTube.plays)).toBe(2);
  expect(await iframe!.evaluate(frame => frame.isConnected)).toBe(true);

  const nativeStates = (states: number[]) => host.evaluate(states => {
    const { testYouTube } = window as unknown as { testYouTube: { nativeState: (state: number) => void } };
    for (const state of states) testYouTube.nativeState(state);
  }, states);
  await nativeStates([2]);
  await expect(page.getByRole('region', { name: 'Reproducción' })).toContainText('En pausa');
  await nativeStates([3, 1]);
  await expect(page.getByText('Sonando', { exact: true })).toBeVisible();
  await nativeStates([2, 3, 1]);
  await expect(page.getByText('Sonando', { exact: true })).toBeVisible();
  expect(await host.evaluate(() => {
    const { testYouTube: { plays, pauses } } = window as unknown as { testYouTube: { plays: number; pauses: number } };
    return { plays, pauses };
  })).toEqual({ plays: 2, pauses: 1 });
  expect(await iframe!.evaluate(frame => frame.isConnected)).toBe(true);
  await iframe!.dispose();

  await host.getByRole('slider', { name: 'Volumen de música' }).fill('27');
  await expect(page.getByRole('slider', { name: 'Volumen de música' })).toHaveValue('27');
  await expect.poll(() => host.evaluate(() => (window as unknown as { testYouTube: { volume: number } }).testYouTube.volume)).toBe(27);

  await uploadMusic(host, [{ name: 'Respaldo.wav', duration: 3 }]);
  await host.getByRole('button', { name: 'Desactivar YouTube aquí' }).click();
  await expect(host.getByTitle('Reproductor de YouTube')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Reproducción' })).toContainText('Respaldo.wav');
  await expect(queue).toContainText('YouTube · En espera de reproductor');
  await host.getByRole('button', { name: 'Reproducir YouTube en esta computadora' }).click();
  await expect(host.getByTitle('Reproductor de YouTube')).toBeVisible();
  const resumedAt = new URL((await host.getByTitle('Reproductor de YouTube').getAttribute('src'))!).searchParams.get('start');
  expect(Number(resumedAt)).toBeGreaterThanOrEqual(1);
  await host.evaluate(() => (window as unknown as { testYouTube: { end: () => void } }).testYouTube.end());
  await expect(page.getByText('En espera de pistas', { exact: true })).toBeVisible();

  const viewerWrite = await socketRequest(page, room, { t: 'music.volume', volume: 0 }, room.viewerKey);
  expect(viewerWrite).toMatchObject({ t: 'error', code: '403' });
});

test('keeps a playing YouTube track when the host tab is hidden', async ({ page, request }) => {
  const room = await createRoom(request);
  await fakeYouTube(page);
  await page.goto(panelUrl(room));
  await openMusic(page);
  const queue = page.getByRole('region', { name: 'Cola' });
  for (const video of ['M7lc1UVf-VE', 'dQw4w9WgXcQ']) {
    await page.getByRole('textbox', { name: 'Enlace de un video' }).fill(`https://youtu.be/${video}`);
    await page.getByRole('button', { name: 'Añadir', exact: true }).click();
  }
  await expect(queue.getByRole('listitem')).toHaveCount(2);
  await page.getByRole('button', { name: 'Reproducir YouTube en esta computadora' }).click();
  await page.getByRole('button', { name: 'Reproducir música' }).click();
  await expect(page.getByText('Sonando', { exact: true })).toBeVisible();

  const setVisibility = (state: DocumentVisibilityState) => page.evaluate(state => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  const playerState = () => page.evaluate(() => {
    const player = (window as unknown as { testYouTube?: { video: string; plays: number; pauses: number } }).testYouTube;
    return player && { video: player.video, plays: player.plays, pauses: player.pauses };
  });

  await setVisibility('hidden');
  await page.setViewportSize({ width: 1440, height: 160 });
  await expect.poll(playerState).toEqual({ video: 'M7lc1UVf-VE', plays: 1, pauses: 0 });
  await expect(page.getByRole('status').filter({ hasText: 'Sonando' })).toHaveCount(1);

  await page.setViewportSize({ width: 1440, height: 960 });
  await page.evaluate(() => (window as unknown as { testYouTube: { end: () => void } }).testYouTube.end());
  await expect.poll(playerState).toMatchObject({ video: 'dQw4w9WgXcQ', plays: 0 });
  await expect(page.getByText('Cargando', { exact: true })).toBeVisible();
  await setVisibility('visible');
  await expect.poll(playerState).toEqual({ video: 'dQw4w9WgXcQ', plays: 1, pauses: 0 });
  await expect(page.getByText('Sonando', { exact: true })).toBeVisible();
});

test('allows a title retry without showing technical details in the queue', async ({ page, request }) => {
  const titleStates: string[] = [];
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    if (typeof payload !== 'string' || !payload.startsWith('{')) return;
    const message = JSON.parse(payload) as ServerMessage;
    if (message.t !== 'music.state') return;
    const track = message.music.queue[0];
    if (track?.kind === 'youtube') titleStates.push(track.titleStatus ?? 'pending');
  }));
  const room = await createRoom(request);
  await page.goto(panelUrl(room));
  await openMusic(page);
  await page.getByRole('textbox', { name: 'Enlace de un video' }).fill('https://youtu.be/___________');
  await page.getByRole('button', { name: 'Añadir', exact: true }).click();

  const queue = page.getByRole('region', { name: 'Cola' });
  await expect(queue.getByText('Título no disponible', { exact: true })).toBeVisible();
  const before = titleStates.length;
  await queue.getByRole('button', { name: 'Reintentar título' }).click();
  await expect.poll(() => titleStates.slice(before)).toEqual(expect.arrayContaining(['pending', 'unavailable']));
  await expect(queue.getByText('Título no disponible', { exact: true })).toBeVisible();
  await expect(queue).not.toContainText(/Intento \d+|El Worker no recibió/);
});
