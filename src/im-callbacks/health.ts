import { getAgent, getRegisteredGroup } from '../db.js';
import { getRegisteredGroups } from '../host-state.js';
import { imManager } from '../im-manager.js';
import { logger } from '../logger.js';
import type { RegisteredGroup } from '../types.js';
import { getImCallbacksHost } from './host.js';

// Track consecutive IM health check failures per JID for safe auto-unbind
const imHealthCheckFailCounts = new Map<string, number>();
const IM_HEALTH_CHECK_FAIL_THRESHOLD = 3;

/** THESIS-31：软解绑、整组移除与命令运行时共用同一处健康检查计数复位。 */
export function clearImHealthCheckFailureCount(jid: string): void {
  imHealthCheckFailCounts.delete(jid);
}

export async function checkImBindingsHealth(): Promise<void> {
  const { unbindImGroup, removeImGroupRecord } = getImCallbacksHost();
  const boundEntries: Array<{ jid: string; group: RegisteredGroup }> = [];
  for (const [jid, group] of Object.entries(getRegisteredGroups())) {
    if (group.target_agent_id || group.target_main_jid) {
      boundEntries.push({ jid, group });
    }
  }

  if (boundEntries.length === 0) return;
  logger.debug(
    { count: boundEntries.length },
    'Running IM binding health check',
  );

  for (const { jid, group } of boundEntries) {
    // Check for orphaned target_main_jid — target workspace no longer exists
    if (group.target_main_jid) {
      const targetGroup =
        getRegisteredGroups()[group.target_main_jid] ??
        getRegisteredGroup(group.target_main_jid);
      if (!targetGroup) {
        const restored = unbindImGroup(
          jid,
          `Orphaned main conversation binding: target ${group.target_main_jid} no longer exists`,
        );
        if (!restored) {
          logger.warn(
            { jid, targetMainJid: group.target_main_jid },
            'Health check kept orphaned main binding because default restore was unavailable',
          );
        }
        continue;
      }
    }

    // Check for orphaned target_agent_id — agent no longer exists
    if (group.target_agent_id) {
      const agent = getAgent(group.target_agent_id);
      if (!agent) {
        const restored = unbindImGroup(
          jid,
          `Orphaned agent binding: agent ${group.target_agent_id} no longer exists`,
        );
        if (!restored) {
          logger.warn(
            { jid, agentId: group.target_agent_id },
            'Health check kept orphaned session binding because default restore was unavailable',
          );
        }
        continue;
      }
    }

    try {
      const info = await imManager.getChatInfo(jid);
      if (info === undefined) {
        // Channel doesn't support getChatInfo (e.g. QQ) — skip reachability check
        continue;
      }
      if (info === null) {
        // Chat not reachable — could be temporary (connection down, API permission issue)
        const count = (imHealthCheckFailCounts.get(jid) ?? 0) + 1;
        imHealthCheckFailCounts.set(jid, count);
        if (count >= IM_HEALTH_CHECK_FAIL_THRESHOLD) {
          removeImGroupRecord(
            jid,
            'IM group not reachable after multiple checks, auto-removing',
          );
        } else {
          logger.debug(
            {
              jid,
              failCount: count,
              threshold: IM_HEALTH_CHECK_FAIL_THRESHOLD,
            },
            'IM health check failed, will retry before unbinding',
          );
        }
      } else {
        // Chat is reachable — reset failure counter
        imHealthCheckFailCounts.delete(jid);
      }
    } catch (err) {
      // API error — could be temporary, don't unbind on single failure
      logger.debug({ jid, err }, 'IM binding health check failed for group');
    }
  }
}
