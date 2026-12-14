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
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { DragDropVerticalIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { memo, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'

import { EmptyState } from '@/components/empty-state'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel } from '@/components/ui/field'
import {
  InputGroup,
  InputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from '@/components/ui/input-group'
import { Switch } from '@/components/ui/switch'
import { toIntlLocale } from '@/i18n/languages'
import { formatNumber } from '@/lib/format'
import { cn } from '@/lib/utils'

import type { PresetEntry } from '../lib/sillytavern-editor'

type Props = {
  onAdd?: () => void
  hasRadioGroups?: boolean
  entries: PresetEntry[]
  selected: string
  search: string
  searchBody: boolean
  onSearchBody: (include: boolean) => void
  disabled?: boolean
  canRestore: boolean
  onSearch: (value: string) => void
  onSelect: (identifier: string, caret?: number) => void
  onToggle: (identifiers: string[], enabled: boolean) => void
  onRestore: () => void
  onReorder: (identifier: string, target: string) => void
  onDragging: (active: boolean) => void
}

export function PresetEntryList(props: Props) {
  const { t, i18n } = useTranslation()
  const instructionsId = useId()
  const searchRef = useRef<HTMLInputElement>(null)
  const contentId = useId()
  const locale = toIntlLocale(i18n.resolvedLanguage || i18n.language)
  const [active, setActive] = useState<string | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const query = props.search.trim().toLowerCase()
  const index = useMemo(
    () =>
      props.entries.map((entry) => ({
        label: `${entry.name} ${entry.identifier}`.toLowerCase(),
        body:
          props.searchBody && !entry.marker && typeof entry.content === 'string'
            ? entry.content
            : '',
      })),
    [props.entries, props.searchBody]
  )
  // Literal, case-insensitive matching in the original string keeps offsets
  // correct even when a Unicode character expands during case conversion.
  const pattern =
    query && props.searchBody
      ? new RegExp(
          props.search.trim().replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&'),
          'iu'
        )
      : null
  const hits = pattern ? index.map((i) => pattern.exec(i.body)) : null
  const entries = props.entries.filter(
    (_, i) => index[i].label.includes(query) || hits?.[i]
  )
  const order = useMemo(
    () => props.entries.map((e) => e.identifier),
    [props.entries]
  )
  const sortingDisabled = !!props.disabled || !!query || entries.length < 2
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  )
  const activeEntry = props.entries.find((entry) => entry.identifier === active)
  const activeIndex = props.entries.findIndex(
    (entry) => entry.identifier === active
  )
  const overIndex = props.entries.findIndex(
    (entry) => entry.identifier === over
  )
  const insertionSide = activeIndex < overIndex ? 'after' : 'before'
  const instructions = t(
    'Drag a handle to reorder. With a keyboard, press Space to grab, arrow keys to move, Space to drop, or Escape to cancel.'
  )
  return (
    <section
      aria-label={t('Preset entry list')}
      className='flex h-full min-h-0 flex-col [@media(max-height:550px)]:overflow-y-auto [@media(max-height:550px)]:overscroll-contain'
    >
      <div className='flex shrink-0 flex-col gap-3 border-b p-4 [@media(max-height:550px)]:gap-1 [@media(max-height:550px)]:p-2'>
        <InputGroup className='min-h-11 sm:min-h-0'>
          <InputGroupInput
            ref={searchRef}
            value={props.search}
            onChange={(event) => props.onSearch(event.target.value)}
            aria-label={t('Search preset entries')}
            placeholder={t('Search preset entries')}
          />
          {props.search && (
            <InputGroupAddon align='inline-end'>
              <InputGroupButton
                aria-label={t('Clear search')}
                size='icon-sm'
                onClick={() => {
                  props.onSearch('')
                  searchRef.current?.focus()
                }}
              >
                <span aria-hidden='true'>×</span>
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
        <Field orientation='horizontal' className='flex-wrap gap-2'>
          <Switch
            id={contentId}
            size='sm'
            checked={props.searchBody}
            onCheckedChange={props.onSearchBody}
          />
          <FieldLabel htmlFor={contentId} className='text-xs'>
            {t('Search prompt text too')}
          </FieldLabel>
          <span
            role='status'
            className='text-muted-foreground ms-auto text-xs tabular-nums'
          >
            {formatNumber(entries.length, locale)} /{' '}
            {formatNumber(props.entries.length, locale)}
          </span>
        </Field>
        <div className='flex flex-wrap gap-1'>
          {props.onAdd && (
            <Button
              type='button'
              size='sm'
              disabled={props.disabled}
              onClick={props.onAdd}
            >
              {t('New entry')}
            </Button>
          )}
          <Button
            type='button'
            variant='outline'
            size='sm'
            disabled={props.disabled || entries.length === 0}
            onClick={() =>
              props.onToggle(
                entries.map((entry) => entry.identifier),
                true
              )
            }
          >
            {t('Enable visible entries')}
          </Button>
          <Button
            type='button'
            variant='outline'
            size='sm'
            disabled={props.disabled || entries.length === 0}
            onClick={() =>
              props.onToggle(
                entries.map((entry) => entry.identifier),
                false
              )
            }
          >
            {t('Disable visible entries')}
          </Button>
        </div>
        <p
          id={instructionsId}
          className='text-muted-foreground text-xs leading-relaxed [@media(max-height:550px)]:sr-only'
        >
          {query ? t('Clear search to reorder entries.') : instructions}
          {props.hasRadioGroups &&
            ` ${t('Bulk enable skips groups with multiple visible choices.')}`}
        </p>
      </div>
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        autoScroll
        accessibility={{
          screenReaderInstructions: { draggable: instructions },
          announcements: {
            onDragStart: ({ active: item }) =>
              t('Picked up {{name}}.', {
                name: props.entries.find(
                  (entry) => entry.identifier === item.id
                )?.name,
              }),
            onDragOver: ({ over: item }) =>
              item
                ? t('Move to position {{position}}.', {
                    position:
                      props.entries.findIndex(
                        (entry) => entry.identifier === item.id
                      ) + 1,
                  })
                : undefined,
            onDragEnd: () => t('Entry order updated.'),
            onDragCancel: () => t('Reordering cancelled.'),
          },
        }}
        onDragStart={(event) => {
          setActive(String(event.active.id))
          setOver(String(event.active.id))
          props.onDragging(true)
        }}
        onDragOver={(event) =>
          setOver(event.over ? String(event.over.id) : null)
        }
        onDragCancel={() => {
          setActive(null)
          setOver(null)
          props.onDragging(false)
        }}
        onDragEnd={(event) => {
          if (!sortingDisabled && event.over) {
            props.onReorder(String(event.active.id), String(event.over.id))
          }
          setActive(null)
          setOver(null)
          props.onDragging(false)
        }}
      >
        <div className='min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 [@media(max-height:550px)]:flex-none [@media(max-height:550px)]:overflow-visible'>
          {entries.length === 0 && (
            <EmptyState
              className='min-h-40'
              title={
                props.entries.length
                  ? t('No matching preset entries')
                  : t('No preset entries')
              }
            />
          )}
          {/* Keep sortable rows mounted across queries, including zero hits.
              Filtering disables sorting and hides non-matches from focus. */}
          <SortableContext items={order} strategy={verticalListSortingStrategy}>
            <ul
              aria-label={t('Preset entries')}
              className='flex flex-col gap-1'
            >
              {props.entries.map((entry, i) => (
                <PresetEntryRow
                  key={entry.identifier}
                  hidden={!index[i].label.includes(query) && !hits?.[i]}
                  start={hits?.[i]?.index}
                  length={hits?.[i]?.[0].length}
                  entry={entry}
                  selected={props.selected === entry.identifier}
                  disabled={props.disabled}
                  sortingDisabled={sortingDisabled}
                  instructionsId={instructionsId}
                  onSelect={props.onSelect}
                  onToggle={props.onToggle}
                  insertion={
                    over === entry.identifier && active !== over
                      ? insertionSide
                      : undefined
                  }
                />
              ))}
            </ul>
          </SortableContext>
        </div>
        {createPortal(
          <DragOverlay dropAnimation={null}>
            {activeEntry ? (
              <div className='bg-popover text-popover-foreground truncate rounded-lg border px-4 py-3 text-sm shadow-lg'>
                {activeEntry.name}
              </div>
            ) : null}
          </DragOverlay>,
          document.body
        )}
      </DndContext>
      <div className='shrink-0 border-t px-4 py-2'>
        <Button
          type='button'
          variant='ghost'
          size='sm'
          disabled={props.disabled || !props.canRestore}
          onClick={props.onRestore}
        >
          {t('Restore entry switches')}
        </Button>
      </div>
    </section>
  )
}

const PresetEntryRow = memo(function PresetEntryRow(props: {
  entry: PresetEntry
  hidden: boolean
  start?: number
  length?: number
  selected: boolean
  disabled?: boolean
  sortingDisabled: boolean
  instructionsId: string
  insertion?: 'before' | 'after'
  onSelect: Props['onSelect']
  onToggle: Props['onToggle']
}) {
  const { t } = useTranslation()
  const sortable = useSortable({
    id: props.entry.identifier,
    disabled: props.sortingDisabled,
  })
  const name = props.entry.name || props.entry.identifier
  const start = props.start
  const end = (start ?? 0) + (props.length ?? 0)
  const text = props.entry.content
  return (
    <li
      hidden={props.hidden}
      ref={sortable.setNodeRef}
      style={{
        transform: CSS.Transform.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className={cn(
        'relative min-w-0 items-center gap-1 rounded-lg border border-transparent px-1',
        props.hidden ? 'hidden' : 'flex',
        props.selected && 'bg-accent border-border',
        sortable.isDragging && 'opacity-30'
      )}
    >
      {props.insertion && (
        <span
          aria-hidden='true'
          className={cn(
            'bg-primary pointer-events-none absolute inset-x-0 h-0.5',
            props.insertion === 'before' ? '-top-0.5' : '-bottom-0.5'
          )}
        />
      )}
      <Button
        ref={sortable.setActivatorNodeRef}
        type='button'
        variant='ghost'
        size='icon-sm'
        className='shrink-0 cursor-grab touch-none active:cursor-grabbing'
        {...sortable.attributes}
        {...sortable.listeners}
        disabled={props.sortingDisabled}
        aria-describedby={props.instructionsId}
        aria-label={t('Reorder {{name}}', { name })}
      >
        <HugeiconsIcon icon={DragDropVerticalIcon} aria-hidden='true' />
      </Button>
      <Button
        type='button'
        variant='ghost'
        className='h-auto min-w-0 flex-1 justify-start px-1 py-3 text-start whitespace-normal'
        aria-pressed={props.selected}
        onClick={() =>
          props.onSelect(
            props.entry.identifier,
            start === undefined
              ? undefined
              : text.slice(0, end).replaceAll('\r\n', '\n').length
          )
        }
      >
        <span className='flex min-w-0 flex-col gap-1'>
          <span className='line-clamp-2 [overflow-wrap:anywhere] break-words'>
            {name}
          </span>
          <span className='text-muted-foreground text-xs font-normal'>
            {props.entry.marker ? t('Context marker') : props.entry.role}
          </span>
          {start !== undefined && (
            <span className='text-muted-foreground line-clamp-2 text-xs font-normal [overflow-wrap:anywhere]'>
              {start > 12 ? '…' : ''}
              {text.slice(Math.max(0, start - 12), start)}
              <mark>{text.slice(start, Math.min(start + 48, end))}</mark>
              {text.slice(end, end + 18)}
              {end + 18 < text.length ? '…' : ''}
            </span>
          )}
        </span>
      </Button>
      <Switch
        className='shrink-0'
        checked={props.entry.enabled}
        disabled={props.disabled}
        aria-label={t('Enable preset entry {{name}}', {
          name,
        })}
        onCheckedChange={(checked) =>
          props.onToggle([props.entry.identifier], checked)
        }
      />
    </li>
  )
})
