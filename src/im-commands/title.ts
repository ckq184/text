import {
  getAgent,
  getMessagesPage,
  updateAgentContextInfo,
  updateChatName,
} from '../db.js';
import { logger } from '../logger.js';
import { sdkQuery } from '../sdk-query.js';
import { broadcastTitleGenerating } from '../web.js';

/**
 * After an agent conversation's first reply finalizes, upgrade the placeholder
 * title to an LLM-generated one. Fire-and-forget; optimistically flips
 * title_source to 'auto' up-front so concurrent replies don't double-trigger.
 */
export async function generateAndApplyLLMTitle(
  agentId: string,
  chatJid: string,
  virtualChatJid: string,
): Promise<void> {
  updateAgentContextInfo(agentId, { title_source: 'auto' });

  // Notify clients that title generation has started → show loading indicator.
  broadcastTitleGenerating(chatJid, agentId, true);

  let finalName: string | undefined;
  try {
    const recent = getMessagesPage(virtualChatJid, undefined, 6)
      .slice()
      .reverse();
    const firstUser = recent.find((m) => !m.is_from_me);
    const firstAI = recent.find((m) => m.is_from_me);
    if (!firstUser) return;

    const userText = (firstUser.content || '').slice(0, 500);
    const aiText = (firstAI?.content || '').slice(0, 500);
    const prompt =
      `根据以下对话生成一个简洁的中文标题，用于在会话列表中展示。要求：\n` +
      `- 不超过 16 个字符\n` +
      `- 概括用户的核心诉求\n` +
      `- 不要加标点、引号、emoji、括号\n` +
      `- 直接输出标题，不要解释\n\n` +
      `用户: ${userText}\n` +
      (aiText ? `AI: ${aiText}\n` : '');

    const raw = await sdkQuery(prompt, { timeout: 20_000 });
    if (!raw) return;

    const cleaned = raw
      .trim()
      .split('\n')[0]
      .replace(/^["'「『《【\[(]+|["'」』》】\])]+$/g, '')
      .trim()
      .slice(0, 20);
    if (!cleaned) return;

    // Re-check title_source: user may have manually renamed during the LLM window.
    const currentAgent = getAgent(agentId);
    if (currentAgent?.title_source !== 'auto') {
      logger.info(
        `[llm-title] skip applying generated title for agent=${agentId} because title_source=${currentAgent?.title_source}`,
      );
    } else {
      updateAgentContextInfo(agentId, { name: cleaned });
      updateChatName(virtualChatJid, cleaned);
      finalName = cleaned;
    }
  } catch (err) {
    logger.warn(
      {
        err: (err as Error).message?.slice(0, 200),
        agentId,
      },
      'LLM title generation failed',
    );
  } finally {
    // Always clear loading indicator, whether LLM succeeded, returned empty, or threw.
    broadcastTitleGenerating(chatJid, agentId, false, finalName);
  }
}
