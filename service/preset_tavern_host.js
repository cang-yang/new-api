// Independent, data-only Tavern Helper contract. No DOM or external IO.
let request, currentScript = '', input;
let messages = [], ready = [], diagnostics = [], visible;
let checkMetadata;
const report = globalThis.__tavernDiagnostic;
delete globalThis.__tavernDiagnostic;
let phase = 'import', pendingWork = 0;
const context = (hostEvent = false) => report(phase, currentScript, 'script-failed', hostEvent ? 'host-listener' : '');
const listeners = new Map(), scriptData = new Map(), messageData = new Map();
const copy = value => JSON.parse(JSON.stringify(value));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const reject = capability => {
  report(phase, currentScript, capability);
  if (diagnostics.length < 16) diagnostics.push(true);
  throw new Error('Unavailable gateway capability');
};
const events = Object.freeze({
  GENERATION_STARTED: 'generation_started',
  GENERATION_AFTER_COMMANDS: 'GENERATION_AFTER_COMMANDS',
  CHAT_COMPLETION_PROMPT_READY: 'chat_completion_prompt_ready',
  CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
  MESSAGE_RECEIVED: 'message_received',
  GENERATION_ENDED: 'generation_ended',
});
const tavern_events = new Proxy(events, {
  get(target, key) {
    if (typeof key === 'symbol') return target[key];
    if (!Object.hasOwn(target, key)) return reject('event:' + key);
    return target[key];
  },
});
function subscribe(event, listener, order = 'normal') {
  if (typeof event !== 'string' || !event || typeof listener !== 'function')
    throw new TypeError('Invalid event listener');
  if (['app_ready', 'chat_id_changed', 'character_message_rendered', 'user_message_rendered',
       'message_edited', 'message_swiped', 'generation_stopped'].includes(event))
    return reject('event:' + event);
  const list = listeners.get(event) || [];
  const existing = list.find(item => item.fn === listener && item.owner === currentScript);
  if (existing && order === 'normal') return {stop: () => remove(event, listener, existing.owner)};
  if (existing) list.splice(list.indexOf(existing), 1);
  if ([...listeners.values()].reduce((n, items) => n + items.length, 0) >= 256)
    throw new RangeError('Listener limit');
  const item = {fn: listener, owner: currentScript, once: order === 'once'};
  if (order === 'first') list.unshift(item); else list.push(item);
  listeners.set(event, list);
  return {stop: () => remove(event, listener, item.owner)};
}
function remove(event, listener, owner = currentScript) {
  listeners.set(event, (listeners.get(event) || []).filter(item => item.fn !== listener || item.owner !== owner));
}
let eventActive = false;
const emit = (event, ...args) => dispatch(false, event, ...args);
async function dispatch(hostEvent, event, ...args) {
  // A gateway realm has no per-iframe async context. Reject overlapping and
  // nested dispatch rather than attributing a resumed callback to another script.
  if (eventActive) return reject('concurrent-or-nested-events');
  eventActive = true;
  try {
    for (const item of [...(listeners.get(event) || [])]) {
      if (!(listeners.get(event) || []).includes(item)) continue;
      if (item.once) remove(event, item.fn, item.owner);
      const previous = currentScript;
      const previousPhase = phase;
      currentScript = item.owner;
      phase = Object.values(events).includes(event) ? event : 'custom-event';
      context(hostEvent);
      try {
        await item.fn(...args);
        if (pendingWork) reject('unawaited-async-work');
      } finally { currentScript = previous; phase = previousPhase; }
    }
  } finally { eventActive = false; }
}
function indexOf(value) {
  if (value === 'latest') value = -1;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new TypeError('Invalid message index');
  return n < 0 ? messages.length + n : n;
}
function chatMessage(index) {
  const raw = messages[index];
  if (!raw || typeof raw.content !== 'string' || !['system','user','assistant'].includes(raw.role))
    return reject('text-message-only');
  return {message_id: index, role: raw.role, name: raw.name || (raw.role === 'user' ? input.user : input.char),
    message: raw.content, is_hidden: false, data: copy(messageData.get(index) || {}), extra: {}};
}
function getChatMessages(range, options = {}) {
  if (options.include_swipes) return reject('message-swipes');
  let start, end;
  const value = String(range).replaceAll('{{lastMessageId}}', String(messages.length - 1));
  const bounds = /^(-?\d+)-(-?\d+)$/.exec(value);
  if (bounds) { start = indexOf(bounds[1]); end = indexOf(bounds[2]); }
  else start = end = indexOf(value);
  if (options.hide_state === 'hidden') return [];
  const result = [];
  for (let i = Math.max(0, start); i <= Math.min(end, messages.length - 1); i++) {
    if (options.role && options.role !== 'all' && messages[i].role !== options.role) continue;
    result.push(chatMessage(i));
  }
  return result;
}
async function setChatMessages(changes, options = {}) {
  if (!Array.isArray(changes)) throw new TypeError('Expected message changes');
  if (options.refresh && !['none', 'affected'].includes(options.refresh)) return reject('chat-reload');
  const staged = new Map();
  const data = new Map();
  for (const change of changes) {
    const index = indexOf(change.message_id), original = messages[index];
    if (!original) throw new RangeError('Message missing');
    if (phase !== events.MESSAGE_RECEIVED && phase !== events.GENERATION_ENDED &&
        !request.messages.includes(original)) return reject('detached-message');
    const raw = staged.get(index) ?? {...original};
    staged.set(index,raw);
    for (const key of Object.keys(change)) {
      if (!['message_id','message','role','name','data','is_hidden'].includes(key)) return reject('message-field:' + key);
    }
    if (change.is_hidden) return reject('hidden-messages');
    if ('message' in change) {
      if (typeof change.message !== 'string' || typeof raw.content !== 'string') return reject('text-message-only');
      raw.content = change.message;
    }
    if ('role' in change) {
      if (!['system','user','assistant'].includes(change.role)) throw new TypeError('Invalid message role');
      raw.role = change.role;
    }
    if ('name' in change) {
      if (typeof change.name !== 'string') throw new TypeError('Invalid message name');
      raw.name = change.name;
    }
    if ('data' in change) {
      if (!object(change.data)) throw new TypeError('Invalid message data');
      data.set(index, copy(change.data));
    }
  }
  for (const [index,raw] of staged) {
    Object.assign(messages[index],raw);
    if (visible?.[index]) Object.assign(visible[index],{
      mes:raw.content, is_user:raw.role==='user',is_system:raw.role==='system',
      name:raw.name ?? (raw.role==='user' ? input.user : input.char),
    });
  }
  for (const [index,value] of data) messageData.set(index,value);
}
function variableTable(options = {type:'chat'}, reading = false) {
  if (!object(options)) throw new TypeError('Invalid variable options');
  const type = options.type ?? 'chat';
  if (type === 'preset') return [input, 'presetVariables'];
  if (type === 'chat' || type === 'global') return [input, type === 'chat' ? 'variables' : 'globalVariables'];
  if (type === 'script') {
    const id = currentScript;
    if (!scriptData.has(id)) throw new RangeError('Unknown script');
    return [scriptData, id];
  }
  if (type === 'message') {
    const latest = options.message_id === undefined || options.message_id === 'latest';
    let id = indexOf(latest ? -1 : options.message_id);
    if (!messages[id]) throw new RangeError('Message missing');
    if (reading && latest) {
      while (id >= 0 && messages[id].role === 'system') id--;
    }
    return [messageData, id];
  }
  return reject('variable-scope:' + type);
}
function getVariables(options) {
  const [table,key] = variableTable(options, true);
  return copy((table instanceof Map ? table.get(key) : table[key]) || {});
}
function replaceVariables(value, options) {
  const [table,key] = variableTable(options);
  storeVariables(table,key,value);
}
function storeVariables(table, key, value) {
  if (!object(value)) throw new TypeError('Variables must be an object');
  const saved = copy(value);
  if (table instanceof Map) table.set(key, saved); else table[key] = saved;
  return copy(saved);
}
function updateVariablesWith(updater, options) {
  // Pin the destination before yielding; never resolve a negative index twice.
  const [table,key] = variableTable(options);
  const result = updater(getVariables(options));
  if (result && typeof result.then === 'function') {
    pendingWork++;
    return Promise.resolve(result).then(value => storeVariables(table,key,value))
      .finally(() => {pendingWork--;});
  }
  return storeVariables(table,key,result);
}
function mergeVariables(target, source, defaults = false) {
  if (!object(source)) throw new TypeError('Variables must be an object');
  function merge(into, from) {
    for (const key of Object.keys(from)) {
      const value = from[key], present = Object.hasOwn(into, key);
      const previous = present ? into[key] : undefined;
      if (object(value) && object(previous)) {
        merge(previous, value);
      } else if (!defaults || !present) {
        Object.defineProperty(into, key, {value:copy(value),enumerable:true,writable:true,configurable:true});
      }
    }
    return into;
  }
  return merge(target, source);
}
function getAllVariables() {
  // This is a script scope, not a rendered message iframe.
  return copy({...input.globalVariables, ...getVariables({type:'script'}), ...input.variables});
}
function deleteVariable(path, options) {
  if (typeof path !== 'string' || path.length > 4096) return reject('variable-path');
  const variables = updateVariablesWith(root => {
    const keys = [];
    if (Object.hasOwn(root,path)) keys.push(path);
    else {
      // Common dotted, numeric and quoted bracket paths. Reject incomplete
      // paths rather than deleting a matching prefix.
      const token = /(?:^|\.)([^.[\]]+)|\[(?:(\d+)|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)')\]/gy;
      let offset = 0;
      while (offset < path.length) {
        const part = token.exec(path);
        if (!part || keys.length >= 128) return reject('variable-path');
        keys.push(part[1] ?? part[2] ?? (part[3] ?? part[4]).replace(/\\(.)/g,'$1'));
        offset = token.lastIndex;
      }
    }
    if (!keys.length) return reject('variable-path');
    let parent = root;
    for (const key of keys.slice(0,-1)) {
      if ((!object(parent) && !Array.isArray(parent)) || !Object.hasOwn(parent,key)) return root;
      parent = parent[key];
    }
    const leaf = keys.at(-1);
    if ((object(parent) || Array.isArray(parent)) && Object.hasOwn(parent,leaf)) delete parent[leaf];
    return root;
  }, options);
  // Like unset, a path that was already absent is also a successful removal.
  return {variables,delete_occurred:true};
}
// Return snapshots, never references to settings, other channels or the host.
function getScriptTrees(options) {
  if (options?.type !== 'preset') return reject('script-scope');
  return copy(input.dataHost.settings.extensions?.tavern_helper?.scripts ?? []);
}
// getPreset exposes Tavern Helper's view. getContext().chatCompletionSettings
// must keep the original file format for scripts reading the raw settings.
function presetRegexView(rule) {
  const placement = Array.isArray(rule.placement) ? rule.placement : [];
  const overrides = input.regexOverrides ?? {};
  const overridden = typeof rule.id === 'string' && Object.hasOwn(overrides,rule.id);
  return {
    id:rule.id, script_name:rule.scriptName, enabled:overridden ? overrides[rule.id] : !rule.disabled,
    find_regex:rule.findRegex, replace_string:rule.replaceString,
    trim_strings:rule.trimStrings ?? [],
    source:{
      user_input:placement.includes(1), ai_output:placement.includes(2),
      slash_command:placement.includes(3), world_info:placement.includes(5),
      reasoning:placement.includes(6),
    },
    destination:{display:rule.markdownOnly,prompt:rule.promptOnly},
    run_on_edit:rule.runOnEdit,
    min_depth:typeof rule.minDepth === 'number' ? rule.minDepth : null,
    max_depth:typeof rule.maxDepth === 'number' ? rule.maxDepth : null,
  };
}
function getPreset(name) {
  if (name !== 'in_use') return reject('preset-scope');
  const source = input.dataHost.settings;
  const orders = source.prompt_order;
  const order = (orders.find(o => o.character_id === 100001) ?? orders[0]).order;
  const prompts = [], prompts_unused = [];
  const pool = new Map(source.prompts.map(p => [p.identifier, p]));
  function entry(p, enabled) {
    const result = {id:p.identifier, name:p.name ?? p.identifier, role:p.role || 'system', enabled};
    if (!p.marker) result.content = p.content ?? '';
    if (!p.system_prompt || p.marker) {
      result.position = p.injection_position === 1
        ? {type:'in_chat',depth:p.injection_depth ?? 4,order:p.injection_order ?? 100}
        : {type:'relative'};
    }
    if (p.extra) result.extra = p.extra;
    return result;
  }
  for (const item of order) {
    if (pool.has(item.identifier)) prompts.push(entry(pool.get(item.identifier), !!item.enabled));
    pool.delete(item.identifier);
  }
  // An unused prompt's own preference is independent of active prompt order.
  const overrides = input.entryOverrides ?? {};
  for (const p of pool.values()) {
    const enabled = Object.hasOwn(overrides,p.identifier) ? overrides[p.identifier] : (p.enabled ?? true);
    prompts_unused.push(entry(p,enabled));
  }
  const settings = {
    max_context:source.openai_max_context, max_completion_tokens:source.openai_max_tokens,
    reply_count:source.n, should_stream:!!source.stream_openai,
    request_thoughts:!!source.show_thoughts, enable_function_calling:!!source.function_calling,
    wrap_user_messages_in_quotes:!!source.wrap_in_quotes,
    character_name_prefix:({'-1':'none',0:'default',1:'completion',2:'content'})[Number(source.names_behavior)],
    allow_sending_images:source.image_inlining ? (source.inline_image_quality ?? 'auto') : 'disabled',
    allow_sending_videos:!!source.video_inlining,
  };
  // Prefer the imported preset over any stale runtime aliases in the file.
  const aliases = {
    temperature:'temp_openai', frequency_penalty:'freq_pen_openai', presence_penalty:'pres_pen_openai',
    repetition_penalty:'repetition_penalty_openai', top_p:'top_p_openai', top_k:'top_k_openai',
    top_a:'top_a_openai', min_p:'min_p_openai',
  };
  for (const [key, alias] of Object.entries(aliases)) settings[key] = source[key] ?? source[alias];
  for (const key of ['seed','squash_system_messages','reasoning_effort','request_images','enable_web_search'])
    settings[key] = source[key];
  const extensions = copy(source.extensions ?? {});
  extensions.regex_scripts = Array.isArray(extensions.regex_scripts)
    ? extensions.regex_scripts.filter(object).map(presetRegexView) : [];
  if (extensions.tavern_helper) extensions.tavern_helper.variables = copy(input.presetVariables);
  return {settings,prompts:copy(prompts),prompts_unused:copy(prompts_unused),extensions};
}
const api = {
  getPreset, getScriptTrees,
  tavern_events,
  eventOn: (event,fn) => subscribe(event,fn),
  eventOnce: (event,fn) => subscribe(event,fn,'once'),
  eventMakeFirst: (event,fn) => subscribe(event,fn,'first'),
  eventMakeLast: (event,fn) => subscribe(event,fn,'last'),
  eventEmit: emit, eventEmitAndWait: emit, eventRemoveListener: remove,
  eventClearEvent: event => { listeners.set(event, (listeners.get(event)||[]).filter(item=>item.owner!==currentScript)); },
  eventClearAll: () => { for(const [event,list] of listeners) listeners.set(event,list.filter(item=>item.owner!==currentScript)); },
  getChatMessages, setChatMessages, getLastMessageId: () => messages.length - 1,
  getScriptId: () => currentScript,
  getVariables, replaceVariables, updateVariablesWith,
  insertOrAssignVariables: (value,options) => updateVariablesWith(v=>mergeVariables(v,value), options),
  insertVariables: (value,options) => updateVariablesWith(v=>mergeVariables(v,value,true), options),
  getAllVariables, deleteVariable,
  $: value => { if (typeof value !== 'function') return reject('jquery-dom'); ready.push({fn:value,owner:currentScript}); },
};
Object.assign(globalThis, api);
globalThis.TavernHelper = Object.freeze({...api});
for (const name of ['document', 'localStorage', 'sessionStorage'])
  Object.defineProperty(globalThis, name, {get: () => reject('browser-dom')});
for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket'])
  Object.defineProperty(globalThis, name, {get: () => reject('external-io')});
globalThis.console = Object.freeze({log(){},warn(){},error(){},info(){},debug(){}});
export async function start(serialized) {
  input = JSON.parse(serialized);
  const presetVariables = input.dataHost.settings.extensions?.tavern_helper?.variables;
  input.presetVariables = object(presetVariables) ? copy(presetVariables) : {};
  request = input.request;
  messages = (input.floors ?? []).map(index=>request.messages[index]);
  const history = presetHistoryView({messages}, input.dataHost);
  // Helpers operate on stable turn references. Prompt callbacks operate
  // independently on the assembled array, including injections.
  visible=history?.chat;
  delete input.floors;
  checkMetadata = createPresetDataHost(input.dataHost.settings, input.dataHost.metadata, {
    getCurrentChatId: () => input.chatID, event_types: tavern_events,
  }, undefined, visible);
  for (const script of input.scripts) scriptData.set(script.id, script.data || {});
  for (const script of input.scripts) {
    currentScript = script.id;
    phase = 'import';
    context();
    await import(script.module);
    if (eventActive) return reject('unawaited-event');
    if (pendingWork) return reject('unawaited-async-work');
    while (ready.length) {
      const item = ready.shift();
      currentScript = item.owner;
      phase = 'ready';
      context();
      await item.fn();
      if (eventActive || pendingWork) return reject('unawaited-async-work');
    }
  }
  await dispatch(true, events.GENERATION_STARTED, 'normal', {}, false);
  await dispatch(true, events.GENERATION_AFTER_COMMANDS, 'normal', {}, false);
  const prompt = {chat:request.messages,dryRun:false};
  await dispatch(true, events.CHAT_COMPLETION_PROMPT_READY, prompt);
  request.messages = prompt.chat;
  await dispatch(true, events.CHAT_COMPLETION_SETTINGS_READY, request);
  checkMetadata();
  return JSON.stringify({request,diagnostics});
}
export async function finish(serialized) {
  const text = JSON.parse(serialized);
  messages.push({role:'assistant',content:text});
  const id = messages.length - 1;
  visible?.push({mes:text, name:input.char, is_user:false,is_system:false,extra:{}});
  await dispatch(true, events.MESSAGE_RECEIVED, id, 'normal');
  await dispatch(true, events.GENERATION_ENDED, id);
  if (!messages[id] || typeof messages[id].content !== 'string')
    throw new TypeError('Final response must be text');
  checkMetadata();
  return JSON.stringify(messages[id].content);
}
