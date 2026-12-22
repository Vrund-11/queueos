import { ROLE_ENUM } from '@queueos/contracts';
import { describe, expect, it } from 'vitest';

describe('web stub', () => {
  it('consumes shared QueueOS contract roles', () => {
    expect(ROLE_ENUM).toContain('org_admin');
  });
});
