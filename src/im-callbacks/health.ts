import { getAgent, getRegisteredGroup } from '../db.js';
import { getRegisteredGroups } from '../host-state.js';
import { logger } from '../logger.js';
import type { RegisteredGroup } from '../types.js';
import { getImCallbacksHost } from './host.js';

export async function checkImBindingsHealth(): Promise<void> {
  const { unbindImGroup } = getImCallbacksHost();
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
  }
}
