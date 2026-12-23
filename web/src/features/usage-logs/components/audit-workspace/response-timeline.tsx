/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { ChevronRight } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

import { CopyButton } from '@/components/copy-button'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'

import {
  displayValue,
  imageAnswerParts,
  type AuditDocument,
} from '../../lib/audit-workspace'
import { GeneratedImage } from './generated-image'
import { ReadingViewport, TextBlock } from './reader'

function OutputCard(props: { document: AuditDocument; position: number }) {
  const { t } = useTranslation()
  const doc = props.document
  const value = displayValue(doc.value)
  const callId = doc.metadata?.id
  const search = doc.outputType === 'web_search_call'
  const code = ['tool', 'result', 'data'].includes(doc.category)
  const parts = doc.category === 'answer' && imageAnswerParts(value)
  let title = t('Structured content')
  if (doc.category === 'reasoning') title = t('Reasoning summary')
  if (doc.category === 'tool') title = t('Tool call')
  if (doc.category === 'result') title = t('Tool result')
  if (doc.category === 'answer') title = t('Answer')
  if (doc.category === 'media') title = t('Generated image')
  if (search) title = t('Web search')
  const detail = doc.category === 'data' && !search ? doc.outputType : doc.name
  return (
    <Collapsible
      defaultOpen={doc.category !== 'data' || search}
      className='min-w-0 rounded-xl border'
    >
      <div className='flex items-center gap-1 px-2 py-1'>
        <CollapsibleTrigger
          render={<Button variant='ghost' size='sm' />}
          className='group h-auto min-w-0 flex-1 justify-start gap-2 py-2 text-start whitespace-normal'
        >
          <Badge variant='secondary' className='tabular-nums'>
            {props.position}
          </Badge>
          <span className='shrink-0'>{title}</span>
          {detail && <code className='min-w-0 truncate text-xs'>{detail}</code>}
          <ChevronRight className='text-muted-foreground ms-auto size-4 shrink-0 group-aria-expanded:rotate-90' />
        </CollapsibleTrigger>
        <CopyButton size='sm' value={value} tooltip={t('Copy document')} />
      </div>
      <CollapsibleContent className='flex min-w-0 flex-col gap-2 px-4 pb-4'>
        {doc.category === 'tool' && (
          <p className='text-muted-foreground text-xs leading-5'>
            {t('Tool call arguments, not an execution result.')}
          </p>
        )}
        {typeof callId === 'string' && callId && (
          <code className='text-muted-foreground text-xs [overflow-wrap:anywhere]'>
            call_id: {callId}
          </code>
        )}
        {doc.invalid && (
          <p role='status' className='text-destructive text-xs'>
            {t('Tool arguments are not valid JSON')}
          </p>
        )}
        {doc.media && (
          <GeneratedImage key={doc.media.source} source={doc.media.source} />
        )}
        {parts &&
          parts.map((part) =>
            part.source ? (
              <GeneratedImage
                key={`${part.offset}:${part.source}`}
                source={part.source}
              />
            ) : (
              <TextBlock key={part.offset} text={part.text} />
            )
          )}
        {!doc.media && !parts && (
          <div
            className={code ? 'bg-muted/40 rounded-lg px-3 py-2' : undefined}
          >
            <TextBlock
              text={value}
              code={code}
              inspectStrings={typeof doc.value === 'object'}
            />
          </div>
        )}
      </CollapsibleContent>
    </Collapsible>
  )
}

export function ResponseTimeline(props: {
  documents: AuditDocument[]
  notice?: ReactNode
}) {
  const { t } = useTranslation()
  const [limit, setLimit] = useState(32)
  const tools = props.documents.filter((doc) => doc.category === 'tool').length
  const answers = props.documents.filter(
    (doc) => doc.category === 'answer'
  ).length
  return (
    <ReadingViewport fitImage>
      {props.notice}
      <div className='mb-3 flex flex-wrap items-center gap-2 text-sm font-medium'>
        {t('Response output')} · {props.documents.length}
        {tools > 0 && (
          <Badge variant='outline'>
            {t('Tool call')} · {tools}
          </Badge>
        )}
        {answers > 0 && (
          <Badge variant='outline'>
            {t('Answer')} · {answers}
          </Badge>
        )}
      </div>
      <ol className='flex flex-col gap-3'>
        {props.documents.slice(0, limit).map((doc, index) => (
          <li key={doc.id}>
            <OutputCard document={doc} position={index + 1} />
          </li>
        ))}
      </ol>
      {limit < props.documents.length && (
        <Button
          variant='outline'
          className='mt-3 w-full'
          onClick={() => setLimit(limit + 32)}
        >
          {t('Load more')} · {props.documents.length - limit}
        </Button>
      )}
    </ReadingViewport>
  )
}
