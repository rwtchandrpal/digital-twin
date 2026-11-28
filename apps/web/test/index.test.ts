import { describe, expect, it } from 'vitest';
import { APP_TITLE } from '../src/index.js';

describe('web placeholder', () => {
  it('exports the asset header title', () => {
    expect(APP_TITLE).toContain('TX-01');
  });
});
