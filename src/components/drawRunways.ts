import type { SectorRunway } from '../scenarios/airspace';

export function drawRunways(
  ctx: CanvasRenderingContext2D,
  mapX: (x: number) => number,
  mapY: (y: number) => number,
  runways: readonly SectorRunway[],
  assignedRunway?: string,
) {
  ctx.save();
  const labels = new Map<string, { airport: string; ids: string[]; x: number; y: number; ink: string }>();
  const drawOrder = [...runways].sort((a, b) => Number(a.id === assignedRunway) - Number(b.id === assignedRunway));
  for (const runway of drawOrder) {
    const { threshold, end } = runway;
    const length = Math.hypot(end.xNm - threshold.xNm, end.yNm - threshold.yNm);
    if (!length) continue;
    const dx = (end.xNm - threshold.xNm) / length;
    const dy = (end.yNm - threshold.yNm) / length;
    const x = (along: number) => mapX(threshold.xNm + along * dx);
    const y = (along: number) => mapY(threshold.yNm + along * dy);
    const assigned = assignedRunway === runway.id;
    const ink = assigned ? '#b4d9ec' : '#a8bdaf';

    // The extended centerline ends at the landing threshold. Bars mark two-mile intervals.
    ctx.lineWidth = 1;
    ctx.strokeStyle = assigned ? '#779fb2' : '#617c6d';
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(x(-8), y(-8));
    ctx.lineTo(x(0), y(0));
    ctx.stroke();
    ctx.setLineDash([]);
    const angle = Math.atan2(y(length) - y(0), x(length) - x(0));
    const acrossX = -Math.sin(angle);
    const acrossY = Math.cos(angle);
    for (let distance = 2; distance <= 8; distance += 2) {
      ctx.beginPath();
      ctx.moveTo(x(-distance) - 3 * acrossX, y(-distance) - 3 * acrossY);
      ctx.lineTo(x(-distance) + 3 * acrossX, y(-distance) + 3 * acrossY);
      ctx.stroke();
    }

    // The strip is drawn to its chart length, with a minimum symbol width for legibility.
    const chartWidth = Math.hypot(
      mapX(threshold.xNm - dy * runway.widthNm) - x(0),
      mapY(threshold.yNm + dx * runway.widthNm) - y(0),
    );
    const symbolWidth = Math.max(5, chartWidth);
    ctx.save();
    ctx.translate(x(0), y(0));
    ctx.rotate(angle);
    const pixels = Math.hypot(x(length) - x(0), y(length) - y(0));
    ctx.fillStyle = assigned ? '#3d5660' : '#34453d';
    ctx.strokeStyle = ink;
    ctx.fillRect(0, -symbolWidth / 2, pixels, symbolWidth);
    ctx.strokeRect(0, -symbolWidth / 2, pixels, symbolWidth);
    ctx.fillStyle = ink;
    ctx.fillRect(0, -symbolWidth / 2 - 2, 2, symbolWidth + 4);
    ctx.restore();

    const key = [threshold, end].map(p => p.xNm.toFixed(3) + ',' + p.yNm.toFixed(3)).sort().join('/');
    const label = labels.get(key) ?? { airport: runway.airportId || runway.airport, ids: [], x: x(length / 2), y: y(length / 2), ink };
    label.ids.push(runway.id);
    label.ink = ink;
    labels.set(key, label);
  }
  ctx.font = '600 11px Consolas, monospace';
  ctx.textAlign = 'left';
  const { width, height } = ctx.canvas.getBoundingClientRect();
  const occupied: { x: number; y: number; width: number }[] = [];
  for (const label of labels.values()) {
    if (label.x < 0 || label.x > width || label.y < 0 || label.y > height) continue;
    const text = label.airport + ' · RWY ' + label.ids.sort().join('/');
    const textWidth = ctx.measureText(text).width;
    const left = Math.max(3, Math.min(width - textWidth - 3, label.x - textWidth / 2));
    const collides = (y: number) => occupied.some(box =>
      Math.abs(y - box.y) < 14 && left < box.x + box.width + 4 && left + textWidth + 4 > box.x);
    const offsets = [18, -9, 32, -23, 46, -37, 60, -51, 74, -65];
    const y = offsets.map(offset => label.y + offset).find(candidate =>
      candidate > 11 && candidate < height - 2 && !collides(candidate));
    if (y === undefined) continue;
    if (Math.abs(y - label.y) > 20) {
      ctx.strokeStyle = '#597264';
      ctx.beginPath(); ctx.moveTo(label.x, label.y); ctx.lineTo(left + textWidth, y - 4); ctx.stroke();
    }
    ctx.fillStyle = label.ink;
    ctx.fillText(text, left, y);
    occupied.push({ x: left, y, width: textWidth });
  }
  ctx.restore();
}
