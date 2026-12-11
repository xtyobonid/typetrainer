export interface Series {
  name: string;
  color: string;
  points: { x: number; y: number }[];
  /** draw as dots only */
  dots?: boolean;
}

const NS = "http://www.w3.org/2000/svg";

function el<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>): SVGElementTagNameMap[K] {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
  return e;
}

/** Minimal dependency-free time-series chart (x = ms epoch). */
export function lineChart(series: Series[], opts: { height?: number; width?: number; yLabel?: string } = {}): SVGSVGElement {
  const W = opts.width ?? 760;
  const H = opts.height ?? 180;
  const pad = { l: 40, r: 10, t: 10, b: 22 };
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, class: "chart" });
  const pts = series.flatMap((s) => s.points);
  if (pts.length === 0) {
    const t = el("text", { x: W / 2, y: H / 2, "text-anchor": "middle", class: "chart-empty" });
    t.textContent = "no data yet";
    svg.appendChild(t);
    return svg;
  }
  let x0 = Math.min(...pts.map((p) => p.x));
  let x1 = Math.max(...pts.map((p) => p.x));
  if (x0 === x1) {
    x0 -= 86_400_000;
    x1 += 86_400_000;
  }
  let y0 = Math.min(...pts.map((p) => p.y));
  let y1 = Math.max(...pts.map((p) => p.y));
  if (y1 - y0 < 8) {
    const mid = (y0 + y1) / 2;
    y0 = mid - 4;
    y1 = mid + 4;
  }
  const span = y1 - y0;
  y0 = Math.max(0, Math.floor(y0 - span * 0.1));
  y1 = Math.ceil(y1 + span * 0.1);
  const sx = (x: number) => pad.l + ((x - x0) / (x1 - x0)) * (W - pad.l - pad.r);
  const sy = (y: number) => H - pad.b - ((y - y0) / (y1 - y0)) * (H - pad.t - pad.b);

  for (let i = 0; i <= 4; i++) {
    const y = y0 + ((y1 - y0) * i) / 4;
    svg.appendChild(el("line", { x1: pad.l, x2: W - pad.r, y1: sy(y), y2: sy(y), class: "chart-grid" }));
    const t = el("text", { x: pad.l - 6, y: sy(y) + 4, "text-anchor": "end", class: "chart-label" });
    t.textContent = String(Math.round(y));
    svg.appendChild(t);
  }
  [x0, (x0 + x1) / 2, x1].forEach((xv, i) => {
    const anchor = ["start", "middle", "end"][i];
    const t = el("text", { x: sx(xv), y: H - 6, "text-anchor": anchor, class: "chart-label" });
    t.textContent = new Date(xv).toLocaleDateString(undefined, { month: "short", day: "numeric" });
    svg.appendChild(t);
  });
  for (const s of series) {
    const sorted = [...s.points].sort((a, b) => a.x - b.x);
    if (!s.dots && sorted.length > 1) {
      svg.appendChild(
        el("polyline", {
          points: sorted.map((p) => `${sx(p.x)},${sy(p.y)}`).join(" "),
          fill: "none",
          stroke: s.color,
          "stroke-width": 2,
        }),
      );
    }
    for (const p of sorted) {
      const c = el("circle", { cx: sx(p.x), cy: sy(p.y), r: s.dots ? 2 : 3, fill: s.color, opacity: s.dots ? 0.45 : 1 });
      const title = el("title", {});
      title.textContent = `${s.name}: ${p.y.toFixed(1)}`;
      c.appendChild(title);
      svg.appendChild(c);
    }
  }
  return svg;
}
