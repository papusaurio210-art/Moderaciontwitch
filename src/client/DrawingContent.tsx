import { useLayoutEffect, useRef } from 'react';
import type { DrawingStroke } from '../shared/drawing';

function paint(context: CanvasRenderingContext2D, stroke: DrawingStroke) {
  const { points, color, width, opacity, brush } = stroke;
  const [x, y] = points[0];
  const square = brush === 'marker';
  context.globalCompositeOperation = brush === 'eraser' ? 'destination-out' : 'source-over';
  context.globalAlpha = brush === 'eraser' ? 1 : opacity * (square ? .42 : 1);
  context.fillStyle = context.strokeStyle = color;
  context.lineWidth = width;
  context.lineCap = square ? 'square' : 'round';
  context.lineJoin = 'round';
  context.beginPath();
  if (points.length === 1) {
    if (square) context.rect(x - width / 2, y - width / 2, width, width);
    else context.arc(x, y, width / 2, 0, Math.PI * 2);
    context.fill();
    return;
  }
  context.moveTo(x, y);
  for (let i = 1; i < points.length; i++) context.lineTo(...points[i]);
  context.stroke();
}

export function DrawingContent({ name, width, height, strokes, draft }: {
  name?: string; width: number; height: number; strokes: readonly DrawingStroke[]; draft?: DrawingStroke;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const scale = Math.min(1, Math.sqrt(2_100_000 / (width * height)));
  const pixelsWide = Math.max(1, Math.round(width * scale));
  const pixelsHigh = Math.max(1, Math.round(height * scale));
  const hasContent = !!(strokes.length || draft);

  useLayoutEffect(() => {
    const context = ref.current?.getContext('2d');
    if (!context) return;
    context.resetTransform();
    context.clearRect(0, 0, pixelsWide, pixelsHigh);
    context.setTransform(pixelsWide / width, 0, 0, pixelsHigh / height, 0, 0);
    for (const stroke of strokes) paint(context, stroke);
    if (draft) paint(context, draft);
  }, [draft, strokes, width, height, pixelsWide, pixelsHigh]);

  return hasContent ? <canvas ref={ref} className="item-drawing" width={pixelsWide} height={pixelsHigh}
    role={name ? 'img' : undefined} aria-label={name} aria-hidden={!name || undefined} /> : null;
}
