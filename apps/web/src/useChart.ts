/**
 * One ECharts instance per chart element: init on mount, `setOption` on updates, `dispose()` on
 * unmount (plan §1 ECharts trap). StrictMode's double mount disposes and re-inits cleanly.
 *
 * `notMerge: true` rebuilds every component (ranges add and drop series / markLines), which also
 * tears down an open tooltip. So the hook remembers the pointer while it is over the canvas and,
 * after each update, re-shows the tip there (synchronous render first so the axes exist). Leaving
 * the canvas clears the pointer and ECharts hides the tip as usual.
 */
import { useEffect, useRef } from 'react';
import { echarts, type ECharts } from './echarts.js';

export function useChart(option: Record<string, unknown> | null) {
  const el = useRef<HTMLDivElement | null>(null);
  const chart = useRef<ECharts | null>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (el.current === null) return;
    const c = echarts.init(el.current, undefined, { renderer: 'canvas' });
    chart.current = c;
    const zr = c.getZr();
    zr.on('mousemove', (e) => {
      pointer.current = { x: e.offsetX, y: e.offsetY };
    });
    zr.on('globalout', () => {
      pointer.current = null;
    });
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(el.current);
    return () => {
      ro.disconnect();
      c.dispose();
      chart.current = null;
      pointer.current = null;
    };
  }, []);

  useEffect(() => {
    const c = chart.current;
    if (c === null || option === null) return;
    const p = pointer.current;
    c.setOption(option, { notMerge: true, lazyUpdate: p === null });
    if (p !== null) c.dispatchAction({ type: 'showTip', x: p.x, y: p.y });
  }, [option]);

  return el;
}
