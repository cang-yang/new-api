import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ErrorState } from '@/components/error-state'
import { LoadingState } from '@/components/loading-state'
import { MultiSelect } from '@/components/multi-select'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { getEnabledModels } from '@/features/channels/api'
import { getBodyAudit } from '@/features/usage-logs/api'
import { handleServerError } from '@/lib/handle-server-error'
import {
  getServerErrorMessage,
  requireServerSuccess,
} from '@/lib/server-error-message'

import {
  getPolicyConfig,
  savePolicyConfig,
  previewContentRule,
  getCooldowns,
  changeCooldown,
  type CoolingRow,
} from './api'

type Rule = {
  name: string
  enabled: boolean
  models: string[]
  stages: string[]
  scope: string
  target: string
  kind: string
  pattern: string
  action: string
  structured_only?: boolean
  field_type?: string
}
type Settings = { enabled: boolean; rules: Rule[] }
const option = 'ContentFailoverConfig'
const initial = '{"enabled":false,"rules":[]}'
const fresh = (): Rule => ({
  name: '',
  enabled: true,
  models: [],
  scope: 'include',
  stages: ['upstream'],
  target: 'answer',
  kind: 'preset_regex',
  pattern: '',
  action: 'observe',
})
const stages = [
  ['upstream', 'Upstream response'],
  ['final', 'Before client delivery'],
]
const actions = [
  ['observe', 'Observe only'],
  ['retry', 'Try another channel'],
  ['cooldown', 'Try another channel and count towards cooldown'],
]
function RuleModels(props: {
  selected: string[]
  onChange: (models: string[]) => void
}) {
  const { t } = useTranslation()
  const catalog = useQuery({
    queryKey: ['enabled-models'],
    queryFn: async () => requireServerSuccess(await getEnabledModels()),
    staleTime: 60_000,
    meta: { errorToast: false },
    select: (result) =>
      [...(result.data ?? [])].sort().map((value) => ({ value, label: value })),
  })
  return (
    <div className='space-y-1'>
      <label
        className='text-sm font-medium'
        htmlFor='content-failover-rule-models'
      >
        {t('Client model names')}
      </label>
      <MultiSelect
        id='content-failover-rule-models'
        options={catalog.data ?? []}
        selected={props.selected}
        onChange={props.onChange}
        allowCreate
        preserveSelectionOnEscape
        maxVisibleChips={8}
        placeholder={t('Select models or add custom ones')}
        createLabel='Add custom model "{{value}}"'
        emptyText={catalog.isPending ? t('Loading...') : undefined}
      />
      {catalog.isError && (
        <p className='text-muted-foreground text-xs' role='status'>
          {t('Failed to load models')}{' '}
          <Button
            type='button'
            variant='link'
            size='sm'
            disabled={catalog.isFetching}
            onClick={() => void catalog.refetch()}
          >
            {t('Retry')}
          </Button>
        </p>
      )}
    </div>
  )
}
function Choice({
  label,
  value,
  items,
  onChange,
  translatedItems = false,
}: {
  label: string
  value: string
  items: string[][]
  onChange: (v: string) => void
  translatedItems?: boolean
}) {
  const { t } = useTranslation()
  const itemLabel = (key: string) => (translatedItems ? key : t(key))
  return (
    <div className='space-y-1'>
      <span className='text-sm font-medium'>{t(label)}</span>
      <Select
        value={value}
        onValueChange={(v) => {
          if (v) onChange(v)
        }}
      >
        <SelectTrigger aria-label={t(label)} className='w-full'>
          <SelectValue>
            {itemLabel(items.find((v) => v[0] === value)?.[1] ?? value)}
          </SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {items.map(([id, key]) => (
              <SelectItem key={id} value={id}>
                {itemLabel(key)}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>
  )
}
export function ContentRulesSection() {
  const { t } = useTranslation()
  const q = useQuery({
    queryKey: ['request-policy'],
    queryFn: getPolicyConfig,
  })
  if (q.isPending) return <LoadingState />
  if (q.isError) {
    return (
      <ErrorState
        title={t('Failed to load settings')}
        onRetry={() => void q.refetch()}
      />
    )
  }
  return <Editor initialValue={q.data.options[option] ?? initial} />
}
function Editor({ initialValue }: { initialValue: string }) {
  const { t } = useTranslation()
  const client = useQueryClient()
  const [base, setBase] = useState(initialValue)
  const [sourceId] = useState(
    () => new URLSearchParams(window.location.search).get('sample') ?? ''
  )
  const [config, setConfig] = useState<Settings>(() => {
    const loaded: Settings = JSON.parse(initialValue)
    return sourceId ? { ...loaded, rules: [...loaded.rules, fresh()] } : loaded
  })
  const [index, edit] = useState<number | null>(
    sourceId ? config.rules.length - 1 : null
  )
  const [rowKeys, setRowKeys] = useState(() => config.rules.map((_, i) => i))
  const save = useMutation({
    mutationFn: () =>
      savePolicyConfig({ [option]: JSON.stringify(config) }, base),
    onSuccess: (data) => {
      setBase(data.options[option])
      client.setQueryData(['request-policy'], data)
      void client.invalidateQueries({ queryKey: ['system-options'] })
      toast.success(t('Saved successfully'))
    },
    onError: (error) => handleServerError(error),
  })
  const r = index === null ? undefined : config.rules[index]
  const dirty = JSON.stringify(config) !== JSON.stringify(JSON.parse(base))
  const invalid = config.rules.flatMap((rule, i) => {
    let message = ''
    if (!rule.name.trim()) message = 'Enter a rule name.'
    else if (
      config.rules.some((other, j) => j < i && other.name === rule.name)
    ) {
      message = 'Choose a unique rule name.'
    } else if (rule.scope === 'include' && !rule.models?.length) {
      message = 'Select at least one model.'
    } else if (
      !['invalid_json', 'empty'].includes(rule.kind) &&
      !rule.pattern
    ) {
      message = 'Enter the match condition.'
    }
    return message ? [{ i, message }] : []
  })[0]
  function patch(fields: Partial<Rule>) {
    setConfig((v) => ({
      ...v,
      rules: v.rules.map((row, i) =>
        i === index ? { ...row, ...fields } : row
      ),
    }))
  }
  function move(i: number, n: number) {
    const rules = [...config.rules]
    ;[rules[i], rules[n]] = [rules[n], rules[i]]
    const keys = [...rowKeys]
    ;[keys[i], keys[n]] = [keys[n], keys[i]]
    setRowKeys(keys)
    setConfig({ ...config, rules })
    edit(null)
  }
  return (
    <section className='@container w-full min-w-0 space-y-5'>
      <header className='space-y-2'>
        <p className='text-muted-foreground text-sm'>
          {t(
            'Check non-streaming Chat Completions before delivery. Other endpoints and streaming requests keep their existing behavior.'
          )}
        </p>
      </header>
      <fieldset disabled={save.isPending} className='space-y-4'>
        <label className='flex items-center justify-between rounded-lg border p-4'>
          {t('Enable content rules')}
          <Switch
            checked={config.enabled}
            onCheckedChange={(enabled) => setConfig({ ...config, enabled })}
          />
        </label>
        {config.rules.length === 0 && (
          <p className='text-muted-foreground text-sm'>
            {t(
              'No content rules. Add one to recognize an unusable response even when the upstream returned HTTP 200.'
            )}
          </p>
        )}
        {config.rules.map((row, i) => (
          <div
            key={rowKeys[i]}
            className='flex flex-wrap items-center gap-2 border-b pb-2'
          >
            <Button
              variant='ghost'
              aria-expanded={index === i}
              onClick={() => edit(index === i ? null : i)}
            >
              {row.name || t('New rule')}
            </Button>
            <span className='text-muted-foreground min-w-0 flex-1 text-xs wrap-anywhere'>
              {row.scope === 'all'
                ? t('All models')
                : `${t(row.scope === 'exclude' ? 'All except selected models' : 'Selected models only')}: ${(row.models ?? []).join(', ')}`}{' '}
              ·{' '}
              {row.stages
                .map((stage) =>
                  t(stages.find((v) => v[0] === stage)?.[1] ?? stage)
                )
                .join(' / ')}{' '}
              · {t(actions.find((v) => v[0] === row.action)?.[1] ?? row.action)}
            </span>
            <Switch
              aria-label={t('Enable rule')}
              checked={row.enabled}
              onCheckedChange={(enabled) =>
                setConfig({
                  ...config,
                  rules: config.rules.map((v, k) =>
                    k === i ? { ...v, enabled } : v
                  ),
                })
              }
            />
            <Button
              variant='ghost'
              aria-label={t('Move up')}
              disabled={!i}
              onClick={() => move(i, i - 1)}
            >
              ↑
            </Button>
            <Button
              variant='ghost'
              aria-label={t('Move down')}
              disabled={i === config.rules.length - 1}
              onClick={() => move(i, i + 1)}
            >
              ↓
            </Button>
          </div>
        ))}
        {r && (
          <div className='grid min-w-0 items-start gap-4 @min-[68rem]:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]'>
            <div className='min-w-0 space-y-5 rounded-xl border p-4 sm:p-6'>
              <label className='block text-sm font-medium'>
                {t('Rule name')}
                <Input
                  value={r.name}
                  onChange={(e) => patch({ name: e.target.value })}
                />
              </label>
              <fieldset className='grid gap-3 rounded-lg border p-4 sm:grid-cols-2'>
                <legend className='px-2 font-semibold'>
                  {t('1. Apply this rule to')}
                </legend>
                <Choice
                  label='Model scope'
                  value={r.scope}
                  items={[
                    ['include', 'Selected models only'],
                    ['exclude', 'All except selected models'],
                    ['all', 'All models'],
                  ]}
                  onChange={(scope) => patch({ scope })}
                />
                {r.scope !== 'all' && (
                  <RuleModels
                    key={index}
                    selected={r.models ?? []}
                    onChange={(models) => patch({ models })}
                  />
                )}
                <Choice
                  label='Request format'
                  value={r.structured_only ? 'json' : 'any'}
                  items={[
                    ['any', 'Any request format'],
                    ['json', 'Client requested JSON only'],
                  ]}
                  onChange={(v) => patch({ structured_only: v === 'json' })}
                />
                <Choice
                  label='Inspection stage'
                  value={r.stages.length === 2 ? 'both' : r.stages[0]}
                  items={[...stages, ['both', 'Both stages']]}
                  onChange={(v) =>
                    patch({
                      stages: v === 'both' ? ['upstream', 'final'] : [v],
                    })
                  }
                />
              </fieldset>
              <fieldset className='grid gap-3 rounded-lg border p-4 sm:grid-cols-2'>
                <legend className='px-2 font-semibold'>
                  {t('2. What should count as a failure?')}
                </legend>
                <Choice
                  label='Check for'
                  value={r.kind}
                  items={[
                    ['preset_regex', 'Regex (preset syntax)'],
                    ...(r.kind === 'regex'
                      ? [['regex', 'Legacy regex (unchanged)']]
                      : []),
                    ['contains', 'Contains text'],
                    ['invalid_json', 'Invalid JSON'],
                    ['field', 'Missing or incorrect JSON field'],
                    ['empty', 'Empty assistant answer'],
                  ]}
                  onChange={(kind) =>
                    patch({
                      kind,
                      ...(kind === 'field'
                        ? {
                            field_type: r.field_type ?? 'any',
                            target: 'answer',
                          }
                        : {}),
                      ...(kind === 'empty' ? { target: 'answer' } : {}),
                    })
                  }
                />
                {r.kind !== 'empty' && (
                  <Choice
                    label='Inspect'
                    value={r.target}
                    items={[
                      ['body', 'Complete response body'],
                      ['answer', 'Decoded assistant text'],
                    ]}
                    onChange={(target) => patch({ target })}
                  />
                )}
                {r.kind === 'field' && (
                  <Choice
                    label='Required field type'
                    value={r.field_type ?? 'any'}
                    items={[
                      ['any', 'Any type'],
                      ['string', 'string'],
                      ['number', 'number'],
                      ['boolean', 'boolean'],
                      ['object', 'object'],
                      ['array', 'array'],
                    ]}
                    onChange={(field_type) => patch({ field_type })}
                  />
                )}
                {r.kind === 'preset_regex' && (
                  <label className='block space-y-1 text-sm font-medium sm:col-span-2'>
                    {t('Find expression')}
                    <Textarea
                      className='font-mono'
                      aria-label={t('Find expression')}
                      value={r.pattern}
                      placeholder='/server busy|服务繁忙/i'
                      onChange={(e) => patch({ pattern: e.target.value })}
                    />
                    <span className='text-muted-foreground block text-xs'>
                      {t(
                        'Paste a preset find expression, including /pattern/flags. The first match triggers the rule; no text is replaced.'
                      )}
                    </span>
                  </label>
                )}
                {(r.kind === 'contains' ||
                  r.kind === 'regex' ||
                  r.kind === 'field') && (
                  <label className='block text-sm font-medium sm:col-span-2'>
                    {t(
                      r.kind === 'field'
                        ? 'Required top-level field'
                        : 'Pattern'
                    )}
                    <Input
                      value={r.pattern}
                      placeholder={
                        r.kind === 'field' ? 'result' : 'SERVICE_OVERLOADED'
                      }
                      onChange={(e) => patch({ pattern: e.target.value })}
                    />
                  </label>
                )}
              </fieldset>
              <fieldset className='space-y-2 rounded-lg border p-4'>
                <legend className='px-2 font-semibold'>
                  {t('3. When the rule matches')}
                </legend>
                <Choice
                  label='On match'
                  value={r.action}
                  items={actions}
                  onChange={(action) => patch({ action })}
                />
                {r.action === 'cooldown' && (
                  <details className='text-muted-foreground text-sm'>
                    <summary className='cursor-pointer'>
                      {t('How cooldown works')}
                    </summary>
                    <p className='mt-2'>
                      {t(
                        'Three different requests in two minutes cool this channel and model for 30 seconds. Failed probes double the interval up to 15 minutes. Without Redis, only the current request switches.'
                      )}
                    </p>
                  </details>
                )}
              </fieldset>
              <Button
                variant='ghost'
                onClick={() => {
                  setConfig({
                    ...config,
                    rules: config.rules.filter((_, i) => i !== index),
                  })
                  setRowKeys(rowKeys.filter((_, i) => i !== index))
                  edit(null)
                }}
              >
                {t('Remove rule')}
              </Button>
            </div>
            <Preview key={index} rule={r} sourceId={sourceId} />
          </div>
        )}
        {dirty && invalid && (
          <p role='status' className='text-sm'>
            <Button variant='link' onClick={() => edit(invalid.i)}>
              {config.rules[invalid.i].name ||
                `${t('New rule')} #${invalid.i + 1}`}
            </Button>
            {t(invalid.message)}
          </p>
        )}
        {dirty && save.isError && (
          <p className='text-destructive text-sm' role='alert'>
            {getServerErrorMessage(save.error)}
          </p>
        )}
        <div className='flex flex-wrap items-center gap-2'>
          <Button
            variant='outline'
            onClick={() => {
              edit(config.rules.length)
              setRowKeys([...rowKeys, Math.max(-1, ...rowKeys) + 1])
              setConfig({ ...config, rules: [...config.rules, fresh()] })
            }}
          >
            {t('Add rule')}
          </Button>
          <Button disabled={!dirty || !!invalid} onClick={() => save.mutate()}>
            {t('Save changes')}
          </Button>
          {dirty && (
            <span className='text-muted-foreground text-xs'>
              {t('Unsaved changes')}
            </span>
          )}
        </div>
      </fieldset>
      <Cooldowns />
    </section>
  )
}
function Cooldowns() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false),
    [offset, setOffset] = useState(0)
  const q = useQuery({
    queryKey: ['content-cooldowns', offset],
    queryFn: () => getCooldowns(offset),
    enabled: open,
    refetchInterval: open ? 15000 : false,
  })
  const m = useMutation({
    mutationFn: ({
      row,
      action,
    }: {
      row: CoolingRow
      action: 'try' | 'reset'
    }) => changeCooldown(row, action),
    onSuccess: () => void q.refetch(),
    onError: (error) => handleServerError(error),
  })
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className='cursor-pointer font-medium'>
        {t('Cooling channels by model')}
      </summary>
      {open && (
        <div className='mt-3 space-y-2'>
          {q.isPending && <LoadingState />}
          {q.isError && (
            <ErrorState
              title={t('Failed to load settings')}
              onRetry={() => void q.refetch()}
            />
          )}
          {q.isSuccess && (
            <>
              {!q.data.available ? (
                <p>
                  {t(
                    'Shared cooldown is unavailable; request-level failover remains active'
                  )}
                </p>
              ) : (
                !q.data.rows.length && (
                  <p>{t('No cooling channels on this page')}</p>
                )
              )}
              {q.data.rows.map((row) => (
                <div
                  key={`${row.channel}:${row.model}:${row.structured}`}
                  className='flex flex-wrap items-center gap-2 rounded-lg border p-2'
                >
                  <span className='flex-1'>
                    #{row.channel} · {row.model}
                    {row.structured ? ' · JSON' : ''}
                  </span>
                  <span>
                    {row.probe && t('Probe in progress')}
                    {!row.probe &&
                      (row.until <= Date.now()
                        ? t('Waiting for one trial request')
                        : new Date(row.until).toLocaleTimeString())}
                  </span>
                  <Button
                    size='sm'
                    variant='outline'
                    disabled={
                      m.isPending || row.probe || row.until <= Date.now()
                    }
                    onClick={() => m.mutate({ row, action: 'try' })}
                  >
                    {t('Allow a trial now')}
                  </Button>
                  <Button
                    size='sm'
                    variant='ghost'
                    disabled={m.isPending}
                    onClick={() => m.mutate({ row, action: 'reset' })}
                  >
                    {t('Clear cooldown')}
                  </Button>
                </div>
              ))}
              {(offset > 0 || q.data.more) && (
                <div className='flex gap-2'>
                  <Button
                    disabled={!offset}
                    onClick={() => setOffset(offset - 50)}
                  >
                    {t('Previous')}
                  </Button>
                  <Button
                    disabled={!q.data.more}
                    onClick={() => setOffset(offset + 50)}
                  >
                    {t('Next')}
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </details>
  )
}
function Preview({ rule, sourceId }: { rule: Rule; sourceId: string }) {
  const { t } = useTranslation()
  const [mode, setMode] = useState<'condition' | 'response'>(
    sourceId ? 'response' : 'condition'
  )
  const [sample, setSample] = useState('')
  const [requestId, setRequestId] = useState(sourceId)
  const [selection, select] = useState('')
  const [format, setFormat] = useState('unknown')
  const historical = useMutation({
    mutationFn: getBodyAuditForPreview,
    meta: { errorToast: false },
    gcTime: 0,
  })
  const record =
    historical.data?.id === requestId.trim() ? historical.data : undefined
  const selected =
    record?.samples.find((s) => s.label === selection) ??
    record?.samples.find((s) => rule.stages.includes(s.stage)) ??
    record?.samples[0]
  const structured =
    record?.structured ?? (format === 'unknown' ? undefined : format === 'json')
  const clientModel = record?.clientModel || selected?.requestModel
  const unknownModelScope = !clientModel && rule.scope !== 'all'
  return (
    <section
      className='bg-muted/20 min-w-0 space-y-4 rounded-xl border p-4 sm:p-6 @min-[68rem]:sticky @min-[68rem]:top-2'
      aria-label={t('Test with a sample')}
    >
      <div>
        <h3 className='font-semibold'>{t('Test with a sample')}</h3>
        <p className='text-muted-foreground text-sm'>
          {t('Tests use unsaved edits. No model calls or channel changes.')}
        </p>
      </div>
      <div className='flex flex-wrap gap-2'>
        {(['condition', 'response'] as const).map((v) => (
          <Button
            key={v}
            type='button'
            size='sm'
            variant={v === mode ? 'default' : 'outline'}
            aria-pressed={v === mode}
            onClick={() => setMode(v)}
          >
            {t(v === 'condition' ? 'Try text' : 'Check a logged response')}
          </Button>
        ))}
      </div>
      {mode === 'condition' ? (
        <>
          <label className='block space-y-1 text-sm font-medium'>
            {t('Sample text')}
            <Textarea
              value={sample}
              onChange={(e) => setSample(e.target.value)}
              placeholder={t(
                rule.target === 'body'
                  ? 'Paste the exact text to search in the raw response.'
                  : 'Paste just the assistant reply. No JSON wrapper needed.'
              )}
            />
          </label>
          <p className='text-muted-foreground text-xs'>
            {t(
              'Only the match condition is tested here, regardless of model or request format.'
            )}
          </p>
          <RunPreview
            rule={rule}
            mode={mode}
            sample={sample}
            stage={rule.stages[0]}
          />
        </>
      ) : (
        <>
          <label className='block max-w-xl space-y-1 text-sm font-medium'>
            {t('Request ID')}
            <Input
              value={requestId}
              onChange={(e) => {
                setRequestId(e.target.value)
                select('')
                setFormat('unknown')
              }}
            />
          </label>
          <Button
            variant='outline'
            disabled={!requestId.trim() || historical.isPending}
            onClick={() => {
              select('')
              setFormat('unknown')
              historical.mutate(requestId.trim())
            }}
          >
            {t(historical.isPending ? 'Loading...' : 'Load logged responses')}
          </Button>
          {historical.isError && historical.variables === requestId.trim() && (
            <p role='alert'>{getServerErrorMessage(historical.error)}</p>
          )}
          {record && !selected && (
            <p role='status'>
              {t('No complete response retained for inspection')}
            </p>
          )}
          {record && selected && (
            <div className='space-y-3'>
              <Choice
                label='Sample stage'
                translatedItems
                value={selected.label}
                items={record.samples.map((s) => [
                  s.label,
                  s.attempt === undefined
                    ? t(
                        s.stage === 'final'
                          ? 'Before client delivery'
                          : 'Upstream response'
                      )
                    : `${t('Upstream response')} · #${s.attempt + 1}`,
                ])}
                onChange={select}
              />
              <dl className='grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm'>
                <dt>{t('Client model used for rule matching')}</dt>
                <dd className='wrap-anywhere'>
                  {clientModel || t('Not recorded')}
                </dd>
                <dt>{t('Upstream Model')}</dt>
                <dd className='text-muted-foreground wrap-anywhere'>
                  {selected.upstreamModel || t('Not recorded')}
                </dd>
              </dl>
              {unknownModelScope && (
                <p role='status' className='text-sm'>
                  {t(
                    'Cannot verify model scope: this log does not identify the client model.'
                  )}
                </p>
              )}
              {rule.structured_only && record.structured === undefined && (
                <Choice
                  label='Request format not recorded'
                  value={format}
                  items={[
                    ['unknown', 'Choose a format to simulate'],
                    ['text', 'Ordinary request'],
                    ['json', 'Client requested JSON'],
                  ]}
                  onChange={setFormat}
                />
              )}
              {rule.structured_only && record.structured !== undefined && (
                <p className='text-muted-foreground text-sm'>
                  {t(
                    record.structured
                      ? 'Client requested JSON'
                      : 'Ordinary request'
                  )}
                </p>
              )}
              <details>
                <summary className='cursor-pointer text-sm'>
                  {t('Complete response body')}
                </summary>
                <pre className='mt-2 max-h-56 overflow-auto text-xs wrap-anywhere whitespace-pre-wrap'>
                  {selected.body}
                </pre>
              </details>
              <RunPreview
                rule={rule}
                mode={mode}
                sample={selected.body}
                stage={selected.stage}
                model={clientModel}
                structured={structured}
                disabled={
                  unknownModelScope ||
                  (rule.structured_only && structured === undefined)
                }
              />
            </div>
          )}
        </>
      )}
    </section>
  )
}

const reasons: Record<string, string> = {
  model: 'Skipped: the logged model is outside the selected model range.',
  stage: 'Skipped: the rule does not inspect this response stage.',
  request_format:
    'Skipped: this rule requires a JSON request; the sample is an ordinary request.',
  not_chat_response:
    'Cannot read assistant text: the sample is not a complete Chat Completions response.',
  no_answer_text:
    'No assistant text to check. The response may contain only a tool call.',
}

function RunPreview({
  rule,
  mode,
  model = '',
  stage,
  structured = false,
  sample,
  disabled = false,
}: {
  rule: Rule
  mode: 'condition' | 'response'
  model?: string
  stage: string
  structured?: boolean
  sample: string
  disabled?: boolean
}) {
  const { t } = useTranslation()
  const key = JSON.stringify([rule, mode, model, stage, sample, structured])
  const q = useMutation({
    mutationFn: (_inputKey: string) =>
      previewContentRule(rule, model, stage, sample, structured, mode),
    meta: { errorToast: false },
    gcTime: 0,
  })
  const current = q.variables === key && !disabled
  const result = current ? q.data : undefined
  let feedback = 'Checked the sample; the match condition was not found.'
  if (result?.reason) {
    feedback = reasons[result.reason]
  } else if (result?.incomplete) {
    feedback = 'Regex time limit reached; rule skipped.'
  } else if (result?.matched) {
    feedback = 'Rule matched'
  }
  const buttonLabel = mode === 'condition' ? 'Test match' : 'Test rule'
  return (
    <div className='space-y-2'>
      <Button
        variant='secondary'
        disabled={disabled || q.isPending}
        onClick={() => q.mutate(key)}
      >
        {t(q.isPending ? 'Loading...' : buttonLabel)}
      </Button>
      {current && q.isError && (
        <p role='alert' className='text-destructive text-sm'>
          {getServerErrorMessage(q.error)}
        </p>
      )}
      {result && (
        <div
          role='status'
          className='bg-background space-y-1 rounded-lg border p-3 text-sm'
        >
          {t(feedback)}
          {result.excerpt !== undefined && (
            <pre className='overflow-auto rounded p-2 wrap-anywhere whitespace-pre-wrap'>
              <mark>{result.excerpt || t('Zero-length match')}</mark>
            </pre>
          )}
        </div>
      )}
    </div>
  )
}

async function getBodyAuditForPreview(id: string) {
  const audit = await getBodyAudit(id, true)
  const samples: {
    stage: string
    label: string
    body: string
    attempt?: number
    requestModel?: string
    upstreamModel?: string
  }[] = []
  if (audit) {
    const add = (
      s: string,
      label: string,
      body: string,
      encoding: string,
      complete: boolean,
      truncated: boolean,
      size: number,
      requestModel?: string,
      upstreamModel?: string,
      attempt?: number
    ) => {
      if (
        encoding === 'utf-8' &&
        complete &&
        !truncated &&
        size <= 1048576 &&
        body
      ) {
        samples.push({
          stage: s,
          label,
          body,
          attempt,
          requestModel,
          upstreamModel,
        })
      }
    }
    for (const a of audit.attempts ?? []) {
      add(
        'upstream',
        `attempt-${a.id}`,
        a.response_body,
        a.response_body_encoding,
        a.complete,
        a.response_body_truncated,
        a.response_body_size,
        a.request_model,
        a.upstream_model,
        a.attempt_no
      )
    }
    const attempts = audit.attempts ?? []
    const finalAttempt =
      attempts.find((a) => a.id === audit.trace?.final_attempt_id) ??
      (attempts.length === 1 ? attempts[0] : undefined)
    const requested = new Set(
      attempts.map((a) => a.request_model).filter(Boolean)
    )
    const finalRequestModel =
      finalAttempt?.request_model ||
      (requested.size === 1 ? [...requested][0] : undefined)
    const finalUpstream =
      finalAttempt?.upstream_model ||
      (audit.trace?.client_terminal_kind !== 'not_sent'
        ? audit.model_name
        : undefined)
    if (!samples.length) {
      add(
        'upstream',
        'Upstream response',
        audit.response_body,
        audit.response_body_encoding,
        audit.response_complete,
        audit.response_body_truncated,
        audit.response_body_size,
        finalRequestModel,
        finalUpstream
      )
    }
    add(
      'final',
      'Before client delivery',
      audit.client_response_body,
      audit.client_response_body_encoding,
      audit.client_response_complete,
      audit.client_response_body_truncated,
      audit.client_response_body_size,
      finalRequestModel,
      finalUpstream
    )
  }
  let structured: boolean | undefined
  let clientModel = audit?.trace?.request_model
  const original = audit?.original_request
  if (
    original?.complete &&
    !original.truncated &&
    original.encoding === 'utf-8'
  ) {
    try {
      const request = JSON.parse(original.body)
      if (request && Array.isArray(request.messages)) {
        structured = ['json_object', 'json_schema'].includes(
          request.response_format?.type
        )
        if (
          !clientModel &&
          typeof request.model === 'string' &&
          request.model
        ) {
          clientModel = request.model
        }
      }
    } catch {
      /* The log may not contain a readable original request. */
    }
  }
  return { id, clientModel, structured, samples }
}
