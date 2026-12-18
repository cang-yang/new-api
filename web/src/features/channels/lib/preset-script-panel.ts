import {
  presetControls,
  reservedPanelIds,
  type Editor,
} from './preset-controls'
import { presetRecord } from './preset-script-preparation'
import { variableGroups } from './preset-variable-path'

type Data = Record<string, unknown>

function validMetadata(data: Data) {
  const valid =
    Object.keys(data).length <= 128 &&
    variableGroups(data).every(
      (group) =>
        !group.opaque.length &&
        Object.keys(group.data).length <= 128 &&
        [...group.path, ...group.keys].every(
          (key) => new TextEncoder().encode(key).length <= 256
        )
    )
  if (!valid) return false
  const encoded = JSON.stringify(data).replaceAll(
    /[<>&\u2028\u2029]/g,
    '______'
  )
  return new TextEncoder().encode(encoded).length <= 32768
}

// The panel needs entry labels, switches and declarations, not the prompt
// bodies, other scripts, channel credentials or a copy of a user's chat.
export function panelDocument(editor: Editor, source: string) {
  const reserved = reservedPanelIds(editor)
  const prompts = editor.entries
    .filter((e) => !reserved.has(e.identifier))
    .map((entry) => {
      const text = entry.content.replaceAll(/\{\{\/\/[\s\S]*?\}\}/g, '')
      const tags = /<<<\|[^<>\r\n]{1,240}>>>/g
      return {
        identifier: entry.identifier,
        name: entry.name,
        role: entry.role,
        injection_depth: entry.injection_depth,
        injection_position: entry.injection_position,
        content: [
          ...(text.match(tags) ?? []),
          text.replaceAll(tags, '').trim() ? '…' : '',
        ].join('\n'),
        enabled: entry.enabled,
      }
    })
  const order = prompts.map(({ identifier, enabled }) => ({
    identifier,
    enabled,
  }))
  const metadata = presetRecord(presetControls(editor.config).menu_metadata)
  const data = JSON.stringify({
    prompts,
    order,
    metadata: validMetadata(metadata) ? metadata : {},
    source,
  }).replaceAll('<', '\\u003c')
  return `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'; connect-src 'none'">
<style>body{font:14px system-ui;color-scheme:light dark}</style><body><script>
(()=>{
 const {prompts,order,metadata,source}=${data};
 const events=new Map();
 const eventSource={
   on(name,fn){if(!events.has(name))events.set(name,new Set());events.get(name).add(fn)},
   removeListener(name,fn){events.get(name)?.delete(fn)},
   emit(name,...args){for(const fn of events.get(name)||[])fn(...args)}
 };
 const eventTypes=new Proxy({},{get:(_,key)=>key});
 const context={chatCompletionSettings:{prompts,prompt_order:[{character_id:100001,order}]},
   chat:[],chatMetadata:metadata,eventSource,eventTypes,event_types:eventTypes,mainApi:'openai',
   saveSettingsDebounced(){},saveMetadata(){},saveMetadataDebounced(){}};
 window.SillyTavern={getContext:()=>context,saveSettingsDebounced:context.saveSettingsDebounced};
 const memory=new Map();
 Object.defineProperty(window,'localStorage',{value:{
   getItem:key=>memory.get(String(key))??null,setItem:(key,val)=>memory.set(String(key),String(val)),
   removeItem:key=>memory.delete(String(key)),clear:()=>memory.clear()
 }});
 window.addEventListener('message',function start(event){
   if(event.source!==parent||!event.ports[0])return;
   window.removeEventListener('message',start);
   const port=event.ports[0];
   const fail=()=>port.postMessage(null);
   window.addEventListener('error',fail);
   window.addEventListener('unhandledrejection',fail);
   port.onmessage=()=>{
     try{
       const text=JSON.stringify({order,metadata:context.chatMetadata});
       port.postMessage(text.length<=131072?text:null);
     }catch{fail()}
   };
   const script=document.createElement('script');
   script.textContent=source;
   document.body.appendChild(script);
   eventSource.emit('APP_READY');
   eventSource.emit('CHAT_CHANGED');
   port.postMessage('ready');
   setTimeout(()=>{
     if(!document.body.innerText.trim()&&!document.body.querySelector(':not(script,style,link)'))
       port.postMessage('empty');
   },800);
 });
})();
</script></body>`
}

export function readPanelChanges(editor: Editor, text: unknown) {
  if (typeof text !== 'string' || text.length > 131072) return null
  let result: Data
  try {
    result = presetRecord(JSON.parse(text))
  } catch {
    return null
  }
  const { order, metadata } = result
  if (
    !Array.isArray(order) ||
    !metadata ||
    typeof metadata !== 'object' ||
    Array.isArray(metadata)
  ) {
    return null
  }
  const settings = presetRecord(metadata)
  if (!validMetadata(settings)) return null
  const reserved = reservedPanelIds(editor)
  const entries = editor.entries.filter((e) => !reserved.has(e.identifier))
  if (order.length !== entries.length) return null
  const switches = new Map<string, boolean>()
  for (const [i, entry] of entries.entries()) {
    const change = order[i]
    if (
      change?.identifier !== entry.identifier ||
      typeof change.enabled !== 'boolean'
    ) {
      return null
    }
    if (change.enabled !== entry.enabled) {
      switches.set(entry.identifier, change.enabled)
    }
  }
  const controls = presetControls(editor.config)
  const changed =
    JSON.stringify(settings) !== JSON.stringify(controls.menu_metadata ?? {})
  const next = { ...editor.config }
  if (changed) next.controls = { ...controls, menu_metadata: settings }
  if (switches.size) {
    next.entry_overrides = {
      ...presetRecord(next.entry_overrides),
      ...Object.fromEntries(switches),
    }
  }
  return { next, changed, switches, settings }
}
