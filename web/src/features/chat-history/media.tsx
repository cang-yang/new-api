import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { Markdown } from '@/components/ui/markdown'
import { GeneratedImage } from '@/features/usage-logs/components/audit-workspace/generated-image'

import type { MessagePart } from './media-content'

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

function ChatImage(props: Exclude<MessagePart, string>) {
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

export function MessageParts(props: {
  text: string
  parts?: MessagePart[]
  query: string
  formatted?: boolean
}) {
  if (!props.parts?.length) {
    return (
      <Highlight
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
        const value = typeof part === 'string' ? part : part.source
        const ordinal = occurrences.get(value) ?? 0
        occurrences.set(value, ordinal + 1)
        const key = `${ordinal}:${value}`
        return typeof part === 'string' ? (
          <div key={key} className='max-w-full'>
            <Highlight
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
