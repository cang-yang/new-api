import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Markdown } from '@/components/ui/markdown'
import { GeneratedImage } from '@/features/usage-logs/components/audit-workspace/generated-image'

import { AttachmentCard } from './attachment-card'
import { blocks } from './attachments'
import type { ImagePart, MessagePart } from './media-content'

function Highlight(props: {
  text: string
  query: string
  formatted?: boolean
}) {
  const query = props.query.trim()
  const start = query
    ? props.text.toLowerCase().indexOf(query.toLowerCase())
    : -1
  if (start < 0) {
    if (
      props.formatted &&
      props.text.length < 100_000 &&
      /[\n*_`#>|~]/.test(props.text)
    ) {
      return (
        <Markdown
          textOnly
          breaks
          className='max-w-full text-[length:inherit] whitespace-normal [&_p]:leading-[1.75]'
        >
          {props.text}
        </Markdown>
      )
    }
    return props.text
  }
  return (
    <>
      {props.text.slice(0, start)}
      <mark>{props.text.slice(start, start + query.length)}</mark>
      {props.text.slice(start + query.length)}
    </>
  )
}

function ChatImage(props: ImagePart) {
  const { t } = useTranslation()
  const [allowed, setAllowed] = useState('')
  if (!props.source) {
    return (
      <span className='text-muted-foreground text-sm'>
        {t('Image not available')}
      </span>
    )
  }
  if (props.host && allowed !== props.source) {
    return (
      <Button
        variant='outline'
        className='h-auto max-w-full flex-wrap py-2 whitespace-normal'
        onClick={() => setAllowed(props.source)}
      >
        {t('Load external image')}
        <span className='text-muted-foreground wrap-anywhere'>
          {props.host}
        </span>
      </Button>
    )
  }
  return <GeneratedImage source={props.source} label={t('Image')} />
}

function MessageText(props: {
  text: string
  query: string
  formatted?: boolean
}) {
  const files = blocks(props.text)
  function prose(text: string) {
    if (text.length > 16_000 || text.split('\n', 161).length > 160) {
      return (
        <div className='flex max-w-full min-w-0 flex-col items-start gap-2'>
          <div className='line-clamp-3'>{text.slice(0, 180)}…</div>
          <AttachmentCard file='' message body={text} query={props.query} />
        </div>
      )
    }
    return <Highlight {...props} text={text} />
  }
  if (!files.length) return prose(props.text)
  const tail = props.text.slice(files.at(-1)?.end).trimStart()
  return (
    <div className='flex max-w-full min-w-0 flex-col items-start gap-2'>
      {files.map((file, i) => {
        const before = props.text
          .slice(files[i - 1]?.end ?? 0, file.start)
          .trimEnd()
        return (
          <div
            key={file.start}
            className='flex max-w-full min-w-0 flex-col items-start gap-2'
          >
            {before && prose(before)}
            <AttachmentCard
              file={file.file}
              body={file.body}
              query={props.query}
            />
          </div>
        )
      })}
      {tail && prose(tail)}
    </div>
  )
}

export function MessageParts(props: {
  text: string
  parts?: MessagePart[]
  query: string
  formatted?: boolean
}) {
  if (!props.parts?.length) {
    return (
      <MessageText
        text={props.text}
        query={props.query}
        formatted={props.formatted}
      />
    )
  }
  const occurrences = new Map<string, number>()
  return (
    <div className='flex min-w-0 flex-col items-start gap-2'>
      {props.parts.map((part) => {
        let value: string
        if (typeof part === 'string') value = part.slice(0, 128)
        else value = 'file' in part ? part.file : part.source
        const ordinal = occurrences.get(value) ?? 0
        occurrences.set(value, ordinal + 1)
        const key = `${ordinal}:${value}`
        if (typeof part !== 'string' && 'file' in part) {
          return <AttachmentCard key={key} {...part} query={props.query} />
        }
        return typeof part === 'string' ? (
          <div key={key} className='max-w-full'>
            <MessageText
              text={part}
              query={props.query}
              formatted={props.formatted}
            />
          </div>
        ) : (
          <div key={key} className='w-fit max-w-full [&_figure_img]:max-h-80'>
            <ChatImage {...part} />
          </div>
        )
      })}
    </div>
  )
}
