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
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test, vi } from 'vitest'

import { JsonCodeEditor } from '../../json-code-editor'

describe('JsonCodeEditor component', () => {
  test('inline navigation keeps multiline indent shortcuts while standalone Tab still indents', async () => {
    const user = userEvent.setup()
    const value = '{\n"count": 1\n}'
    const onChange = vi.fn()
    const view = render(
      <JsonCodeEditor value={value} onChange={onChange} tabNavigation />
    )
    const field = screen.getByRole('textbox') as HTMLTextAreaElement
    field.focus()
    field.select()
    await user.keyboard('{Control>}[BracketRight]{/Control}')
    expect(field).toHaveValue('  {\n  "count": 1\n  }')
    field.select()
    await user.keyboard('{Meta>}[BracketLeft]{/Meta}')
    expect(field).toHaveValue(value)
    view.rerender(<JsonCodeEditor value={value} onChange={onChange} />)
    const standalone = screen.getByRole('textbox') as HTMLTextAreaElement
    standalone.focus()
    standalone.setSelectionRange(0, 0)
    await user.tab()
    expect(standalone).toHaveFocus()
    expect(standalone).toHaveValue(`  ${value}`)
  })

  test('long JSON stays in a bounded editor with wrapping toolbar controls', () => {
    const view = render(
      <JsonCodeEditor
        value={JSON.stringify({ html: '<div>long template</div>'.repeat(500) })}
        onChange={() => undefined}
        ariaLabel='Long JSON'
      />
    )
    expect(view.container.firstElementChild).toHaveClass(
      'min-w-0',
      'max-w-full',
      'overflow-hidden'
    )
    expect(
      screen.getByRole('button', { name: 'Format JSON' }).parentElement
    ).toHaveClass('min-w-0', 'flex-wrap')
    expect(screen.getByRole('textbox', { name: 'Long JSON' })).toHaveValue(
      JSON.stringify({ html: '<div>long template</div>'.repeat(500) })
    )
  })
  test('forwards form attributes and the textarea ref', () => {
    const textareaRef = vi.fn()
    const rendered = render(
      <JsonCodeEditor
        value='{"model":"gpt"}'
        onChange={() => undefined}
        id='json-input'
        name='model_config'
        placeholder='{"model":"gpt"}'
        disabled
        ariaLabel='Model configuration'
        aria-describedby='model-help'
        aria-invalid
        data-form-root='settings-form'
        textareaRef={textareaRef}
      />
    )
    const textarea = screen.getByRole('textbox', {
      name: 'Model configuration',
    })

    expect(textarea).toHaveAttribute('id', 'json-input')
    expect(textarea).toHaveAttribute('name', 'model_config')
    expect(textarea).toHaveAttribute('placeholder', '{"model":"gpt"}')
    expect(textarea).toBeDisabled()
    expect(textarea).toHaveAttribute('aria-describedby', 'model-help')
    expect(textarea).toHaveAttribute('aria-invalid', 'true')
    expect(textarea).toHaveAttribute('data-form-root', 'settings-form')
    expect(textareaRef).toHaveBeenCalledWith(textarea)

    rendered.unmount()
    expect(textareaRef).toHaveBeenLastCalledWith(null)
  })

  test('calls onBlur when focus leaves the editor', () => {
    const onBlur = vi.fn()
    render(
      <JsonCodeEditor
        value='{}'
        onChange={() => undefined}
        onBlur={onBlur}
        ariaLabel='Model configuration'
      />
    )

    fireEvent.blur(screen.getByRole('textbox', { name: 'Model configuration' }))

    expect(onBlur).toHaveBeenCalledOnce()
  })

  test('emits user edits and synchronizes a controlled value', () => {
    const onChange = vi.fn()
    const rendered = render(
      <JsonCodeEditor
        value='{"count":1}'
        onChange={onChange}
        ariaLabel='Model configuration'
      />
    )
    const textarea = screen.getByRole('textbox', {
      name: 'Model configuration',
    })

    fireEvent.input(textarea, { target: { value: '{"count":2}' } })
    expect(onChange).toHaveBeenCalledWith('{"count":2}')

    rendered.rerender(
      <JsonCodeEditor
        value='{"count":3}'
        onChange={onChange}
        ariaLabel='Model configuration'
      />
    )
    expect(textarea).toHaveValue('{"count":3}')
  })

  test('formats valid JSON through the public toolbar action', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<JsonCodeEditor value='{"model":{"ratio":2}}' onChange={onChange} />)

    await user.click(screen.getByRole('button', { name: 'Format JSON' }))

    expect(onChange).toHaveBeenCalledWith(
      '{\n  "model": {\n    "ratio": 2\n  }\n}'
    )
  })
})
