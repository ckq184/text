import type {
  AudienceMode,
  ChannelAccount,
  ChannelProvider,
  ChannelMount,
  ChannelRoutingMode,
  RegisteredGroup,
  SubAgent,
} from './types.js';
import { getChannelType } from './im-channel.js';
import {
  channelConversationJid,
  parseChannelAddress,
} from './channel-address.js';
import { isThreadMapCapableChat } from './im-channel-capabilities.js';
import { requiresMention as feishuRequiresMention } from './feishu-conversation-policy.js';
import {
  getAgent,
  getChannelAccount,
  getAllRegisteredGroups,
  getDefaultChannelAccount,
  getGroupsByTargetAgent,
  getJidsByFolder,
  getLegacyChannelAccount,
  getRegisteredGroup,
  getHomeGroup,
  setRegisteredGroup,
  updateAgentLastImJid,
  VALID_ACTIVATION_MODES,
} from './db.js';
import { normalizeLegacyOwnerMention } from './im-audience-policy.js';
import { getWebDeps } from './web-context.js';
import {
  resolveChannelConversationKind,
  type ChannelConversationKind,
} from './channel-conversation-kind.js';

interface ChannelMountResolutionDeps {
  getAgent: (
    sessionId: string,
  ) => Pick<SubAgent, 'id' | 'chat_jid'> | undefined;
  getRegisteredGroup: (jid: string) => RegisteredGroup | undefined;
  getJidsByFolder?: (folder: string) => string[];
}

interface ChannelMountUpdateOptions {
  replyPolicy?: 'source_only' | 'mirror';
  activationMode?: ChannelMount['activation_mode'];
  audienceMode?: ChannelMount['audience_mode'];
  ownerImId?: string | null;
}

interface NativeContextMetadata {
  chat_mode?: string | null;
  group_message_type?: string | null;
  native_context_type?: string | null;
  thread_capable?: boolean | null;
  activation_mode?: RegisteredGroup['activation_mode'] | null;
}

interface RestoreDefaultChannelMountDeps {
  getAccount: (id: string) => ChannelAccount | undefined;
  getDefaultAccount: (provider: ChannelProvider) => ChannelAccount | undefined;
  getLegacyAccount?: (provider: ChannelProvider) => ChannelAccount | undefined;
  getGroup: (jid: string) => RegisteredGroup | undefined;
  getHome: () => (RegisteredGroup & { jid: string }) | undefined;
  getJidsByFolder?: (folder: string) => string[];
  /** Workspaces that are in the process of being deleted and cannot be targets. */
  excludedWorkspaceJids?: ReadonlySet<string>;
}

interface ThreadMapMountLookupDeps {
  getAllGroups: () => Record<string, RegisteredGroup>;
  getGroup: (jid: string) => RegisteredGroup | undefined;
  getJidsByFolder?: (folder: string) => string[];
}

type RestoreDefaultChannelMountResult =
  | {
      status: 'resolved';
      workspaceJid: string;
      routingMode: ChannelRoutingMode;
      accountId: string | null;
      updated: RegisteredGroup;
    }
  | {
      status: 'unavailable';
      reason: 'account_mismatch' | 'missing_default_workspace';
    };

type NativeContextMountUpgradeResult =
  | { status: 'upgraded' | 'unchanged'; updated: RegisteredGroup }
  | {
      status: 'conflict';
      reason: 'bound_to_session' | 'missing_workspace';
    };

type ChannelMountTargetResolution =
  | {
      status: 'resolved';
      effectiveJid: string;
      workspaceJid: string;
      workspace: RegisteredGroup;
      agentId: string | null;
      workspaceMismatch?: {
        storedWorkspaceJid: string;
        actualWorkspaceJid: string;
      };
    }
  | {
      status: 'stale';
      reason: 'missing_session' | 'missing_workspace';
      sessionId?: string;
      workspaceJid: string;
    };

/**
 * A native-context container owns many platform conversations (for example a
 * Feishu topic group). It must route through thread_map;
 * ordinary chats can route either to a workspace main conversation or one
 * explicitly selected session.
 */
export function isNativeContextContainer(
  channelJid: string,
  group: RegisteredGroup,
  liveInfo: NativeContextMetadata = {},
): boolean {
  const persisted = group as RegisteredGroup & NativeContextMetadata;
  const channelType = getChannelType(channelJid);
  const chatMode =
    liveInfo.chat_mode ?? persisted.chat_mode ?? group.feishu_chat_mode;
  const groupMessageType =
    liveInfo.group_message_type ??
    persisted.group_message_type ??
    group.feishu_group_message_type;
  if (channelType === 'feishu') {
    if (chatMode === 'topic' || groupMessageType === 'thread') return true;
    if (chatMode === 'p2p') return false;
    if (chatMode === 'group') {
      return feishuRequiresMention(
        liveInfo.activation_mode ?? group.activation_mode,
        group.require_mention,
      );
    }
  }
  return isThreadMapCapableChat({
    channel_type: channelType,
    chat_mode: chatMode,
    group_message_type: groupMessageType,
    native_context_type:
      liveInfo.native_context_type ?? persisted.native_context_type,
    thread_capable: liveInfo.thread_capable ?? persisted.thread_capable,
  });
}

/**
 * Resolve the channel account's default workspace before mutating a mount.
 * This lets REST endpoints perform a single committed update: a failed restore
 * can never leave a channel temporarily unbound.
 */
export function buildRestoreDefaultChannelMountUpdate(
  channelJid: string,
  group: RegisteredGroup,
  deps: RestoreDefaultChannelMountDeps,
  liveInfo: NativeContextMetadata = {},
): RestoreDefaultChannelMountResult {
  const provider = getChannelType(channelJid) as ChannelProvider | null;
  const encodedAccountId = parseChannelAddress(channelJid)?.channelAccountId;
  const storedAccountId = group.channel_account_id;
  if (
    storedAccountId &&
    encodedAccountId &&
    storedAccountId !== encodedAccountId
  ) {
    return { status: 'unavailable', reason: 'account_mismatch' };
  }
  const accountId = storedAccountId ?? encodedAccountId ?? null;

  let account = accountId ? deps.getAccount(accountId) : undefined;
  if (!provider) {
    return { status: 'unavailable', reason: 'account_mismatch' };
  }

  // Historical unscoped JIDs belong to the legacy default account, even if
  // the user later selected another account as the UI default.
  if (!account && !encodedAccountId && !storedAccountId) {
    account =
      deps.getLegacyAccount?.(provider) ?? deps.getDefaultAccount(provider);
  }

  let workspaceJid: string | null = null;
  if (account?.default_workspace_jid) {
    const resolved = resolveWorkspaceJid(account.default_workspace_jid, {
      getRegisteredGroup: deps.getGroup,
      getJidsByFolder: deps.getJidsByFolder,
    });
    const workspace = resolved ? deps.getGroup(resolved) : undefined;
    if (resolved && !deps.excludedWorkspaceJids?.has(resolved) && workspace) {
      workspaceJid = resolved;
    }
  }

  if (!workspaceJid) {
    const homeJid = deps.getHome()?.jid ?? null;
    workspaceJid =
      homeJid && !deps.excludedWorkspaceJids?.has(homeJid) ? homeJid : null;
  }
  if (!workspaceJid) {
    return { status: 'unavailable', reason: 'missing_default_workspace' };
  }

  const routingMode: ChannelRoutingMode = isNativeContextContainer(
    channelJid,
    group,
    liveInfo,
  )
    ? 'thread_map'
    : 'single_session';
  return {
    status: 'resolved',
    workspaceJid,
    routingMode,
    accountId: account?.id ?? accountId,
    updated: {
      ...buildWorkspaceMountUpdate(group, workspaceJid, routingMode, {
        replyPolicy: 'source_only',
      }),
      ...((account?.id ?? accountId)
        ? { channel_account_id: account?.id ?? accountId ?? undefined }
        : {}),
    },
  };
}

/** Resolve and commit the default target in one write. */
export function restoreDefaultChannelMount(
  channelJid: string,
  group: RegisteredGroup,
  liveInfo: NativeContextMetadata = {},
): RestoreDefaultChannelMountResult {
  const resolved = buildRestoreDefaultChannelMountUpdate(
    channelJid,
    group,
    {
      getAccount: getChannelAccount,
      getDefaultAccount: getDefaultChannelAccount,
      getLegacyAccount: getLegacyChannelAccount,
      getGroup: getRegisteredGroup,
      getHome: getHomeGroup,
      getJidsByFolder,
    },
    liveInfo,
  );
  if (resolved.status === 'resolved') {
    commitChannelMountUpdate(channelJid, resolved.updated);
  }
  return resolved;
}

/**
 * Resolve the channel-account default without committing it.
 *
 * Workspace deletion uses this to prepare every channel reroute first, then
 * persist those updates in the same database transaction as the workspace
 * deletion. Excluding the disappearing workspace is important when a Bot
 * account itself names that workspace as its default.
 */
export function resolveDefaultChannelMountForWorkspaceDeletion(
  channelJid: string,
  group: RegisteredGroup,
  excludedWorkspaceJids: ReadonlySet<string>,
): RestoreDefaultChannelMountResult {
  return buildRestoreDefaultChannelMountUpdate(channelJid, group, {
    getAccount: getChannelAccount,
    getDefaultAccount: getDefaultChannelAccount,
    getLegacyAccount: getLegacyChannelAccount,
    getGroup: getRegisteredGroup,
    getHome: getHomeGroup,
    getJidsByFolder,
    excludedWorkspaceJids,
  });
}

/**
 * Upgrade a newly detected native-context container before its first message
 * is routed. A container bound to one fixed session is an invalid state and is
 * rejected. Multiple native-context containers may share one workspace;
 * context identities remain isolated by their account-scoped source JID.
 */
export function upgradeNativeContextChannelMount(
  channelJid: string,
  group: RegisteredGroup,
): NativeContextMountUpgradeResult {
  if (group.target_agent_id) {
    return { status: 'conflict', reason: 'bound_to_session' };
  }
  if (!group.target_main_jid) {
    return { status: 'conflict', reason: 'missing_workspace' };
  }
  if (group.binding_mode === 'thread_map') {
    return { status: 'unchanged', updated: group };
  }

  const workspaceJid = resolveWorkspaceJid(group.target_main_jid, {
    getRegisteredGroup,
    getJidsByFolder,
  });
  if (!workspaceJid) {
    return { status: 'conflict', reason: 'missing_workspace' };
  }
  if (!getRegisteredGroup(workspaceJid)) {
    return { status: 'conflict', reason: 'missing_workspace' };
  }

  const updated = buildWorkspaceMountUpdate(group, workspaceJid, 'thread_map');
  commitChannelMountUpdate(channelJid, updated);
  return { status: 'upgraded', updated };
}

export function resolveWorkspaceJid(
  workspaceJid: string | undefined,
  deps: Pick<
    ChannelMountResolutionDeps,
    'getRegisteredGroup' | 'getJidsByFolder'
  >,
): string | null {
  if (!workspaceJid) return null;
  if (deps.getRegisteredGroup(workspaceJid)) return workspaceJid;

  // Legacy compatibility: old records sometimes stored web:{folder} instead
  // of the actual registered web:{uuid} workspace JID.
  if (!workspaceJid.startsWith('web:')) return null;
  const folder = workspaceJid.slice(4);
  const candidates = deps.getJidsByFolder?.(folder) ?? [];
  for (const jid of candidates) {
    if (jid.startsWith('web:') && deps.getRegisteredGroup(jid)) return jid;
  }
  return null;
}

export function resolveChannelMountTarget(
  mount: Pick<ChannelMount, 'session_id' | 'workspace_jid'>,
  deps: Pick<ChannelMountResolutionDeps, 'getAgent' | 'getRegisteredGroup'>,
): ChannelMountTargetResolution {
  if (mount.session_id) {
    const session = deps.getAgent(mount.session_id);
    if (!session?.chat_jid) {
      return {
        status: 'stale',
        reason: 'missing_session',
        sessionId: mount.session_id,
        workspaceJid: mount.workspace_jid,
      };
    }
    const workspace = deps.getRegisteredGroup(session.chat_jid);
    if (!workspace) {
      return {
        status: 'stale',
        reason: 'missing_workspace',
        sessionId: mount.session_id,
        workspaceJid: session.chat_jid,
      };
    }
    return {
      status: 'resolved',
      effectiveJid: `${session.chat_jid}#agent:${mount.session_id}`,
      workspaceJid: session.chat_jid,
      workspace,
      agentId: mount.session_id,
      ...(mount.workspace_jid !== session.chat_jid
        ? {
            workspaceMismatch: {
              storedWorkspaceJid: mount.workspace_jid,
              actualWorkspaceJid: session.chat_jid,
            },
          }
        : {}),
    };
  }

  const workspace = deps.getRegisteredGroup(mount.workspace_jid);
  if (!workspace) {
    return {
      status: 'stale',
      reason: 'missing_workspace',
      workspaceJid: mount.workspace_jid,
    };
  }
  return {
    status: 'resolved',
    effectiveJid: mount.workspace_jid,
    workspaceJid: mount.workspace_jid,
    workspace,
    agentId: null,
  };
}

export function buildSessionMountUpdate(
  group: RegisteredGroup,
  sessionId: string,
  options: ChannelMountUpdateOptions = {},
): RegisteredGroup {
  return {
    ...group,
    target_agent_id: sessionId,
    target_main_jid: undefined,
    binding_mode: 'single_context',
    reply_policy: options.replyPolicy ?? group.reply_policy ?? 'source_only',
    ...(options.activationMode !== undefined
      ? { activation_mode: options.activationMode }
      : {}),
    ...(options.audienceMode !== undefined
      ? { audience_mode: options.audienceMode }
      : {}),
    ...(options.ownerImId !== undefined
      ? { owner_im_id: options.ownerImId ?? undefined }
      : {}),
  };
}

export function buildWorkspaceMountUpdate(
  group: RegisteredGroup,
  workspaceJid: string,
  routingMode: ChannelRoutingMode,
  options: ChannelMountUpdateOptions = {},
): RegisteredGroup {
  return {
    ...group,
    target_agent_id: undefined,
    target_main_jid: workspaceJid,
    binding_mode:
      routingMode === 'thread_map' ? 'thread_map' : 'single_context',
    reply_policy: options.replyPolicy ?? group.reply_policy ?? 'source_only',
    ...(options.activationMode !== undefined
      ? { activation_mode: options.activationMode }
      : {}),
    ...(options.audienceMode !== undefined
      ? { audience_mode: options.audienceMode }
      : {}),
    ...(options.ownerImId !== undefined
      ? { owner_im_id: options.ownerImId ?? undefined }
      : {}),
  };
}

export function buildUnmountUpdate(
  group: RegisteredGroup,
  options: { resetActivation?: boolean } = {},
): RegisteredGroup {
  return {
    ...group,
    target_agent_id: undefined,
    target_main_jid: undefined,
    binding_mode: 'single_context',
    ...(options.resetActivation ? { activation_mode: 'auto' as const } : {}),
  };
}

/**
 * Canonical write path for IM channel bindings. `setRegisteredGroup` updates
 * both the legacy routing columns and the normalized channel-mount mirrors in
 * one DB transaction; this function also keeps the live router cache aligned.
 */
export function commitChannelMountUpdate(
  channelJid: string,
  updated: RegisteredGroup,
): void {
  setRegisteredGroup(channelJid, updated);
  const deps = getWebDeps();
  if (!deps) return;
  const groups = deps.getRegisteredGroups();
  if (groups[channelJid]) groups[channelJid] = updated;
  deps.clearImFailCounts?.(channelJid);
}

export function hasSessionMountConflict(
  group: RegisteredGroup,
  sessionId: string,
): boolean {
  return (
    (group.target_agent_id !== undefined &&
      group.target_agent_id !== sessionId) ||
    !!group.target_main_jid
  );
}

export function matchesWorkspaceMount(
  group: RegisteredGroup,
  workspaceJid: string,
  legacyWorkspaceJid: string,
): boolean {
  return (
    group.target_main_jid === workspaceJid ||
    group.target_main_jid === legacyWorkspaceJid
  );
}

export function hasWorkspaceMountConflict(
  group: RegisteredGroup,
  workspaceJid: string,
  legacyWorkspaceJid: string,
): boolean {
  return (
    !!group.target_agent_id ||
    (!!group.target_main_jid &&
      !matchesWorkspaceMount(group, workspaceJid, legacyWorkspaceJid))
  );
}

/**
 * Whether another native-context source still maps threads into a workspace.
 *
 * A workspace may be shared by many Feishu topic groups.
 * Callers use this after moving/removing one source so the workspace only
 * returns to horizontal/manual navigation when the final thread-map source
 * leaves. Both canonical `web:{uuid}` and historical `web:{folder}` targets
 * are normalized before comparison.
 */
export function hasRemainingThreadMapMount(
  workspaceJid: string,
  excludingImJid?: string,
  deps: ThreadMapMountLookupDeps = {
    getAllGroups: getAllRegisteredGroups,
    getGroup: getRegisteredGroup,
    getJidsByFolder,
  },
): boolean {
  const canonicalWorkspaceJid =
    resolveWorkspaceJid(workspaceJid, {
      getRegisteredGroup: deps.getGroup,
      getJidsByFolder: deps.getJidsByFolder,
    }) ?? workspaceJid;
  const workspace = deps.getGroup(canonicalWorkspaceJid);
  const legacyWorkspaceJid = workspace
    ? `web:${workspace.folder}`
    : workspaceJid;

  return Object.entries(deps.getAllGroups()).some(([jid, group]) => {
    if (jid === excludingImJid || group.binding_mode !== 'thread_map') {
      return false;
    }
    const mountedWorkspaceJid = resolveWorkspaceJid(group.target_main_jid, {
      getRegisteredGroup: deps.getGroup,
      getJidsByFolder: deps.getJidsByFolder,
    });
    return mountedWorkspaceJid
      ? mountedWorkspaceJid === canonicalWorkspaceJid
      : matchesWorkspaceMount(group, canonicalWorkspaceJid, legacyWorkspaceJid);
  });
}

/**
 * Stop treating a workspace as a live topic-map target without deleting any
 * sessions or context mappings created while it was bound. Rebinding the same
 * topic channel can therefore resume the existing history.
 */
export function buildDetachedWorkspaceUpdate(
  workspace: RegisteredGroup,
): RegisteredGroup {
  return {
    ...workspace,
    conversation_source: 'manual',
    conversation_nav_mode: 'horizontal',
  };
}

/** Keep workspace navigation aligned with an active native thread-map mount. */
export function buildNativeThreadWorkspaceUpdate(
  workspace: RegisteredGroup,
): RegisteredGroup {
  return {
    ...workspace,
    // Preserve the historical Feishu marker when it already exists; all new
    // providers use the provider-neutral native_thread value.
    conversation_source:
      workspace.conversation_source === 'feishu_thread'
        ? 'feishu_thread'
        : 'native_thread',
    conversation_nav_mode: 'vertical_threads',
  };
}

// ─── Group binding route helpers (ISSUE-11 B1) ──────────────────────────────
//
// Single shared implementations of the helper families that routes/agents.ts
// and routes/config.ts previously maintained as parallel copies. Semantics
// chosen per the ISSUE-11 convergence decisions (user decision #6):
//   - markNativeContextWorkspace takes the config folding version: legacy
//     `web:{folder}` aliases fold onto the registered workspace jid before
//     the native-thread markers are written.
//   - cache sync takes the guarded variant (`if (groups[jid])`): a write
//     must never create a phantom router-cache entry.
//   - detach unifies on the group-object signature with the binding-mode
//     guard inside the helper (more robust than the string-only variant).

export type ChannelChatInfo = NativeContextMetadata & {
  avatar?: string;
  name?: string;
  user_count?: string;
};

/** Lookup + persistence deps for the shared group-binding helpers. */
export interface GroupBindingUpdateDeps extends ThreadMapMountLookupDeps {
  setGroup: (jid: string, group: RegisteredGroup) => void;
  /** Live router cache; guarded writes never create phantom entries. */
  getInMemoryGroups?: () => Record<string, RegisteredGroup> | undefined;
}

function groupBindingLookupDeps(): Pick<
  GroupBindingUpdateDeps,
  'getAllGroups' | 'getGroup' | 'getJidsByFolder'
> {
  return {
    getAllGroups: getAllRegisteredGroups,
    getGroup: getRegisteredGroup,
    getJidsByFolder,
  };
}

/**
 * Resolve the registered workspace a binding target names. Historical rows
 * sometimes stored `target_main_jid` as the `web:{folder}` alias instead of
 * the registered `web:{uuid}` JID; the alias folds onto the registered jid
 * (returns its live group) so binding writes and native-thread markers
 * survive the format drift. Unresolvable targets return null and callers
 * treat that as a silent no-op.
 */
export function resolveWorkspaceForBinding(
  targetMainJid: string,
  deps: Pick<ThreadMapMountLookupDeps, 'getAllGroups' | 'getGroup'> = {
    getAllGroups: getAllRegisteredGroups,
    getGroup: getRegisteredGroup,
  },
): { jid: string; group: RegisteredGroup } | null {
  const direct = deps.getGroup(targetMainJid);
  if (direct) return { jid: targetMainJid, group: direct };
  if (!targetMainJid.startsWith('web:')) return null;

  const folder = targetMainJid.slice(4);
  for (const [jid, group] of Object.entries(deps.getAllGroups())) {
    if (jid.startsWith('web:') && group.folder === folder) {
      return { jid, group };
    }
  }
  return null;
}

/**
 * Persist a RegisteredGroup update and sync the in-memory router cache.
 * Guarded: the cache is only refreshed for jids it already tracks, so a
 * write never creates a phantom cache entry for an unmounted jid.
 */
export function applyRegisteredGroupUpdate(
  jid: string,
  updated: RegisteredGroup,
  deps: Pick<GroupBindingUpdateDeps, 'setGroup' | 'getInMemoryGroups'> = {
    setGroup: setRegisteredGroup,
    getInMemoryGroups: () => getWebDeps()?.getRegisteredGroups(),
  },
): void {
  deps.setGroup(jid, updated);
  const groups = deps.getInMemoryGroups?.();
  if (groups?.[jid]) groups[jid] = updated;
}

/**
 * Mark a binding target's workspace as native-thread navigated. Legacy
 * `web:{folder}` targets fold onto the registered jid first (user decision
 * #6): the marker is written where the router actually looks, never lost to
 * the stale alias. Unregistered targets are a silent no-op.
 */
export function markNativeContextWorkspace(
  targetMainJid: string,
  deps: GroupBindingUpdateDeps = {
    ...groupBindingLookupDeps(),
    setGroup: setRegisteredGroup,
    getInMemoryGroups: () => getWebDeps()?.getRegisteredGroups(),
  },
): void {
  const workspace = resolveWorkspaceForBinding(targetMainJid, deps);
  if (!workspace) return;
  applyRegisteredGroupUpdate(
    workspace.jid,
    {
      ...workspace.group,
      conversation_source: 'native_thread',
      conversation_nav_mode: 'vertical_threads',
    },
    deps,
  );
}

/**
 * Keep native-thread navigation while any Feishu topic group still maps into
 * the workspace. The source update must be committed before calling this
 * helper. Guards inside: a non-thread_map previous binding never detaches,
 * and rebinding the same workspace as thread_map keeps the markers.
 */
export function detachThreadMapWorkspaceIfLast(
  previous: Pick<RegisteredGroup, 'binding_mode' | 'target_main_jid'>,
  excludingImJid: string,
  nextWorkspaceJid?: string,
  nextRoutingMode?: 'single_session' | 'thread_map',
  deps: GroupBindingUpdateDeps = {
    ...groupBindingLookupDeps(),
    setGroup: setRegisteredGroup,
    getInMemoryGroups: () => getWebDeps()?.getRegisteredGroups(),
  },
): void {
  if (previous.binding_mode !== 'thread_map' || !previous.target_main_jid) {
    return;
  }
  const workspace = resolveWorkspaceForBinding(previous.target_main_jid, deps);
  if (!workspace) return;
  const nextWorkspace =
    nextRoutingMode === 'thread_map' && nextWorkspaceJid
      ? resolveWorkspaceForBinding(nextWorkspaceJid, deps)
      : null;
  if (nextWorkspace?.jid === workspace.jid) return;
  if (hasRemainingThreadMapMount(workspace.jid, excludingImJid, deps)) return;

  applyRegisteredGroupUpdate(
    workspace.jid,
    buildDetachedWorkspaceUpdate(workspace.group),
    deps,
  );
}

/** Response-policy fields a binding request may carry; invalid values are ignored. */
export function parseBindingPolicy(
  imJid: string,
  body: Record<string, unknown>,
): {
  activationMode?: RegisteredGroup['activation_mode'];
  audienceMode?: AudienceMode;
  ownerImId?: string;
} {
  const policy = {
    activationMode:
      typeof body.activation_mode === 'string' &&
      VALID_ACTIVATION_MODES.has(body.activation_mode)
        ? (body.activation_mode as RegisteredGroup['activation_mode'])
        : undefined,
    audienceMode:
      body.audience_mode === 'everyone' || body.audience_mode === 'owner_only'
        ? (body.audience_mode as AudienceMode)
        : undefined,
  };
  return {
    ...(getChannelType(imJid) === 'feishu'
      ? normalizeLegacyOwnerMention(policy)
      : policy),
    ownerImId:
      typeof body.owner_im_id === 'string'
        ? body.owner_im_id.trim() || undefined
        : undefined,
  };
}

/** Commit a workspace binding and settle both the old and new thread-map workspaces. */
export function mountChannelOnWorkspace(
  imJid: string,
  group: RegisteredGroup,
  workspaceJid: string,
  routingMode: ChannelRoutingMode,
  chatInfo: ChannelChatInfo | null | undefined,
  options: ChannelMountUpdateOptions,
): void {
  commitChannelMountUpdate(imJid, {
    ...buildWorkspaceMountUpdate(group, workspaceJid, routingMode, options),
    feishu_chat_mode: chatInfo?.chat_mode ?? group.feishu_chat_mode,
    feishu_group_message_type:
      chatInfo?.group_message_type ?? group.feishu_group_message_type,
    ...(options.ownerImId !== undefined
      ? { owner_claim_source: 'configured' as const }
      : {}),
  });
  detachThreadMapWorkspaceIfLast(group, imJid, workspaceJid, routingMode);
  if (routingMode === 'thread_map') markNativeContextWorkspace(workspaceJid);
}

/** Provider-neutral classification of a channel chat (group/direct/unknown). */
export function getConversationKind(
  imJid: string,
  group: Pick<RegisteredGroup, 'feishu_chat_mode'>,
  chatInfo?: ChannelChatInfo | null,
): ChannelConversationKind {
  return resolveChannelConversationKind(imJid, {
    feishu_chat_mode: group.feishu_chat_mode,
    chat_mode: chatInfo?.chat_mode,
  });
}

// Only fetches live chat metadata — does NOT compute threadCapable. That
// decision must be (re-)computed by the caller against a freshly re-read
// imGroup taken AFTER this await, never against the pre-await snapshot:
// getChannelChatInfo is a real network call that yields the event loop,
// during which the message router can upgrade native_context_type from 'none'
// to 'thread' for this exact imJid. Using a stale imGroup here would compute
// threadCapable from outdated persisted state and could bind a
// now-native-thread-capable container as a fixed single_session, breaking that
// thread's session isolation from its siblings. See callers for the
// fresh-read + recompute pattern.
export async function fetchLiveChatInfo(
  imJid: string,
): Promise<{ chatInfo?: ChannelChatInfo | null }> {
  const channelType = getChannelType(imJid);
  if (!channelType) return {};
  const deps = getWebDeps();
  const chatInfo = deps?.getChannelChatInfo
    ? ((await deps.getChannelChatInfo(imJid)) as ChannelChatInfo | null)
    : null;
  return { chatInfo };
}

/**
 * Whether the channel account encoded in the chat JID still matches the row's
 * stored account. Legacy/default account chats intentionally retain their
 * historical unscoped JID while the normalized account id is stored on the
 * row, so only the legacy default account may be stored without being encoded.
 */
export function hasConsistentChannelAccount(
  imJid: string,
  group: RegisteredGroup,
): boolean {
  const encodedAccountId = parseChannelAddress(imJid)?.channelAccountId ?? null;
  const storedAccountId = group.channel_account_id ?? null;
  if (encodedAccountId !== storedAccountId) {
    if (!encodedAccountId && storedAccountId) {
      return getChannelAccount(storedAccountId)?.is_legacy_default === true;
    }
    return false;
  }
  if (!storedAccountId) return true;
  return getChannelAccount(storedAccountId) !== undefined;
}

/** Keep the agent's fallback reply route when another bound chat remains. */
export function refreshAgentLastImJid(agentId: string): void {
  const agent = getAgent(agentId);
  if (!agent) return;
  const remaining = getGroupsByTargetAgent(agentId);
  const current = agent.last_im_jid
    ? channelConversationJid(agent.last_im_jid)
    : null;
  if (current && remaining.some(({ jid }) => jid === current)) return;

  remaining.sort((a, b) => {
    const dateDiff =
      Date.parse(b.group.added_at) - Date.parse(a.group.added_at);
    if (Number.isFinite(dateDiff) && dateDiff !== 0) return dateDiff;
    return a.jid.localeCompare(b.jid);
  });
  updateAgentLastImJid(agentId, remaining[0]?.jid ?? null);
}
