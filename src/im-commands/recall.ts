import { getAgent, getMessagesPage, getRegisteredGroup } from '../db.js';
import { getRegisteredGroups } from '../host-state.js';
import { formatContextMessages } from '../im-command-utils.js';
import { logger } from '../logger.js';
import { sdkQuery } from '../sdk-query.js';
import { findGroupNameByFolder, findWebJidForFolder } from './shared.js';

const recallCooldowns = new Map<string, number>();

/**
 * Fetch recent messages and format a context summary.
 */
function getConversationContext(
  folder: string,
  agentId: string | null,
  count = 5,
  maxLen = 80,
): string {
  const webJid = findWebJidForFolder(folder);
  if (!webJid) return '';

  const chatJidForMsg = agentId ? `${webJid}#agent:${agentId}` : webJid;
  const messages = getMessagesPage(chatJidForMsg, undefined, count);

  if (messages.length === 0) return '\n\n📭 该对话暂无消息记录';

  const formatted = formatContextMessages(messages.reverse(), maxLen);
  return formatted || '\n\n📭 该对话暂无消息记录';
}

export async function handleRecallCommand(chatJid: string): Promise<string> {
  logger.info({ chatJid }, '/recall command received');

  const now = Date.now();
  const lastRecall = recallCooldowns.get(chatJid) || 0;
  if (now - lastRecall < 10000) {
    return '⏳ 请稍后再试（冷却中）';
  }
  recallCooldowns.set(chatJid, now);

  const group = getRegisteredGroups()[chatJid] ?? getRegisteredGroup(chatJid);
  if (!group) {
    logger.warn({ chatJid }, '/recall: no registered group found');
    return '当前 IM 未绑定工作区';
  }

  // Resolve binding target — use bound workspace/agent if present
  let targetJid: string | undefined;
  let targetFolder: string;
  let targetAgentId: string | null = null;
  let headerName: string;

  if (group.target_agent_id) {
    const agent = getAgent(group.target_agent_id);
    const parent = agent
      ? (getRegisteredGroups()[agent.chat_jid] ??
        getRegisteredGroup(agent.chat_jid))
      : null;
    const workspaceName = parent?.name || parent?.folder || group.folder;
    headerName = `${workspaceName} / ${agent?.name || group.target_agent_id}`;
    targetFolder = parent?.folder || group.folder;
    targetAgentId = group.target_agent_id;
    targetJid = agent
      ? `${agent.chat_jid}#agent:${group.target_agent_id}`
      : undefined;
  } else if (group.target_main_jid) {
    const target =
      getRegisteredGroups()[group.target_main_jid] ??
      getRegisteredGroup(group.target_main_jid);
    headerName = `${target?.name || group.target_main_jid} / 主会话`;
    targetFolder = target?.folder || group.folder;
    targetJid = group.target_main_jid;
  } else {
    headerName = `${findGroupNameByFolder(group.folder)} / 主会话`;
    targetFolder = group.folder;
    targetJid = findWebJidForFolder(group.folder) ?? undefined;
  }

  const header = `🧠 ${headerName}`;

  if (!targetJid) {
    logger.warn({ chatJid, targetFolder }, '/recall: no JID found for target');
    return `${header}\n\n📭 该对话暂无消息记录`;
  }

  // Fetch recent messages for summarization
  const messages = getMessagesPage(targetJid, undefined, 10);
  logger.info(
    { chatJid, targetJid, messageCount: messages.length },
    '/recall: fetched messages',
  );

  if (messages.length === 0) return `${header}\n\n📭 该对话暂无消息记录`;

  // Build chronological transcript
  const transcript = messages
    .reverse()
    .map((msg) => {
      const who = msg.is_from_me ? 'AI' : msg.sender_name || '用户';
      const text = (msg.content || '').slice(0, 300);
      return `${who}: ${text}`;
    })
    .join('\n');

  logger.info(
    { chatJid, transcriptLen: transcript.length },
    '/recall: built transcript, calling Claude CLI',
  );

  // Try to summarize via Claude CLI
  const summary = await summarizeWithClaude(transcript);
  if (summary) {
    logger.info(
      { chatJid, summaryLen: summary.length },
      '/recall: summary generated successfully',
    );
    return `${header}\n\n${summary}`;
  }

  logger.warn(
    { chatJid },
    '/recall: summary failed, falling back to raw messages',
  );

  // Fallback: raw context if CLI unavailable
  const context = getConversationContext(targetFolder, targetAgentId, 10, 200);
  if (!context) return `${header}\n\n📭 该对话暂无消息记录`;
  return header + context;
}

/**
 * Summarize a conversation transcript using Claude Agent SDK.
 * Uses the provider configured in the web settings page.
 */
async function summarizeWithClaude(transcript: string): Promise<string | null> {
  const prompt = `请用简洁的中文总结以下对话的要点和进展，重点说明讨论了什么、达成了什么结论、还有什么待办事项。不要逐条翻译，而是提炼核心信息。\n\n${transcript}`;
  const model = process.env.RECALL_MODEL || undefined;
  return sdkQuery(prompt, { model, timeout: 30_000 });
}
