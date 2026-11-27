import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Brush, Check, CheckCheck, ChevronDown, Copy, ExternalLink, Eye, EyeOff, Grid2X2, Hand,
  Image as ImageIcon, ImagePlus, Keyboard, Layers, Link, LoaderCircle, LockKeyhole, Maximize, Minus,
  MousePointer2, Music2, PanelRight, Plus, Settings2, Trash2, UnlockKeyhole, Upload, X, Type, Square, Circle, ArrowRight, Hourglass, Timer, Undo2, Redo2, Magnet, ClipboardPaste, Users } from 'lucide-react';
import { clamp, shapeDefaults, type ItemPatch, type ShapeKind, type TimerKind, type Stage } from '../shared/model';
import { initialMediaSize, occupiedBounds, uploadPlacement } from '../shared/canvas-geometry';
import { viewerKeyFromEditor } from '../shared/keys';
import { isDrawingBrush, type BrushStyle, type DrawingBrush } from '../shared/drawing';
import { Brand, ConnectionBadge, ViewerCount, ItemIcon } from './components';
import { Canvas, type View } from './Canvas';
import type { RoomConnection } from './useRoom';
import { NumberField, NameField, TextProperties, VideoProperties, ShapeProperties } from './Properties';
import { TimerProperties } from './TimerProperties';
import { StageSettings } from './StageSettings';
import { DrawingToolbar, type DrawingTool } from './DrawingToolbar';
import { SelectionTools } from './SelectionTools';
import { Library } from './Library';
import { SaveCurrentChannel } from './Channels';
import { inspectFile } from './media';
import { MusicPanel } from './MusicPanel';

function Tool({ label, active, onClick, children, disabled }: { label: string; active?: boolean; onClick: () => void; children: ReactNode; disabled?: boolean }) {
  return <button className={`icon-button ${active ? 'active' : ''}`} aria-label={label} aria-pressed={active} title={label} onClick={onClick} disabled={disabled}>{children}</button>;
}

const brushWidths: Record<DrawingBrush, number> = { pencil: 2, brush: 10, marker: 24, eraser: 24 };
const drawingColorStorage = 'overlay-studio:drawing-colors';

function loadDrawingColors(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(drawingColorStorage) ?? '[]');
    return Array.isArray(stored) ? stored.filter((value): value is string => typeof value === 'string' && /^#[\da-f]{6}$/i.test(value)).slice(0, 6) : [];
  } catch { return []; }
}

export function Panel({ room, editorKey }: { room: RoomConnection; editorKey: string }) {
  const state = room.state!;
  const stateRef = useRef(state); stateRef.current = state;
  const [selection, setSelection] = useState<string[]>([]);
  const selectedIds = selection.filter(id => state.items.some(i => i.id === id));
  const selectedId = selectedIds.length === 1 ? selectedIds[0] : null;
  const selectedItems = room.rendered.filter(i => selectedIds.includes(i.id));
  const select = (id: string, toggle = false) => setSelection(current => toggle ? current.includes(id) ? current.filter(i => i !== id) : [...current, id] : [id]);
  const [tab, setTab] = useState<'library' | 'layers'>('library');
  const [snap, setSnap] = useState(true);
  const [stageSettings, setStageSettings] = useState(false);
  const [grid, setGrid] = useState(true);
  const [hand, setHand] = useState(false);
  const [drawing, setDrawing] = useState(false);
  const [musicOpen, setMusicOpen] = useState(false);
  const [drawingTool, setDrawingTool] = useState<DrawingTool>('brush');
  const [brush, setBrush] = useState<BrushStyle>({ brush: 'brush', color: '#a78bfa', width: 10, opacity: 1 });
  const [recentColors, setRecentColors] = useState(loadDrawingColors);
  const [view, setView] = useState<View>({ x: 0, y: 0, zoom: .4 });
  const [fitSignal, setFitSignal] = useState(0);
  const [revealUpload, setRevealUpload] = useState<Stage | null>(null);
  const [viewerKey, setViewerKey] = useState('');
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState('');
  const [help, setHelp] = useState(false);
  const [links, setLinks] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const enabled = room.status === 'connected' && room.role === 'editor';
  const selected = room.rendered.find(i => i.id === selectedId);
  const drawingOptions = { tool: drawingTool, style: brush, layer: selected?.type === 'drawing' ? selected : undefined };
  const media = selected && 'mediaId' in selected ? state.media.find(m => m.id === selected.mediaId) : null;
  const overlayUrl = viewerKey ? `${location.origin}/overlay/${state.roomId}?k=${viewerKey}` : '';
  const editUrl = `${location.origin}/panel/${state.roomId}#key=${editorKey}`;

  useEffect(() => { void viewerKeyFromEditor(editorKey).then(setViewerKey); }, [editorKey]);
  useEffect(() => { if (room.lastAddedIds.length) setSelection(room.lastAddedIds); }, [room.lastAddedIds]);
  useEffect(() => { if (room.clipboardCopied) setNotice('Selección copiada. Puedes pegarla en este panel.'); }, [room.clipboardCopied]);
  useEffect(() => {
    try { localStorage.setItem(drawingColorStorage, JSON.stringify(recentColors)); }
    catch { /* Colors remain available while the editor is open. */ }
  }, [recentColors]);
  useEffect(() => { document.title = `${state.name} · Overlay Studio`; }, [state.name]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 3200); return () => clearTimeout(timer); }, [notice]);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (musicOpen || document.querySelector('[role=dialog]') || /INPUT|TEXTAREA|SELECT/.test((event.target as HTMLElement).tagName) || help || links || stageSettings) return;
      if ((event.ctrlKey || event.metaKey) && event.key === '0') { event.preventDefault(); setFitSignal(n => n + 1); }
      if (event.key === 'Escape') { if (drawing) setDrawing(false); else setSelection([]); }
      if (!enabled) return;
      const modifier = event.ctrlKey || event.metaKey, key = event.key.toLowerCase();
      if (modifier && key === 'a') { event.preventDefault(); setSelection(state.items.map(i => i.id)); return; }
      if (modifier && (key === 'z' || key === 'y')) {
        event.preventDefault(); const redo = key === 'y' || event.shiftKey;
        if (!room.pending && room.history[redo ? 'redo' : 'undo']) room.send({ t: redo ? 'history.redo' : 'history.undo' });
        return;
      }
      if (modifier && key === 'v') { event.preventDefault(); if (!room.pending && room.clipboardCount) room.send({ t: 'clipboard.paste' }); return; }
      if (!selectedIds.length || room.pending) return;
      if (modifier && key === 'c') { event.preventDefault(); room.send({ t: 'clipboard.copy', ids: selectedIds }); return; }
      if (modifier && key === 'd') { event.preventDefault(); room.send({ t: 'items.duplicate', ids: selectedIds }); return; }
      if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); room.send({ t: 'items.remove', ids: selectedIds }); }
      if (!selectedItems.some(i => i.locked) && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
        event.preventDefault(); const d = event.shiftKey ? 10 : 1;
        room.send({ t: 'items.move', ids: selectedIds,
          dx: event.key === 'ArrowRight' ? d : event.key === 'ArrowLeft' ? -d : 0,
          dy: event.key === 'ArrowDown' ? d : event.key === 'ArrowUp' ? -d : 0,
        });
      }
    };
    window.addEventListener('keydown', keydown); return () => window.removeEventListener('keydown', keydown);
  }, [selection, state.items, enabled, room.send, room.pending, room.history, room.clipboardCount, help, links, stageSettings, drawing, musicOpen]);

  async function upload(files: FileList | File[], at?: { x: number; y: number }) {
    if (!enabled || uploading) return;
    setUploading(true); room.setError('');
    const reserved: Stage[] = [];
    try {
      for (const file of Array.from(files)) {
        const size = await inspectFile(file);
        const response = await fetch(`/api/rooms/${state.roomId}/media`, { method: 'POST', headers: {
          Authorization: `Bearer ${editorKey}`, 'Content-Type': size.mime,
          'X-File-Name': encodeURIComponent(file.name), 'X-Image-Width': String(size.width), 'X-Image-Height': String(size.height),
          ...(size.duration === undefined ? {} : { 'X-Media-Duration': String(size.duration) }),
        }, body: file });
        const result = await response.json() as { id: string; error?: string };
        if (!response.ok) throw new Error(result.error || 'No se pudo subir el archivo.');
        const current = stateRef.current;
        const position = uploadPlacement(current.stage, initialMediaSize(current.stage, size), [...occupiedBounds(current.items), ...reserved], at);
        if (room.send({ t: 'item.add', mediaId: result.id, x: position.x, y: position.y })) {
          reserved.push(position);
          const x = Math.min(...reserved.map(box => box.x)), y = Math.min(...reserved.map(box => box.y));
          setRevealUpload({ x, y, w: Math.max(...reserved.map(box => box.x + box.w)) - x,
            h: Math.max(...reserved.map(box => box.y + box.h)) - y });
          setNotice('Archivo añadido fuera del escenario. Arrástralo dentro para mostrarlo en el directo.');
        }
      }
    } catch (error) { room.setError(error instanceof Error ? error.message : 'No se pudo subir el archivo.'); }
    finally { setUploading(false); if (fileInput.current) fileInput.current.value = ''; }
  }
  async function copy(text: string, message: string) {
    try { await navigator.clipboard.writeText(text); setNotice(message); }
    catch { setLinks(true); setNotice('Selecciona y copia el enlace desde esta ventana.'); }
  }
  const save = (patch: ItemPatch) => { if (selected) room.send({ t: 'item.patch', id: selected.id, patch }); };
  function reorder(direction: -1 | 1) {
    const ids = state.items.map(i => i.id), from = ids.indexOf(selectedId!);
    const to = clamp(from + direction, 0, ids.length - 1);
    if (from === to || from < 0) return;
    [ids[from], ids[to]] = [ids[to], ids[from]];
    room.send({ t: 'item.reorder', ids });
  }
  function addTimer(kind: TimerKind) {
    setHand(false); setDrawing(false);
    room.send({ t: 'timer.add', kind, x: state.stage.x + (state.stage.w - 640) / 2, y: state.stage.y + (state.stage.h - 140) / 2 });
  }
  function addShape(shape: ShapeKind) {
    const size = shapeDefaults[shape];
    setHand(false); setDrawing(false);
    room.send({ t: 'shape.add', shape, x: state.stage.x + (state.stage.w - size.w) / 2, y: state.stage.y + (state.stage.h - size.h) / 2 });
  }
  function chooseDrawingTool(tool: DrawingTool) {
    if (tool === drawingTool) return;
    setDrawingTool(tool);
    const brush = isDrawingBrush(tool) ? tool : 'brush';
    setBrush(style => ({ ...style, width: isDrawingBrush(tool) ? brushWidths[tool] : 6, brush }));
  }
  function chooseColor(color: string) {
    setBrush(style => ({ ...style, color }));
    setRecentColors(colors => [color, ...colors.filter(value => value !== color)].slice(0, 6));
  }
  function zoomBy(factor: number) { setView(v => ({ ...v, zoom: clamp(v.zoom * factor, .08, 2) })); }

  return <div className="studio">
    <header className="studio-header"><div className="studio-identity"><Brand compact /><span className="header-divider" /><div className="room-title"><strong>{state.name}</strong><span>Estudio de overlays</span></div><button className="resolution-tag stage-button" aria-label="Tamaño del escenario" title="Cambiar tamaño del escenario" onClick={() => setStageSettings(true)} disabled={!enabled}>{state.stage.w} × {state.stage.h}</button></div>
      <div className="header-status"><ConnectionBadge status={room.status} /><ViewerCount count={room.presence.viewers} /></div>
      <div className="header-actions"><button className="secondary-button overlay-preview" onClick={() => window.open(`${overlayUrl}&preview=1`, '_blank', 'noopener,noreferrer')} disabled={!viewerKey}><ExternalLink size={14} />Ver overlay</button>
        <button className="primary-button" onClick={() => void copy(overlayUrl, 'Enlace del overlay copiado')} disabled={!viewerKey}><Copy size={14} /><span>Copiar enlace OBS</span></button>
        <Tool label="Enlaces del estudio" onClick={() => setLinks(true)}><ChevronDown size={16} /></Tool></div>
    </header>
    <div className="studio-body">
      <nav className="tool-rail" aria-label="Herramientas"><Tool label="Seleccionar" active={!musicOpen && !hand && !drawing} onClick={() => { setMusicOpen(false); setHand(false); setDrawing(false); }}><MousePointer2 size={20} /></Tool>
        <Tool label="Música" active={musicOpen} onClick={() => setMusicOpen(value => !value)}><Music2 size={20} /></Tool>
        {!musicOpen && <>
        <Tool label="Mover lienzo" active={hand} onClick={() => { setHand(true); setDrawing(false); }}><Hand size={20} /></Tool>
        <Tool label="Dibujar" active={drawing} disabled={!enabled} onClick={() => { setHand(false); setDrawing(value => !value); setTab('layers'); }}><Brush size={20} /></Tool>
        <span className="rail-divider" />
        <Tool label="Añadir archivo" onClick={() => fileInput.current?.click()} disabled={!enabled || uploading}><ImagePlus size={21} /></Tool>
        <Tool label="Añadir texto" onClick={() => room.send({ t: 'text.add', x: 120, y: 120 })} disabled={!enabled}><Type size={21} /></Tool>
        <span className="rail-divider" />
        <Tool label="Añadir rectángulo" onClick={() => addShape('rect')} disabled={!enabled}><Square size={20} /></Tool>
        <Tool label="Añadir círculo" onClick={() => addShape('ellipse')} disabled={!enabled}><Circle size={20} /></Tool>
        <Tool label="Añadir línea" onClick={() => addShape('line')} disabled={!enabled}><Minus size={20} /></Tool>
        <Tool label="Añadir flecha" onClick={() => addShape('arrow')} disabled={!enabled}><ArrowRight size={20} /></Tool>
        <span className="rail-divider" />
        <Tool label="Añadir cuenta regresiva" onClick={() => addTimer('countdown')} disabled={!enabled}><Hourglass size={20} /></Tool>
        <Tool label="Añadir cronómetro" onClick={() => addTimer('stopwatch')} disabled={!enabled}><Timer size={20} /></Tool>
        </>}
        <div className="rail-bottom"><a className="icon-button" href="/" target="_blank" rel="noopener noreferrer" aria-label="Mis canales" title="Mis canales (otra pestaña)"><Users size={19} /></a><SaveCurrentChannel roomId={state.roomId} editorKey={editorKey} name={state.name} enabled={enabled} /><Tool label="Atajos de teclado" onClick={() => setHelp(true)}><Keyboard size={19} /></Tool></div>
      </nav>
      {musicOpen ? <MusicPanel room={room} editorKey={editorKey} /> : <>
      <aside className="library-panel"><div className="sidebar-tabs" role="tablist" aria-label="Contenido del estudio">
        <button role="tab" aria-selected={tab === 'library'} className={tab === 'library' ? 'selected' : ''} onClick={() => setTab('library')}><ImageIcon size={15} />Biblioteca</button>
        <button role="tab" aria-selected={tab === 'layers'} className={tab === 'layers' ? 'selected' : ''} onClick={() => setTab('layers')}><Layers size={15} />Capas<span className="count">{state.items.length}</span></button>
      </div>
        <Library room={room} hidden={tab !== 'library'} selectedMediaId={media?.id} uploading={uploading} chooseFile={() => fileInput.current?.click()} />
        {tab === 'layers' && <><div className="library-subtitle"><span>ORDEN DEL ESCENARIO</span><span>{state.items.length} elementos</span></div><div className="layers-list">
          {[...state.items].reverse().map(item => <div className={`layer-row ${selectedIds.includes(item.id) ? 'selected' : ''}`} key={item.id}>
            <button className="layer-select" onClick={e => select(item.id, e.shiftKey || e.ctrlKey || e.metaKey)}><ItemIcon item={item} size={15} /><span>{item.name}</span></button>
            <button aria-label={`${item.visible ? 'Ocultar' : 'Mostrar'} ${item.name}`} disabled={!enabled} onClick={() => room.send({ t: 'item.patch', id: item.id, patch: { visible: !item.visible } })}>{item.visible ? <Eye size={13} /> : <EyeOff size={13} />}</button>
            <button aria-label={`${item.locked ? 'Desbloquear' : 'Bloquear'} ${item.name}`} disabled={!enabled} onClick={() => room.send({ t: 'item.patch', id: item.id, patch: { locked: !item.locked } })}>{item.locked ? <LockKeyhole size={13} /> : <UnlockKeyhole size={13} />}</button>
          </div>)}
          {!state.items.length && <div className="empty-library"><Layers size={25} /><strong>Todo en su sitio</strong><p>Los elementos que añadas aparecerán en esta lista.</p></div>}
        </div><p className="layers-help">Shift + clic para seleccionar varias. Las capas superiores se dibujan al frente.</p></>}
      </aside>
      <main className="workspace"><div className="canvas-toolbar"><div className="workspace-label"><Layers size={14} /><span>Escenario principal</span><Tool label="Configurar escenario" onClick={() => setStageSettings(true)} disabled={!enabled}><Settings2 size={14} /></Tool></div>
        <div className="canvas-controls"><Tool label="Deshacer" onClick={() => room.send({ t: 'history.undo' })} disabled={!enabled || !!room.pending || !room.history.undo}><Undo2 size={15} /></Tool><Tool label="Rehacer" onClick={() => room.send({ t: 'history.redo' })} disabled={!enabled || !!room.pending || !room.history.redo}><Redo2 size={15} /></Tool><span className="toolbar-divider" /><Tool label="Copiar selección" onClick={() => room.send({ t: 'clipboard.copy', ids: selectedIds })} disabled={!enabled || !!room.pending || !selectedIds.length}><Copy size={15} /></Tool><Tool label="Pegar elementos" onClick={() => room.send({ t: 'clipboard.paste' })} disabled={!enabled || !!room.pending || !room.clipboardCount}><ClipboardPaste size={15} /></Tool><Tool label="Ajuste magnético" active={snap} onClick={() => setSnap(value => !value)}><Magnet size={15} /></Tool><Tool label="Mostrar cuadrícula" active={grid} onClick={() => setGrid(g => !g)}><Grid2X2 size={15} /></Tool><span className="toolbar-divider" />
          <Tool label="Alejar" onClick={() => zoomBy(1 / 1.2)}><Minus size={14} /></Tool><span className="zoom-value">{Math.round(view.zoom * 100)}%</span><Tool label="Acercar" onClick={() => zoomBy(1.2)}><Plus size={14} /></Tool>
          <button className="fit-button" title="Ajustar al escenario (Ctrl+0)" onClick={() => setFitSignal(n => n + 1)}><Maximize size={13} /><span>Ajustar</span></button></div>
      </div>
        {drawing && <DrawingToolbar options={drawingOptions} recent={recentColors} enabled={enabled} busy={!!room.pending}
          chooseTool={chooseDrawingTool} chooseColor={chooseColor} updateStyle={patch => setBrush(style => ({ ...style, ...patch }))}
          addLayer={() => room.send({ t: 'drawing.add' })} />}
        <Canvas room={room} selectedIds={selectedIds} setSelection={setSelection} view={view} setView={setView} grid={grid} snap={snap} hand={hand} fitSignal={fitSignal} drawing={drawing ? drawingOptions : null} revealUpload={revealUpload} upload={(files, at) => void upload(files, at)} chooseFile={() => fileInput.current?.click()} />
        <footer className="canvas-footer"><span className={`save-state ${room.pending || room.status !== 'connected' ? 'pending' : ''}`}>{room.pending ? <LoaderCircle className="spin" size={13} /> : <CheckCheck size={14} />}
          {room.status !== 'connected' ? 'Esperando conexión' : room.pending ? 'Guardando cambios…' : room.isPreviewing ? 'Editando en vivo…' : 'Cambios guardados'}</span>
          <span>{state.items.length} {state.items.length === 1 ? 'elemento' : 'elementos'}<i />{state.stage.w} × {state.stage.h}<span className="footer-transparent"><i />Fondo transparente</span></span></footer>
      </main>
      <aside className="properties-panel"><div className="properties-heading"><span><span className="purple-dot" />PROPIEDADES</span><Settings2 size={15} /></div>
        {selected ? <fieldset className="properties-content" disabled={!enabled}>
          <div className="selected-type"><span><ItemIcon item={selected} />{selected.type === 'shape' ? shapeDefaults[selected.shape].name : selected.type === 'timer' ? selected.kind === 'countdown' ? 'Cuenta regresiva' : 'Cronómetro' : { image: 'Imagen', gif: 'GIF animado', video: 'Vídeo', text: 'Texto', drawing: 'Dibujo' }[selected.type]}</span><div><Tool label={selected.visible ? 'Ocultar elemento' : 'Mostrar elemento'} onClick={() => save({ visible: !selected.visible })}>{selected.visible ? <Eye size={15} /> : <EyeOff size={15} />}</Tool>
            <Tool label={selected.locked ? 'Desbloquear elemento' : 'Bloquear elemento'} active={selected.locked} onClick={() => save({ locked: !selected.locked })}>{selected.locked ? <LockKeyhole size={14} /> : <UnlockKeyhole size={14} />}</Tool></div></div>
          <SelectionTools items={selectedItems} room={room} />
          <NameField key={`name:${selected.id}`} item={selected} save={save} />
          {selected.type === 'shape' && <ShapeProperties key={`shape:${selected.id}`} item={selected} save={save} />}
          {selected.type === 'timer' && <TimerProperties key={`timer:${selected.id}`} item={selected} send={room.send} serverOffset={room.serverOffset} />}
          {(selected.type === 'text' || selected.type === 'timer') && <TextProperties key={`text:${selected.id}`} item={selected} save={save} />}
          {selected.type === 'video' && <VideoProperties item={selected} save={save} send={room.send} duration={media?.duration} serverOffset={room.serverOffset} pending={room.pending} />}
          {'mediaId' in selected && <label className="property-label media-fit">AJUSTE<select aria-label="Ajuste del archivo" value={selected.fit ?? 'contain'} onChange={e => save({ fit: e.target.value as 'contain' | 'cover' | 'fill' })}><option value="contain">Contener</option><option value="cover">Cubrir</option><option value="fill">Estirar</option></select></label>}
          <section className="property-section"><h3>Transformación<span>PX</span></h3><div className="number-grid">
            <NumberField label="X" value={selected.x} min={-100000} max={100000} onSave={x => save({ x })} disabled={selected.locked} />
            <NumberField label="Y" value={selected.y} min={-100000} max={100000} onSave={y => save({ y })} disabled={selected.locked} />
            <NumberField label="Ancho" value={selected.w} min={1} max={16384} onSave={w => save({ w })} disabled={selected.locked} />
            <NumberField label="Alto" value={selected.h} min={1} max={16384} onSave={h => save({ h })} disabled={selected.locked} />
          </div><NumberField label="Rotación" value={selected.rot} min={-360} max={360} suffix="°" onSave={rot => save({ rot })} disabled={selected.locked} /></section>
          <section className="property-section"><h3>Opacidad<span>{Math.round(selected.opacity * 100)}%</span></h3><NumberField label="Opacidad" value={selected.opacity * 100} min={0} max={100} suffix="%" onSave={opacity => save({ opacity: opacity / 100 })} /></section>
          <section className="property-section"><h3>Orden de capa<span>{state.items.findIndex(i => i.id === selected.id) + 1} / {state.items.length}</span></h3><div className="layer-order"><button className="secondary-button" onClick={() => reorder(1)} disabled={state.items.at(-1)?.id === selected.id}><ArrowUp size={14} />Adelante</button><button className="secondary-button" onClick={() => reorder(-1)} disabled={state.items[0]?.id === selected.id}><ArrowDown size={14} />Atrás</button></div></section>
          {media && <section className="source-info"><span>ARCHIVO ORIGINAL</span><strong title={media.name}>{media.name}</strong><small>{media.width} × {media.height} · {(media.size / 1024).toFixed(0)} KB</small></section>}
          <button className="delete-button" onClick={() => room.send({ t: 'item.remove', id: selected.id })}><Trash2 size={14} />Eliminar del escenario</button>
        </fieldset> : selectedItems.length > 1 ? <fieldset className="properties-content" disabled={!enabled}>
          <div className="selected-type"><span>{selectedItems.length} elementos seleccionados</span></div>
          <SelectionTools items={selectedItems} room={room} />
          <p className="property-note">Arrastra cualquiera de los elementos seleccionados para mover el grupo. Shift + clic agrega o quita elementos.</p>
          <button className="delete-button" disabled={!!room.pending} onClick={() => room.send({ t: 'items.remove', ids: selectedIds })}><Trash2 size={14} />Eliminar selección</button>
        </fieldset> : <div className="empty-properties"><span className="property-illustration"><MousePointer2 size={29} strokeWidth={1.2} /></span><h3>Cada detalle cuenta</h3><p>Selecciona un elemento para ajustar su posición, tamaño y apariencia.</p><div className="property-tips"><span><MousePointer2 size={14} />Clic para seleccionar</span><span><Maximize size={14} />Arrastra para transformar</span><span><Layers size={14} />Organiza desde Capas</span></div></div>}
        <div className="properties-footer"><PanelRight size={13} /><span>Lo que diseñas, en tu directo.</span></div>
      </aside>
      </>}
    </div>
    <input ref={fileInput} type="file" accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/webm,.mp4,.webm,.gif" multiple hidden aria-label="Subir archivos" onChange={e => e.target.files && void upload(e.target.files)} />
    {room.error && <div className="toast error-toast" role="alert"><span>{room.error}</span><button aria-label="Cerrar aviso" onClick={() => room.setError('')}><X size={15} /></button></div>}
    {notice && <div className="toast" role="status"><Check size={16} /><span>{notice}</span></div>}
    {stageSettings && <StageSettings room={room} close={() => setStageSettings(false)} />}
    {help && <div className="modal-backdrop" onMouseDown={() => setHelp(false)}><section className="modal" role="dialog" aria-modal="true" aria-label="Atajos de teclado" onMouseDown={e => e.stopPropagation()}><button className="modal-close" aria-label="Cerrar" onClick={() => setHelp(false)}><X size={18} /></button><Keyboard className="modal-icon" /><h2>Un poco más de control</h2><p>Pequeños atajos para grandes directos.</p>
      <dl className="shortcuts"><dt>Mover el lienzo</dt><dd>Espacio + arrastrar</dd><dt>Acercar o alejar</dt><dd>Rueda del ratón</dd><dt>Ajustar escenario</dt><dd>Ctrl / ⌘ + 0</dd><dt>Selección múltiple</dt><dd>Shift + clic · arrastrar un recuadro</dd><dt>Seleccionar todo</dt><dd>Ctrl / ⌘ + A</dd><dt>Copiar / pegar en este panel</dt><dd>Ctrl / ⌘ + C · V</dd><dt>Ignorar ajuste magnético</dt><dd>Alt + arrastrar</dd><dt>Duplicar selección</dt><dd>Ctrl / ⌘ + D</dd><dt>Deshacer / rehacer</dt><dd>Ctrl / ⌘ + Z · Shift + Z</dd><dt>Mover selección</dt><dd>Flechas · Shift: 10 px</dd><dt>Eliminar elemento</dt><dd>Supr / Retroceso</dd><dt>Redimensionar libremente</dt><dd>Shift + manija</dd><dt>Rotar en pasos de 15°</dt><dd>Shift + rotación</dd><dt>Quitar selección</dt><dd>Esc</dd></dl></section></div>}
    {links && <div className="modal-backdrop" onMouseDown={() => setLinks(false)}><section className="modal links-modal" role="dialog" aria-modal="true" aria-label="Enlaces del estudio" onMouseDown={e => e.stopPropagation()}><button className="modal-close" aria-label="Cerrar" onClick={() => setLinks(false)}><X size={18} /></button><Link className="modal-icon" /><h2>Conecta tu estudio</h2><p>Guarda estos enlaces para volver a tu sala.</p>
      <label>Overlay para OBS<span className="link-description">Añade una fuente de navegador de {state.stage.w} × {state.stage.h}.</span><input readOnly value={overlayUrl} onFocus={e => e.currentTarget.select()} /></label><button className="secondary-button" onClick={() => void copy(overlayUrl, 'Enlace del overlay copiado')}><Copy size={14} />Copiar enlace de visualización</button>
      <label>Panel de edición<span className="link-description">Comparte este enlace solo con quienes puedan editar.</span><input readOnly value={editUrl} onFocus={e => e.currentTarget.select()} /></label><button className="secondary-button" onClick={() => void copy(editUrl, 'Enlace del panel copiado')}><Copy size={14} />Copiar enlace de edición</button>
    </section></div>}
  </div>;
}
