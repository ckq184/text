export const PROVIDER_FAILURE_USER_NOTICE =
  '⚠️ 当前模型服务额度已用尽或暂时不可用，本次处理已停止。请稍后重试，或到「设置 → 模型服务」切换可用模型。';

export const PROVIDER_AUTH_USER_NOTICE =
  '⚠️ 模型服务认证失败：API Key 无效或已过期，本次处理已停止（已跳过自动重试）。请到「设置 → 模型服务」检查并更新 API Key 后重试。';

const MODEL_TURN_FAILED_USER_NOTICE =
  '⚠️ 模型调用失败，本次处理已停止，不会自动重试。请稍后重新发送消息。';

export const AGENT_RUN_FAILED_USER_NOTICE =
  '⚠️ 运行异常中断，本次处理已停止，不会自动重试。请稍后重新发送消息；反复出现时请检查 Agent 与模型配置。';

/**
 * ISSUE-50：运行器报告本轮模型调用失败时给用户的提示，否则返回 null。
 * 用户停止是 `interrupted`、启动与进程错误不带 finalizationReason，都不算。
 * 提示是固定文案，不带错误原文，避免泄露密钥。
 */
export function failedTurnNotice(output: {
  status: string;
  finalizationReason?: string;
  providerFailure?: boolean;
  error?: string;
}): { key: string; text: string } | null {
  if (
    output.status !== 'error' ||
    output.finalizationReason !== 'error' ||
    output.providerFailure ||
    // 损坏的会话记录走原有的自动重置分支。
    output.error?.includes('unrecoverable_transcript:')
  ) {
    return null;
  }
  return isPermanentProviderAuthError(output.error ?? '')
    ? { key: 'provider-auth', text: PROVIDER_AUTH_USER_NOTICE }
    : { key: 'model-turn-failed', text: MODEL_TURN_FAILED_USER_NOTICE };
}

/**
 * Provider 认证/授权类永久性错误：重试注定失败（Key 无效是确定性状态），
 * 必须快速失败并即时透出，而非进入静默退避重试循环。
 *
 * 匹配刻意收窄，避免把 5xx/429/网络抖动等瞬时错误误判为永久：
 * - 行首 HTTP 状态码（Pi runner errorMessage 形态：`401 {"error":…}`）；
 * - Anthropic 官方鉴权失败文案（含被宿主包装的形态）；
 * - 智谱端点中文鉴权失败文案。
 */
const PERMANENT_AUTH_ERROR_PATTERNS: RegExp[] = [
  /^40[13]\b/,
  /authentication_failed/i,
  /invalid[ _]x-api-key/i,
  /invalid_api_key/i,
  /令牌已过期或验证不正确/,
];

export function isPermanentProviderAuthError(error: string): boolean {
  return PERMANENT_AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(error));
}

interface ProviderFailureHealth {
  profileId: string;
  healthy: boolean;
}

interface ProviderFailureDisposition {
  /** Another configured provider can replay the same durable input. */
  retryElsewhere: boolean;
  /** The provider pool is exhausted, so the user input must end visibly. */
  terminal: boolean;
}

/**
 * Decide whether an account/provider failure should remain a control-plane
 * retry signal or become a terminal user-visible failure.
 *
 * The failed provider must be quarantined before this function is called.
 */
export function resolveProviderFailureDisposition(
  selectedProfileId: string | null,
  health: ProviderFailureHealth[],
): ProviderFailureDisposition {
  const retryElsewhere =
    selectedProfileId !== null &&
    health.some(
      (candidate) =>
        candidate.profileId !== selectedProfileId && candidate.healthy,
    );
  return {
    retryElsewhere,
    terminal: !retryElsewhere,
  };
}
