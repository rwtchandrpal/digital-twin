/** TX-01 operator view (architecture §9.4): top bar, playback banner, Band 1, Band 2, Band 3, drawer. */
import { useEffect, useRef, useState } from 'react';
import { Drawer } from './components/Drawer.js';
import { PlaybackBanner, PlaybackScrubber } from './components/Playback.js';
import { TopBar } from './components/TopBar.js';
import { keyAction } from './keymap.js';
import { AlarmTable } from './panels/AlarmTable.js';
import { DuvalPanel } from './panels/DuvalPanel.js';
import { HealthPanel } from './panels/HealthPanel.js';
import { HotSpotChart } from './panels/HotSpotChart.js';
import { KpiTiles } from './panels/KpiTiles.js';
import { PdPanel } from './panels/PdPanel.js';
import { Schematic } from './panels/Schematic.js';
import { playback } from './playback.js';
import { useTwin } from './store.js';
import { useLive } from './useLive.js';

export function App() {
  useLive();
  const mode = useTwin((s) => s.data.mode);
  const [drawer, setDrawer] = useState(false);
  const opener = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement | null>(null);
  const drawerRef = useRef(drawer);
  drawerRef.current = drawer;

  const closeDrawer = () => {
    setDrawer(false);
    // A2: focus returns to the "Simulator controls" button.
    requestAnimationFrame(() => opener.current?.focus());
  };

  useEffect(() => {
    if (drawer) heading.current?.focus();
  }, [drawer]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target instanceof HTMLElement ? e.target : null;
      const { popover, setPopover, data } = useTwin.getState();
      const act = keyAction(
        {
          key: e.key,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          altKey: e.altKey,
          target:
            t === null
              ? null
              : {
                  tagName: t.tagName,
                  type: t instanceof HTMLInputElement ? t.type : undefined,
                  isContentEditable: t.isContentEditable,
                },
        },
        { popoverOpen: popover !== null, drawerOpen: drawerRef.current, mode: data.mode },
      );
      if (act === 'closePopover') setPopover(null);
      else if (act === 'closeDrawer') closeDrawer();
      else if (act === 'returnLive') playback.exit();
      if (act !== null) e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <>
      <TopBar
        drawerOpen={drawer}
        onToggleDrawer={() => (drawer ? closeDrawer() : setDrawer(true))}
        drawerButtonRef={opener}
      />
      {mode === 'playback' && <PlaybackBanner />}
      <main className={`page${drawer ? ' with-drawer' : ''}`}>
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
        <div className="band band3">
          <AlarmTable />
        </div>
      </main>
      {/* Docked at the viewport bottom (HMI Pass 2, DECISIONS 29 Nov): no scrolling to scrub. */}
      {mode === 'playback' && (
        <div className="scrubber-dock">
          <PlaybackScrubber />
        </div>
      )}
      {drawer && <Drawer ref={heading} onClose={closeDrawer} />}
    </>
  );
}
