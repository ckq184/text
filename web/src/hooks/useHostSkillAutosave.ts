import { useEffect } from 'react';
import { toast } from 'sonner';
import { useAgentProfilesStore } from '../stores/agent-profiles';
import type { useAgentRuntimePolicy } from './useAgentRuntimePolicy';
import { extractErrorMessage } from '../utils/error';
import {
  getHostSkillPolicy,
  hostSkillPolicyForMode,
  type RuntimePolicyMode,
} from '../utils/agent-runtime-policy';
import {
  asApiError,
  sameSkillSourcePolicy,
} from '../utils/agent-runtime-policy-form';

// 宿主机 Skills 自动保存：超时对账、竞态守卫与重试。

type AgentProfilesStoreState = ReturnType<
  typeof useAgentProfilesStore.getState
>;
type HostSkillPolicy = ReturnType<typeof hostSkillPolicyForMode>;

export interface UseHostSkillAutosaveInput {
  selected: AgentProfilesStoreState['profiles'][number] | null;
  draftMode: boolean;
  governance:
    | AgentProfilesStoreState['governanceByProfile'][string]
    | undefined;
  policy: ReturnType<typeof useAgentRuntimePolicy>;
}

const copyPolicy = ({ mode, ids }: HostSkillPolicy): HostSkillPolicy => ({
  mode,
  ids: [...ids],
});

export function useHostSkillAutosave({
  selected,
  draftMode,
  governance,
  policy,
}: UseHostSkillAutosaveInput) {
  const {
    updateProfile,
    refreshProfile,
    loadProfileGovernance,
    retryRuntimeCleanup,
  } = useAgentProfilesStore();
  const {
    hostSkillsMode,
    hostSkillIds,
    hostSkillsSaveStatus,
    runtimeCleanupRepairing,
    hostSkillsSavingRef,
    selectedIdRef,
    confirmedHostSkillPolicyRef,
    attemptedHostSkillPolicyRef,
    setHostSkillsSaving,
    setHostSkillsSaveStatus,
    setHostSkillsMode,
    setHostSkillIds,
    setRuntimeCleanupRepairing,
  } = policy;

  const showPolicy = (shown: HostSkillPolicy) => {
    setHostSkillsMode(shown.mode);
    setHostSkillIds([...shown.ids]);
  };

  useEffect(() => {
    if (
      draftMode ||
      !selected ||
      !governance?.runtime_cleanup_pending ||
      governance.profile.id !== selected.id ||
      hostSkillsSavingRef.current
    ) {
      return;
    }
    const persistedPolicy = getHostSkillPolicy(selected.runtime_policy);
    confirmedHostSkillPolicyRef.current = copyPolicy(persistedPolicy);
    attemptedHostSkillPolicyRef.current = copyPolicy(persistedPolicy);
    setHostSkillsSaveStatus('warning');
  }, [draftMode, governance, selected]);

  const persistHostSkillPolicy = async (nextPolicy: HostSkillPolicy) => {
    if (!selected || draftMode || hostSkillsSavingRef.current) return;
    const profileId = selected.id;
    attemptedHostSkillPolicyRef.current = copyPolicy(nextPolicy);
    hostSkillsSavingRef.current = true;
    setHostSkillsSaving(true);
    setHostSkillsSaveStatus('idle');
    try {
      await updateProfile(profileId, {
        runtime_policy: {
          skills: {
            host: nextPolicy,
          },
        },
      });
      if (selectedIdRef.current === profileId) {
        attemptedHostSkillPolicyRef.current = copyPolicy(nextPolicy);
        confirmedHostSkillPolicyRef.current = copyPolicy(nextPolicy);
        setHostSkillsSaveStatus('saved');
        toast.success('宿主机 Skills 已保存并生效');
      }
    } catch (err) {
      if (selectedIdRef.current === profileId) {
        // The user may have visited another profile and returned while this
        // request was in flight. Restore this request's attempted policy so a
        // retry cannot accidentally send the other render's stale value.
        attemptedHostSkillPolicyRef.current = copyPolicy(nextPolicy);
        const apiError = asApiError(err);
        if (apiError?.body?.persisted === true) {
          confirmedHostSkillPolicyRef.current = copyPolicy(nextPolicy);
          showPolicy(nextPolicy);
          setHostSkillsSaveStatus('warning');
          toast.warning('配置已保存，但工作区运行时清理失败，请重试清理');
        } else if (apiError?.status === 0 || apiError?.status === 408) {
          try {
            const [freshProfile, freshGovernance] = await Promise.all([
              refreshProfile(profileId),
              loadProfileGovernance(profileId),
            ]);
            if (selectedIdRef.current === profileId) {
              attemptedHostSkillPolicyRef.current = copyPolicy(nextPolicy);
              const freshPolicy = getHostSkillPolicy(
                freshProfile.runtime_policy,
              );
              confirmedHostSkillPolicyRef.current = copyPolicy(freshPolicy);
              if (sameSkillSourcePolicy(freshPolicy, nextPolicy)) {
                showPolicy(freshPolicy);
                if (freshGovernance.runtime_cleanup_pending) {
                  setHostSkillsSaveStatus('warning');
                  toast.warning('配置已保存，但工作区运行时清理仍未完成');
                } else {
                  setHostSkillsSaveStatus('saved');
                  toast.success('宿主机 Skills 已确认保存并生效');
                }
              } else {
                // The timed-out PATCH may still be completing on the server.
                // Keep the requested selection visible and offer an
                // idempotent retry instead of claiming either outcome.
                showPolicy(nextPolicy);
                setHostSkillsSaveStatus('uncertain');
                toast.warning('连接中断，暂时无法确认宿主机 Skills 状态');
              }
            }
          } catch {
            if (selectedIdRef.current === profileId) {
              attemptedHostSkillPolicyRef.current = copyPolicy(nextPolicy);
              showPolicy(nextPolicy);
              setHostSkillsSaveStatus('uncertain');
              toast.warning('连接中断，暂时无法确认宿主机 Skills 状态');
            }
          }
        } else {
          const confirmed = confirmedHostSkillPolicyRef.current;
          showPolicy(confirmed);
          setHostSkillsSaveStatus('error');
          toast.error(extractErrorMessage(err, '宿主机 Skills 保存失败'));
        }
      }
    } finally {
      hostSkillsSavingRef.current = false;
      setHostSkillsSaving(false);
    }
  };

  const handleRetryProfileRuntimeCleanup = async () => {
    if (!selected || draftMode || runtimeCleanupRepairing) return;
    const profileId = selected.id;
    setRuntimeCleanupRepairing(true);
    try {
      await retryRuntimeCleanup(profileId);
      if (selectedIdRef.current === profileId) {
        setHostSkillsSaveStatus('saved');
        toast.success('工作区运行时清理已完成');
      }
    } catch (err) {
      if (selectedIdRef.current === profileId) {
        setHostSkillsSaveStatus('warning');
        toast.error(extractErrorMessage(err, '工作区运行时清理失败'));
      }
    } finally {
      setRuntimeCleanupRepairing(false);
    }
  };

  const handleRetryHostSkillSave = () => {
    if (hostSkillsSavingRef.current || draftMode || !selected) return;
    if (hostSkillsSaveStatus === 'warning') {
      void handleRetryProfileRuntimeCleanup();
      return;
    }
    const attempted = attemptedHostSkillPolicyRef.current;
    showPolicy(attempted);
    void persistHostSkillPolicy(attempted);
  };

  const handleHostSkillsModeChange = (mode: RuntimePolicyMode) => {
    if (hostSkillsSavingRef.current || mode === hostSkillsMode) return;
    const nextPolicy = hostSkillPolicyForMode(mode, hostSkillIds);
    setHostSkillsMode(nextPolicy.mode);
    setHostSkillIds(nextPolicy.ids);
    setHostSkillsSaveStatus('idle');
    if (
      !draftMode &&
      selected &&
      !(nextPolicy.mode === 'custom' && nextPolicy.ids.length === 0)
    ) {
      void persistHostSkillPolicy(nextPolicy);
    }
  };

  const handleHostSkillIdsChange = (ids: string[]) => {
    if (hostSkillsSavingRef.current) return;
    const nextPolicy = hostSkillPolicyForMode(hostSkillsMode, ids);
    setHostSkillIds(nextPolicy.ids);
    setHostSkillsSaveStatus('idle');
    if (
      !draftMode &&
      selected &&
      nextPolicy.mode === 'custom' &&
      nextPolicy.ids.length > 0 &&
      nextPolicy.ids.length <= 100
    ) {
      void persistHostSkillPolicy(nextPolicy);
    }
  };

  return {
    handleRetryProfileRuntimeCleanup,
    handleRetryHostSkillSave,
    handleHostSkillsModeChange,
    handleHostSkillIdsChange,
  };
}
