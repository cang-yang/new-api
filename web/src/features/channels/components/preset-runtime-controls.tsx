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
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

import {
  type runtimeResults,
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
  disabled?: boolean
  onChange: (value: Editor['config']) => void
}

export function PresetRuntimeControls(props: Props) {
  const { t } = useTranslation()
  const base = useId()
  const config = props.editor.config
  const { scopes, searching } = props.results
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
