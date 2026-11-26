import { ArrowRight, Brush, Circle, Eraser, Highlighter, Minus, Pencil, Plus, Square } from 'lucide-react';
import { type BrushStyle, type DrawingBrush, isDrawingBrush, maxBrushWidth } from '../shared/drawing';
import type { DrawingItem, ShapeKind } from '../shared/model';

export type DrawingTool = DrawingBrush | ShapeKind;
export interface DrawingOptions { tool: DrawingTool; style: BrushStyle; layer?: DrawingItem }
const tools = [
  { key: 'pencil', label: 'Lápiz', icon: Pencil }, { key: 'brush', label: 'Pincel', icon: Brush },
  { key: 'marker', label: 'Marcador', icon: Highlighter }, { key: 'eraser', label: 'Borrador', icon: Eraser },
  { key: 'rect', label: 'Dibujar rectángulo', icon: Square }, { key: 'ellipse', label: 'Dibujar círculo', icon: Circle },
  { key: 'line', label: 'Dibujar línea', icon: Minus }, { key: 'arrow', label: 'Dibujar flecha', icon: ArrowRight },
] as const;
const palette = [
  ['Blanco', '#ffffff'], ['Negro', '#000000'], ['Violeta', '#a78bfa'], ['Azul', '#38bdf8'],
  ['Verde', '#4ade80'], ['Amarillo', '#fde047'], ['Naranja', '#fb923c'], ['Rojo', '#f87171'],
];

export function DrawingToolbar({ options, recent, enabled, busy, chooseTool, chooseColor, updateStyle, addLayer }: {
  options: DrawingOptions; recent: string[]; enabled: boolean; busy: boolean;
  chooseTool: (tool: DrawingTool) => void; chooseColor: (color: string) => void;
  updateStyle: (patch: Partial<BrushStyle>) => void; addLayer: () => void;
}) {
  const { tool, style, layer } = options;
  const erasing = tool === 'eraser';
  const layerText = !isDrawingBrush(tool) ? 'Figura en su propia capa'
    : layer ? layer.locked ? `${layer.name} · Bloqueada` : !layer.visible ? `${layer.name} · Oculta` : layer.name
    : erasing ? 'Selecciona un dibujo para borrar' : 'Nueva capa al dibujar';

  return <section className="drawing-toolbar" aria-label="Herramientas de dibujo">
    <div className="drawing-tool-group" role="group" aria-label="Pinceles y figuras">
      {tools.map(({ key, label, icon: Icon }) => <button key={key} type="button" className="icon-button drawing-tool"
        aria-label={label} aria-pressed={key === tool} title={label} onClick={() => chooseTool(key)}><Icon size={16} /></button>)}
    </div>
    <div className="drawing-tool-group drawing-palette" role="group" aria-label="Colores">
      {palette.map(([name, color]) => <button key={color} type="button" className="drawing-swatch" style={{ backgroundColor: color }}
        aria-label={name} aria-pressed={style.color === color} title={name} onClick={() => chooseColor(color)} disabled={erasing} />)}
      <input type="color" className="drawing-color" aria-label="Color personalizado" title="Color personalizado" value={style.color}
        onChange={event => chooseColor(event.target.value)} disabled={erasing} />
      {recent.filter(color => !palette.some(([, preset]) => preset === color)).map(color =>
        <button key={color} type="button" className="drawing-swatch" style={{ backgroundColor: color }}
          aria-label={`Color reciente ${color}`} aria-pressed={style.color === color} title={color} onClick={() => chooseColor(color)} disabled={erasing} />)}
    </div>
    <div className="drawing-tool-group drawing-settings">
      <label>Grosor <input type="range" min={1} max={maxBrushWidth} value={style.width}
        onChange={event => updateStyle({ width: Number(event.target.value) })} /> <output>{style.width} px</output></label>
      <label>Opacidad <input type="range" min={5} max={100} value={Math.round(style.opacity * 100)} disabled={erasing}
        onChange={event => updateStyle({ opacity: Number(event.target.value) / 100 })} /> <output>{Math.round(style.opacity * 100)}%</output></label>
    </div>
    <div className="drawing-tool-group drawing-layer-controls">
      <span title={layerText}>{layerText}</span>
      <button className="secondary-button" type="button" disabled={!enabled || busy} onClick={addLayer}><Plus size={13} /> Nueva capa</button>
    </div>
  </section>;
}
