/**
 * Agent 档案领域访问器：运行策略、身份 hash、Prompt 版本、档案 CRUD、
 * Builder 草稿与工作区绑定。
 *
 * 从 `src/db.ts` 原样搬出（THESIS-33）。连接由 `src/db.ts` 绑定，本模块
 * 经 `getDatabase()` 取用；`src/db.ts` 是唯一对外入口。
 */
import { getDatabase } from './connection.js';
import { getActiveAccount } from './accounts.js';
import {
  countAgentChannelMountsForProfile,
  syncAgentChannelMountsForWorkspaceFolder,
} from './workspaces.js';
import crypto from 'crypto';
import { normalizeAgentEffort } from '../agent-effort.js';
import { logger } from '../logger.js';
import {
  AgentProfile,
  AgentBuilderDefinition,
  AgentBuilderDraft,
  AgentProfilePromptMode,
  AgentProfilePrompts,
  AgentProfilePromptVersion,
  AgentProfileRuntimePolicy,
  InteractionMode,
  WorkspaceAgentProfileBinding,
} from '../types.js';
import {
  includeClaudePresetForMode,
  normalizeAgentProfilePrompts,
  promptModeFromLegacyPreset,
} from '../agent-profile-prompts.js';

const DEFAULT_AGENT_PROFILE_NAME = 'CKQClaw';
const LEGACY_DEFAULT_AGENT_PROFILE_NAMES = ['Default Agent'];

const DEFAULT_AGENT_PROFILE_RUNTIME_POLICY: AgentProfileRuntimePolicy = {
  reasoning: { effort: 'inherit' },
  context: {
    source: 'managed',
    auto_compact_window: 0,
    auto_compact_percentage: 0,
  },
  skills: { mode: 'inherit', ids: [] },
  mcp: { mode: 'inherit', ids: [] },
};

type RuntimePolicyInput = Partial<{
  reasoning: Partial<AgentProfileRuntimePolicy['reasoning']> | null;
  context: Partial<AgentProfileRuntimePolicy['context']> | null;
  skills:
    | (Partial<Omit<AgentProfileRuntimePolicy['skills'], 'host'>> & {
        host?: Partial<
          NonNullable<AgentProfileRuntimePolicy['skills']['host']>
        > | null;
      })
    | null;
  mcp: Partial<AgentProfileRuntimePolicy['mcp']> | null;
}>;

function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function normalizeMode<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

export function normalizeAgentProfileRuntimePolicy(
  input?: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
): AgentProfileRuntimePolicy {
  const raw = (input ?? {}) as RuntimePolicyInput | AgentProfileRuntimePolicy;
  const normalized: AgentProfileRuntimePolicy = {
    reasoning: {
      effort: normalizeAgentEffort(raw.reasoning?.effort),
    },
    context: {
      source: normalizeMode(
        raw.context?.source,
        ['managed', 'host_claude'] as const,
        'managed',
      ),
      auto_compact_window: (() => {
        const value = raw.context?.auto_compact_window;
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value <= 0
        ) {
          return 0;
        }
        return Math.min(1_000_000, Math.max(100_000, Math.floor(value)));
      })(),
      auto_compact_percentage: (() => {
        const value = raw.context?.auto_compact_percentage;
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value <= 0
        ) {
          return 0;
        }
        return Math.min(90, Math.max(50, Math.floor(value)));
      })(),
    },
    skills: {
      mode: normalizeMode(
        raw.skills?.mode,
        ['inherit', 'custom', 'disabled'] as const,
        'inherit',
      ),
      ids: normalizeIdList(raw.skills?.ids),
      ...(raw.skills?.host
        ? {
            host: {
              mode: normalizeMode(
                raw.skills.host.mode,
                ['inherit', 'custom', 'disabled'] as const,
                'disabled',
              ),
              ids: normalizeIdList(raw.skills.host.ids),
            },
          }
        : {}),
    },
    mcp: {
      mode: normalizeMode(
        raw.mcp?.mode,
        ['inherit', 'custom', 'disabled'] as const,
        'inherit',
      ),
      ids: normalizeIdList(raw.mcp?.ids),
    },
  };
  if (normalized.context.auto_compact_percentage > 0) {
    normalized.context.auto_compact_window = 0;
  }
  return normalized;
}

/** Merge a PATCH-shaped policy without resetting omitted sibling fields. */
export function mergeAgentProfileRuntimePolicy(
  current: AgentProfileRuntimePolicy,
  patch: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
): AgentProfileRuntimePolicy {
  if (patch === null) return normalizeAgentProfileRuntimePolicy();
  const has = (key: keyof RuntimePolicyInput) =>
    Object.prototype.hasOwnProperty.call(patch, key);
  const mergeCapability = <T extends 'skills' | 'mcp'>(key: T) => {
    const value = patch[key];
    if (value === null) return DEFAULT_AGENT_PROFILE_RUNTIME_POLICY[key];
    const merged = {
      mode: value?.mode ?? current[key].mode,
      ids: value?.ids ?? current[key].ids,
    };
    if (key !== 'skills') return merged;
    const skillsValue = value as RuntimePolicyInput['skills'];
    if (skillsValue?.host === null) return merged;
    const currentHost = current.skills.host;
    if (skillsValue?.host !== undefined) {
      return {
        ...merged,
        host: {
          mode: skillsValue.host.mode ?? currentHost?.mode ?? 'disabled',
          ids: skillsValue.host.ids ?? currentHost?.ids ?? [],
        },
      };
    }
    return currentHost ? { ...merged, host: currentHost } : merged;
  };

  return normalizeAgentProfileRuntimePolicy({
    reasoning: has('reasoning')
      ? patch.reasoning === null
        ? DEFAULT_AGENT_PROFILE_RUNTIME_POLICY.reasoning
        : {
            effort: patch.reasoning?.effort ?? current.reasoning.effort,
          }
      : current.reasoning,
    context: has('context')
      ? patch.context === null
        ? DEFAULT_AGENT_PROFILE_RUNTIME_POLICY.context
        : {
            source: patch.context?.source ?? current.context.source,
            auto_compact_window:
              patch.context?.auto_compact_window ??
              current.context.auto_compact_window,
            auto_compact_percentage:
              patch.context?.auto_compact_percentage ??
              current.context.auto_compact_percentage,
          }
      : current.context,
    skills: has('skills') ? mergeCapability('skills') : current.skills,
    mcp: has('mcp') ? mergeCapability('mcp') : current.mcp,
  });
}

function serializeAgentProfileRuntimePolicy(
  input?: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
): string {
  return JSON.stringify(normalizeAgentProfileRuntimePolicy(input));
}

/** Persist the v69 inherited effort default into legacy runtime-policy JSON. */
export function migrateAgentProfileEffortPolicy(): number {
  const rows = getDatabase()
    .prepare('SELECT id, runtime_policy FROM agent_profiles')
    .all() as Array<{ id: string; runtime_policy: unknown }>;
  const update = getDatabase().prepare(
    'UPDATE agent_profiles SET runtime_policy = ? WHERE id = ?',
  );
  let migrated = 0;
  getDatabase().transaction(() => {
    for (const row of rows) {
      let next: Record<string, unknown> | AgentProfileRuntimePolicy;
      try {
        const parsed =
          typeof row.runtime_policy === 'string'
            ? JSON.parse(row.runtime_policy)
            : row.runtime_policy;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Legacy Agent runtime policy is not an object');
        }
        const raw = parsed as Record<string, unknown>;
        const rawReasoning =
          raw.reasoning &&
          typeof raw.reasoning === 'object' &&
          !Array.isArray(raw.reasoning)
            ? (raw.reasoning as Record<string, unknown>)
            : {};
        next = {
          ...raw,
          reasoning: {
            ...rawReasoning,
            effort: normalizeAgentEffort(rawReasoning.effort),
          },
        };
      } catch {
        // Invalid legacy JSON is normalized to the safe inherited default.
        next = normalizeAgentProfileRuntimePolicy();
      }
      const serialized = JSON.stringify(next);
      if (serialized === row.runtime_policy) continue;
      update.run(serialized, row.id);
      migrated += 1;
    }
  })();
  return migrated;
}

/**
 * Remove the retired Agent-level tool boundary from persisted profiles.
 * Profiles that previously restricted tools receive a new identity version so
 * their next run cannot resume a session created under the old restriction.
 */
export function removeLegacyAgentToolPolicies(): void {
  const rows = getDatabase()
    .prepare('SELECT * FROM agent_profiles')
    .all() as Array<Record<string, unknown>>;
  const legacyRows = rows.filter((row) => {
    try {
      const parsed =
        typeof row.runtime_policy === 'string'
          ? JSON.parse(row.runtime_policy)
          : row.runtime_policy;
      return (
        parsed !== null &&
        typeof parsed === 'object' &&
        Object.prototype.hasOwnProperty.call(parsed, 'tools')
      );
    } catch {
      return false;
    }
  });
  if (legacyRows.length === 0) return;

  const update = getDatabase().prepare(
    `UPDATE agent_profiles
     SET runtime_policy = ?, identity_hash = ?, version = ?, updated_at = ?
     WHERE id = ?`,
  );
  const now = new Date().toISOString();
  getDatabase().transaction(() => {
    for (const row of legacyRows) {
      const profile = mapAgentProfileRow(row);
      const identityHash = computeAgentProfileIdentityHash(
        profile,
        profile.runtime_policy,
        profile.name,
      );
      const identityChanged = identityHash !== profile.identity_hash;
      update.run(
        serializeAgentProfileRuntimePolicy(profile.runtime_policy),
        identityHash,
        identityChanged ? profile.version + 1 : profile.version,
        identityChanged ? now : profile.updated_at,
        profile.id,
      );
    }
  })();
  logger.info(
    { rows: legacyRows.length },
    'Removed retired Agent tool policies from persisted profiles',
  );
}

export function migrateAgentProfileAutoCompactWindow(
  legacyValue: number | undefined,
): number {
  if (legacyValue === undefined) return 0;
  const value = Math.min(1_000_000, Math.max(100_000, Math.floor(legacyValue)));
  const rows = getDatabase()
    .prepare(
      'SELECT id, runtime_policy FROM agent_profiles WHERE is_default = 0',
    )
    .all() as Array<{ id: string; runtime_policy: unknown }>;
  const update = getDatabase().prepare(
    'UPDATE agent_profiles SET runtime_policy = ? WHERE id = ?',
  );
  let migrated = 0;
  getDatabase().transaction(() => {
    for (const row of rows) {
      let raw: Record<string, unknown> = {};
      try {
        const parsed =
          typeof row.runtime_policy === 'string'
            ? JSON.parse(row.runtime_policy)
            : row.runtime_policy;
        if (parsed && typeof parsed === 'object') {
          raw = parsed as Record<string, unknown>;
        }
      } catch {
        // Invalid legacy policy is normalized below.
      }
      const rawContext =
        raw.context && typeof raw.context === 'object'
          ? (raw.context as Record<string, unknown>)
          : {};
      if (
        Object.prototype.hasOwnProperty.call(rawContext, 'auto_compact_window')
      ) {
        continue;
      }
      const normalized = normalizeAgentProfileRuntimePolicy(
        raw as RuntimePolicyInput,
      );
      normalized.context.auto_compact_window = value;
      update.run(JSON.stringify(normalized), row.id);
      migrated += 1;
    }
  })();
  return migrated;
}

export function parseAgentProfileRuntimePolicy(
  raw: unknown,
): AgentProfileRuntimePolicy {
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as RuntimePolicyInput;
      return normalizeAgentProfileRuntimePolicy(parsed);
    } catch {
      return normalizeAgentProfileRuntimePolicy();
    }
  }
  if (raw && typeof raw === 'object') {
    return normalizeAgentProfileRuntimePolicy(raw as RuntimePolicyInput);
  }
  return normalizeAgentProfileRuntimePolicy();
}

export function computeAgentProfileIdentityHash(
  identityPrompt: string,
  includeClaudePreset?: boolean,
  runtimePolicy?: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
  name?: string,
): string;

export function computeAgentProfileIdentityHash(
  prompts: AgentProfilePrompts,
  runtimePolicy?: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
  name?: string,
): string;

export function computeAgentProfileIdentityHash(
  promptsOrIdentity: string | AgentProfilePrompts,
  includeOrRuntime:
    | boolean
    | RuntimePolicyInput
    | AgentProfileRuntimePolicy
    | null = true,
  runtimeOrName?:
    | RuntimePolicyInput
    | AgentProfileRuntimePolicy
    | null
    | string,
  legacyName = '',
): string {
  const legacyCall = typeof promptsOrIdentity === 'string';
  const prompts = legacyCall
    ? normalizeAgentProfilePrompts({
        identity_prompt: promptsOrIdentity,
        prompt_mode: promptModeFromLegacyPreset(
          typeof includeOrRuntime === 'boolean' ? includeOrRuntime : true,
        ),
      })
    : normalizeAgentProfilePrompts(promptsOrIdentity);
  const runtimePolicy = legacyCall
    ? (runtimeOrName as
        | RuntimePolicyInput
        | AgentProfileRuntimePolicy
        | null
        | undefined)
    : (includeOrRuntime as
        | RuntimePolicyInput
        | AgentProfileRuntimePolicy
        | null
        | undefined);
  const name = legacyCall
    ? legacyName
    : typeof runtimeOrName === 'string'
      ? runtimeOrName
      : '';
  const normalizedPolicy = normalizeAgentProfileRuntimePolicy(runtimePolicy);
  const payload: {
    prompts: AgentProfilePrompts;
    runtimePolicy?: Record<string, unknown>;
    name?: string;
  } = { prompts };
  const identityPolicy = {
    ...(normalizedPolicy.reasoning.effort === 'inherit'
      ? {}
      : { reasoning: normalizedPolicy.reasoning }),
    context: { source: normalizedPolicy.context.source },
    skills: normalizedPolicy.skills,
    mcp: normalizedPolicy.mcp,
  };
  const defaultIdentityPolicy = {
    context: { source: DEFAULT_AGENT_PROFILE_RUNTIME_POLICY.context.source },
    skills: DEFAULT_AGENT_PROFILE_RUNTIME_POLICY.skills,
    mcp: DEFAULT_AGENT_PROFILE_RUNTIME_POLICY.mcp,
  };
  if (name) payload.name = name;
  if (
    JSON.stringify(identityPolicy) !== JSON.stringify(defaultIdentityPolicy)
  ) {
    payload.runtimePolicy = identityPolicy;
  }
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}

function mapAgentProfilePromptVersionRow(
  row: Record<string, unknown>,
): AgentProfilePromptVersion {
  return {
    id: String(row.id),
    agent_profile_id: String(row.agent_profile_id),
    version: Number(row.version),
    name: String(row.name),
    identity_prompt: String(row.identity_prompt ?? ''),
    soul_prompt: String(row.soul_prompt ?? ''),
    agents_prompt: String(row.agents_prompt ?? ''),
    tools_prompt: String(row.tools_prompt ?? ''),
    prompt_mode: row.prompt_mode === 'replace' ? 'replace' : 'append',
    identity_hash: String(row.identity_hash),
    change_source:
      row.change_source === 'create' ||
      row.change_source === 'restore' ||
      row.change_source === 'migration'
        ? row.change_source
        : 'update',
    restored_from_version:
      row.restored_from_version == null
        ? null
        : Number(row.restored_from_version),
    created_at: String(row.created_at),
  };
}

export function insertAgentProfilePromptVersionSnapshot(input: {
  profileId: string;
  version: number;
  name: string;
  prompts: AgentProfilePrompts;
  identityHash: string;
  changeSource: AgentProfilePromptVersion['change_source'];
  restoredFromVersion?: number | null;
  createdAt?: string;
}): void {
  getDatabase()
    .prepare(
      `INSERT OR IGNORE INTO agent_profile_prompt_versions (
      id, agent_profile_id, version, name,
      identity_prompt, soul_prompt, agents_prompt, tools_prompt, prompt_mode,
      identity_hash, change_source, restored_from_version, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      crypto.randomUUID(),
      input.profileId,
      input.version,
      input.name,
      input.prompts.identity_prompt,
      input.prompts.soul_prompt,
      input.prompts.agents_prompt,
      input.prompts.tools_prompt,
      input.prompts.prompt_mode,
      input.identityHash,
      input.changeSource,
      input.restoredFromVersion ?? null,
      input.createdAt ?? new Date().toISOString(),
    );
}

export function listAgentProfilePromptVersions(
  profileId: string,
): AgentProfilePromptVersion[] {
  const profile = getActiveAgentProfile(profileId);
  if (!profile) return [];
  const rows = getDatabase()
    .prepare(
      `SELECT * FROM agent_profile_prompt_versions
       WHERE agent_profile_id = ? ORDER BY version DESC`,
    )
    .all(profileId) as Array<Record<string, unknown>>;
  return rows.map(mapAgentProfilePromptVersionRow);
}

export function getAgentProfilePromptVersion(
  profileId: string,
  version: number,
): AgentProfilePromptVersion | undefined {
  const profile = getActiveAgentProfile(profileId);
  if (!profile) return undefined;
  const row = getDatabase()
    .prepare(
      `SELECT * FROM agent_profile_prompt_versions
       WHERE agent_profile_id = ? AND version = ?`,
    )
    .get(profileId, version) as Record<string, unknown> | undefined;
  return row ? mapAgentProfilePromptVersionRow(row) : undefined;
}

function mapAgentProfileRow(row: Record<string, unknown>): AgentProfile {
  const name = String(row.name);
  const persistedIncludeClaudePreset =
    Number(row.include_claude_preset ?? 1) === 1;
  const prompts = normalizeAgentProfilePrompts({
    identity_prompt: String(row.identity_prompt ?? ''),
    soul_prompt: String(row.soul_prompt ?? ''),
    agents_prompt: String(row.agents_prompt ?? ''),
    tools_prompt: String(row.tools_prompt ?? ''),
    prompt_mode:
      row.prompt_mode === 'replace' || row.prompt_mode === 'append'
        ? row.prompt_mode
        : promptModeFromLegacyPreset(persistedIncludeClaudePreset),
  });
  const includeClaudePreset = includeClaudePresetForMode(prompts.prompt_mode);
  const runtimePolicy = parseAgentProfileRuntimePolicy(row.runtime_policy);
  return {
    id: String(row.id),
    owner_user_id: String(row.owner_user_id),
    name,
    ...prompts,
    include_claude_preset: includeClaudePreset,
    avatar_emoji:
      typeof row.avatar_emoji === 'string' ? row.avatar_emoji : null,
    avatar_color:
      typeof row.avatar_color === 'string' ? row.avatar_color : null,
    avatar_url: typeof row.avatar_url === 'string' ? row.avatar_url : null,
    model_config_id:
      typeof row.model_config_id === 'string' && row.model_config_id
        ? row.model_config_id
        : null,
    runtime_policy: runtimePolicy,
    identity_hash: String(
      row.identity_hash ??
        computeAgentProfileIdentityHash(prompts, runtimePolicy, name),
    ),
    version: Number(row.version ?? 1),
    is_default: Number(row.is_default ?? 0) === 1,
    status: row.status === 'archived' ? 'archived' : 'active',
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function getAgentProfile(profileId: string): AgentProfile | undefined {
  const row = getDatabase()
    .prepare('SELECT * FROM agent_profiles WHERE id = ?')
    .get(profileId) as Record<string, unknown> | undefined;
  return row ? mapAgentProfileRow(row) : undefined;
}

/**
 * Active AgentProfile by id. The `owner_user_id` column is still written but
 * no longer read: a single-account install has one owner for every row.
 */
export function getActiveAgentProfile(
  profileId: string,
): AgentProfile | undefined {
  const row = getDatabase()
    .prepare("SELECT * FROM agent_profiles WHERE id = ? AND status = 'active'")
    .get(profileId) as Record<string, unknown> | undefined;
  return row ? mapAgentProfileRow(row) : undefined;
}

function mapAgentBuilderDraftRow(
  row: Record<string, unknown>,
): AgentBuilderDraft {
  let definition: AgentBuilderDefinition;
  let assumptions: string[];
  try {
    definition = JSON.parse(String(row.definition_json));
  } catch {
    throw new Error(
      `Invalid Agent Builder draft definition: ${String(row.id)}`,
    );
  }
  try {
    const parsed = JSON.parse(String(row.assumptions_json ?? '[]'));
    assumptions = Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    assumptions = [];
  }
  return {
    id: String(row.id),
    owner_user_id: String(row.owner_user_id),
    source_group: String(row.source_group),
    source_chat_jid: String(row.source_chat_jid),
    target_agent_profile_id:
      typeof row.target_agent_profile_id === 'string'
        ? row.target_agent_profile_id
        : null,
    base_agent_version:
      row.base_agent_version == null ? null : Number(row.base_agent_version),
    revision: Number(row.revision),
    state:
      row.state === 'published' || row.state === 'discarded'
        ? row.state
        : 'ready',
    definition,
    assumptions,
    prepared_turn_id:
      typeof row.prepared_turn_id === 'string' ? row.prepared_turn_id : null,
    confirmation_phrase:
      typeof row.confirmation_phrase === 'string'
        ? row.confirmation_phrase
        : '',
    published_agent_profile_id:
      typeof row.published_agent_profile_id === 'string'
        ? row.published_agent_profile_id
        : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function getAgentBuilderDraft(
  draftId: string,
): AgentBuilderDraft | undefined {
  const row = getDatabase()
    .prepare('SELECT * FROM agent_builder_drafts WHERE id = ?')
    .get(draftId) as Record<string, unknown> | undefined;
  return row ? mapAgentBuilderDraftRow(row) : undefined;
}

export function listReadyAgentBuilderDrafts(): AgentBuilderDraft[] {
  const rows = getDatabase()
    .prepare(
      `SELECT * FROM agent_builder_drafts
       WHERE state = 'ready'
       ORDER BY updated_at DESC LIMIT 20`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapAgentBuilderDraftRow);
}

export function saveAgentBuilderDraft(input: {
  id?: string;
  ownerUserId: string;
  sourceGroup: string;
  sourceChatJid: string;
  targetAgentProfileId: string | null;
  baseAgentVersion: number | null;
  expectedRevision?: number;
  definition: AgentBuilderDefinition;
  assumptions?: string[];
  preparedTurnId?: string | null;
  confirmationPhrase: string;
}): AgentBuilderDraft | undefined {
  const now = new Date().toISOString();
  if (input.id) {
    const current = getAgentBuilderDraft(input.id);
    if (
      !current ||
      current.state !== 'ready' ||
      input.expectedRevision === undefined ||
      current.revision !== input.expectedRevision
    ) {
      return undefined;
    }
    const nextRevision = current.revision + 1;
    const result = getDatabase()
      .prepare(
        `UPDATE agent_builder_drafts
         SET source_group = ?, source_chat_jid = ?, target_agent_profile_id = ?,
             base_agent_version = ?, revision = ?, definition_json = ?,
             assumptions_json = ?, prepared_turn_id = ?,
             confirmation_phrase = ?, updated_at = ?
         WHERE id = ? AND revision = ? AND state = 'ready'`,
      )
      .run(
        input.sourceGroup,
        input.sourceChatJid,
        input.targetAgentProfileId,
        input.baseAgentVersion,
        nextRevision,
        JSON.stringify(input.definition),
        JSON.stringify(input.assumptions ?? []),
        input.preparedTurnId ?? null,
        input.confirmationPhrase,
        now,
        input.id,
        current.revision,
      );
    if (result.changes === 0) return undefined;
    return getAgentBuilderDraft(input.id);
  }

  const id = crypto.randomUUID();
  getDatabase()
    .prepare(
      `INSERT INTO agent_builder_drafts (
      id, owner_user_id, source_group, source_chat_jid,
      target_agent_profile_id, base_agent_version, revision, state,
      definition_json, assumptions_json, prepared_turn_id,
      confirmation_phrase, published_agent_profile_id, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, 1, 'ready', ?, ?, ?, ?, NULL, ?, ?)`,
    )
    .run(
      id,
      input.ownerUserId,
      input.sourceGroup,
      input.sourceChatJid,
      input.targetAgentProfileId,
      input.baseAgentVersion,
      JSON.stringify(input.definition),
      JSON.stringify(input.assumptions ?? []),
      input.preparedTurnId ?? null,
      input.confirmationPhrase,
      now,
      now,
    );
  return getAgentBuilderDraft(id);
}

export function discardAgentBuilderDraft(
  draftId: string,
  expectedRevision: number,
): AgentBuilderDraft | undefined {
  const now = new Date().toISOString();
  const result = getDatabase()
    .prepare(
      `UPDATE agent_builder_drafts
       SET state = 'discarded', updated_at = ?
       WHERE id = ? AND revision = ? AND state = 'ready'`,
    )
    .run(now, draftId, expectedRevision);
  return result.changes > 0 ? getAgentBuilderDraft(draftId) : undefined;
}

export function commitAgentBuilderDraft(
  draftId: string,
  expectedRevision: number,
  commit: (draft: AgentBuilderDraft) => AgentProfile,
): { draft: AgentBuilderDraft; profile: AgentProfile } | undefined {
  return getDatabase().transaction(() => {
    const draft = getAgentBuilderDraft(draftId);
    if (
      !draft ||
      draft.state !== 'ready' ||
      draft.revision !== expectedRevision
    ) {
      return undefined;
    }
    const profile = commit(draft);
    const now = new Date().toISOString();
    const result = getDatabase()
      .prepare(
        `UPDATE agent_builder_drafts
         SET state = 'published', published_agent_profile_id = ?, updated_at = ?
         WHERE id = ? AND revision = ? AND state = 'ready'`,
      )
      .run(profile.id, now, draftId, expectedRevision);
    if (result.changes === 0) throw new Error('Agent Builder draft changed');
    return {
      draft: getAgentBuilderDraft(draftId)!,
      profile,
    };
  })();
}

function readDefaultAgentProfile(): AgentProfile | undefined {
  const row = getDatabase()
    .prepare(
      "SELECT * FROM agent_profiles WHERE is_default = 1 AND status = 'active' ORDER BY created_at ASC LIMIT 1",
    )
    .get() as Record<string, unknown> | undefined;
  return row ? mapAgentProfileRow(row) : undefined;
}

/**
 * The built-in CKQClaw profile. Its `owner_user_id` column is filled with the
 * unique account on first creation and never used to look the row up again.
 */
export function getOrCreateDefaultAgentProfile(): AgentProfile {
  const profile = readDefaultAgentProfile();
  if (profile) {
    const migrateName = LEGACY_DEFAULT_AGENT_PROFILE_NAMES.includes(
      profile.name,
    );
    if (!migrateName) return profile;

    const now = new Date().toISOString();
    const name = migrateName ? DEFAULT_AGENT_PROFILE_NAME : profile.name;
    const runtimePolicy = profile.runtime_policy;
    const identityHash = computeAgentProfileIdentityHash(
      profile,
      runtimePolicy,
      name,
    );
    const nextVersion = profile.version + 1;
    getDatabase().transaction(() => {
      getDatabase()
        .prepare(
          `UPDATE agent_profiles
         SET name = ?, runtime_policy = ?, identity_hash = ?, version = ?, updated_at = ?
         WHERE id = ?`,
        )
        .run(
          name,
          serializeAgentProfileRuntimePolicy(runtimePolicy),
          identityHash,
          nextVersion,
          now,
          profile.id,
        );
    })();
    return getAgentProfile(profile.id)!;
  }

  const accountId = getActiveAccount()?.id;
  if (!accountId) {
    throw new Error(
      'Cannot create the built-in Agent without an active account',
    );
  }
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  const name = DEFAULT_AGENT_PROFILE_NAME;
  const prompts = normalizeAgentProfilePrompts();
  const runtimePolicy = normalizeAgentProfileRuntimePolicy();
  const identityHash = computeAgentProfileIdentityHash(
    prompts,
    runtimePolicy,
    name,
  );
  const runtimePolicyJson = serializeAgentProfileRuntimePolicy(runtimePolicy);
  getDatabase().transaction(() => {
    getDatabase()
      .prepare(
        `INSERT INTO agent_profiles (
        id, owner_user_id, name,
        identity_prompt, soul_prompt, agents_prompt, tools_prompt, prompt_mode,
        include_claude_preset, runtime_policy, identity_hash, version,
        is_default, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'active', ?, ?)`,
      )
      .run(
        id,
        accountId,
        name,
        prompts.identity_prompt,
        prompts.soul_prompt,
        prompts.agents_prompt,
        prompts.tools_prompt,
        prompts.prompt_mode,
        includeClaudePresetForMode(prompts.prompt_mode) ? 1 : 0,
        runtimePolicyJson,
        identityHash,
        now,
        now,
      );
    insertAgentProfilePromptVersionSnapshot({
      profileId: id,
      version: 1,
      name,
      prompts,
      identityHash,
      changeSource: 'create',
      createdAt: now,
    });
  })();
  return getAgentProfile(id)!;
}

export function listAgentProfiles(): AgentProfile[] {
  getOrCreateDefaultAgentProfile();
  const rows = getDatabase()
    .prepare(
      `SELECT * FROM agent_profiles
       WHERE status = 'active'
       ORDER BY is_default DESC, updated_at DESC, created_at ASC`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapAgentProfileRow);
}

export function createAgentProfile(input: {
  profileId?: string;
  ownerUserId: string;
  name: string;
  identityPrompt?: string;
  soulPrompt?: string;
  agentsPrompt?: string;
  toolsPrompt?: string;
  promptMode?: AgentProfilePromptMode;
  includeClaudePreset?: boolean;
  avatarEmoji?: string | null;
  avatarColor?: string | null;
  modelConfigId?: string | null;
  runtimePolicy?: RuntimePolicyInput | AgentProfileRuntimePolicy | null;
}): AgentProfile {
  const now = new Date().toISOString();
  const id = input.profileId ?? crypto.randomUUID();
  const prompts = normalizeAgentProfilePrompts({
    identity_prompt: input.identityPrompt ?? '',
    soul_prompt: input.soulPrompt ?? '',
    agents_prompt: input.agentsPrompt ?? '',
    tools_prompt: input.toolsPrompt ?? '',
    prompt_mode:
      input.promptMode ??
      promptModeFromLegacyPreset(input.includeClaudePreset ?? true),
  });
  const runtimePolicy = normalizeAgentProfileRuntimePolicy(input.runtimePolicy);
  const runtimePolicyJson = serializeAgentProfileRuntimePolicy(runtimePolicy);
  const identityHash = computeAgentProfileIdentityHash(
    prompts,
    runtimePolicy,
    input.name,
  );
  getDatabase().transaction(() => {
    getDatabase()
      .prepare(
        `INSERT INTO agent_profiles (
        id, owner_user_id, name,
        identity_prompt, soul_prompt, agents_prompt, tools_prompt, prompt_mode,
        include_claude_preset, avatar_emoji, avatar_color, model_config_id, runtime_policy, identity_hash, version,
        is_default, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'active', ?, ?)`,
      )
      .run(
        id,
        input.ownerUserId,
        input.name,
        prompts.identity_prompt,
        prompts.soul_prompt,
        prompts.agents_prompt,
        prompts.tools_prompt,
        prompts.prompt_mode,
        includeClaudePresetForMode(prompts.prompt_mode) ? 1 : 0,
        input.avatarEmoji ?? null,
        input.avatarColor ?? null,
        input.modelConfigId ?? null,
        runtimePolicyJson,
        identityHash,
        now,
        now,
      );
    insertAgentProfilePromptVersionSnapshot({
      profileId: id,
      version: 1,
      name: input.name,
      prompts,
      identityHash,
      changeSource: 'create',
      createdAt: now,
    });
  })();
  return getAgentProfile(id)!;
}

export function updateAgentProfile(
  profileId: string,
  updates: {
    name?: string;
    identityPrompt?: string;
    soulPrompt?: string;
    agentsPrompt?: string;
    toolsPrompt?: string;
    promptMode?: AgentProfilePromptMode;
    includeClaudePreset?: boolean;
    avatarEmoji?: string | null;
    avatarColor?: string | null;
    avatarUrl?: string | null;
    modelConfigId?: string | null;
    runtimePolicy?: RuntimePolicyInput | AgentProfileRuntimePolicy | null;
    changeSource?: AgentProfilePromptVersion['change_source'];
    restoredFromVersion?: number | null;
  },
): AgentProfile | undefined {
  const existing = getActiveAgentProfile(profileId);
  if (!existing) return undefined;
  const nextName = updates.name ?? existing.name;
  const nextPromptMode =
    updates.promptMode ??
    (updates.includeClaudePreset === undefined
      ? existing.prompt_mode
      : promptModeFromLegacyPreset(updates.includeClaudePreset));
  const nextPrompts = normalizeAgentProfilePrompts({
    identity_prompt: updates.identityPrompt ?? existing.identity_prompt,
    soul_prompt: updates.soulPrompt ?? existing.soul_prompt,
    agents_prompt: updates.agentsPrompt ?? existing.agents_prompt,
    tools_prompt: updates.toolsPrompt ?? existing.tools_prompt,
    prompt_mode: nextPromptMode,
  });
  const nextRuntimePolicy =
    updates.runtimePolicy !== undefined
      ? mergeAgentProfileRuntimePolicy(
          existing.runtime_policy,
          updates.runtimePolicy,
        )
      : existing.runtime_policy;
  const nextAvatarEmoji =
    updates.avatarEmoji === undefined
      ? existing.avatar_emoji
      : updates.avatarEmoji;
  const nextAvatarColor =
    updates.avatarColor === undefined
      ? existing.avatar_color
      : updates.avatarColor;
  const nextAvatarUrl =
    updates.avatarUrl === undefined ? existing.avatar_url : updates.avatarUrl;
  const nextModelConfigId =
    updates.modelConfigId === undefined
      ? existing.model_config_id
      : updates.modelConfigId;
  const modelConfigChanged = nextModelConfigId !== existing.model_config_id;
  const nextHash = computeAgentProfileIdentityHash(
    nextPrompts,
    nextRuntimePolicy,
    nextName,
  );
  const identityChanged = nextHash !== existing.identity_hash;
  const promptChanged =
    nextPrompts.identity_prompt !== existing.identity_prompt ||
    nextPrompts.soul_prompt !== existing.soul_prompt ||
    nextPrompts.agents_prompt !== existing.agents_prompt ||
    nextPrompts.tools_prompt !== existing.tools_prompt ||
    nextPrompts.prompt_mode !== existing.prompt_mode;
  const nextVersion =
    identityChanged || modelConfigChanged
      ? existing.version + 1
      : existing.version;
  const now = new Date().toISOString();
  getDatabase().transaction(() => {
    getDatabase()
      .prepare(
        `UPDATE agent_profiles
       SET name = ?, identity_prompt = ?, soul_prompt = ?, agents_prompt = ?, tools_prompt = ?,
           prompt_mode = ?, include_claude_preset = ?, avatar_emoji = ?, avatar_color = ?, avatar_url = ?, model_config_id = ?,
           runtime_policy = ?, identity_hash = ?, version = ?, updated_at = ?
       WHERE id = ? AND status = 'active'`,
      )
      .run(
        nextName,
        nextPrompts.identity_prompt,
        nextPrompts.soul_prompt,
        nextPrompts.agents_prompt,
        nextPrompts.tools_prompt,
        nextPrompts.prompt_mode,
        includeClaudePresetForMode(nextPrompts.prompt_mode) ? 1 : 0,
        nextAvatarEmoji,
        nextAvatarColor,
        nextAvatarUrl,
        nextModelConfigId,
        serializeAgentProfileRuntimePolicy(nextRuntimePolicy),
        nextHash,
        nextVersion,
        now,
        profileId,
      );
    // Runtime identity versions intentionally also advance for name and
    // capability-policy changes so existing SDK sessions are invalidated.
    // Prompt history, however, is a history of the four prompt sections and
    // prompt mode only; recording unrelated identity versions here would show
    // duplicate prompt revisions in the editor.
    if (promptChanged) {
      insertAgentProfilePromptVersionSnapshot({
        profileId,
        version: nextVersion,
        name: nextName,
        prompts: nextPrompts,
        identityHash: nextHash,
        changeSource: updates.changeSource ?? 'update',
        restoredFromVersion: updates.restoredFromVersion,
        createdAt: now,
      });
    }
  })();
  return getAgentProfile(profileId);
}

export function countAgentProfilesByModelConfigId(
  modelConfigId: string,
): number {
  const row = getDatabase()
    .prepare(
      `SELECT COUNT(*) AS count
       FROM agent_profiles
       WHERE model_config_id = ? AND status = 'active'`,
    )
    .get(modelConfigId) as { count: number };
  return Number(row.count ?? 0);
}

export function archiveAgentProfile(
  profileId: string,
): 'ok' | 'not_found' | 'is_default' | 'has_workspaces' | 'has_mounts' {
  const existing = getActiveAgentProfile(profileId);
  if (!existing) return 'not_found';
  if (existing.is_default) return 'is_default';
  const count = countWorkspaceAgentProfileMappings(profileId);
  if (count > 0) return 'has_workspaces';
  if (countAgentChannelMountsForProfile(profileId) > 0) return 'has_mounts';
  getDatabase()
    .prepare(
      "UPDATE agent_profiles SET status = 'archived', updated_at = ? WHERE id = ?",
    )
    .run(new Date().toISOString(), profileId);
  return 'ok';
}

/**
 * A Home workspace is always bound to the built-in CKQClaw profile. Which row
 * is Home is decided by `is_home` alone; `created_by` is not consulted.
 */
function isHomeWorkspaceFolder(groupFolder: string): boolean {
  const home = getDatabase()
    .prepare(
      `SELECT 1
       FROM registered_groups
       WHERE folder = ? AND jid LIKE 'web:%' AND is_home = 1
       LIMIT 1`,
    )
    .get(groupFolder);
  return home !== undefined;
}

export function assignWorkspaceAgentProfile(
  groupFolder: string,
  profileId: string,
  interactionMode?: InteractionMode,
): void {
  const now = new Date().toISOString();
  getDatabase().transaction(() => {
    if (isHomeWorkspaceFolder(groupFolder)) {
      const defaultProfile = getOrCreateDefaultAgentProfile();
      if (profileId !== defaultProfile.id) {
        throw new Error(
          'Home Workspace must remain bound to the built-in CKQClaw Agent',
        );
      }
    }
    getDatabase()
      .prepare(
        `INSERT INTO workspace_agent_profiles (
        group_folder, agent_profile_id, interaction_mode, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(group_folder) DO UPDATE SET
        agent_profile_id = excluded.agent_profile_id,
        interaction_mode = CASE
          WHEN ? IS NULL THEN workspace_agent_profiles.interaction_mode
          ELSE excluded.interaction_mode
        END,
        updated_at = excluded.updated_at`,
      )
      .run(
        groupFolder,
        profileId,
        interactionMode ?? 'assistant',
        now,
        now,
        interactionMode ?? null,
      );
    syncAgentChannelMountsForWorkspaceFolder(groupFolder);
  })();
}

function parseInteractionMode(
  value: unknown,
  groupFolder: string,
): InteractionMode {
  if (value === 'proactive' || value === 'persona') return 'proactive';
  if (value !== 'assistant' && value != null && value !== '') {
    logger.warn(
      { groupFolder, interactionMode: value },
      'Invalid workspace interaction mode; falling back to assistant',
    );
  }
  return 'assistant';
}

export function getWorkspaceAgentProfileBinding(
  groupFolder: string,
): WorkspaceAgentProfileBinding | undefined {
  const row = getDatabase()
    .prepare(
      `SELECT group_folder, agent_profile_id, interaction_mode, created_at, updated_at
       FROM workspace_agent_profiles
       WHERE group_folder = ?`,
    )
    .get(groupFolder) as
    | {
        group_folder: string;
        agent_profile_id: string;
        interaction_mode: unknown;
        created_at: string;
        updated_at: string;
      }
    | undefined;
  if (!row) return undefined;
  return {
    group_folder: row.group_folder,
    agent_profile_id: row.agent_profile_id,
    interaction_mode: parseInteractionMode(
      row.interaction_mode,
      row.group_folder,
    ),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function getWorkspaceAgentProfileId(
  groupFolder: string,
): string | undefined {
  return getWorkspaceAgentProfileBinding(groupFolder)?.agent_profile_id;
}

export function getWorkspaceInteractionMode(
  groupFolder: string,
): InteractionMode {
  return (
    getWorkspaceAgentProfileBinding(groupFolder)?.interaction_mode ??
    'assistant'
  );
}

export function setWorkspaceInteractionMode(
  groupFolder: string,
  interactionMode: InteractionMode,
): boolean {
  const result = getDatabase()
    .prepare(
      `UPDATE workspace_agent_profiles
       SET interaction_mode = ?, updated_at = ?
       WHERE group_folder = ?`,
    )
    .run(interactionMode, new Date().toISOString(), groupFolder);
  return result.changes > 0;
}

export function deleteWorkspaceAgentProfile(groupFolder: string): void {
  getDatabase().transaction(() => {
    getDatabase()
      .prepare('DELETE FROM workspace_agent_profiles WHERE group_folder = ?')
      .run(groupFolder);
    syncAgentChannelMountsForWorkspaceFolder(groupFolder);
  })();
}

export function countWorkspaceAgentProfileMappings(profileId: string): number {
  const row = getDatabase()
    .prepare(
      'SELECT COUNT(*) as count FROM workspace_agent_profiles WHERE agent_profile_id = ?',
    )
    .get(profileId) as { count: number };
  return row.count;
}

/**
 * Read-only projection of getAgentProfileForWorkspace for list/GET endpoints.
 * The full resolver self-heals (materializes a default profile, repairs the
 * workspace binding) inside write transactions — correct for runtime paths,
 * but a GET such as /api/groups must never open a write transaction as a side
 * effect of listing. Startup backfill and runtime resolution keep ownership
 * of the repairs; this variant only reports current state.
 */
export function peekAgentProfileForWorkspace(
  groupFolder: string,
): AgentProfile | undefined {
  if (isHomeWorkspaceFolder(groupFolder)) return readDefaultAgentProfile();
  const mappedId = getWorkspaceAgentProfileId(groupFolder);
  if (mappedId) {
    const mapped = getAgentProfile(mappedId);
    if (mapped?.status === 'active') return mapped;
  }
  return readDefaultAgentProfile();
}

export function getAgentProfileForWorkspace(
  groupFolder: string,
): AgentProfile | undefined {
  if (isHomeWorkspaceFolder(groupFolder)) {
    const defaultProfile = getOrCreateDefaultAgentProfile();
    if (getWorkspaceAgentProfileId(groupFolder) !== defaultProfile.id) {
      assignWorkspaceAgentProfile(groupFolder, defaultProfile.id);
    }
    return defaultProfile;
  }
  const mappedId = getWorkspaceAgentProfileId(groupFolder);
  if (mappedId) {
    const mapped = getAgentProfile(mappedId);
    if (mapped?.status === 'active') return mapped;
  }
  const fallback = getOrCreateDefaultAgentProfile();
  // Runtime fallback may materialize a previously-unmapped default ownership,
  // but Agent PATCH snapshots use the same default fallback before this write.
  // Therefore the workspace is already included in the default profile lock's
  // quiesce set; it cannot appear as a new membership outside that snapshot.
  assignWorkspaceAgentProfile(groupFolder, fallback.id);
  return fallback;
}

export function backfillAgentProfileDefaultsAndWorkspaceMappings(): void {
  // initDatabase invokes this before the web server publishes routes or starts
  // runners, so no process-local profile membership lock is necessary here.
  const tx = getDatabase().transaction(() => {
    // Before the first account exists there is nobody to own the built-in
    // profile; the first authenticated call creates it instead.
    if (!getActiveAccount()) return;
    const profile = getOrCreateDefaultAgentProfile();

    const webWorkspaces = getDatabase()
      .prepare(
        `SELECT folder, MAX(is_home) AS is_home
         FROM registered_groups
         WHERE jid LIKE 'web:%'
         GROUP BY folder`,
      )
      .all() as Array<{
      folder: string;
      is_home: number;
    }>;
    for (const ws of webWorkspaces) {
      if (ws.is_home) {
        assignWorkspaceAgentProfile(ws.folder, profile.id);
        continue;
      }
      if (getWorkspaceAgentProfileId(ws.folder)) continue;
      assignWorkspaceAgentProfile(ws.folder, profile.id);
    }
  });
  tx();
}
