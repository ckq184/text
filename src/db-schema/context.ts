import Database from 'better-sqlite3';
import type {
  AgentProfilePrompts,
  AgentProfilePromptVersion,
  AgentProfileRuntimePolicy,
  ChannelTurnContext,
} from '../types.js';

// initDatabase 各 step 模块共用的迁移上下文：连接、启动前版本快照、结构探测/
// 迁移原语，以及留在 db.ts 的函数。step 模块不得 import db.ts（会成环），
// 所需依赖一律从这里取。

// db.ts 的 RuntimePolicyInput 未导出，这里是它的结构副本。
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

export interface DbMigrationContext {
  /** 本次 initDatabase 打开的连接（编排壳在 PRAGMA/备份门/FK 门之后构造本对象）。 */
  db: InstanceType<typeof Database>;
  /** 启动前读取的 schema_version 快照（getRouterStateInternal ?? null）。 */
  rawSchemaVersionBeforeInit: string | null;
  ensureColumn: (
    tableName: string,
    columnName: string,
    sqlTypeWithDefault: string,
  ) => void;
  assertSchema: (
    tableName: string,
    requiredColumns: string[],
    forbiddenColumns?: string[],
  ) => void;
  tableExists: (tableName: string) => boolean;
  hasColumn: (tableName: string, columnName: string) => boolean;
  getRouterStateInternal: (key: string) => string | undefined;
  /** v68→v69 迁移专用。 */
  migrateAgentProfileEffortPolicy: () => number;
  parseAgentProfileRuntimePolicy: (raw: unknown) => AgentProfileRuntimePolicy;
  /** 仅声明 v47→v48 迁移段实际调用的第二重载形状；db.ts 的完整重载组可结构化赋入。 */
  computeAgentProfileIdentityHash: (
    prompts: AgentProfilePrompts,
    runtimePolicy?: RuntimePolicyInput | AgentProfileRuntimePolicy | null,
    name?: string,
  ) => string;
  insertAgentProfilePromptVersionSnapshot: (input: {
    profileId: string;
    version: number;
    name: string;
    prompts: AgentProfilePrompts;
    identityHash: string;
    changeSource: AgentProfilePromptVersion['change_source'];
    restoredFromVersion?: number | null;
    createdAt?: string;
  }) => void;
  backfillAgentProfileDefaultsAndWorkspaceMappings: () => void;
  removeLegacyAgentToolPolicies: () => void;
  reconcileCanonicalRuntimeProjections: () => void;
  parseChannelTurnContext: (value: unknown) => ChannelTurnContext | undefined;
}
