import { describe, expect, it } from 'vitest';
import { cn } from '../index.js';

describe('cn', () => {
  it('merges conditional classes and resolves Tailwind conflicts', () => {
    const show = Boolean(0);
    expect(cn('px-2 py-1', show && 'hidden', 'px-4')).toBe('py-1 px-4');
  });
});
