import { panelBindings } from './preset-panel'

// Only static parsing runs here. Never import or evaluate the supplied text.
self.addEventListener('message', (event: MessageEvent<string>) => {
  const { items, texts, categories, linked } = panelBindings({
    content: event.data,
  })
  self.postMessage({ items, texts, categories, linked })
})
