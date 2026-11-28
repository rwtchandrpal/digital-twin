/** TX-01 operator view (architecture §9.4): top bar, Band 1, Band 2, Band 3 slot (P7). */
import { useEffect, useState } from 'react';
import { TopBar } from './components/TopBar.js';
import { DuvalPanel } from './panels/DuvalPanel.js';
import { HealthPanel } from './panels/HealthPanel.js';
import { HotSpotChart } from './panels/HotSpotChart.js';
import { KpiTiles } from './panels/KpiTiles.js';
import { PdPanel } from './panels/PdPanel.js';
import { Schematic } from './panels/Schematic.js';
import { useTwin } from './store.js';
import { useLive } from './useLive.js';

function AlarmSlot() {
  const count = useTwin((s) => Object.keys(s.data.alarms).length);
  return (
    <section id="band3" className="panel" aria-labelledby="alarms-title" tabIndex={-1}>
      <h2 className="panel-title" id="alarms-title">
        <span>Alarms</span>
        <span className="caption">{count} open</span>
      </h2>
      <p className="empty">Alarm table (Active | History, ack, explanations) arrives in P7.</p>
    </section>
  );
}

export function App() {
  useLive();
  const mode = useTwin((s) => s.data.mode);
  const dispatch = useTwin((s) => s.dispatch);
  const [drawer, setDrawer] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawer(false);
      if ((e.key === 'l' || e.key === 'L') && !(e.target instanceof HTMLInputElement))
        dispatch({ type: 'mode', mode: 'live' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dispatch]);

  return (
    <>
      <TopBar drawerOpen={drawer} onToggleDrawer={() => setDrawer(!drawer)} />
      {mode === 'playback' && (
        <div className="playback-banner" role="status">
          PLAYBACK MODE — scrubber and reconstructed state arrive in P7
          <button
            type="button"
            className="btn"
            onClick={() => dispatch({ type: 'mode', mode: 'live' })}
          >
            Return to Live
          </button>
        </div>
      )}
      <main className="page">
        <div className="band band1">
          <HealthPanel />
          <Schematic />
          <KpiTiles />
        </div>
        <div className="band band2">
          <HotSpotChart />
          <DuvalPanel />
          <PdPanel />
        </div>
        <div className="band">
          <AlarmSlot />
        </div>
      </main>
      {drawer && (
        <aside className="drawer" aria-label="Simulator controls">
          <header>
            <strong>Simulation — not part of operator view</strong>
            <button
              type="button"
              className="btn"
              onClick={() => setDrawer(false)}
              aria-label="Close simulator controls"
            >
              ✕
            </button>
          </header>
          <div className="body muted">
            Scenario cards, chaos toggles and ingest counters arrive in P7.
          </div>
        </aside>
      )}
    </>
  );
}
