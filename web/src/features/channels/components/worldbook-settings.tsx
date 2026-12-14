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
import { useMutation } from '@tanstack/react-query'
import { BookOpen, Upload } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { Dialog } from '@/components/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { handleServerError } from '@/lib/handle-server-error'

import { importWorldbook } from '../api'
import { useChannelImport } from '../hooks/use-channel-import'
import { adaptationBundleSignature } from '../lib/adaptation-lifecycle'
import {
  createWorldbookConfig,
  parseWorldbook,
  worldbookConfirmEntry,
  worldbookNeedsReview,
  worldbookSchema,
  type Worldbook,
  type WorldbookEntry,
  type WorldbookConfig,
} from '../lib/worldbook'
import { ChannelImportProgress } from './channel-import-progress'
import { ConfigurationExportButton } from './configuration-export-button'
import { WorldbookEntryFields } from './worldbook-entry-fields'
import { WorldbookEntryOverview } from './worldbook-entry-overview'
import { WorldbookPreview } from './worldbook-preview'

type Props = {
  channelType?: number
  defaultModel?: string
  scopeKey: string | number
  value: string
  presetValue?: string
  sendRulesValue?: string
  adaptationScope?: string
  onChange: (value: string) => void
  disabled?: boolean
}

export function WorldbookSettings(props: Props) {
  return <ScopedWorldbookSettings key={props.scopeKey} {...props} />
}

// The import API regenerates IDs and may disable entries for review. Match
// the stable data before attaching its diagnostics to the user's entries.
function reviewIdentity(entry: WorldbookEntry, compareSource: boolean) {
  return adaptationBundleSignature({
    worldbook: {
      name: entry.name,
      content: entry.content,
      keys: entry.keys,
      secondary_keys: entry.secondary_keys,
      secondary_logic: entry.secondary_logic,
      constant: entry.constant,
      case_sensitive: entry.case_sensitive,
      whole_words: entry.whole_words,
      priority: entry.priority,
      prevent_recursion: entry.prevent_recursion ?? false,
      injection_mode: entry.injection_mode ?? '',
      injection_depth: entry.injection_depth ?? 0,
      source: compareSource ? entry.source : undefined,
    },
  })
}

function ScopedWorldbookSettings(props: Props) {
  const { t } = useTranslation()
  const current = useMemo(() => parseWorldbook(props.value), [props.value])
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<WorldbookConfig>(createWorldbookConfig)
  const [baseline, setBaseline] = useState('')
  const [initial, setInitial] = useState('')
  const [bookID, setBookID] = useState('')
  const [entryID, setEntryID] = useState('')
  const [tab, setTab] = useState('books')
  const [importedConfig, setImportedConfig] = useState<WorldbookConfig | null>(
    null
  )
  const [confirm, setConfirm] = useState<
    'discard' | 'remove' | 'upgrade' | null
  >(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const conflict = open && baseline !== props.value
  const operation = useChannelImport(!open || conflict || props.disabled)
  const review = useMutation({
    mutationFn: async ({
      book,
      signal,
    }: {
      book: Worldbook
      signal: AbortSignal
    }) => {
      const refreshed = await importWorldbook(book.name, book, signal)
      if (signal.aborted) return
      if (
        book.entries.length !== refreshed.entries.length ||
        book.entries.some((entry, index) => {
          const compareSource = entry.source != null
          return (
            reviewIdentity(entry, compareSource) !==
            reviewIdentity(refreshed.entries[index], compareSource)
          )
        })
      ) {
        throw new Error(
          t(
            'Recheck results do not match the worldbook. No entries were changed.'
          )
        )
      }
      return {
        ...book,
        warnings: refreshed.warnings,
        entries: refreshed.entries.map((result, index) => ({
          ...book.entries[index],
          normalized_rules: result.normalized_rules,
          issues: result.issues,
          source: book.entries[index].source ?? result.source,
        })),
      }
    },
    onSuccess: (next, { signal }) => {
      if (!signal.aborted && next) updateBook(next)
    },
    onError: (error, { signal }) => {
      if (!signal.aborted) handleServerError(error)
    },
    onSettled: (_data, _error, { signal }) => {
      if (!signal.aborted) operation.finish(signal)
    },
    meta: { errorToast: false },
  })
  const importFile = useMutation({
    mutationFn: async ({
      file,
      signal,
    }: {
      file: File
      signal: AbortSignal
    }) => {
      if (file.size > 6 * 1024 * 1024) {
        throw new Error(t('Worldbook files must be smaller than 6 MB.'))
      }
      const contents = await file.text()
      if (signal.aborted) return
      const data: unknown = JSON.parse(contents)
      if (data && typeof data === 'object' && 'books' in data) {
        const restored = worldbookSchema.safeParse(data)
        if (!restored.success) throw new Error(t('Invalid worldbook settings'))
        return { restored: restored.data }
      }
      const book = await importWorldbook(
        file.name.replace(/\.json$/i, ''),
        data,
        signal
      )
      const next = { ...draft, enabled: true, books: [...draft.books, book] }
      if (!worldbookSchema.safeParse(next).success) {
        throw new Error(
          t('Worldbook limits exceeded: up to 16 books and 1000 entries.')
        )
      }
      return { next, book }
    },
    onSuccess: (result, { signal }) => {
      if (signal.aborted || !result) return
      if (result.restored) {
        setImportedConfig(result.restored)
        return
      }
      const { next, book } = result
      if (!next || !book) return
      setDraft(next)
      setBookID(book.id)
      setEntryID('')
    },
    onError: (error, { signal }) => {
      if (!signal.aborted) handleServerError(error)
    },
    onSettled: (_data, _error, { signal }) => {
      if (!signal.aborted) operation.finish(signal)
    },
    meta: { errorToast: false },
  })
  const locked = props.disabled || conflict || !!operation.pending
  const loadFile = (file?: File) => {
    if (!file || locked) return
    importFile.mutate({ file, signal: operation.begin(file.name) })
  }
  const book = draft.books.find((item) => item.id === bookID) ?? draft.books[0]
  const entry = book?.entries.find((item) => item.id === entryID)
  const valid = worldbookSchema.safeParse(draft).success
  const updateBook = (next: Worldbook) =>
    setDraft({
      ...draft,
      books: draft.books.map((item) => (item.id === next.id ? next : item)),
    })
  const close = () => {
    operation.cancel()
    if (JSON.stringify(draft) !== initial) setConfirm('discard')
    else setOpen(false)
  }
  return (
    <>
      <section
        aria-label={t('Worldbooks')}
        className='bg-muted/20 flex min-w-0 flex-wrap items-center gap-3 rounded-xl border p-4'
      >
        <BookOpen className='size-5 shrink-0' aria-hidden='true' />
        <div className='min-w-0 flex-1 space-y-1'>
          <p className='text-sm font-semibold'>{t('Worldbooks')}</p>
          <p className='text-muted-foreground truncate text-xs'>
            {current?.books.length
              ? current.books.map((item) => item.name).join(' · ')
              : t(
                  'Import background information and include relevant entries automatically.'
                )}
          </p>
          {!!current?.books.length && (
            <p className='text-muted-foreground text-xs'>
              {current.enabled ? t('Enabled') : t('Disabled')}
              {' · '}
              {t('{{count}} entries ready to match', {
                count: current.books
                  .filter((book) => book.enabled && current.enabled)
                  .flatMap((book) => book.entries)
                  .filter(
                    (entry) =>
                      entry.enabled && !worldbookNeedsReview(entry, current)
                  ).length,
              })}
            </p>
          )}
          {!current && (
            <p role='alert' className='text-destructive text-xs'>
              {t('Invalid worldbook settings')}
            </p>
          )}
        </div>
        <ConfigurationExportButton
          label={t('Export worldbook configuration')}
          filename='worldbooks.json'
          value={current}
          disabled={props.disabled || !current?.books.length}
        />
        <Button
          type='button'
          variant='outline'
          disabled={props.disabled || !current}
          onClick={() => {
            if (!current) return
            setDraft(current)
            setInitial(JSON.stringify(current))
            setBaseline(props.value)
            setBookID(current.books[0]?.id || '')
            setEntryID('')
            setTab('books')
            setOpen(true)
          }}
        >
          {t('Manage worldbooks')}
        </Button>
      </section>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) close()
        }}
        title={t('Manage worldbooks')}
        description={t(
          'For Chat Completions requests. Reads recent user and assistant text; does not store conversations.'
        )}
        contentClassName='sm:max-w-5xl'
        contentHeight='min(70dvh, 760px)'
        bodyViewportClassName='overflow-hidden'
        bodyClassName='h-full'
        footerClassName='flex-row flex-wrap items-center justify-end max-md:[&>button]:min-h-11'
        footer={
          <>
            {operation.pending ? (
              <ChannelImportProgress operation={operation.pending} />
            ) : (
              <>
                <p className='text-muted-foreground mr-auto text-xs'>
                  {t('Apply here, then save the channel to take effect.')}
                </p>
                <Button type='button' variant='outline' onClick={close}>
                  {t('Cancel')}
                </Button>
              </>
            )}
            <Button
              type='button'
              disabled={locked || !valid}
              onClick={() => {
                if (locked || !valid) return
                props.onChange(JSON.stringify(draft))
                setOpen(false)
              }}
            >
              {t('Apply changes')}
            </Button>
          </>
        }
      >
        {open && (
          <Tabs
            value={tab}
            onValueChange={setTab}
            className='h-full min-h-0 gap-3'
          >
            <div className='flex shrink-0 flex-wrap items-center justify-between gap-3'>
              <TabsList>
                <TabsTrigger value='books'>
                  {t('Books and entries')}
                </TabsTrigger>
                <TabsTrigger value='settings'>
                  {t('Matching settings')}
                </TabsTrigger>
                <TabsTrigger value='preview'>{t('Test matching')}</TabsTrigger>
              </TabsList>
              <Label className='gap-3'>
                {t('Enable worldbooks')}
                <Switch
                  aria-label={t('Enable worldbooks')}
                  disabled={locked}
                  checked={draft.enabled}
                  onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
                />
              </Label>
              <ConfigurationExportButton
                label={t('Export worldbook configuration')}
                filename='worldbooks.json'
                value={draft}
                disabled={locked || !valid || !draft.books.length}
              />
            </div>
            {conflict && (
              <p role='alert' className='text-destructive text-sm'>
                {t('Channel settings changed. Close and reopen this editor.')}
              </p>
            )}
            {!valid && (
              <p role='alert' className='text-destructive text-sm'>
                {t('Invalid worldbook settings')}
              </p>
            )}
            <TabsContent
              value={tab}
              className={`min-h-0 min-w-0 flex-1 overflow-x-hidden pr-1 ${tab === 'books' ? 'flex flex-col overflow-y-hidden' : 'overflow-y-auto'}`}
            >
              {tab === 'books' && (
                <div className='flex min-h-0 flex-1 flex-col gap-3'>
                  <div
                    className='flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed px-3 py-2'
                    onDragOver={(event) => event.preventDefault()}
                    onDrop={(event) => {
                      event.preventDefault()
                      loadFile(event.dataTransfer.files[0])
                    }}
                  >
                    <p className='text-muted-foreground text-xs'>
                      {t('Drop a worldbook JSON here, or choose a file.')}
                    </p>
                    <Button
                      type='button'
                      variant='outline'
                      disabled={locked}
                      onClick={() => fileInput.current?.click()}
                    >
                      <Upload className='size-4' aria-hidden='true' />
                      {operation.pending?.kind === 'file'
                        ? t('Importing...')
                        : t('Import worldbook')}
                    </Button>
                    <input
                      ref={fileInput}
                      type='file'
                      accept='.json,application/json'
                      className='hidden'
                      aria-label={t('Import worldbook file')}
                      onChange={(event) => {
                        const file = event.target.files?.[0]
                        event.target.value = ''
                        loadFile(file)
                      }}
                    />
                  </div>
                  {!book && (
                    <p className='text-muted-foreground py-8 text-center text-sm'>
                      {t(
                        'Import your first worldbook to view and edit its entries.'
                      )}
                    </p>
                  )}
                  {book && (
                    <>
                      <div className='flex shrink-0 flex-wrap items-end gap-3'>
                        <div className='min-w-0 flex-1 basis-full space-y-2 sm:basis-0'>
                          <Label htmlFor='worldbook-book'>
                            {t('Worldbook')}
                          </Label>
                          <Select
                            value={book.id}
                            onValueChange={(value) => {
                              if (!value) return
                              setBookID(value)
                              setEntryID('')
                            }}
                            disabled={locked}
                          >
                            <SelectTrigger
                              id='worldbook-book'
                              className='w-full'
                            >
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent alignItemWithTrigger={false}>
                              <SelectGroup>
                                {draft.books.map((item) => (
                                  <SelectItem key={item.id} value={item.id}>
                                    {item.name}
                                  </SelectItem>
                                ))}
                              </SelectGroup>
                            </SelectContent>
                          </Select>
                        </div>
                        <Label className='h-8 gap-3'>
                          {t('Enable book')}
                          <Switch
                            aria-label={t('Enable book')}
                            disabled={locked}
                            checked={book.enabled}
                            onCheckedChange={(enabled) =>
                              updateBook({ ...book, enabled })
                            }
                          />
                        </Label>
                        <div className='flex h-8 items-center gap-3'>
                          <Label htmlFor='worldbook-required'>
                            {t('Required background')}
                          </Label>
                          <Switch
                            id='worldbook-required'
                            disabled={locked || !book.enabled}
                            checked={book.required === true}
                            onCheckedChange={(required) =>
                              updateBook({ ...book, required })
                            }
                          />
                        </div>
                        <Button
                          type='button'
                          variant='outline'
                          disabled={locked}
                          onClick={() =>
                            review.mutate({
                              book,
                              signal: operation.begin(book.name, 'check'),
                            })
                          }
                        >
                          {operation.pending?.kind === 'check'
                            ? t('Checking…')
                            : t('Recheck imported entries')}
                        </Button>
                        <Button
                          type='button'
                          variant='ghost'
                          disabled={locked}
                          onClick={() => setConfirm('remove')}
                        >
                          {t('Remove book')}
                        </Button>
                      </div>
                      {book.required && (
                        <p className='text-muted-foreground text-xs'>
                          {t(
                            'Matched entries in this book get budget priority. If they cannot be included, stop instead of silently omitting them.'
                          )}
                        </p>
                      )}
                      <div
                        className={
                          entry
                            ? 'hidden'
                            : 'flex min-h-0 flex-1 flex-col gap-3'
                        }
                      >
                        <WorldbookEntryOverview
                          key={book.id}
                          book={book}
                          context={draft}
                          active={draft.enabled && book.enabled}
                          disabled={locked}
                          onEdit={setEntryID}
                          onChange={(next) =>
                            updateBook({
                              ...book,
                              entries: book.entries.map((item) =>
                                item.id === next.id ? next : item
                              ),
                            })
                          }
                          onEnableAll={(review) =>
                            updateBook({
                              ...book,
                              entries: book.entries.map((item) =>
                                review.some((entry) => entry.id === item.id)
                                  ? worldbookConfirmEntry(item, draft)
                                  : item
                              ),
                            })
                          }
                        />
                      </div>
                      {entry && (
                        <div className='flex min-h-0 flex-1 flex-col gap-3'>
                          <div className='flex shrink-0 items-center gap-3 border-b pb-3'>
                            <Button
                              type='button'
                              variant='outline'
                              onClick={() => setEntryID('')}
                            >
                              {t('Back to all entries')}
                            </Button>
                            <h3 className='min-w-0 truncate text-sm font-semibold'>
                              {entry.name || entry.id}
                            </h3>
                          </div>
                          <div className='min-h-0 flex-1 overflow-y-auto pr-2'>
                            <WorldbookEntryFields
                              key={`${book.id}:${entry.id}`}
                              entry={entry}
                              context={draft}
                              disabled={locked}
                              onChange={(next) =>
                                updateBook({
                                  ...book,
                                  entries: book.entries.map((item) =>
                                    item.id === next.id ? next : item
                                  ),
                                })
                              }
                            />
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
              {tab === 'settings' && (
                <fieldset disabled={locked} className='space-y-5'>
                  <div className='space-y-2 rounded-lg border p-3'>
                    <Label htmlFor='worldbook-version'>
                      {t('Worldbook insertion behavior')}
                    </Label>
                    <p className='text-muted-foreground text-xs'>
                      {t(
                        'Existing channels keep their original positions. Stable history positions count only conversation messages, not preset instructions. Preview the change before saving.'
                      )}
                    </p>
                    <Select
                      value={String(draft.semantics_version ?? 1)}
                      onValueChange={(value) => {
                        if (value === '2' && draft.semantics_version !== 2) {
                          setConfirm('upgrade')
                        } else if (value === '1') {
                          setDraft({ ...draft, semantics_version: 1 })
                        }
                      }}
                    >
                      <SelectTrigger id='worldbook-version'>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value='1'>
                            {t('Original positions (keep existing behavior)')}
                          </SelectItem>
                          <SelectItem value='2'>
                            {t(
                              'Stable history positions (recommended for new setups)'
                            )}
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                    <Button
                      type='button'
                      variant='outline'
                      onClick={() => {
                        const url = URL.createObjectURL(
                          new Blob([baseline], { type: 'application/json' })
                        )
                        const link = document.createElement('a')
                        link.href = url
                        link.download = 'worldbook-before-position-change.json'
                        link.click()
                        URL.revokeObjectURL(url)
                      }}
                    >
                      {t('Download original settings')}
                    </Button>
                  </div>
                  <div className='space-y-2'>
                    <Label htmlFor='worldbook-depth'>
                      {t('Recent messages to check')}
                    </Label>
                    <Input
                      id='worldbook-depth'
                      type='number'
                      min={1}
                      max={50}
                      value={draft.scan_depth}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          scan_depth: Number(event.target.value),
                        })
                      }
                    />
                    <p className='text-muted-foreground text-xs'>
                      {t(
                        'Checks recent user, assistant and tool-call text. System prompts and media metadata are not scanned.'
                      )}
                    </p>
                  </div>
                  <div className='space-y-2'>
                    <Label htmlFor='worldbook-budget'>
                      {t('Maximum added characters')}
                    </Label>
                    <Input
                      id='worldbook-budget'
                      type='number'
                      min={256}
                      max={64000}
                      value={draft.max_chars}
                      onChange={(event) =>
                        setDraft({
                          ...draft,
                          max_chars: Number(event.target.value),
                        })
                      }
                    />
                    <p className='text-muted-foreground text-xs'>
                      {t(
                        'Higher-priority entries are included first. Oversized entries are skipped, not cut in half. This is a character limit, not a token limit.'
                      )}
                    </p>
                  </div>
                  <div className='space-y-2'>
                    <Label
                      htmlFor='worldbook-recursive'
                      className='justify-between gap-3'
                    >
                      {t('Include related entries')}
                      <Switch
                        id='worldbook-recursive'
                        checked={draft.recursive}
                        disabled={locked}
                        onCheckedChange={(recursive) =>
                          setDraft({ ...draft, recursive })
                        }
                      />
                    </Label>
                    <p className='text-muted-foreground text-xs'>
                      {t(
                        'Included entries can trigger more entries, for up to two extra passes. The same content is not added twice.'
                      )}
                    </p>
                  </div>
                  <div className='space-y-2'>
                    <Label htmlFor='worldbook-injection-mode'>
                      {t('Insertion position')}
                    </Label>
                    <Select
                      value={draft.injection_mode}
                      onValueChange={(value) =>
                        setDraft({
                          ...draft,
                          injection_mode:
                            value as WorldbookConfig['injection_mode'],
                        })
                      }
                      disabled={locked}
                    >
                      <SelectTrigger
                        id='worldbook-injection-mode'
                        className='w-full'
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent alignItemWithTrigger={false}>
                        <SelectGroup>
                          <SelectItem value='inherit'>
                            {t('Follow preset worldbook markers')}
                          </SelectItem>
                          <SelectItem value='system_prelude'>
                            {t('System prelude')}
                          </SelectItem>
                          <SelectItem value='before_last_user'>
                            {t('Before the latest user message')}
                          </SelectItem>
                          <SelectItem value='at_depth'>
                            {t('At a fixed conversation depth')}
                          </SelectItem>
                          <SelectItem value='before_definition'>
                            {t('Before character definitions')}
                          </SelectItem>
                          <SelectItem value='after_definition'>
                            {t('After character definitions')}
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                    <p className='text-muted-foreground text-xs'>
                      {t(
                        'Matched entries are placed before preset scripts run. Follow preset markers uses the worldbook section when enabled; otherwise it inserts background before the conversation.'
                      )}
                    </p>
                  </div>
                  {draft.injection_mode === 'at_depth' && (
                    <div className='space-y-2'>
                      <Label htmlFor='worldbook-injection-depth'>
                        {t('Conversation depth')}
                      </Label>
                      <Input
                        id='worldbook-injection-depth'
                        type='number'
                        min={0}
                        max={20}
                        value={draft.injection_depth}
                        onChange={(event) =>
                          setDraft({
                            ...draft,
                            injection_depth: Number(event.target.value),
                          })
                        }
                      />
                      <p className='text-muted-foreground text-xs'>
                        {t(
                          'Depth 0 adds background after the latest message; depth 1 places it before that message. Tool calls and results stay together.'
                        )}
                      </p>
                    </div>
                  )}
                  <div className='space-y-2'>
                    <Label htmlFor='worldbook-placement-fallback'>
                      {t('When the insertion position is unavailable')}
                    </Label>
                    <Select
                      value={draft.placement_fallback || 'legacy'}
                      disabled={locked || draft.semantics_version !== 2}
                      onValueChange={(value) =>
                        setDraft({
                          ...draft,
                          placement_fallback:
                            value === 'legacy'
                              ? undefined
                              : (value as WorldbookConfig['placement_fallback']),
                        })
                      }
                    >
                      <SelectTrigger
                        id='worldbook-placement-fallback'
                        className='w-full'
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectGroup>
                          <SelectItem value='legacy'>
                            {t('Keep existing placement behavior')}
                          </SelectItem>
                          <SelectItem value='system_prelude'>
                            {t('Place background before the conversation')}
                          </SelectItem>
                          <SelectItem value='skip'>
                            {t('Skip entries without an available position')}
                          </SelectItem>
                          <SelectItem value='fail'>
                            {t('Stop and report the missing position')}
                          </SelectItem>
                        </SelectGroup>
                      </SelectContent>
                    </Select>
                    <p className='text-muted-foreground text-xs'>
                      {t(
                        'Used when a preset marker or user message is missing, or the requested history depth is unavailable. Required background cannot be silently skipped.'
                      )}
                    </p>
                    {draft.semantics_version !== 2 && (
                      <p className='text-muted-foreground text-xs'>
                        {t(
                          'Switch to stable history positions above before choosing a fallback.'
                        )}
                      </p>
                    )}
                  </div>
                </fieldset>
              )}
              {tab === 'preview' && (
                <WorldbookPreview
                  defaultModel={props.defaultModel}
                  channelType={props.channelType}
                  config={draft}
                  presetValue={props.presetValue}
                  sendRulesValue={props.sendRulesValue}
                  adaptationScope={props.adaptationScope}
                  disabled={locked || !valid}
                />
              )}
            </TabsContent>
          </Tabs>
        )}
      </Dialog>
      <ConfirmDialog
        open={importedConfig !== null}
        onOpenChange={(next) => {
          if (!next) setImportedConfig(null)
        }}
        title={t('Replace worldbook configuration?')}
        desc={t(
          'This replaces all worldbooks and matching settings in this editor. Apply changes, then save the channel to take effect.'
        )}
        disabled={locked}
        handleConfirm={() => {
          if (!importedConfig || locked) return
          setDraft(importedConfig)
          setBookID(importedConfig.books[0]?.id || '')
          setEntryID('')
          setImportedConfig(null)
        }}
      />
      <ConfirmDialog
        open={confirm === 'discard' || confirm === 'remove'}
        onOpenChange={(next) => {
          if (!next) setConfirm(null)
        }}
        title={confirm === 'remove' ? t('Remove book?') : t('Discard changes?')}
        desc={
          confirm === 'remove'
            ? t(
                'This removes the book from this channel draft. The source file is not deleted.'
              )
            : t('Your unapplied worldbook edits will be discarded.')
        }
        destructive
        confirmText={confirm === 'remove' ? t('Remove') : t('Discard')}
        handleConfirm={() => {
          if (confirm === 'remove' && book) {
            setDraft({
              ...draft,
              books: draft.books.filter((item) => item.id !== book.id),
            })
            setBookID('')
            setEntryID('')
          } else setOpen(false)
          setConfirm(null)
        }}
      />
      <ConfirmDialog
        open={confirm === 'upgrade'}
        onOpenChange={(open) => {
          if (!open) setConfirm(null)
        }}
        title={t('Change worldbook insertion behavior?')}
        desc={t(
          'This changes how history depth and duplicate content work. Download the original settings, compare both versions with the same sample in Test matching, then save only when the positions are correct. Risky entries may need confirmation again.'
        )}
        confirmText={t('Use stable history positions')}
        handleConfirm={() => {
          setDraft({ ...draft, semantics_version: 2 })
          setTab('preview')
          setConfirm(null)
        }}
      />
    </>
  )
}
