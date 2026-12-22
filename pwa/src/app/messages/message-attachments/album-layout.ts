import { telegramAlbumLayout, type TelegramAlbumEnvironment } from './telegram-album-layout';

interface Size {
  width: number;
  height: number;
}

/** Converts Telegram geometry to the measured content width, with a separate intrinsic width.
 * Intrinsic width uses the 420px nominal canvas and never depends on ResizeObserver feedback.
 */
export function albumLayout(
  sizes: readonly Size[],
  availableWidth: number | undefined,
  scale = 1,
  environment: TelegramAlbumEnvironment = {
    displayMin: 360 * scale,
    density: scale,
    outgoing: false,
    needShare: false,
  },
) {
  const snap = (value: number) => Math.round(value * scale) / scale;
  const width = availableWidth ?? 420;
  if (!sizes.length) return { width: 0, intrinsicWidth: 0, height: 0, frames: [] };
  // Single media uses the existing PWA preview; Telegram's grouped algorithm starts at two items.
  if (sizes.length === 1) {
    const height = snap(Math.min(360, (width * sizes[0].height) / sizes[0].width));
    return { width, intrinsicWidth: width, height, frames: [{ x: 0, y: 0, width, height }] };
  }
  const plan = telegramAlbumLayout(
    sizes.map((size) => size.width / size.height),
    environment,
  );
  // A spanning tile occupies width in each row, but its siblings determine the row heights.
  const rowCount = Math.max(...plan.positions.map((position) => position.maxY)) + 1;
  const rows = Array.from({ length: rowCount }, (_, row) =>
    plan.positions.filter((position) => position.minY <= row && position.maxY >= row),
  );
  const extent = Math.max(...rows.map((row) => row.reduce((sum, position) => sum + position.pw, 0)));
  const intrinsicWidth = snap((extent * 420) / plan.width);
  const contentWidth = availableWidth ?? intrinsicWidth;
  const gap = snap(2);
  // Restore ph to the same units as pw and scale both axes by the width left after gutters.
  const factors = rows.map((row) => (contentWidth - (row.length - 1) * gap) / extent);
  const tops = [0];
  rows.forEach((row, index) => {
    const ph = Math.max(...row.filter((position) => position.minY === position.maxY).map((position) => position.ph));
    tops.push(tops[index] + snap(ph * plan.height * factors[index]) + gap);
  });
  const frames = plan.positions.map((position) => {
    const { minY, maxY, pw } = position;
    const row = rows[minY];
    const column = row.indexOf(position);
    const left = row.slice(0, column).reduce((sum, other) => sum + other.pw, 0);
    const x = snap(left * factors[minY]) + column * gap;
    const right = column === row.length - 1 ? contentWidth : snap((left + pw) * factors[minY]) + column * gap;
    return { x, y: snap(tops[minY]), width: right - x, height: snap(tops[maxY + 1] - gap - tops[minY]) };
  });
  return { width: contentWidth, intrinsicWidth, height: snap(tops.at(-1)! - gap), frames };
}
