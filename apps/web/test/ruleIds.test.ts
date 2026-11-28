/**
 * Guard: every rule id the web maps must exist in the config rule catalogue (DECISIONS 28 Nov
 * "P6 rule-id correction reversed"). The P6 mapping used the channel name `SENSOR.hotspot_fo_c`
 * while the engine raises `SENSOR.hotspot_fo` (SENSOR.<channel> over
 * quality.temperatureChannels), so the FO probe never coloured and the hot-spot tile never fell
 * back to the model.
 *
 * Expected:
 *  - every RULE id ∈ buildRuleDefs(config) ids (templated ids expanded);
 *  - every RULE_PREFIX matches at least one catalogue id;
 *  - every schematic region is coloured by at least one catalogue id, and the FO probe (which
 *    drives the hot-spot tile's model fallback) by the catalogue's FO sensor rule;
 *  - the threshold lines' rules (THERM.HS, PD.LEVEL) are in GET /asset `rules` with a ladder.
 */
import { describe, expect, it } from 'vitest';
import { buildRuleDefs } from '@twin/domain';
import { RULE, RULE_PREFIX } from '../src/ruleIds.js';
import { regionStates, type Region } from '../src/schematic.js';
import { config } from './support.js';

const cfg = config();
const catalogue = buildRuleDefs(cfg).map((d) => d.id);

describe('web rule ids vs the config rule catalogue', () => {
  it.each(Object.entries(RULE))('RULE.%s (%s) is a catalogue rule id', (_k, id) => {
    expect(catalogue).toContain(id);
  });

  it.each(Object.entries(RULE_PREFIX))('RULE_PREFIX.%s (%s) matches a catalogue id', (_k, p) => {
    expect(catalogue.some((id) => id.startsWith(p))).toBe(true);
  });

  it('every schematic region is reachable from a catalogue rule id', () => {
    const regions: Region[] = ['windings', 'oilTank', 'radiators', 'pdMarker', 'foProbe'];
    for (const region of regions) {
      const hit = catalogue.some(
        (ruleId) =>
          regionStates([{ ruleId, state: 'ACTIVE_UNACK', severity: 'alarm' }], 'T2')[region] !==
          null,
      );
      expect(hit, region).toBe(true);
    }
  });

  it('the engine FO sensor rule colours the FO probe (tile model fallback)', () => {
    const fo = cfg.quality.temperatureChannels.find((c) => c.startsWith('hotspot'));
    const id = `SENSOR.${fo}`;
    expect(catalogue).toContain(id);
    expect(
      regionStates([{ ruleId: id, state: 'ACTIVE_UNACK', severity: 'sensor' }], null).foProbe,
    ).toBe('sensor');
  });

  it('threshold-line rules are in the /asset rules with a ladder', () => {
    for (const id of [RULE.thermHs, RULE.pdLevel]) {
      const r = cfg.alarms.rules.find((x) => x.id === id);
      expect(r, id).toBeDefined();
      expect(r?.ladder.some((rung) => rung.setpoint !== undefined)).toBe(true);
    }
  });
});
