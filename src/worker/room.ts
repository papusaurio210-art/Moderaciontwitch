import { DurableObject } from 'cloudflare:workers';
import type { Env } from './index';
import type { DrawingItem, Item, MediaFile, Operation, Role, RoomState, ServerMessage, VideoItem } from '../shared/model';
import { applyOperation, defaultTextStyle, shapeDefaults, videoPosition } from '../shared/model';
import { alignItems, selectionBounds, moveItems, historyEntry, historyOperation, trimHistory, type EditHistory } from '../shared/editing';
import { mediaUsage } from '../shared/library';
import { copyItems, pasteItems } from '../shared/clipboard';
import { controlTimer } from '../shared/timers';
import { initialMediaSize } from '../shared/canvas-geometry';
import { sha256 } from '../shared/keys';
import { maxDrawingBytes, maxDrawingLayers, shapeFromDrag } from '../shared/drawing';
import { audioTypes, maxAudioBytes, type MusicKind } from '../shared/music';
import { bearer, HttpError, json, smallJson } from './http';
import { audioMime, clientMessage, mediaMime, musicEditMessage, musicPlayerMessage, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES, MAX_ROOM_BYTES } from './validation';
import { MusicRoom, type MusicPeer } from './music-room';

interface Attachment { session: string; role: Role | null; deadline: number; windowStart: number; messages: number; musicPlayer?: MusicKind }

export class Room extends DurableObject<Env> {
  private state: RoomState | null = null;
  private editorHash = '';
  private viewerHash = '';
  private readonly music: MusicRoom;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS room (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL, editor_hash TEXT NOT NULL, viewer_hash TEXT NOT NULL)');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL)');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS edit_history (session TEXT PRIMARY KEY, history TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    ctx.storage.sql.exec('DELETE FROM edit_history WHERE updated_at < ?', Date.now() - 86400000);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS clipboard (session TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at INTEGER NOT NULL)');
    ctx.storage.sql.exec('DELETE FROM clipboard WHERE updated_at < ?', Date.now() - 86400000);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS media_deletions (id TEXT PRIMARY KEY, attempts INTEGER NOT NULL, next_attempt INTEGER NOT NULL)');
    const row = ctx.storage.sql.exec<{ state: string; editor_hash: string; viewer_hash: string }>('SELECT state, editor_hash, viewer_hash FROM room WHERE id=1').toArray()[0];
    if (row) { this.state = JSON.parse(row.state); this.editorHash = row.editor_hash; this.viewerHash = row.viewer_hash; }
    this.music = new MusicRoom(ctx.storage.sql, () => this.musicPeers(), (ws, msg) => this.send(ws, msg), env.YOUTUBE_API_KEY);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(() => this.scheduleAlarm());
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const path = new URL(request.url).pathname;
      if (path === '/init' && request.method === 'POST') {
        if (this.state) throw new HttpError(409, 'La sala ya existe.');
        const { roomId, name, editorHash, viewerHash } = await smallJson(request);
        this.state = { roomId, name, rev: 0, stage: { x: 0, y: 0, w: 1920, h: 1080 }, items: [], media: [] };
        this.editorHash = editorHash; this.viewerHash = viewerHash;
        this.ctx.storage.sql.exec('INSERT INTO room VALUES (1, ?, ?, ?)', JSON.stringify(this.state), editorHash, viewerHash);
        return json({ ok: true });
      }
      if (!this.state) throw new HttpError(404, 'La sala no existe.');
      if (path === '/ws') {
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        if (this.ctx.getWebSockets().length >= 50) throw new HttpError(429, 'La sala tiene demasiadas conexiones.');
        this.ctx.acceptWebSocket(server);
        const deadline = Date.now() + 5000;
        server.serializeAttachment({ session: crypto.randomUUID(), role: null, deadline, windowStart: Date.now(), messages: 0 } satisfies Attachment);
        await this.scheduleAlarm();
        return new Response(null, { status: 101, webSocket: client });
      }
      if (path === '/media' && request.method === 'POST') return await this.upload(request);
      throw new HttpError(404, 'Ruta no encontrada.');
    } catch (error) {
      // Finish consuming a forwarded upload before replying, including an
      // authorization rejection, so the Worker/DO transport can close cleanly.
      if (request.body && !request.body.locked && !request.bodyUsed) {
        await request.body.pipeTo(new WritableStream()).catch(() => {});
      }
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      return json({ error: 'No se pudo completar la operación.' }, 500);
    }
  }

  private send(ws: WebSocket, message: ServerMessage) { try { ws.send(JSON.stringify(message)); } catch { /* Disconnected peer. */ } }
  private broadcast(message: ServerMessage, except?: WebSocket) {
    for (const ws of this.ctx.getWebSockets()) if (ws !== except && (ws.deserializeAttachment() as Attachment)?.role) this.send(ws, message);
  }
  private presence() {
    const roles = this.ctx.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN).map(ws => (ws.deserializeAttachment() as Attachment)?.role);
    this.broadcast({ t: 'presence', editors: roles.filter(r => r === 'editor').length, viewers: roles.filter(r => r === 'viewer').length });
  }
  private history(ws: WebSocket): EditHistory {
    const session = (ws.deserializeAttachment() as Attachment).session;
    const row = this.ctx.storage.sql.exec<{ history: string }>('SELECT history FROM edit_history WHERE session=?', session).toArray()[0];
    return row ? JSON.parse(row.history) : { undo: [], redo: [] };
  }
  private saveHistory(ws: WebSocket, history: EditHistory) {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO edit_history VALUES (?, ?, ?)',
      (ws.deserializeAttachment() as Attachment).session, JSON.stringify(trimHistory(history)), Date.now());
  }
  private historyStatus(ws: WebSocket) {
    const history = this.history(ws);
    this.send(ws, { t: 'history', undo: history.undo.length, redo: history.redo.length });
  }
  private commit(op: Operation, requestId?: string, ws?: WebSocket, restoredHistory?: EditHistory, extra?: () => void) {
    const current = this.state!;
    const next = applyOperation(current, op, current.rev + 1);
    if ((op.t === 'drawing.stroke' && !op.remove) || (op.t === 'item.upsert' && op.item.type === 'drawing')
      || (op.t === 'items.change' && op.upserts.some(item => item.type === 'drawing'))) {
      const drawings = next.items.filter(item => item.type === 'drawing');
      if (drawings.length > maxDrawingLayers || new TextEncoder().encode(JSON.stringify(drawings)).byteLength > maxDrawingBytes) {
        throw new HttpError(409, 'El estudio alcanzó el límite de dibujos. Elimina una capa de dibujo para liberar espacio.');
      }
    }
    const firstStroke = op.t === 'item.upsert' && op.item.type === 'drawing' && !current.items.some(item => item.id === op.item.id)
      ? op.item.strokes[0] : undefined;
    const drawingStroke = op.t === 'drawing.stroke' ? op
      : firstStroke && op.t === 'item.upsert' ? { t: 'drawing.stroke' as const, id: op.item.id, stroke: firstStroke } : undefined;
    const entry = ws && !restoredHistory
      ? drawingStroke ? { before: [], after: [], drawingStroke }
        : historyEntry(current.items, next.items, current.stage, next.stage)
      : null;
    // State and undo history are durable together, including DO hibernation.
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('UPDATE room SET state=? WHERE id=1', JSON.stringify(next));
      extra?.();
      if (ws && restoredHistory) this.saveHistory(ws, restoredHistory);
      else if (ws && entry) { const history = this.history(ws); history.undo.push(entry); history.redo = []; this.saveHistory(ws, history); }
    });
    this.state = next;
    this.broadcast({ t: 'op', rev: next.rev, op, requestId });
    if (ws) this.historyStatus(ws);
  }
  private clipboard(ws: WebSocket): { items: Item[]; offset: number } {
    const row = this.ctx.storage.sql.exec<{ content: string }>('SELECT content FROM clipboard WHERE session=?', (ws.deserializeAttachment() as Attachment).session).toArray()[0];
    return row ? JSON.parse(row.content) : { items: [], offset: 0 };
  }
  private saveClipboard(ws: WebSocket, items: Item[], offset: number) {
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO clipboard VALUES (?, ?, ?)', (ws.deserializeAttachment() as Attachment).session, JSON.stringify({ items, offset }), Date.now());
  }
  private snapshot(ws: WebSocket, role: Role, t: 'welcome' | 'state') {
    this.send(ws, { t, state: this.state!, role, serverNow: Date.now() });
    if (role === 'editor') { this.historyStatus(ws); this.send(ws, { t: 'clipboard', count: this.clipboard(ws).items.length }); }
    const a = ws.deserializeAttachment() as Attachment;
    this.music.sendTo({ socket: ws, role, session: a.session, player: a.musicPlayer });
    if (role === 'editor' && t === 'welcome') this.ctx.waitUntil(this.music.refreshYouTubeTitles());
  }
  private musicPeers(): MusicPeer[] {
    return this.ctx.getWebSockets().flatMap(socket => {
      if (socket.readyState !== WebSocket.OPEN) return [];
      const a = socket.deserializeAttachment() as Attachment;
      return a.role ? [{ socket, role: a.role, session: a.session, player: a.musicPlayer }] : [];
    });
  }
  private async scheduleAlarm() {
    const deadlines = this.ctx.getWebSockets().filter(ws => ws.readyState === WebSocket.OPEN)
      .map(ws => ws.deserializeAttachment() as Attachment).filter(a => !a.role).map(a => a.deadline);
    const jobs = this.ctx.storage.sql.exec<{ next_attempt: number }>('SELECT next_attempt FROM media_deletions ORDER BY next_attempt LIMIT 1').toArray();
    if (jobs.length) deadlines.push(jobs[0].next_attempt);
    if (deadlines.length) await this.ctx.storage.setAlarm(Math.max(Date.now(), Math.min(...deadlines)));
    else await this.ctx.storage.deleteAlarm();
  }
  private async flushDeletedMedia() {
    const jobs = this.ctx.storage.sql.exec<{ id: string; attempts: number }>('SELECT id, attempts FROM media_deletions WHERE next_attempt<=? LIMIT 20', Date.now()).toArray();
    await Promise.all(jobs.map(async job => {
      try {
        await this.env.MEDIA.delete(`rooms/${this.state!.roomId}/${job.id}`);
        this.ctx.storage.sql.exec('DELETE FROM media_deletions WHERE id=?', job.id);
      } catch {
        const delay = Math.min(3600000, 10000 * 2 ** Math.min(job.attempts, 9));
        this.ctx.storage.sql.exec('UPDATE media_deletions SET attempts=attempts+1, next_attempt=? WHERE id=?', Date.now() + delay, job.id);
      }
    }));
    await this.scheduleAlarm();
  }
  async alarm() {
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment;
      if (!a.role && a.deadline <= Date.now()) {
        this.send(ws, { t: 'error', code: '401', message: 'Autenticación requerida.' });
        ws.close(4001, 'Autenticación requerida');
      }
    }
    await this.flushDeletedMedia();
  }

  async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    let requestId: string | undefined;
    try {
      if (typeof data !== 'string' || new TextEncoder().encode(data).byteLength > 65536) { ws.close(1009, 'Mensaje demasiado grande'); return; }
      const a = ws.deserializeAttachment() as Attachment;
      a.session ??= crypto.randomUUID();
      if (Date.now() - a.windowStart >= 1000) { a.windowStart = Date.now(); a.messages = 0; }
      if (++a.messages > 200) { ws.close(1008, 'Demasiados mensajes'); return; }
      ws.serializeAttachment(a);
      let parsed: unknown;
      try { parsed = JSON.parse(data); } catch { throw new HttpError(400, 'JSON no válido.'); }
      if (parsed && typeof parsed === 'object' && 'requestId' in parsed && typeof parsed.requestId === 'string') requestId = parsed.requestId.slice(0, 80);
      if (a.role && parsed && typeof parsed === 'object' && 't' in parsed && typeof parsed.t === 'string' && parsed.t.startsWith('music.')) {
        const player = musicPlayerMessage.safeParse(parsed);
        if (player.success) {
          const msg = player.data;
          if (msg.t === 'music.player') {
            if (msg.kind !== (a.role === 'editor' ? 'youtube' : 'audio')) throw new HttpError(403, 'Este enlace no puede activar ese reproductor.');
            const next = msg.ready ? msg.kind : undefined;
            if (next === 'youtube' && this.musicPeers().some(peer => peer.socket !== ws && peer.player === 'youtube')) {
              this.music.sendTo({ socket: ws, session: a.session, role: a.role });
              return;
            }
            if (a.musicPlayer !== next) {
              a.musicPlayer = next; ws.serializeAttachment(a);
              this.music.playerChanged();
            }
          } else if (msg.t === 'music.player-title') {
            if (a.musicPlayer === 'youtube') this.music.reportTitle(a.session, msg);
          } else if (a.musicPlayer) this.music.report(a.session, msg);
          return;
        }
        const music = musicEditMessage.safeParse(parsed);
        if (music.success) {
          if (a.role !== 'editor') throw new HttpError(403, 'Solo los editores pueden controlar la música.');
          this.music.edit(ws, music.data, this.state!.media);
          if (music.data.t === 'music.youtube' || music.data.t === 'music.youtube-title') this.ctx.waitUntil(this.music.refreshYouTubeTitles());
          return;
        }
        throw new HttpError(400, 'La orden de música no es válida.');
      }
      const result = clientMessage.safeParse(parsed);
      if (!result.success) throw new HttpError(400, 'El cambio contiene campos o valores no válidos.');
      const msg = result.data;
      if (!a.role) {
        if (msg.t !== 'hello' || Date.now() > a.deadline) { ws.close(4001, 'Autenticación requerida'); return; }
        const hash = await sha256(msg.key);
        const role = hash === this.editorHash ? 'editor' : hash === this.viewerHash ? 'viewer' : null;
        if (!role) { ws.close(4001, 'Enlace no válido'); return; }
        a.role = role; ws.serializeAttachment(a);
        this.snapshot(ws, role, 'welcome'); this.presence();
        return;
      }
      if (msg.t === 'hello') throw new HttpError(400, 'La conexión ya está autenticada.');
      if (msg.t === 'sync') { this.snapshot(ws, a.role, 'state'); return; }
      if (a.role !== 'editor') throw new HttpError(403, 'Este enlace solo permite visualizar.');
      const state = this.state!;
      const commit = (op: Operation, requestId?: string) => this.commit(op, requestId, ws);
      if (msg.t === 'media.rename' || msg.t === 'media.remove') {
        const media = state.media.find(m => m.id === msg.id);
        if (!media) throw new HttpError(404, 'El archivo ya no está disponible.');
        if (msg.t === 'media.rename') commit({ t: 'media.rename', id: msg.id, name: msg.name }, msg.requestId);
        else {
          if (this.music.references(msg.id)) throw new HttpError(409, 'El archivo está en la cola de música. Quita sus pistas antes de borrarlo.');
          if (mediaUsage(state.items, msg.id)) throw new HttpError(409, 'El archivo está en uso. Elimina sus elementos del escenario, incluidos los ocultos, antes de borrarlo.');
          // Removing the catalog entry and queuing byte deletion are one durable
          // transaction. New items, clipboard paste and undo cannot revive it.
          this.commit({ t: 'media.remove', id: msg.id }, msg.requestId, ws, undefined,
            () => this.ctx.storage.sql.exec('INSERT OR IGNORE INTO media_deletions VALUES (?, 0, ?)', msg.id, Date.now()));
          await this.scheduleAlarm();
          this.ctx.waitUntil(this.flushDeletedMedia());
        }
      } else if (msg.t === 'stage.resize') {
        commit({ t: 'stage.set', stage: { ...state.stage, w: msg.w, h: msg.h } }, msg.requestId);
      } else if (msg.t === 'clipboard.copy') {
        const items = state.items.filter(i => msg.ids.includes(i.id));
        if (items.length !== msg.ids.length) throw new HttpError(409, 'Algún elemento ya no existe. Vuelve a seleccionarlos.');
        this.saveClipboard(ws, copyItems(items, state.media, Date.now()), 0);
        this.send(ws, { t: 'clipboard', count: items.length, requestId: msg.requestId });
      } else if (msg.t === 'clipboard.paste') {
        const clipboard = this.clipboard(ws);
        if (!clipboard.items.length) throw new HttpError(409, 'Copia una selección en este panel antes de pegar.');
        if (state.items.length + clipboard.items.length > 500) throw new HttpError(409, 'Límite de 500 elementos alcanzado.');
        if (clipboard.items.some(i => 'mediaId' in i && !state.media.some(m => m.id === i.mediaId))) throw new HttpError(409, 'Un archivo copiado ya no está disponible.');
        const offset = Math.min(100000, clipboard.offset + 24);
        this.commit({ t: 'items.change', upserts: pasteItems(clipboard.items, offset), removed: [] }, msg.requestId, ws, undefined,
          () => this.saveClipboard(ws, clipboard.items, offset));
      } else if (msg.t === 'history.undo' || msg.t === 'history.redo') {
        const history = this.history(ws), direction = msg.t === 'history.undo' ? 'undo' : 'redo';
        const entry = history[direction].at(-1);
        if (!entry) throw new HttpError(409, 'No hay cambios para deshacer o rehacer en esta sesión.');
        const restoredItems = direction === 'undo' ? entry.before : entry.after;
        if (restoredItems.some(i => 'mediaId' in i && !state.media.some(m => m.id === i.mediaId))) {
          this.saveHistory(ws, { undo: [], redo: [] }); this.historyStatus(ws);
          throw new HttpError(409, 'El historial necesita un archivo eliminado de la biblioteca. Se reinició para evitar restaurar elementos incompletos.');
        }
        const op = historyOperation(state, entry, direction);
        if (!op) {
          this.saveHistory(ws, { undo: [], redo: [] }); this.historyStatus(ws);
          throw new HttpError(409, 'Otro editor modificó estos elementos o su orden. El historial se reinició para conservar sus cambios.');
        }
        history[direction].pop(); history[direction === 'undo' ? 'redo' : 'undo'].push(entry);
        this.commit(op, msg.requestId, ws, history);
      } else if (msg.t === 'items.preview' || msg.t === 'items.move' || msg.t === 'items.align' || msg.t === 'items.duplicate' || msg.t === 'items.remove') {
        const items = state.items.filter(i => msg.ids.includes(i.id));
        if (items.length !== msg.ids.length) throw new HttpError(409, 'Algún elemento ya no existe. Vuelve a seleccionarlos.');
        if ((msg.t === 'items.preview' || msg.t === 'items.move' || msg.t === 'items.align') && items.some(i => i.locked)) throw new HttpError(409, 'Desbloquea todos los elementos seleccionados antes de moverlos.');
        let upserts: Item[] = [], removed: string[] = [];
        if (msg.t === 'items.remove') removed = msg.ids;
        if (msg.t === 'items.preview') {
          this.broadcast({ t: 'previews', patches: moveItems(items, msg.dx, msg.dy).map(i => ({ id: i.id, patch: { x: i.x, y: i.y } })) }, ws); return;
        }
        if (msg.t === 'items.move') upserts = moveItems(items, msg.dx, msg.dy);
        if (msg.t === 'items.align') upserts = alignItems(items, msg.alignment, msg.target === 'stage' || items.length === 1 ? state.stage : selectionBounds(items));
        if (msg.t === 'items.duplicate') {
          if (state.items.length + items.length > 500) throw new HttpError(409, 'Límite de 500 elementos alcanzado.');
          upserts = pasteItems(copyItems(items, state.media, Date.now()), 24);
        }
        if (upserts.some(i => Math.abs(i.x) > 100000 || Math.abs(i.y) > 100000)) throw new HttpError(400, 'La alineación supera el límite del lienzo.');
        commit({ t: 'items.change', upserts, removed }, msg.requestId);
      } else if (msg.t === 'text.add') {
        if (state.items.length >= 500) throw new HttpError(409, 'Límite de 500 elementos alcanzado.');
        commit({ t: 'item.upsert', item: { id: crypto.randomUUID(), type: 'text', name: 'Texto',
          text: 'Tu texto aquí', x: msg.x, y: msg.y, w: 720, h: 180, rot: 0,
          opacity: 1, visible: true, locked: false, ...defaultTextStyle } }, msg.requestId);
      } else if (msg.t === 'shape.add') {
        if (state.items.length >= 500) throw new HttpError(409, 'Límite de 500 elementos alcanzado.');
        commit({ t: 'item.upsert', item: { id: crypto.randomUUID(), type: 'shape', shape: msg.shape,
          x: msg.x, y: msg.y, rot: 0, opacity: 1, visible: true, locked: false, ...shapeDefaults[msg.shape] } }, msg.requestId);
      } else if (msg.t === 'shape.draw') {
        if (state.items.length >= 500) throw new HttpError(409, 'Límite de 500 elementos alcanzado.');
        const { x, y, w, h } = state.stage;
        if ([msg.start, msg.end].some(([px, py]) => px < x || px > x + w || py < y || py > y + h)) {
          throw new HttpError(400, 'Dibuja la figura dentro del escenario.');
        }
        const geometry = shapeFromDrag(msg.shape, msg.start, msg.end, msg);
        if (!geometry) throw new HttpError(400, 'Arrastra el puntero para dibujar una figura.');
        commit({ t: 'item.upsert', item: { id: crypto.randomUUID(), type: 'shape', shape: msg.shape,
          name: shapeDefaults[msg.shape].name, visible: true, locked: false, ...geometry } }, msg.requestId);
      } else if (msg.t === 'drawing.add' || msg.t === 'drawing.stroke') {
        const { stage, rev } = state;
        const item = msg.t === 'drawing.stroke' ? state.items.find(item => item.id === msg.id) : null;
        if (msg.t === 'drawing.stroke' && item?.type !== 'drawing') throw new HttpError(404, 'La capa de dibujo ya no existe.');
        if (item?.locked || item?.visible === false) throw new HttpError(409, 'Muestra y desbloquea la capa para dibujar.');
        const width = item?.type === 'drawing' ? item.sourceWidth : stage.w;
        const height = item?.type === 'drawing' ? item.sourceHeight : stage.h;
        if (msg.stroke?.points.some(([x, y]) => x > width || y > height)) throw new HttpError(400, 'El trazo supera los límites de la capa.');
        if (msg.t === 'drawing.stroke') {
          commit({ t: 'drawing.stroke', id: msg.id, stroke: { ...msg.stroke, rev: rev + 1 } }, msg.requestId);
        } else {
          if (state.items.length >= 500) throw new HttpError(409, 'Límite de 500 elementos alcanzado.');
          if (msg.stroke?.brush === 'eraser') throw new HttpError(400, 'Selecciona una capa de dibujo para usar el borrador.');
          let name = 'Dibujo';
          for (let index = 2; state.items.some(item => item.name === name); index++) name = `Dibujo ${index}`;
          const layer: DrawingItem = { ...stage, id: crypto.randomUUID(), type: 'drawing', name,
            rot: 0, opacity: 1, visible: true, locked: false, sourceWidth: width, sourceHeight: height,
            strokes: msg.stroke ? [{ ...msg.stroke, rev: rev + 1 }] : [] };
          commit({ t: 'item.upsert', item: layer }, msg.requestId);
        }
      } else if (msg.t === 'timer.add') {
        if (state.items.length >= 500) throw new HttpError(409, 'Límite de 500 elementos alcanzado.');
        commit({ t: 'item.upsert', item: { id: crypto.randomUUID(), type: 'timer', kind: msg.kind,
          name: msg.kind === 'countdown' ? 'Cuenta regresiva' : 'Cronómetro', x: msg.x, y: msg.y, w: 640, h: 140, rot: 0,
          opacity: 1, visible: true, locked: false, ...defaultTextStyle, fontFamily: 'JetBrains Mono', fontSize: 96, align: 'center',
          durationMs: msg.kind === 'countdown' ? 300000 : 0, elapsedMs: 0, running: false, startedAt: null } }, msg.requestId);
      } else if (msg.t === 'timer.control' || msg.t === 'timer.set') {
        const item = state.items.find(i => i.id === msg.id);
        if (!item || item.type !== 'timer') throw new HttpError(400, 'Selecciona un temporizador.');
        if (msg.t === 'timer.set' && item.kind !== 'countdown') throw new HttpError(400, 'La duración solo se configura en una cuenta regresiva.');
        commit({ t: 'item.upsert', item: msg.t === 'timer.control' ? controlTimer(item, msg.action, Date.now())
          : { ...item, durationMs: msg.durationMs, elapsedMs: 0, running: false, startedAt: null } }, msg.requestId);
      } else if (msg.t === 'item.add') {
        if (state.items.length >= 500) throw new HttpError(409, 'Límite de 500 elementos alcanzado.');
        const media = state.media.find(m => m.id === msg.mediaId);
        if (!media) throw new HttpError(404, 'El archivo no está disponible.');
        if (media.mime.startsWith('audio/')) throw new HttpError(400, 'Agrega este archivo desde la sección Música.');
        const base = { id: crypto.randomUUID(), mediaId: media.id, name: media.name,
          x: msg.x, y: msg.y, ...initialMediaSize(state.stage, media), rot: 0,
          opacity: 1, visible: true, locked: false, fit: 'contain' as const };
        const item: Item = media.mime.startsWith('video/')
          ? { ...base, type: 'video', loop: true, muted: true, volume: 1, playing: true, position: 0, startedAt: Date.now() }
          : { ...base, type: media.mime === 'image/gif' ? 'gif' : 'image' };
        commit({ t: 'item.upsert', item }, msg.requestId);
      } else if (msg.t === 'video.control') {
        const item = state.items.find(i => i.id === msg.id);
        if (!item || item.type !== 'video') throw new HttpError(400, 'Selecciona un vídeo para controlar su reproducción.');
        const now = Date.now(), duration = state.media.find(m => m.id === item.mediaId)?.duration ?? 0;
        const position = msg.action === 'restart' ? 0 : videoPosition(item, now, duration);
        const next: VideoItem = { ...item, position: msg.action === 'play' && duration > 0 && position >= duration ? 0 : position,
          playing: msg.action !== 'pause', startedAt: msg.action === 'pause' ? null : now };
        commit({ t: 'item.upsert', item: next }, msg.requestId);
      } else if (msg.t === 'item.reorder') {
        if (msg.ids.length !== state.items.length || new Set(msg.ids).size !== state.items.length
          || msg.ids.some(id => !state.items.some(i => i.id === id))) throw new HttpError(400, 'El orden de capas no es válido.');
        commit(msg, msg.requestId);
      } else {
        const item = state.items.find(i => i.id === msg.id);
        if (!item) throw new HttpError(404, 'El elemento ya no existe.');
        if (msg.t === 'item.remove') commit(msg, msg.requestId);
        else {
          if (item.locked && Object.keys(msg.patch).some(k => ['x', 'y', 'w', 'h', 'rot'].includes(k))) throw new HttpError(409, 'Desbloquea el elemento antes de moverlo.');
          if (msg.t === 'item.preview') this.broadcast({ t: 'preview', id: item.id, patch: msg.patch }, ws);
          else {
            const textFields = Object.keys(defaultTextStyle);
            if (Object.keys(msg.patch).some(k => (textFields.includes(k) && item.type !== 'text' && item.type !== 'timer')
              || (k === 'text' && item.type !== 'text')
              || (['loop', 'muted', 'volume'].includes(k) && item.type !== 'video')
              || (['fill', 'borderColor', 'borderWidth'].includes(k) && item.type !== 'shape')
              || (k === 'fill' && item.type === 'shape' && ['line', 'arrow'].includes(item.shape))
              || (k === 'fit' && !('mediaId' in item)))) {
              throw new HttpError(400, 'Estas propiedades no corresponden al tipo de elemento.');
            }
            let next = { ...item, ...msg.patch } as Item;
            if (item.type === 'video' && next.type === 'video' && msg.patch.loop !== undefined) {
              const now = Date.now(), duration = state.media.find(m => m.id === item.mediaId)?.duration ?? 0;
              next = { ...next, position: videoPosition(item, now, duration), startedAt: item.playing ? now : null };
            }
            commit({ t: 'item.upsert', item: next }, msg.requestId);
          }
        }
      }
    } catch (error) {
      this.send(ws, { t: 'error', code: error instanceof HttpError ? String(error.status) : '500',
        message: error instanceof HttpError ? error.message : 'No se pudo guardar el cambio.', requestId });
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    if (ws.readyState !== WebSocket.CLOSED) ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    const { session, musicPlayer } = ws.deserializeAttachment() as Attachment;
    if (session) {
      this.ctx.storage.sql.exec('DELETE FROM edit_history WHERE session=?', session);
      this.ctx.storage.sql.exec('DELETE FROM clipboard WHERE session=?', session);
    }
    this.presence();
    if (musicPlayer) this.music.playerChanged(ws);
  }
  async webSocketError(ws: WebSocket) {
    ws.close(1011, 'Conexión interrumpida'); this.presence();
    if ((ws.deserializeAttachment() as Attachment).musicPlayer) this.music.playerChanged(ws);
  }

  private async upload(request: Request): Promise<Response> {
    const token = bearer(request);
    if (!token || await sha256(token) !== this.editorHash) throw new HttpError(403, 'Se requiere acceso de editor.');
    const size = Number(request.headers.get('Content-Length'));
    if (!Number.isInteger(size) || size < 1) throw new HttpError(411, 'El archivo debe indicar su tamaño.');
    const contentType = request.headers.get('Content-Type') ?? '';
    const declaredAudio = audioTypes.some(type => type === contentType);
    const declaredVideo = ['video/mp4', 'video/webm'].includes(contentType);
    const maxSize = declaredAudio ? maxAudioBytes : declaredVideo ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
    if (size > maxSize) {
      // Drain without buffering so an in-flight HTTP upload receives the 413
      // response reliably through the local Worker/DO transport.
      await request.body?.pipeTo(new WritableStream());
      throw new HttpError(413, declaredAudio ? 'El audio supera el límite de 50 MB.' : declaredVideo ? 'El vídeo supera el límite de 50 MB.' : 'La imagen o GIF supera el límite de 25 MB.');
    }
    const width = declaredAudio ? 0 : Number(request.headers.get('X-Image-Width'));
    const height = declaredAudio ? 0 : Number(request.headers.get('X-Image-Height'));
    if (!declaredAudio && ![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16384)) throw new HttpError(400, 'Dimensiones no válidas (máximo 16384 px).');
    let name: string;
    try { name = decodeURIComponent(request.headers.get('X-File-Name') ?? 'Imagen').trim().slice(0, 120); }
    catch { throw new HttpError(400, 'Nombre de archivo no válido.'); }
    if (!request.body) throw new HttpError(400, 'Falta el archivo.');
    const reader = request.body.getReader();
    const rejectUpload = async (status: number, message: string): Promise<never> => {
      while (!(await reader.read()).done) { /* Complete the forwarded body without buffering. */ }
      throw new HttpError(status, message);
    };
    const chunks: Uint8Array[] = []; let prefixLength = 0;
    while (prefixLength < 4096) { const next = await reader.read(); if (next.done) break; chunks.push(next.value); prefixLength += next.value.length; }
    const prefix = new Uint8Array(prefixLength); let offset = 0;
    for (const chunk of chunks) { prefix.set(chunk, offset); offset += chunk.length; }
    const mime = declaredAudio ? audioMime(prefix) : mediaMime(prefix);
    if (!mime) return await rejectUpload(415, declaredAudio ? 'Usa un archivo MP3, WAV u OGG válido.' : 'Usa un archivo PNG, JPG, WebP, GIF, MP4 o WebM válido.');
    const isVideo = mime.startsWith('video/');
    if (!isVideo && !declaredAudio && size > MAX_IMAGE_BYTES) {
      return await rejectUpload(413, 'La imagen o GIF supera el límite de 25 MB.');
    }
    const duration = isVideo || declaredAudio ? Number(request.headers.get('X-Media-Duration')) : undefined;
    if (duration !== undefined && (!Number.isFinite(duration) || duration <= 0 || duration > 86400)) {
      return await rejectUpload(400, `${declaredAudio ? 'El audio' : 'El vídeo'} debe tener una duración válida de hasta 24 horas.`);
    }
    this.ctx.storage.sql.exec('DELETE FROM uploads WHERE created_at < ?', Date.now() - 600_000);
    const pending = this.ctx.storage.sql.exec<{ count: number; bytes: number }>('SELECT COUNT(*) AS count, COALESCE(SUM(bytes),0) AS bytes FROM uploads').one();
    if (this.state!.media.length + pending.count >= 500 || this.state!.media.reduce((n, m) => n + m.size, 0) + pending.bytes + size > MAX_ROOM_BYTES) {
      return await rejectUpload(409, 'La biblioteca alcanzó su límite de archivos o espacio.');
    }
    const id = crypto.randomUUID(), r2Key = `rooms/${this.state!.roomId}/${id}`;
    this.ctx.storage.sql.exec('INSERT INTO uploads VALUES (?, ?, ?)', id, size, Date.now());
    try {
      const stream = new FixedLengthStream(size);
      const writer = stream.writable.getWriter();
      const pump = (async () => {
        try {
          await writer.write(prefix);
          while (true) { const next = await reader.read(); if (next.done) break; await writer.write(next.value); }
          await writer.close();
        } catch (error) { await writer.abort(error).catch(() => {}); throw error; }
        finally { await reader.cancel().catch(() => {}); }
      })();
      await Promise.all([this.env.MEDIA.put(r2Key, stream.readable, { httpMetadata: { contentType: mime } }), pump]);
      const media: MediaFile = { id, name: name || 'Archivo', mime, size, width, height, createdAt: Date.now(), ...(duration === undefined ? {} : { duration }) };
      this.commit({ t: 'media.add', media });
      return json(media, 201);
    } catch {
      await this.env.MEDIA.delete(r2Key);
      throw new HttpError(400, 'No se pudo guardar el archivo. Compruébalo e inténtalo de nuevo.');
    } finally { this.ctx.storage.sql.exec('DELETE FROM uploads WHERE id=?', id); }
  }
}
