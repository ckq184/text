import { describe, expect, test } from 'vitest';
import { skillsListView } from './skills-list-view';

/**
 * Smoke retest 2026-11-30: any failed Skill action (e.g. a 409 delete) set the
 * store error, which replaced the whole list until a page refresh. Only a load
 * failure with nothing to show should replace the list.
 */
describe('skillsListView', () => {
  test('an action error keeps the list and shows a banner', () => {
    expect(
      skillsListView({
        loading: false,
        error: '以下智能体正在使用该 Skill：资料管理员',
        skillCount: 3,
        filteredCount: 3,
      }),
    ).toEqual({
      body: 'list',
      banner: '以下智能体正在使用该 Skill：资料管理员',
    });
  });

  test('a load failure with no skills replaces the list', () => {
    expect(
      skillsListView({
        loading: false,
        error: 'Network error',
        skillCount: 0,
        filteredCount: 0,
      }),
    ).toEqual({ body: 'error', banner: null });
  });

  test('loading, empty and normal states are unchanged', () => {
    expect(
      skillsListView({
        loading: true,
        error: null,
        skillCount: 0,
        filteredCount: 0,
      }).body,
    ).toBe('skeleton');
    expect(
      skillsListView({
        loading: false,
        error: null,
        skillCount: 2,
        filteredCount: 0,
      }),
    ).toEqual({ body: 'empty', banner: null });
    expect(
      skillsListView({
        loading: false,
        error: null,
        skillCount: 2,
        filteredCount: 2,
      }),
    ).toEqual({ body: 'list', banner: null });
  });

  test('an action error over an empty filter still keeps the empty state', () => {
    expect(
      skillsListView({
        loading: false,
        error: 'boom',
        skillCount: 2,
        filteredCount: 0,
      }),
    ).toEqual({ body: 'empty', banner: 'boom' });
  });
});

describe('SkillsPage wiring', () => {
  test('renders through skillsListView with a dismissible banner', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(
      new URL('./SkillsPage.tsx', import.meta.url),
      'utf8',
    );
    expect(source).toContain('skillsListView({');
    expect(source).toContain("view.body === 'error'");
    expect(source).toContain('useSkillsStore.setState({ error: null })');
    expect(source).not.toMatch(/\) : error \? \(/);
  });
});
