// Data shared by hooks in one request, never a simulated browser or chat store.
// A hook may explicitly carry native protocol messages into its own output.
function freezePresetDataView(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezePresetDataView(child);
    Object.freeze(value);
  }
  return value;
}

// Older channel exports supplied defaults before menus could save their own state.
function seedRegistryControls(host) {
  const options = host.registry_controls;
  if (!options || (!options.mode && typeof options.deepThink !== 'boolean')) return;
  const oracle = host.metadata.catgod_oracle ??= {};
  if (!oracle || typeof oracle !== 'object') return;
  const state = oracle.oracleState ??= {};
  if (!state || typeof state !== 'object') return;
  if (options.mode === 'chat' || options.mode === 'theater') state.mode ??= options.mode;
  if (typeof options.deepThink === 'boolean') state.deepThink ??= options.deepThink;
}

function createPresetDataHost(settings, metadata = {}, extra = {}, metadataLimit = 262144, chat) {
  const limit = Number.isInteger(metadataLimit) && metadataLimit >= 262144 && metadataLimit <= 8388608
    ? metadataLimit : 262144;
  const context = Object.freeze({
    chatCompletionSettings: freezePresetDataView(settings),
    chatMetadata: metadata,
    ...(chat ? {chat} : {}),
  });
  const tavern = Object.freeze({...extra, getContext: () => context});
  const window = {
    SillyTavern: tavern,
    get parent() { return window; },
    get top() { return window; },
    get window() { return window; },
    get self() { return window; },
  };
  Object.defineProperties(globalThis, {
    window: {value: window},
    SillyTavern: {value: tavern},
  });
  return () => {
    const text = JSON.stringify(metadata);
    if (!text || text.length > limit) throw new RangeError('Request metadata limit');
    let bytes = 0;
    for (const char of text) {
      const point = char.codePointAt(0);
      bytes += point <= 127 ? 1 : point <= 2047 ? 2 : point <= 65535 ? 3 : 4;
      if (bytes > limit) throw new RangeError('Request metadata limit');
    }
    return metadata;
  };
}
