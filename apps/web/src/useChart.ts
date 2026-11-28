/**
 * One ECharts instance per chart element: init on mount, `setOption` on updates, `dispose()` on
 * unmount (plan §1 ECharts trap). StrictMode's double mount disposes and re-inits cleanly.
 */
import { useEffect, useRef } from 'react';
import { echarts, type ECharts } from './echarts.js';

export function useChart(option: Record<string, unknown> | null) {
  const el = useRef<HTMLDivElement | null>(null);
  const chart = useRef<ECharts | null>(null);

  useEffect(() => {
    if (el.current === null) return;
    const c = echarts.init(el.current, undefined, { renderer: 'canvas' });
    chart.current = c;
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(el.current);
    return () => {
      ro.disconnect();
      c.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    if (chart.current !== null && option !== null)
      chart.current.setOption(option, { notMerge: true, lazyUpdate: true });
  }, [option]);

  return el;
}
