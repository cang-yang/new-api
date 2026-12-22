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
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { FormProvider, useForm } from 'react-hook-form'
import { describe, test, expect } from 'vitest'

import {
  buildSettingJSON,
  CHANNEL_FORM_DEFAULT_VALUES,
  channelFormSchema,
  type ChannelFormValues,
  transformChannelToFormDefaults,
} from '../../lib/channel-form'
import { channelSchema } from '../../types'
import { ChannelInputLimits } from '../channel-input-limits'

function Editor(props: { disabled?: boolean; models: string[] }) {
  const form = useForm<ChannelFormValues>({
    defaultValues: CHANNEL_FORM_DEFAULT_VALUES,
  })
  return (
    <FormProvider {...form}>
      <ChannelInputLimits {...props} />
      <output>{buildSettingJSON(form.watch())}</output>
    </FormProvider>
  )
}

describe('channel input limits', () => {
  test('a selected client alias can be exempted, then restored to the channel default', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<Editor models={['alias.a', 'alias.b']} />)
    const read = () =>
      JSON.parse(screen.getByRole('status').textContent || '{}')
        .input_token_limits
    expect(read()).toBeUndefined()
    await user.type(screen.getByLabelText('Channel default'), '300000')
    const search = screen.getByRole('combobox', { name: 'Model overrides' })
    await user.type(search, 'alias.a')
    await user.click(await screen.findByRole('option', { name: 'alias.a' }))
    const row = screen.getByLabelText('alias.a')
    await user.clear(row)
    expect(row).toHaveAttribute('aria-invalid', 'true')
    await user.type(row, '0')
    expect(read()).toEqual({
      default: 300000,
      models: [{ model: 'alias.a', limit: 0 }],
    })
    rerender(<Editor models={['alias.b']} />)
    expect(screen.getByText('No longer on this channel')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /Use default/ }))
    expect(read()).toEqual({ default: 300000, models: [] })
  })
  test('locked or empty channels do not offer arbitrary model names', () => {
    const { rerender } = render(<Editor models={[]} />)
    expect(screen.getByRole('combobox')).toBeDisabled()
    rerender(<Editor models={['a']} disabled />)
    expect(screen.getByLabelText('Channel default')).toBeDisabled()
    expect(screen.getByRole('combobox')).toBeDisabled()
  })
  test('reload preserves the channel cap and per-alias exceptions alongside passthrough', () => {
    const setting = {
      pass_through_body_enabled: true,
      input_token_limits: {
        default: 300000,
        models: [
          { model: 'alias.a', limit: 0 },
          { model: 'alias.b', limit: 88000 },
        ],
      },
    }
    const channel = channelSchema.parse({
      id: 1,
      type: 1,
      name: 'test',
      key: '',
      status: 1,
      created_time: 0,
      test_time: 0,
      response_time: 0,
      balance_updated_time: 0,
      setting: JSON.stringify(setting),
    })
    expect(
      JSON.parse(buildSettingJSON(transformChannelToFormDefaults(channel)))
    ).toMatchObject(setting)
  })
  test.each(['-1', '3.5', '2147483648', '1e5'])(
    'rejects invalid limit %s',
    (value) => {
      const result = channelFormSchema.safeParse({
        ...CHANNEL_FORM_DEFAULT_VALUES,
        input_token_limits: { default: value, models: [] },
      })
      expect(
        result.error?.issues.some(
          (issue) => issue.path[0] === 'input_token_limits'
        )
      ).toBe(true)
    }
  )
})
