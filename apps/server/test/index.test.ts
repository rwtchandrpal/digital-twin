import { describe, expect, it } from 'vitest';
import { SERVICE_NAME } from '../src/index.js';

describe('server placeholder', () => {
  it('exports its service name', () => {
    expect(SERVICE_NAME).toBe('tx-01-server');
  });
});
