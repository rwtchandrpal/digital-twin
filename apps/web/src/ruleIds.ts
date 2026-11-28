/**
 * Every alarm rule id the web maps to a display element, in one place, so a guard test
 * (test/ruleIds.test.ts) can check each one against the config rule catalogue
 * (@twin/domain buildRuleDefs: templated ids like SENSOR.<channel> expanded).
 */
export const RULE = {
  thermHs: 'THERM.HS',
  thermTo: 'THERM.TO',
  coolResidual: 'COOL.RESIDUAL',
  loadOver: 'LOAD.OVER',
  dgaStatus: 'DGA.STATUS',
  dgaC2h2: 'DGA.C2H2',
  pdLevel: 'PD.LEVEL',
  /** FO hot-spot probe data-quality rule (schematic FO probe, hot-spot tile model fallback). */
  sensorFo: 'SENSOR.hotspot_fo',
} as const;

/** Rule families the web matches by prefix (each must match at least one catalogue id). */
export const RULE_PREFIX = {
  dgaRate: 'DGA.RATE.',
  commsStale: 'COMMS.STALE',
} as const;
