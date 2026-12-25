import { displaySummary } from './attachments'
import { hasImages } from './media-content'
import { prompt, type Turn } from './transcript'

// Display only. Never normalize the text used for grouping, replay or copying.
export function chatLabel(turn: Turn, image: string) {
  const raw = displaySummary(prompt(turn)).slice(0, 16384)
  const input =
    /<(user_input|user_message|current_input)>\s*([\s\S]+?)<\/\1>/i.exec(
      raw
    )?.[2]
  const title = (input || raw)
    .replaceAll(
      /<(additional_settings|environment_context|system_instructions)\b[^>]*>[\s\S]*?<\/\1>/gi,
      ' '
    )
    .replace(/^(?:\s|<!--[\s\S]*?-->|<\/?[\w:-]+(?:\s[^>]*)?>)+/, '')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .slice(0, 110)
  return (
    title ||
    (hasImages(turn.messages.at(-1)?.parts) ? image : turn.model || turn.id)
  )
}

export function conversationTitle(group: Turn[], image: string) {
  return chatLabel(
    group.find((v) => !v.continued && prompt(v).trim()) ?? group[0],
    image
  )
}
