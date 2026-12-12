// Only installed for the registry protocol. Do not simulate a saved ledger:
// the client supplied the active context and no archive exists on this host.
function adaptPresetHistory(chat, metadata) {
  for (let i = 1; i < chat.length; i++) {
    if (!chat[i].is_user && chat[i-1].is_user) chat[i-1].extra.catgod_oracle = {};
  }
  const oracle = metadata.catgod_oracle ??= {};
  if (typeof oracle === 'object') {
    const state = oracle.oracleState ??= {};
    if (typeof state === 'object') {
      const cache = state.cache ??= {};
      if (typeof cache === 'object') cache.archiveMode ??= 'off';
    }
  }
  const opening = [];
  for (let i = chat[0].is_user ? 0 : 1; chat[i]?.is_user; i++) opening.push(chat[i].mes.trim());
  const first = opening.join('\n\n');
  function restoreOpening(result) {
    if (first.length <= 800 || !Array.isArray(result?.messages)) return;
    const quote = text => JSON.stringify(text).slice(1, -1);
    const label = '【神域剧场玩家初始行动】：';
    const clipped = label + quote(first.slice(0, 800) + '…') + '\\n';
    for (let i = 1; i < result.messages.length; i++) {
      const msg = result.messages[i];
      if (msg.role !== 'tool' || (msg.name && msg.name !== 'context') ||
          typeof msg.content !== 'string' || !msg.content.startsWith('SoliUmbra World Context Registry.\n')) continue;
      const calls = result.messages[i-1].tool_calls;
      const call = calls?.[0];
      if (!call?.id || calls.length !== 1 || call.id !== msg.tool_call_id || call.function?.name !== 'context') continue;
      try {
        if (JSON.parse(call.function.arguments).query !== 'init_world') continue;
      } catch { continue; }
      const archive = msg.content.indexOf('【前情场记状态归档】：');
      if (archive === -1) continue;
      const at = msg.content.indexOf(clipped, archive);
      if (at !== -1 && at === msg.content.lastIndexOf(clipped)) {
        msg.content = msg.content.slice(0, at) + label + quote(first) + '\\n' +
          msg.content.slice(at + clipped.length);
      }
      return;
    }
  }
  return {chat, restoreOpening};
}
