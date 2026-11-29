#!/usr/bin/env node
/**
 * P8 deploy checks against a running twin (local container or Render). Node 22, no deps.
 *
 *   node tools/p8/twin-check.mjs smoke     <base>                  routes, 404s, SSE headers + events
 *   node tools/p8/twin-check.mjs clean     <base>                  fresh state: no scenarios, ×60, HI Good+, no unexpected alarms
 *   node tools/p8/twin-check.mjs stream    <base> [minutes=10]     hold /stream open, count hb/ticks/drops
 *   node tools/p8/twin-check.mjs overruns  <base> [speed] [sec]    tickOverruns delta at a speed
 *   node tools/p8/twin-check.mjs arcing    <base>                  ARCING at ×3600 → DGA.C2H2 ≤ 5 s, then clean up
 *   node tools/p8/twin-check.mjs coldstart <base> [idleMin=16]     no requests for idleMin, then time to /healthz 200
 *   node tools/p8/twin-check.mjs sseidle   <base> [idleMin=17]     only /stream open: does it keep Render awake?
 *   node tools/p8/twin-check.mjs wait      <base> [timeoutSec=600] poll until /healthz 200, print ms
 *
 * Exit code 0 = every check passed. Output is plain text, one check per line.
 */
const [cmd, rawBase, a1, a2] = process.argv.slice(2);
if (!cmd || !rawBase) {
  console.error(
    'usage: twin-check.mjs <smoke|clean|stream|overruns|arcing|coldstart|sseidle|wait> <baseUrl> [args]',
  );
  process.exit(2);
}
const base = rawBase.replace(/\/+$/, '');
const api = `${base}/api/v1`;
let failures = 0;
const ok = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!cond) failures++;
  return cond;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const fmtS = (ms) => `${(ms / 1000).toFixed(1)} s`;

async function getJson(path, init) {
  const r = await fetch(`${api}${path}`, init);
  const body = await r.json();
  return { r, body };
}
const post = (path, body) =>
  getJson(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

/** Open /stream and parse events until `untilMs` elapses or `stop()` returns true. */
async function readStream({ durationMs, onEvent, onOpen }) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), durationMs);
  const stats = { events: {}, hb: 0, drops: 0, gapsOver20s: 0, maxGapMs: 0, bytes: 0 };
  let last = now();
  try {
    const r = await fetch(`${api}/stream`, {
      signal: ac.signal,
      headers: { accept: 'text/event-stream', 'accept-encoding': 'gzip, deflate, br' },
    });
    onOpen?.(r);
    const dec = new TextDecoder();
    let buf = '';
    for await (const chunk of r.body) {
      const t = now();
      stats.maxGapMs = Math.max(stats.maxGapMs, t - last);
      if (t - last > 20_000) stats.gapsOver20s++;
      last = t;
      stats.bytes += chunk.length;
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (block.startsWith(': hb')) {
          stats.hb++;
          onEvent?.('hb', null, t);
          continue;
        }
        const ev = /^event: (.+)$/m.exec(block)?.[1] ?? 'message';
        stats.events[ev] = (stats.events[ev] ?? 0) + 1;
        onEvent?.(ev, block, t);
      }
    }
    stats.drops++; // the server ended the stream before our timer did
  } catch (e) {
    if (e.name !== 'AbortError') {
      stats.drops++;
      stats.error = String(e);
    }
  } finally {
    clearTimeout(timer);
  }
  return stats;
}

async function smoke() {
  const h = await getJson('/healthz');
  ok(h.r.status === 200 && h.body.ok === true, `/healthz 200 ${JSON.stringify(h.body)}`);
  const s = await getJson('/state');
  ok(
    s.r.status === 200 && typeof s.body.simTs === 'number' && 'latest' in s.body,
    `/state 200, valid JSON (simTs ${s.body.simTs}, speed ${s.body.speed})`,
  );
  for (const p of ['/', '/history/deep/link']) {
    const r = await fetch(`${base}${p}`);
    const text = await r.text();
    ok(
      r.status === 200 &&
        /text\/html/.test(r.headers.get('content-type') ?? '') &&
        /<div id="root"/.test(text),
      `${p} → SPA index.html (${r.status} ${r.headers.get('content-type')})`,
    );
  }
  for (const p of ['/api/v1/xyz', '/api', '/api/']) {
    const r = await fetch(`${base}${p}`);
    const ct = r.headers.get('content-type') ?? '';
    const body = ct.includes('json') ? await r.json() : await r.text();
    ok(
      r.status === 404 && ct.includes('application/json') && body?.error?.code === 'NOT_FOUND',
      `${p} → JSON 404 (${r.status} ${ct})`,
    );
  }
  const seconds = 32;
  const tickTimes = [];
  let headers = null;
  const st = await readStream({
    durationMs: seconds * 1000,
    onOpen: (r) => (headers = r.headers),
    onEvent: (ev, _b, t) => ev === 'tick' && tickTimes.push(t),
  });
  ok(
    headers?.get('content-type')?.startsWith('text/event-stream'),
    `stream Content-Type ${headers?.get('content-type')}`,
  );
  ok(
    headers?.get('content-encoding') === null,
    `stream Content-Encoding absent (${headers?.get('content-encoding')})`,
  );
  ok(
    /no-cache/.test(headers?.get('cache-control') ?? ''),
    `stream Cache-Control ${headers?.get('cache-control')}`,
  );
  const xab = headers?.get('x-accel-buffering');
  console.log(`info  stream X-Accel-Buffering: ${xab} (a proxy may strip it)`);
  ok(st.events.snapshot === 1, `snapshot first, once (${st.events.snapshot ?? 0})`);
  const gaps = tickTimes.slice(1).map((t, i) => t - tickTimes[i]);
  const meanGap = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
  ok(
    tickTimes.length >= seconds - 3 && meanGap > 800 && meanGap < 1200,
    `~1 Hz ticks: ${tickTimes.length} in ${seconds} s, mean gap ${meanGap.toFixed(0)} ms`,
  );
  ok(st.hb >= 2, `heartbeats ': hb' in ${seconds} s: ${st.hb} (15 s period → 2)`);
  ok(st.drops === 0, `no disconnect (${st.error ?? 'clean'})`);
}

async function stream(minutes = 10) {
  const ms = minutes * 60_000;
  const hbTimes = [];
  console.log(`info  holding ${api}/stream open for ${minutes} min ...`);
  const t0 = now();
  const st = await readStream({
    durationMs: ms,
    onEvent: (ev, _b, t) => ev === 'hb' && hbTimes.push(t),
  });
  const held = now() - t0;
  const hbGaps = hbTimes.slice(1).map((t, i) => t - hbTimes[i]);
  console.log(
    `info  held ${fmtS(held)}; events ${JSON.stringify(st.events)}; hb ${st.hb}; ` +
      `max inter-chunk gap ${fmtS(st.maxGapMs)}; hb gap min/max ${fmtS(Math.min(...hbGaps))}/${fmtS(Math.max(...hbGaps))}`,
  );
  ok(
    st.drops === 0 && held >= ms - 2000,
    `stream stayed connected ${fmtS(held)} (${st.error ?? 'no drop'})`,
  );
  ok(st.hb >= Math.floor(ms / 15_000) - 1, `heartbeats ${st.hb} ≥ ${Math.floor(ms / 15_000) - 1}`);
  ok((st.events.tick ?? 0) >= (ms / 1000) * 0.95, `ticks ${st.events.tick ?? 0} ≈ 1 Hz`);
}

async function overruns(speed = 60, seconds = 120) {
  await post('/sim/clock', { speed: Number(speed) });
  const a = (await getJson('/healthz')).body;
  await sleep(Number(seconds) * 1000);
  const b = (await getJson('/healthz')).body;
  console.log(
    `info  ×${speed} for ${seconds} s: tickOverruns +${b.tickOverruns - a.tickOverruns} (total ${b.tickOverruns}), ` +
      `sim advanced ${((b.simTs - a.simTs) / 60_000).toFixed(0)} min, seedMs ${b.seedMs}`,
  );
}

async function arcing() {
  // Precondition: a DGA.C2H2 alarm that is already open (e.g. from a THERMAL_FAULT left running)
  // would make the check pass without ARCING doing anything. Refuse to run in that state.
  const pre = (await getJson('/alarms?state=active')).body.find((x) => x.ruleId === 'DGA.C2H2');
  if (
    !ok(
      pre === undefined,
      `precondition: no DGA.C2H2 already open${pre ? ` (alarm ${pre.id} ${pre.state}, raised at sim ${pre.raisedAt}; restart the service or let it clear)` : ''}`,
    )
  )
    return;
  const clock = await post('/sim/clock', { speed: 3600 });
  ok(clock.r.status === 200, `speed ×3600 (${clock.r.status})`);
  const injectSimTs = (await getJson('/healthz')).body.simTs;
  const sc = await post('/sim/scenarios', { type: 'ARCING', severity: 30 });
  ok(
    sc.r.status < 300 && sc.body.id !== undefined,
    `ARCING injected (${sc.r.status} id ${sc.body.id}) at sim ${injectSimTs}`,
  );
  const t0 = now();
  let found;
  while (now() - t0 < 5000 && !found) {
    const { body } = await getJson('/alarms?state=active');
    found = body.find((x) => x.ruleId === 'DGA.C2H2' && x.raisedAt >= injectSimTs);
    if (!found) await sleep(250);
  }
  const dt = now() - t0;
  ok(found !== undefined && dt <= 5000, `DGA.C2H2 active after ${fmtS(dt)} (≤ 5 s)`);
  const ref = found?.explanation?.standardRef;
  ok(/IEEE C57\.104/.test(ref?.id ?? ''), `explanation cites ${ref?.id}`);
  if (found)
    console.log(
      `info  ${found.severity} ${found.state}: ${found.explanation?.summary} [${ref?.id}${ref?.clause ? ` ${ref.clause}` : ''}]`,
    );
  if (sc.body.id !== undefined) {
    const d = await fetch(`${api}/sim/scenarios/${sc.body.id}`, { method: 'DELETE' });
    ok(d.status < 300, `scenario cleared (${d.status})`);
  }
  const back = await post('/sim/clock', { speed: 60 });
  ok(back.r.status === 200 && back.body.speed === 60, `speed back to ×60 (${back.body.speed})`);
}

async function waitHealthy(timeoutSec = 600) {
  const t0 = now();
  let last = '';
  while (now() - t0 < timeoutSec * 1000) {
    try {
      const r = await fetch(`${api}/healthz`, { signal: AbortSignal.timeout(30_000) });
      last = String(r.status);
      if (r.status === 200) {
        const body = await r.json();
        return { ms: now() - t0, body };
      }
    } catch (e) {
      last = e.name;
    }
    await sleep(500);
  }
  return { ms: null, last };
}

async function coldstart(idleMin = 16) {
  console.log(
    `info  ${new Date().toISOString()} idle for ${idleMin} min: send NO requests to ${base} ` +
      '(pause the uptime monitor, close dashboard tabs)',
  );
  await sleep(idleMin * 60_000);
  console.log(`info  ${new Date().toISOString()} first request now`);
  const w = await waitHealthy(900);
  ok(
    w.ms !== null,
    `cold start: first request → /healthz 200 in ${w.ms === null ? `timeout (${w.last})` : fmtS(w.ms)}`,
  );
  if (w.body)
    console.log(`info  /healthz ${JSON.stringify(w.body)} (uptimeS small = it really restarted)`);
}

/**
 * Does an open SSE stream alone keep a Render free service awake? Holds only /stream open (no
 * other requests) for idleMin, then compares /healthz uptimeS with the elapsed time: a restart
 * (spin-down + cold start) shows as uptimeS < elapsed, or as a dropped stream.
 */
async function sseIdle(idleMin = 17) {
  const before = (await getJson('/healthz')).body;
  const t0 = now();
  console.log(
    `info  ${new Date().toISOString()} holding ONLY /stream open for ${idleMin} min ` +
      `(uptimeS ${before.uptimeS}); pause the uptime monitor, close dashboard tabs`,
  );
  const st = await readStream({ durationMs: idleMin * 60_000 });
  const elapsedS = (now() - t0) / 1000;
  const w = await waitHealthy(900);
  const after = w.body ?? {};
  const restarted = after.uptimeS !== undefined && after.uptimeS < before.uptimeS + elapsedS - 60;
  console.log(
    `info  stream: drops ${st.drops}${st.error ? ` (${st.error})` : ''}, hb ${st.hb}, ` +
      `max inter-chunk gap ${fmtS(st.maxGapMs)}; uptimeS ${before.uptimeS} → ${after.uptimeS} ` +
      `over ${elapsedS.toFixed(0)} s; next /healthz 200 in ${w.ms === null ? 'timeout' : fmtS(w.ms)}`,
  );
  console.log(
    `RESULT  open SSE stream alone ${!restarted && st.drops === 0 ? 'KEPT the service awake' : 'did NOT keep the service awake (it restarted or the stream was cut)'}`,
  );
}

/**
 * Clean-state check for a fresh (or just-reset) instance: no active scenarios, speed ×60, HI
 * Very Good or Good and not restricted, and no unexpected open alarm. "Expected" = info
 * severity only: normal operation raises info alerts (LOAD.OVER / THERM.HS info on ~1 in 4
 * seeds over 3 days, P4 sweep); anything warning or above, sensor or comms is unexpected.
 */
async function clean() {
  const h = (await getJson('/healthz')).body;
  const { body: s } = await getJson('/state');
  console.log(`info  uptimeS ${h.uptimeS}, simTs ${s.simTs}, seedMs ${h.seedMs}`);
  ok(
    Array.isArray(s.scenarios) && s.scenarios.length === 0,
    `no active scenarios (${JSON.stringify(s.scenarios)})`,
  );
  ok(s.speed === 60 && s.paused === false, `speed ×${s.speed}, paused ${s.paused}`);
  ok(['Very Good', 'Good'].includes(s.hi?.band), `HI band ${s.hi?.band} (HI ${s.hi?.hi})`);
  ok(s.hi?.restricted === false, `HI not restricted (restricted ${s.hi?.restricted})`);
  const open = (s.activeAlarms ?? []).filter((a) => a.state !== 'NORMAL');
  for (const a of open)
    console.log(`info  open alarm ${a.ruleId} ${a.severity} ${a.state} raised ${a.raisedAt}`);
  const unexpected = open.filter((a) => a.severity !== 'info');
  ok(
    unexpected.length === 0,
    `no unexpected open alarms (${unexpected.map((a) => `${a.ruleId}/${a.severity}`).join(', ') || 'none'}; info allowed: ${open.length - unexpected.length})`,
  );
}

const cmds = {
  smoke,
  clean,
  sseidle: () => sseIdle(Number(a1 ?? 17)),
  stream: () => stream(Number(a1 ?? 10)),
  overruns: () => overruns(a1 ?? 60, a2 ?? 120),
  arcing,
  coldstart: () => coldstart(Number(a1 ?? 16)),
  wait: async () => {
    const w = await waitHealthy(Number(a1 ?? 600));
    ok(w.ms !== null, `/healthz 200 after ${w.ms === null ? 'timeout' : `${w.ms.toFixed(0)} ms`}`);
  },
};
if (!cmds[cmd]) {
  console.error(`unknown command ${cmd}`);
  process.exit(2);
}
await cmds[cmd]();
process.exitCode = failures === 0 ? 0 : 1;
