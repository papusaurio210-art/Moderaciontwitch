import { expect, test, type Locator, type Page } from '@playwright/test';
import { createRoom, overlayUrl, panelUrl, socketRequest } from './helpers';

type Position = [x: number, y: number];

async function drag(page: Page, from: Position, to: Position, whileDrawing?: () => Promise<void>) {
  await page.bringToFront();
  const stage = await page.locator('.stage-paper').boundingBox();
  if (!stage) throw new Error('Escenario no disponible');
  await page.mouse.move(stage.x + stage.width * from[0], stage.y + stage.height * from[1]);
  await page.mouse.down();
  await page.mouse.move(stage.x + stage.width * to[0], stage.y + stage.height * to[1], { steps: 5 });
  await whileDrawing?.();
  await page.mouse.up();
}

async function pixel(canvas: Locator, position: Position) {
  return canvas.evaluate((node: HTMLCanvasElement, [x, y]) => Array.from(node.getContext('2d')!
    .getImageData(Math.round(node.width * x), Math.round(node.height * y), 1, 1).data), position);
}

test('paints on the stage, erases only its drawing layer and restores strokes after reload', async ({ page, context, request }) => {
  const room = await createRoom(request);
  await page.goto(panelUrl(room));
  const overlay = await context.newPage();
  await overlay.goto(overlayUrl(room));
  await expect(overlay.getByTestId('overlay-stage')).toBeVisible();
  await page.bringToFront();
  await page.getByRole('button', { name: 'Dibujar', exact: true }).click();
  await page.getByRole('button', { name: 'Rojo', exact: true }).click();
  await page.getByRole('button', { name: 'Acercar', exact: true }).click();
  const ink = overlay.locator('.item-drawing');
  await drag(page, [.3, .4], [.7, .4], async () => {
    await expect.poll(() => pixel(page.locator('.item-drawing'), [.5, .4])).toEqual([248, 113, 113, 255]);
    await expect(ink).toHaveCount(0);
  });
  await expect.poll(() => pixel(ink, [.5, .4])).toEqual([248, 113, 113, 255]);
  await expect(page.getByRole('button', { name: 'Dibujo', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Borrador', exact: true }).click();
  await drag(page, [.5, .35], [.5, .45]);
  await expect.poll(() => pixel(ink, [.5, .4])).toEqual([0, 0, 0, 0]);
  await expect.poll(() => pixel(ink, [.37, .4])).toEqual([248, 113, 113, 255]);
  await page.keyboard.press('Control+z');
  await expect.poll(() => pixel(ink, [.5, .4])).toEqual([248, 113, 113, 255]);
  await page.getByRole('button', { name: 'Rehacer', exact: true }).click();
  await expect.poll(() => pixel(ink, [.5, .4])).toEqual([0, 0, 0, 0]);

  await overlay.reload();
  await expect.poll(() => pixel(ink, [.37, .4])).toEqual([248, 113, 113, 255]);
  await expect.poll(() => pixel(ink, [.5, .4])).toEqual([0, 0, 0, 0]);

  await page.bringToFront();
  await page.getByRole('button', { name: 'Dibujar flecha', exact: true }).click();
  await drag(page, [.3, .3], [.6, .6]);
  await expect(overlay.getByRole('img', { name: 'Flecha' })).toBeVisible();
});

test('undo on a shared drawing preserves another editor’s brush stroke', async ({ page, context, request }) => {
  const room = await createRoom(request);
  await page.goto(panelUrl(room));
  await page.getByRole('button', { name: 'Dibujar', exact: true }).click();
  await drag(page, [.3, .4], [.7, .4]);
  await expect(page.getByRole('button', { name: 'Dibujo', exact: true })).toBeVisible();

  const second = await context.newPage();
  await second.goto(panelUrl(room));
  await second.getByRole('button', { name: 'Dibujar', exact: true }).click();
  await second.getByRole('button', { name: 'Dibujo', exact: true }).click();
  await second.getByRole('button', { name: 'Verde', exact: true }).click();
  await drag(second, [.3, .6], [.7, .6]);

  const ink = page.locator('.item-drawing');
  await expect.poll(() => pixel(ink, [.5, .6])).toEqual([74, 222, 128, 255]);
  await page.bringToFront();
  await page.getByRole('button', { name: 'Deshacer', exact: true }).click();
  await expect.poll(() => pixel(ink, [.5, .4])).toEqual([0, 0, 0, 0]);
  await expect.poll(() => pixel(ink, [.5, .6])).toEqual([74, 222, 128, 255]);
  await page.getByRole('button', { name: 'Rehacer', exact: true }).click();
  await expect.poll(() => pixel(ink, [.5, .4])).toEqual([167, 139, 250, 255]);

  const [layer] = (await socketRequest(page, room)).items;
  await second.bringToFront();
  await second.getByRole('button', { name: 'Bloquear Dibujo', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Desbloquear Dibujo', exact: true })).toBeVisible();
  const result = await socketRequest(page, room, { t: 'drawing.stroke', id: layer.id,
    stroke: { brush: 'eraser', width: 24, opacity: 1, color: '#000000', points: [[50, 50]] } });
  expect(result).toMatchObject({ t: 'error', code: '409' });
});
