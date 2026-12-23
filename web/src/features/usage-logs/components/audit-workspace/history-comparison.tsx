import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import { diffText } from '@/features/task-plugins/lib/text-diff'

import type { AuditCapture } from '../../lib/audit-workspace'
import { parseBodyAuditResponse } from '../../lib/body-audit-response'
import { AuditPayload } from './payload'

export function HistoryComparison({
  left,
  right,
  titles,
}: {
  left?: AuditCapture | null
  right?: AuditCapture | null
  titles: [string, string]
}) {
  const { t } = useTranslation()
  const [full, setFull] = useState(false)
  const viewport = useRef<HTMLDivElement>(null)
  const [cursor, setCursor] = useState(-1)
  function jump(direction: number) {
    const edits = viewport.current?.querySelectorAll('del,ins')
    if (!edits?.length) return
    const index =
      (Math.max(cursor, direction === 1 ? -1 : 0) + edits.length + direction) %
      edits.length
    edits[index].scrollIntoView({ block: 'center' })
    setCursor(index)
  }
  const valid =
    !!left &&
    !!right &&
    !left.incomplete &&
    !right.incomplete &&
    !left.truncated &&
    !right.truncated
  const diff = useMemo(() => {
    if (!valid || full) return null
    const a = parseBodyAuditResponse(left)
    const b = parseBodyAuditResponse(right)
    if (
      a.kind !== 'text' ||
      b.kind !== 'text' ||
      a.reasoningOnly ||
      b.reasoningOnly ||
      a.responseParts?.some((part) => part.kind !== 'answer') ||
      b.responseParts?.some((part) => part.kind !== 'answer') ||
      a.warnings?.length ||
      b.warnings?.length ||
      a.toolCalls?.length ||
      b.toolCalls?.length
    ) {
      return null
    }
    if (a.text === b.text) return []
    if (a.text.length + b.text.length > 12000) return null
    return diffText(a.text, b.text)
  }, [left, right, valid, full])
  return (
    <div ref={viewport} className='min-h-0 flex-1 overflow-y-auto'>
      <div className='bg-background sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b px-3 py-2 text-sm'>
        <strong>{titles.join(' ↔ ')}</strong>
        <Button
          size='sm'
          variant='outline'
          aria-pressed={full}
          onClick={() => setFull(!full)}
        >
          {t('Full text')}
        </Button>
        {!!diff?.length && (
          <>
            <Button variant='ghost' size='sm' onClick={() => jump(-1)}>
              {t('Previous')}
            </Button>
            <Button variant='ghost' size='sm' onClick={() => jump(1)}>
              {t('Next')}
            </Button>
          </>
        )}
        {!valid && (
          <span role='status'>
            {t(
              'Capture is missing or incomplete; a full comparison is unavailable.'
            )}
          </span>
        )}
      </div>
      {diff ? (
        <div className='mx-auto max-w-prose space-y-2 p-4 break-words whitespace-pre-wrap'>
          {diff.length === 0
            ? t('No differences')
            : diff.map((part, i) => {
                const key = `${part.kind}:${i}`
                if (part.kind === 'same') {
                  return part.text.length > 220 ? (
                    <details key={key}>
                      <summary>{t('Unchanged text')}</summary>
                      {part.text}
                    </details>
                  ) : (
                    part.text
                  )
                }
                return part.kind === 'removed' ? (
                  <del key={key} className='bg-destructive/10'>
                    {part.text}
                  </del>
                ) : (
                  <ins key={key} className='bg-primary/10'>
                    {part.text}
                  </ins>
                )
              })}
        </div>
      ) : (
        <div className='grid min-w-0 gap-2 p-2 lg:grid-cols-2'>
          {[left, right].map((capture, i) => (
            <section
              key={titles[i]}
              className='flex min-w-0 flex-col rounded-md border'
            >
              <h3 className='border-b px-3 py-2 text-sm font-medium'>
                {titles[i]}
              </h3>
              {capture ? (
                <div className='flex h-[50dvh] flex-col'>
                  <AuditPayload capture={capture} fixedView='readable' />
                </div>
              ) : (
                <p className='p-3'>{t('Not recorded')}</p>
              )}
            </section>
          ))}
        </div>
      )}
    </div>
  )
}
