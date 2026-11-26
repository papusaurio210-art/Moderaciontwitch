import type { ShapeKind, ShapeStyle } from './model';

export const drawingBrushes = ['pencil', 'brush', 'marker', 'eraser'] as const;
export type DrawingBrush = typeof drawingBrushes[number];
export function isDrawingBrush(tool: DrawingBrush | ShapeKind): tool is DrawingBrush {
  return drawingBrushes.some(brush => brush === tool);
}
export type DrawingPoint = [x: number, y: number];
export interface BrushStyle { brush: DrawingBrush; color: string; width: number; opacity: number }
export interface DrawingStroke extends BrushStyle { points: DrawingPoint[] }
export interface SavedStroke extends DrawingStroke { rev: number }

export const maxStrokePoints = 1024;
export const maxBrushWidth = 64;
export const maxDrawingLayers = 24;
export const maxDrawingBytes = 400_000;

export function shapeFromDrag(shape: ShapeKind, start: DrawingPoint, end: DrawingPoint, style: Pick<BrushStyle, 'color' | 'width' | 'opacity'>) {
  const [x, y] = start;
  const [endX, endY] = end;
  const dx = endX - x, dy = endY - y;
  const length = Math.hypot(dx, dy);
  if (length < 2) return null;

  const appearance: ShapeStyle & { opacity: number } = {
    fill: null, borderColor: style.color, borderWidth: style.width, opacity: style.opacity,
  };
  if (shape === 'rect' || shape === 'ellipse') {
    return { ...appearance, x: Math.min(x, endX), y: Math.min(y, endY),
      w: Math.max(1, Math.abs(dx)), h: Math.max(1, Math.abs(dy)), rot: 0 };
  }

  const w = length + style.width;
  const h = shape === 'arrow' ? Math.max(32, style.width * 4) : style.width * 2;
  return { ...appearance, x: (x + endX - w) / 2, y: (y + endY - h) / 2,
    w, h, rot: Math.atan2(dy, dx) * 180 / Math.PI };
}
