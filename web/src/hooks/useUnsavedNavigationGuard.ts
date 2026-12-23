import { useCallback, useEffect, useRef } from 'react';
import {
  useBeforeUnload,
  useBlocker,
  useLocation,
  useSearchParams,
  type BlockerFunction,
} from 'react-router-dom';
import { createUnsavedNavigationGuard } from '../utils/unsaved-navigation';

// 未保存导航守卫，以及 ?create=1 路由。hasUnsavedChanges 在 hook 调用点之后
// 才算出，所以经 getter 惰性取值。

export interface UseUnsavedNavigationGuardInput {
  getHasUnsavedChanges: () => boolean;
  searchParams: URLSearchParams;
  requestBlankDraft: () => void;
}

export function useUnsavedNavigationGuard(
  input: UseUnsavedNavigationGuardInput,
) {
  const { getHasUnsavedChanges, searchParams, requestBlankDraft } = input;
  const location = useLocation();
  const [, setSearchParams] = useSearchParams();
  const navigationGuardRef = useRef(createUnsavedNavigationGuard());
  const setAllowedSearchParams = useCallback(
    (
      next: URLSearchParams | Record<string, string>,
      options: { replace?: boolean } = {},
    ) => {
      const normalized =
        next instanceof URLSearchParams ? next : new URLSearchParams(next);
      const serialized = normalized.toString();
      const token = navigationGuardRef.current.allowNext({
        pathname: location.pathname,
        search: serialized ? `?${serialized}` : '',
        hash: '',
      });
      setSearchParams(next, options);
      queueMicrotask(() => navigationGuardRef.current.cancelAllowance(token));
    },
    [location.pathname, setSearchParams],
  );

  const shouldBlockNavigation = useCallback<BlockerFunction>(
    ({ currentLocation, nextLocation }) => {
      const hasUnsavedChanges = getHasUnsavedChanges();
      return navigationGuardRef.current.shouldBlock(
        hasUnsavedChanges,
        currentLocation,
        nextLocation,
      );
    },
    [getHasUnsavedChanges],
  );
  const navigationBlocker = useBlocker(shouldBlockNavigation);

  useBeforeUnload(
    useCallback(
      (event) => {
        const hasUnsavedChanges = getHasUnsavedChanges();
        if (!hasUnsavedChanges) return;
        event.preventDefault();
        event.returnValue = '';
      },
      [getHasUnsavedChanges],
    ),
  );

  useEffect(() => {
    if (navigationBlocker.state !== 'blocked') return;
    if (confirm('当前智能体有未保存修改，离开页面会丢失。是否继续？')) {
      navigationBlocker.proceed();
    } else {
      navigationBlocker.reset();
    }
  }, [navigationBlocker]);

  useEffect(() => {
    if (searchParams.get('create') !== '1') return;
    const next = new URLSearchParams(searchParams);
    next.delete('create');
    requestBlankDraft();
    setAllowedSearchParams(next, { replace: true });
  }, [searchParams, setAllowedSearchParams, requestBlankDraft]);

  return { setAllowedSearchParams };
}
