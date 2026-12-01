import { describe, expect, test } from 'vitest';
import { navItems } from './nav-items';

/**
 * BUG-04 (smoke 2026-11-30): THESIS-23 removed the Settings "memory" tab and
 * its redirect without adding another way in, leaving /memory an orphan route
 * reachable only by typing the URL.
 */
describe('primary navigation', () => {
  test('links to the workspace memory page', () => {
    expect(navItems).toContainEqual(
      expect.objectContaining({ path: '/memory', label: '记忆' }),
    );
  });
});
