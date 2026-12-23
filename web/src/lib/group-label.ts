/** Workspace name for a queue JID such as `web:x#agent:y`; the JID if unknown. */
export function groupLabel(
  groups: Record<string, { name: string }>,
  jid: string,
): string {
  const [base, virtual] = jid.split('#');
  const name = groups[base]?.name;
  if (!name) return jid;
  if (!virtual) return name;
  return `${name}（${virtual.startsWith('task:') ? '定时任务' : '子会话'}）`;
}
