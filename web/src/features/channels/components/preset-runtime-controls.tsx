import { useId, type Ref } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldDescription,
} from '@/components/ui/field'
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

import {
  presetControls,
  type runtimeResults,
  setControls,
  variableId,
  variableScopes,
  type Editor,
  type EditNumber,
  type PendingNumbers,
} from '../lib/preset-controls'
import { presetRecord as record } from '../lib/preset-script-preparation'
import { withVariable } from '../lib/preset-variable-path'

type Props = {
  firstScope: Ref<HTMLDetailsElement>
  scopeId: string
  pendingNumbers: PendingNumbers
  onEditNumber: EditNumber
  baseline?: Editor['config']
  results: NonNullable<ReturnType<typeof runtimeResults>>
  editor: Editor
  onEdit: (id: string) => void
  disabled?: boolean
  onChange: (value: Editor['config']) => void
}

export function PresetRuntimeControls(props: Props) {
  const { t } = useTranslation()
  const base = useId()
  const config = props.editor.config
  const registry = record(presetControls(config).registry)
  const { fields, scopes, searching } = props.results
  const directives = props.editor.entries.filter(
    (entry) =>
      entry.enabled &&
      typeof entry.content === 'string' &&
      /^\s*<<<\|\s*catgodml\s*\|\s*deepthink\s*>>>/im.test(entry.content)
  )
  const preset = record(config.preset)
  const ext = record(preset.extensions)
  const helper = record(ext.tavern_helper)
  const baseline = new Map(
    variableScopes(props.baseline ?? {}).map((scope) => [
      scope.identity,
      scope.data,
    ])
  )
  function update(
    script: Record<string, unknown> | undefined,
    data: Record<string, unknown>
  ) {
    function replace(items: unknown, depth = 0): unknown {
      if (!Array.isArray(items) || depth > 8) return items
      return items.map((item) => {
        if (item === script) return { ...item, data }
        if (item?.type === 'folder') {
          return { ...item, scripts: replace(item.scripts, depth + 1) }
        }
        return item
      })
    }
    const change = script
      ? { scripts: replace(helper.scripts) }
      : { variables: data }
    props.onChange({
      ...config,
      preset: {
        ...preset,
        extensions: { ...ext, tavern_helper: { ...helper, ...change } },
      },
    })
  }
  return (
    <>
      {fields.length > 0 && (
        <FieldGroup className='gap-3 rounded-xl border p-4'>
          <div className='grid gap-3 sm:grid-cols-2'>
            {fields.map((field) => {
              const items = [
                { value: 'default', label: t('Follow preset') },
                ...field.values.map(([value, label]) => ({ value, label })),
              ]
              return (
                <Field key={field.key}>
                  <FieldLabel htmlFor={`${base}-${field.key}`}>
                    {field.name}
                  </FieldLabel>
                  <Select
                    items={items}
                    disabled={
                      props.disabled ||
                      (field.key === 'deepThink' && registry.mode === 'chat')
                    }
                    value={String(registry[field.key] ?? 'default')}
                    onValueChange={(value) => {
                      if (!value) return
                      const next = { ...registry }
                      if (value === 'default') delete next[field.key]
                      else {
                        next[field.key] =
                          field.key === 'mode' ? value : value === 'true'
                      }
                      props.onChange(setControls(config, { registry: next }))
                    }}
                  >
                    <SelectTrigger
                      id={`${base}-${field.key}`}
                      className='w-full'
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectGroup>
                        {items.map((item) => (
                          <SelectItem key={item.value} value={item.value}>
                            {item.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    </SelectContent>
                  </Select>
                </Field>
              )
            })}
          </div>
          <FieldDescription>
            {t(
              'Initial values for each request. The script or a prompt directive may override them.'
            )}
          </FieldDescription>
          {registry.mode === 'chat' && (
            <FieldDescription>
              {t('Chat mode skips theater thinking steps.')}
            </FieldDescription>
          )}
          {fields.some((field) => field.key === 'deepThink') &&
            registry.mode !== 'chat' &&
            directives.length > 0 &&
            registry.deepThink !== true && (
              <FieldDescription>
                {t('These active entries can turn deep thinking back on:')}{' '}
                {directives.map((item) => (
                  <Button
                    key={item.identifier}
                    type='button'
                    variant='link'
                    className='h-auto max-w-full p-0 text-start [overflow-wrap:anywhere] whitespace-normal'
                    onClick={() => props.onEdit(item.identifier)}
                  >
                    {item.name}
                  </Button>
                ))}
              </FieldDescription>
            )}
        </FieldGroup>
      )}
      {!!scopes.length && (
        <FieldDescription>
          {!config.script_runtime && (
            <strong>{t('Preset extras are off')} · </strong>
          )}
          {t(
            'Editing these values does not enable scripts. Only scripts that read them can affect a request.'
          )}
        </FieldDescription>
      )}
      {scopes.map((scope, index) => {
        return (
          <details
            ref={index === 0 ? props.firstScope : undefined}
            id={index === 0 ? props.scopeId : undefined}
            className='min-w-0 rounded-xl border p-4 text-sm'
            key={scope.identity}
            open={searching}
          >
            <summary className='min-h-11 cursor-pointer font-medium [overflow-wrap:anywhere] sm:min-h-0'>
              {scope.name}
              {scope.script && ` · ${t('Variables')}`}
              {scope.script &&
              scope.script.id &&
              scope.script.name !== scope.script.id ? (
                <span className='text-muted-foreground'>
                  {' '}
                  · {String(scope.script.id)}
                </span>
              ) : null}
            </summary>
            <FieldGroup className='mt-3 grid gap-4 lg:grid-cols-2'>
              {scope.keys.map((key, i) => {
                const v = scope.data[key]
                const token = variableId(
                  scope.script,
                  key,
                  scope.path,
                  scope.copy
                )
                const invalid = props.pendingNumbers.has(token)
                const initial = baseline.get(scope.identity)?.[key]
                const id = `${base}-${scope.index}-${i}`
                const save = (value: unknown) =>
                  update(
                    scope.script,
                    withVariable(scope.root, scope.path, key, value)
                  )
                return (
                  <Field
                    key={token}
                    data-invalid={invalid}
                    data-disabled={props.disabled}
                    className='min-w-0'
                  >
                    <div className='flex min-w-0 items-center gap-2'>
                      <FieldLabel
                        htmlFor={id}
                        className='min-w-0 flex-1 break-all'
                      >
                        {key}
                      </FieldLabel>
                      {typeof initial === typeof v &&
                        (initial !== v || invalid) && (
                          <Button
                            type='button'
                            size='sm'
                            variant='ghost'
                            className='max-md:min-h-11'
                            aria-label={`${t('Reset')} · ${key}`}
                            disabled={props.disabled}
                            onClick={() => {
                              if (invalid) props.onEditNumber(token, false)
                              if (initial !== v) save(initial)
                              document
                                .querySelector<HTMLElement>(`[id="${id}"]`)
                                ?.focus()
                            }}
                          >
                            {t('Reset')}
                          </Button>
                        )}
                    </div>
                    {typeof v === 'boolean' ? (
                      <Switch
                        id={id}
                        checked={v}
                        disabled={props.disabled}
                        onCheckedChange={save}
                      />
                    ) : null}
                    {typeof v === 'string' && (
                      <Textarea
                        id={id}
                        disabled={props.disabled}
                        className='min-h-8 max-md:min-h-11'
                        value={v}
                        onChange={(event) => save(event.currentTarget.value)}
                      />
                    )}
                    {typeof v === 'number' && (
                      <Input
                        id={id}
                        className='max-md:min-h-11'
                        disabled={props.disabled}
                        type='number'
                        step='any'
                        value={invalid ? '' : String(v)}
                        aria-invalid={invalid}
                        aria-describedby={invalid ? `${id}-error` : undefined}
                        data-variable={token}
                        onChange={(event) => {
                          const number = event.currentTarget.valueAsNumber
                          const incomplete = !Number.isFinite(number)
                          if (incomplete !== invalid) {
                            props.onEditNumber(token, incomplete)
                          }
                          if (!incomplete) save(number)
                        }}
                      />
                    )}
                    {invalid && (
                      <FieldDescription id={`${id}-error`}>
                        {t('Please enter a valid number')}
                      </FieldDescription>
                    )}
                  </Field>
                )
              })}
            </FieldGroup>
          </details>
        )
      })}
    </>
  )
}
