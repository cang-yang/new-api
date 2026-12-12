// Derive a disposable Tavern view from the effective (already filtered) turns.
// Do not put it in chatMetadata: it must not outlive this request hook.
function presetHistoryView(client, host) {
  const chat = [];
  let hasReply = false;
  const messages = client?.messages ?? [];
  const view = host.history_end ? messages.slice(0, host.history_end) : messages;
  for (const message of view) {
    if (message.role === 'system' || message.role === 'developer') continue;
    if (!['user', 'assistant'].includes(message.role) ||
        message.tool_calls?.length || message.tool_call_id || message.function_call) return null;
    const content = message.content;
    const mes = Array.isArray(content)
      ? content.filter(part => typeof part === 'string' || part?.type === 'text' ||
          part?.type === 'input_text' || part?.type === 'output_text')
        .map(part => typeof part === 'string' ? part : part.text ?? '').join('')
      : content;
    if (typeof mes !== 'string') return null;
    const is_user = message.role === 'user';
    if (!is_user && chat.at(-1)?.is_user) hasReply = true;
    chat.push({is_user, is_system:false, name:message.name ?? (is_user ? host.user : host.char) ?? '', mes, extra: {}});
  }
  if (!hasReply) return null;
  return typeof adaptPresetHistory === 'function' ? adaptPresetHistory(chat, host.metadata) : {chat};
}
