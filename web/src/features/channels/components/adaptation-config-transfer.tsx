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
import { useMemo, useState } from 'react'
import { useFormContext, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'

import type { PendingImport } from '../hooks/use-channel-import'
import {
  adaptationBundleFromForm,
  adaptationKeys,
  adaptationFormFields,
  validAdaptationBundle,
  type AdaptationBundle,
  type AdaptationFields,
} from '../lib/adaptation-lifecycle'
import type { ChannelFormValues } from '../lib/channel-form'
import type { Channel } from '../types'
import { AdaptationPackageControls } from './adaptation-package-controls'
import { AdaptationRecovery } from './adaptation-recovery'

export function AdaptationConfigTransfer(props: {
  channel?: Channel
  disabled?: boolean
  onImportStart?: () => void
  onPending?: (operation: PendingImport | undefined) => void
}) {
  const { t } = useTranslation()
  const form = useFormContext<ChannelFormValues>()
  const values = useWatch({ control: form.control }) as ChannelFormValues
  const [undo, setUndo] = useState<{
    before: AdaptationFields
    after: AdaptationFields
  } | null>(null)
  // Compare the actual inputs, including edits that do not yet parse into
  // a bundle. Channel tags and connection settings are not replaced.
  const currentRevision = () => {
    const fields = form.getValues()
    return JSON.stringify(
      Object.entries(fields).filter(
        ([key]) =>
          adaptationKeys.some((field) => field === key) ||
          key.startsWith('sillytavern_')
      )
    )
  }
  const replace = (fields: AdaptationFields) => {
    for (const key of Object.keys(fields) as (keyof AdaptationFields)[]) {
      form.setValue(key, fields[key], {
        shouldDirty: true,
        shouldValidate: true,
      })
    }
  }
  const importBundle = (next: AdaptationBundle) => {
    const after = adaptationFormFields(next, props.channel)
    const before = { ...after }
    const current = form.getValues()
    for (const key of Object.keys(after) as (keyof AdaptationFields)[]) {
      Object.assign(before, { [key]: current[key] })
    }
    setUndo({ before, after })
    replace(after)
  }
  const canUndo =
    undo &&
    (Object.keys(undo.after) as (keyof AdaptationFields)[]).every(
      (key) => values[key] === undo.after[key]
    )
  // Invalid edits must remain editable, but cannot be exported as a valid pack.
  const bundle = useMemo(() => {
    try {
      const candidate = adaptationBundleFromForm(values)
      return validAdaptationBundle(candidate) ? candidate : null
    } catch {
      return null
    }
  }, [values])
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('Configuration import and export')}</CardTitle>
        <CardDescription>
          {t(
            'Edit settings below, then click Save to apply them together. No separate activation is needed.'
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className='flex flex-col gap-3'>
        <AdaptationPackageControls
          currentRevision={currentRevision}
          onImportStart={props.onImportStart}
          onPending={props.onPending}
          bundle={bundle}
          disabled={props.disabled}
          onImport={importBundle}
        >
          {props.channel?.adaptation_digest && !props.disabled && (
            <AdaptationRecovery
              id={props.channel.id}
              digest={props.channel.adaptation_digest}
              bundle={bundle}
              onLoad={importBundle}
            />
          )}
          {canUndo && undo && (
            <Button
              type='button'
              variant='outline'
              disabled={props.disabled}
              onClick={() => {
                replace(undo.before)
                setUndo(null)
              }}
            >
              {t('Undo restore')}
            </Button>
          )}
        </AdaptationPackageControls>
        {!bundle && (
          <p role='status' className='text-destructive text-sm'>
            {t('Correct the invalid settings before saving.')}
          </p>
        )}
        <p className='text-muted-foreground text-xs'>
          {t(
            'Exports include the current preset, scripts, worldbooks and rules, including unsaved edits. Channel keys and connection settings are not included. Keep exported files private.'
          )}
        </p>
      </CardContent>
    </Card>
  )
}
