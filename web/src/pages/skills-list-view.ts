/**
 * Which body the Skills page renders, and whether an action error shows as a
 * banner above it. Only a failure with no Skills loaded replaces the list; a
 * failed action (delete/toggle/install) must not hide the existing Skills.
 */
export function skillsListView(state: {
  loading: boolean;
  error: string | null;
  skillCount: number;
  filteredCount: number;
}): { body: 'skeleton' | 'error' | 'empty' | 'list'; banner: string | null } {
  if (state.loading && state.skillCount === 0) {
    return { body: 'skeleton', banner: null };
  }
  if (state.error && state.skillCount === 0) {
    return { body: 'error', banner: null };
  }
  return {
    body: state.filteredCount === 0 ? 'empty' : 'list',
    banner: state.error,
  };
}
