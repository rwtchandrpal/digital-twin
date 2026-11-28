/**
 * Simulator orchestration: the physical side of architecture §2.1 / §2.3.
 *
 *   per wall tick: n substeps of dt (SimClock), each:
 *     scenarios.update → plant.step → sensors.measure → edge.sample → uplink → chaos.send
 *     (dga-1 samples when its period elapses)
 *   then chaos.endTick() releases delayed frames.
 *
 * Delivered frames go to `deliver` (P5: IngestAdapter.receive). `tap` sees every frame as
 * sampled, before buffering and chaos (the pre-transport stream). The simulator never touches
 * the twin; the twin never touches the plant.
 */
import type { Frame, TxConfig } from '@twin/domain';
import { ChaosTransport, chaosDefaults, type ChaosSettings } from './chaos.js';
import { SimClock } from './clock.js';
import { ControlAdapter, type ControlCommand, type ControlEvent } from './control.js';
import { DeviceUplink, DgaDevice, EdgeDevice } from './devices.js';
import { readAnalyser } from './gas.js';
import { Plant, SensorLayer, type PlantSources } from './plant.js';
import { createStreams, type Streams } from './rng.js';
import { ScenarioEngine, type ScenarioRecord, type ScenarioRequest } from './scenarios.js';

const MS_PER_MIN = 60_000;

export interface SimulatorOptions {
  readonly cfg: TxConfig;
  /** Master seed; default sim.clock.seed. */
  readonly seed?: number;
  readonly t0Ms: number;
  readonly speed?: number;
  readonly sources?: PlantSources;
  readonly deliver?: (f: Frame) => void;
  readonly tap?: (f: Frame) => void;
  readonly chaos?: Partial<ChaosSettings>;
}

export class Simulator {
  readonly cfg: TxConfig;
  readonly clock: SimClock;
  readonly plant: Plant;
  readonly sensors: SensorLayer;
  readonly scenarios: ScenarioEngine;
  readonly control: ControlAdapter;
  readonly chaos: ChaosTransport;
  readonly edge = new EdgeDevice();
  readonly dga: DgaDevice;
  readonly edgeUplink = new DeviceUplink();
  readonly dgaUplink = new DeviceUplink();
  readonly #streams: Streams;
  readonly #tap: ((f: Frame) => void) | undefined;

  constructor(opts: SimulatorOptions) {
    const cfg = opts.cfg;
    this.cfg = cfg;
    this.#streams = createStreams(opts.seed ?? cfg.sim.clock.seed);
    this.clock = SimClock.fromConfig(cfg, opts.t0Ms, opts.speed);
    this.plant = new Plant(cfg, this.#streams, opts.t0Ms, opts.sources);
    this.sensors = new SensorLayer(cfg, this.#streams.sensor);
    this.scenarios = new ScenarioEngine(cfg);
    this.control = new ControlAdapter(cfg);
    this.chaos = new ChaosTransport(
      { ...chaosDefaults(cfg), ...opts.chaos },
      this.#streams.chaos,
      opts.deliver ?? (() => undefined),
    );
    this.dga = new DgaDevice(opts.t0Ms, cfg.sim.clock.dgaPeriodMin * MS_PER_MIN);
    this.#tap = opts.tap;
  }

  /** One wall tick (the live 1 Hz loop calls this). No-op while paused. */
  tick(): void {
    if (this.clock.paused) return;
    const { n, dtSec } = this.clock.plan();
    for (let i = 0; i < n; i++) this.step(dtSec);
    this.chaos.endTick();
  }

  /** One physics substep of dtSec (≤ maxStepSec). Used by tick() and by the seed tiers. */
  step(dtSec: number): void {
    const tsMs = this.clock.advance(dtSec);
    this.scenarios.update(tsMs);
    const fx = this.scenarios.effects(tsMs);
    const truth = this.plant.step(dtSec, tsMs, fx, this.control.controls);
    const ch = this.sensors.measure(truth, fx.foStuck);
    const linkUp = this.chaos.linkUp(tsMs);

    const ef = this.edge.sample(tsMs, ch);
    this.#tap?.(ef);
    for (const f of this.edgeUplink.emit(ef, linkUp)) this.chaos.send(f);

    if (this.dga.due(tsMs)) {
      const df = this.dga.sample(
        tsMs,
        readAnalyser(this.cfg, this.plant.gasPpm, this.#streams.gas),
      );
      this.#tap?.(df);
      for (const f of this.dgaUplink.emit(df, linkUp)) this.chaos.send(f);
    }
  }

  /** Run whole wall ticks until at least `simMs` of sim time has passed. */
  runFor(simMs: number): void {
    const target = this.clock.nowMs + simMs;
    while (this.clock.nowMs < target) {
      if (this.clock.paused) throw new Error('runFor while paused would never finish');
      this.tick();
    }
  }

  /** Release every frame still held by the chaos transport. */
  drain(): void {
    this.chaos.drain();
  }

  injectScenario(req: ScenarioRequest): ScenarioRecord {
    return this.scenarios.schedule(req, this.clock.nowMs);
  }

  clearScenario(id: number): ScenarioRecord {
    return this.scenarios.clear(id, this.clock.nowMs);
  }

  applyControl(cmd: ControlCommand): ControlEvent {
    return this.control.apply(cmd, this.clock.nowMs);
  }

  configureChaos(patch: Partial<ChaosSettings>): void {
    this.chaos.configure(patch);
  }

  startOutage(minutes: number = this.cfg.sim.chaos.outageMin): void {
    this.chaos.startOutage(this.clock.nowMs, minutes);
  }
}
