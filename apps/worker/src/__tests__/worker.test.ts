import { describe, expect, it } from 'vitest';
import { WORKER_QUEUES } from '../index.js';

describe('worker stub', () => {
  it('defines the six QueueOS background queues', () => {
    expect(WORKER_QUEUES).toEqual([
      'outbox-relay',
      'reminders',
      'expiry',
      'analytics',
      'notifications',
      'cleanup',
    ]);
  });
});
