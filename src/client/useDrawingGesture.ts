import { useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { isDrawingBrush, maxStrokePoints, shapeFromDrag, type BrushStyle,
  type DrawingPoint, type DrawingStroke } from '../shared/drawing';
import { clamp, shapeDefaults, type DrawingItem, type ShapeItem, type ShapeKind, type Stage } from '../shared/model';
import type { View } from './Canvas';
import type { DrawingOptions } from './DrawingToolbar';
import type { RoomConnection } from './useRoom';

type Draft = { type: 'stroke'; layerId?: string; bounds: Stage; stroke: DrawingStroke } | { type: 'shape'; item: ShapeItem };
interface Gesture {
  pointerId: number; view: View; stage: Stage; rect: DOMRect; style: BrushStyle;
  layer?: DrawingItem; shape?: ShapeKind; start: DrawingPoint; end: DrawingPoint;
  points: DrawingPoint[]; spacing: number;
}

function worldPoint(clientX: number, clientY: number, rect: DOMRect, view: View): DrawingPoint {
  return [(clientX - rect.left - view.x) / view.zoom, (clientY - rect.top - view.y) / view.zoom];
}

function layerPoint([x, y]: DrawingPoint, stage: Stage, layer?: DrawingItem): DrawingPoint {
  if (!layer) return [x - stage.x, y - stage.y];
  const angle = -layer.rot * Math.PI / 180;
  const dx = x - layer.x - layer.w / 2, dy = y - layer.y - layer.h / 2;
  return [(dx * Math.cos(angle) - dy * Math.sin(angle) + layer.w / 2) * layer.sourceWidth / layer.w,
    (dx * Math.sin(angle) + dy * Math.cos(angle) + layer.h / 2) * layer.sourceHeight / layer.h];
}

function preview(gesture: Gesture): Draft | null {
  const { shape, start, end, style, layer, stage, points } = gesture;
  if (shape) {
    const geometry = shapeFromDrag(shape, start, end, style);
    return geometry ? { type: 'shape', item: { ...geometry, id: '', name: shapeDefaults[shape].name, type: 'shape',
      shape, visible: true, locked: false } } : null;
  }
  return { type: 'stroke', bounds: stage, layerId: layer?.id, stroke: { ...style, points: [...points] } };
}

export function useDrawingGesture(options: DrawingOptions | null, room: RoomConnection, stage: Stage, view: View) {
  const active = useRef<Gesture | null>(null);
  const frame = useRef(0);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [awaitingSave, setAwaitingSave] = useState(false);
  const connected = room.status === 'connected' && room.role === 'editor';
  const enabled = connected && !!options;

  useLayoutEffect(() => {
    if (enabled) return;
    active.current = null;
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    setDraft(null);
    setAwaitingSave(false);
  }, [enabled]);
  useLayoutEffect(() => () => cancelAnimationFrame(frame.current), []);

  useLayoutEffect(() => {
    if (awaitingSave && (!room.pending || !connected)) {
      setDraft(null);
      setAwaitingSave(false);
    }
  }, [awaitingSave, connected, room.pending]);

  function start(event: ReactPointerEvent<HTMLDivElement>) {
    if (!options || !enabled || room.pending || active.current || event.button !== 0 || !event.isPrimary) return;
    const { tool, layer, style } = options;
    const shape = isDrawingBrush(tool) ? undefined : tool;
    const target = shape ? undefined : layer;
    if (target?.locked || target?.visible === false || (tool === 'eraser' && !target)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const world = worldPoint(event.clientX, event.clientY, rect, view);
    const [x, y] = world;
    if (x < stage.x || y < stage.y || x > stage.x + stage.w || y > stage.y + stage.h) return;
    const [px, py] = layerPoint(world, stage, target);
    if (!shape && (px < 0 || py < 0 || px > (target?.sourceWidth ?? stage.w) || py > (target?.sourceHeight ?? stage.h))) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = { pointerId: event.pointerId, view, stage, rect, style, layer: target, shape,
      start: world, end: world, points: [[Math.round(px), Math.round(py)]], spacing: 1 };
    setDraft(preview(active.current));
  }

  function sample(gesture: Gesture, event: PointerEvent, final = false) {
    const { layer, points } = gesture;
    const { x, y, w, h } = gesture.stage;
    const [worldX, worldY] = worldPoint(event.clientX, event.clientY, gesture.rect, gesture.view);
    gesture.end = [clamp(worldX, x, x + w), clamp(worldY, y, y + h)];
    if (gesture.shape) return;
    const [localX, localY] = layerPoint(gesture.end, gesture.stage, layer);
    const px = Math.round(clamp(localX, 0, layer?.sourceWidth ?? w));
    const py = Math.round(clamp(localY, 0, layer?.sourceHeight ?? h));
    const [lastX, lastY] = points[points.length - 1];
    const distance = Math.hypot(px - lastX, py - lastY);
    if (!distance || (!final && distance < gesture.spacing)) return;
    if (points.length >= maxStrokePoints) {
      gesture.points = points.filter((_, index) => index % 2 === 0);
      gesture.spacing *= 2;
    }
    gesture.points.push([px, py]);
  }

  function move(event: ReactPointerEvent<HTMLDivElement>) {
    const gesture = active.current;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    for (const coalesced of event.nativeEvent.getCoalescedEvents?.() ?? []) sample(gesture, coalesced);
    sample(gesture, event.nativeEvent);
    if (!frame.current) frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      if (active.current) setDraft(preview(active.current));
    });
  }

  function end(event: ReactPointerEvent<HTMLDivElement>, canceled = false) {
    const gesture = active.current;
    if (!gesture || event.pointerId !== gesture.pointerId) return;
    active.current = null;
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    if (canceled) { setDraft(null); return; }
    sample(gesture, event.nativeEvent, true);
    const completed = preview(gesture);
    const sent = completed?.type === 'stroke'
      ? room.send(completed.layerId ? { t: 'drawing.stroke', id: completed.layerId, stroke: completed.stroke }
        : { t: 'drawing.add', stroke: completed.stroke })
      : completed?.type === 'shape' && room.send({ t: 'shape.draw', shape: completed.item.shape,
        start: gesture.start, end: gesture.end, color: gesture.style.color, width: gesture.style.width, opacity: gesture.style.opacity });
    setAwaitingSave(!!sent);
    setDraft(sent ? completed : null);
  }

  return { active, draft, start, move, end };
}
