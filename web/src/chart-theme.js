// Chart.js in the site's tokens: ink lines, agents told apart by line style (never hue), faults by marker colour. Redraws on theme change.
import Chart from 'chart.js/auto';

export const DASH = [[], [6, 4], [2, 3], [9, 3, 2, 3]]; // steady solid, slicer dashed, llm dotted, a fourth dash-dot
export function tokens() {
  const c = getComputedStyle(document.documentElement), v = (n) => c.getPropertyValue(n).trim();
  return { ink: v('--ink'), muted: v('--ink-muted'), hairline: v('--hairline'), panel: v('--panel'), af: v('--agent-fault'), mf: v('--market-fault'), area: v('--earned-area') };
}
export function themeCharts() {
  const t = tokens();
  Object.assign(Chart.defaults, { color: t.muted, borderColor: t.hairline, font: { ...Chart.defaults.font, family: 'Archivo, system-ui, sans-serif', size: 13 } });
  Chart.defaults.plugins.legend.labels.usePointStyle = true;
  Object.assign(Chart.defaults.plugins.tooltip, { backgroundColor: t.panel, titleColor: t.ink, bodyColor: t.ink, borderColor: t.ink, borderWidth: 1.5, cornerRadius: 10, padding: 10, displayColors: false });
  return t;
}
/** Call `redraw` whenever the colour theme changes (toggle or OS setting). */
export function onTheme(redraw) {
  addEventListener('themechange', redraw);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redraw);
}
export { Chart };
