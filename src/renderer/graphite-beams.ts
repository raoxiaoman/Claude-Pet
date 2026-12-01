import { graphiteBladeSegments } from "./graphite-animation";

export function drawGraphiteBeams(ctx: CanvasRenderingContext2D, frame: number): boolean {
  const blades = graphiteBladeSegments(frame);
  if (!blades.length) return false;

  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  ctx.setTransform(2, 0, 0, 2, 0, 0);
  ctx.beginPath();
  for (const { x, y, tipX, tipY } of blades) {
    ctx.moveTo(x, y);
    ctx.lineTo(tipX, tipY);
  }
  ctx.lineCap = "round";
  ctx.shadowColor = "#f17cacb0";
  ctx.shadowBlur = 8;
  ctx.strokeStyle = "#f48dbd";
  ctx.lineWidth = 3.8;
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.strokeStyle = "#fff6fb";
  ctx.lineWidth = 2.2;
  ctx.stroke();
  return true;
}
