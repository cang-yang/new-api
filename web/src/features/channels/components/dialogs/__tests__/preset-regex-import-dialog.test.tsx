/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the GNU
Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, expect, test, vi } from 'vitest'

import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'

import { PresetRegexImportDialog } from '../preset-regex-import-dialog'

afterEach(cleanup)

const sample = {
  id: 'one',
  scriptName: 'First',
  placement: [2],
  findRegex: '/x/g',
}
test('the import dialog explains compatibility IDs without exposing a digest as the author name', () => {
  render(
    <PresetRegexImportDialog
      scripts={[{ ...sample, id: 'x'.repeat(129) }]}
      onClose={vi.fn()}
      onImport={vi.fn()}
    />
  )
  expect(screen.getByText(/Local IDs link these rules/)).toBeVisible()
})
test('over the rule limit the user can deselect a direction before applying', async () => {
  const user = userEvent.setup()
  const apply = vi.fn()
  const currentValue = JSON.stringify({
    mode: 'rules',
    rules: Array.from({ length: 99 }, (_, i) => ({
      id: String(i),
      stage: 'send',
      action: 'replace',
      pattern: 'a',
      replacement: '',
    })),
  })
  render(
    <PresetRegexImportDialog
      scripts={[sample]}
      currentValue={currentValue}
      sourcePresetID='p'
      onImport={apply}
      onClose={vi.fn()}
    />
  )
  const send = screen.getByRole('switch', { name: 'Import send-side rules' })
  const confirm = screen.getByRole('button', { name: 'Import regex rules' })
  await user.click(send)
  expect(screen.getByText(/Regex import exceeds/)).toBeVisible()
  expect(confirm).toBeDisabled()
  expect(
    screen.getByRole('button', { name: 'Only import preset' })
  ).toBeEnabled()
  await user.click(send)
  expect(screen.queryByText(/Regex import exceeds/)).toBeNull()
  await user.click(confirm)
  expect(apply).toHaveBeenCalledWith(['receive'], false)
})

test('unmergeable rules allow importing the preset without replacing existing rules', async () => {
  const user = userEvent.setup()
  const apply = vi.fn()
  render(
    <PresetRegexImportDialog
      scripts={[sample]}
      currentValue='{"mode":"advanced"}'
      onImport={apply}
      onClose={vi.fn()}
    />
  )
  expect(
    screen.getByText('Existing regex configuration cannot be merged safely.')
  ).toBeVisible()
  expect(screen.queryByRole('switch')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Only import preset' }))
  expect(apply).toHaveBeenCalledWith([], false)
})

test('a mixed import keeps unsupported names separate and recalculates the disabled count from selected directions', async () => {
  const user = userEvent.setup()
  const name = 'Too long '.repeat(30).trim()
  render(
    <PresetRegexImportDialog
      scripts={[
        sample,
        {
          ...sample,
          id: 'two',
          scriptName: 'Other',
          placement: [1],
          disabled: true,
        },
        { ...sample, id: 'three', scriptName: name, placement: [3] },
      ]}
      onClose={vi.fn()}
      onImport={vi.fn()}
    />
  )
  expect(screen.getByText(/No supported direction/)).toHaveTextContent(name)
  expect(screen.queryByRole('button', { name: /Disabled copies/ })).toBeNull()
  await user.click(
    screen.getByRole('switch', { name: 'Import send-side rules' })
  )
  expect(screen.getByText('New copies · 3')).toBeVisible()
  expect(screen.getByText('Enabled · 2')).toBeVisible()
  expect(
    screen.getByRole('button', { name: 'Disabled copies · 1' })
  ).toHaveAttribute('aria-expanded', 'false')
})

test('only importing the preset is an explicit action even with directions selected', async () => {
  const apply = vi.fn()
  const close = vi.fn()
  const user = userEvent.setup()
  render(
    <PresetRegexImportDialog
      scripts={[sample]}
      onClose={close}
      onImport={apply}
    />
  )
  await user.click(screen.getByRole('button', { name: 'Only import preset' }))
  expect(apply).toHaveBeenCalledWith([], false)
  expect(close).not.toHaveBeenCalled()
})
test('an unsupported placement explains the missing directions and still allows preset-only import', async () => {
  const apply = vi.fn()
  const user = userEvent.setup()
  render(
    <PresetRegexImportDialog
      scripts={[{ ...sample, placement: [3] }]}
      onClose={vi.fn()}
      onImport={apply}
    />
  )
  expect(screen.getByText(/No supported direction.*First/)).toBeVisible()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(
    screen.queryByRole('button', { name: 'Import regex rules' })
  ).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Only import preset' }))
  expect(apply).toHaveBeenCalledWith([], false)
})
test.each([
  [{ disabled: true }, 'Disabled by author'],
  [{ findRegex: '/x/y' }, 'Unsupported settings'],
  [{ markdownOnly: true }, 'Display only'],
] as const)(
  'disabled copies show their own reason: %s',
  async (extra, reason) => {
    const user = userEvent.setup()
    render(
      <PresetRegexImportDialog
        scripts={[{ ...sample, ...extra }]}
        onClose={vi.fn()}
        onImport={vi.fn()}
      />
    )
    expect(screen.getByText(/Disabled copies/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: /Disabled copies/ }))
    expect(screen.getByText(reason)).toBeVisible()
    expect(screen.queryByRole('searchbox')).toBeNull()
    if (!('markdownOnly' in extra)) {
      expect(screen.queryByText(/Tavern display-only rules/)).toBeNull()
    }
  }
)
const many = [
  ...Array.from({ length: 7 }, (_, i) => ({
    ...sample,
    id: `off-${i}`,
    scriptName: `Entry ${i}`,
    disabled: true,
  })),
  { ...sample, id: 'special', scriptName: 'Last [ABC]', findRegex: '/x/y' },
  { ...sample, id: 'on' },
]
test('looking up a rule by name, direction and reason never narrows the actual import', async () => {
  const user = userEvent.setup()
  const apply = vi.fn()
  const close = vi.fn()
  render(
    <PresetRegexImportDialog scripts={many} onClose={close} onImport={apply} />
  )
  await user.click(
    screen.getByRole('switch', { name: 'Import send-side rules' })
  )
  await user.click(screen.getByRole('button', { name: /Disabled copies/ }))
  const input = screen.getByRole('searchbox', {
    name: 'Name, direction or reason',
  })
  await user.click(input)
  await user.paste(' [abc] ')
  expect(screen.getAllByText('Last [ABC]')).toHaveLength(2)
  await user.keyboard('{Enter}')
  expect(apply).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Filter' }))
  await user.click(await screen.findByRole('menuitemradio', { name: 'Send' }))
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  expect(screen.getAllByText('Last [ABC]')).toHaveLength(1)
  await user.click(screen.getByRole('button', { name: 'Filter' }))
  await user.click(
    await screen.findByRole('menuitemradio', { name: 'Disabled by author' })
  )
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  expect(screen.getByText('No matching rules')).toBeVisible()
  expect(screen.getByText('New copies · 18')).toBeVisible()
  expect(
    screen.getByRole('status', { name: 'Disabled copies' })
  ).toHaveTextContent('0 / 16')
  await user.click(screen.getByRole('button', { name: 'Import regex rules' }))
  expect(apply).toHaveBeenCalledWith(['receive', 'send'], false)
  expect(close).not.toHaveBeenCalled()
})
test('resetting filters restores all copies and keyboard focus, and a new import direction clears stale filters', async () => {
  const user = userEvent.setup()
  const close = vi.fn()
  render(
    <PresetRegexImportDialog
      scripts={many}
      onClose={close}
      onImport={vi.fn()}
    />
  )
  await user.click(screen.getByRole('button', { name: /Disabled copies/ }))
  const input = screen.getByRole('searchbox')
  await user.type(input, 'unsupported receive')
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  await user.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(input).toHaveFocus()
  expect(screen.getAllByRole('listitem')).toHaveLength(8)
  await user.click(screen.getByRole('button', { name: 'Filter' }))
  await user.click(
    await screen.findByRole('menuitemradio', { name: 'Unsupported settings' })
  )
  await user.click(await screen.findByRole('button', { name: 'Clear filters' }))
  expect(input).toHaveFocus()
  expect(screen.getAllByRole('listitem')).toHaveLength(8)
  await user.type(input, 'Entry')
  await user.click(
    screen.getByRole('switch', { name: 'Import send-side rules' })
  )
  expect(screen.getByRole('searchbox')).toHaveValue('')
  expect(screen.getAllByRole('listitem')).toHaveLength(16)
  await user.keyboard('{Escape}')
  expect(close).toHaveBeenCalledTimes(1)
})
test('already copied directions cannot be reselected and do not contribute to new copy counts', async () => {
  const apply = vi.fn()
  const user = userEvent.setup()
  const currentValue = JSON.stringify({
    mode: 'rules',
    rules: [
      {
        source_script_id: 'one',
        source_preset_id: 'prior',
        stage: 'receive',
        id: 'changed',
        pattern: 'kept',
        action: 'replace',
        replacement: 'y',
        disabled: true,
      },
    ],
  })
  render(
    <PresetRegexImportDialog
      currentValue={currentValue}
      sourcePresetID='prior'
      scripts={[sample]}
      onClose={vi.fn()}
      onImport={apply}
    />
  )
  expect(screen.getByText(/Already copied.*1/)).toBeVisible()
  expect(
    screen.getByRole('switch', { name: 'Import receive-side rules' })
  ).toHaveAttribute('aria-disabled', 'true')
  const confirm = screen.getByRole('button', { name: 'Import regex rules' })
  expect(confirm).toBeDisabled()
  await user.click(
    screen.getByRole('switch', { name: 'Import send-side rules' })
  )
  await user.click(confirm)
  expect(apply).toHaveBeenCalledWith(['send'], false)
})

test('large upgrades show exceptions first and allow keyboard access to the full copy list', async () => {
  const user = userEvent.setup()
  const linked = Array.from({ length: 45 }, (_, i) => ({
    id: String(i),
    name: `Rule ${i}`,
    stage: 'receive' as const,
    action: 'replace' as const,
    pattern: '/x/g',
    replacement: 'xx',
  }))
  render(
    <PresetRegexImportDialog
      scripts={[]}
      review={{
        linked,
        separate: [],
        changed: new Set(['44']),
        relinkedValue: '',
      }}
      onClose={vi.fn()}
      onImport={vi.fn()}
    />
  )
  expect(screen.getByText('Rule 44')).toBeVisible()
  expect(screen.queryByText('Rule 0')).toBeNull()
  const expand = screen.getByRole('button', { name: /View details.*45/ })
  expect(expand).toHaveAttribute('aria-expanded', 'false')
  const dialog = screen.getByRole('alertdialog')
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true)
  )
  expand.focus()
  await user.keyboard('{Enter}')
  expect(expand).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getAllByRole('listitem')).toHaveLength(45)
  expect(expand).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(expand).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByText('Rule 0')).toBeNull()
})

test('cancelling after a source choice does not apply the preset or copy any rules', async () => {
  const user = userEvent.setup()
  const cancel = vi.fn()
  const apply = vi.fn()
  render(
    <PresetRegexImportDialog
      source='spreset'
      onCompare={vi.fn()}
      scripts={[{ id: 'a', findRegex: '/x/g', placement: [2] }]}
      onClose={cancel}
      onImport={apply}
    />
  )
  expect(
    screen.getByRole('switch', { name: 'Import receive-side rules' })
  ).not.toBeChecked()
  expect(
    screen.getByRole('switch', { name: 'Import send-side rules' })
  ).not.toBeChecked()
  expect(screen.getByRole('button', { name: 'Apply to channel' })).toBeEnabled()
  await user.click(screen.getByRole('button', { name: 'Cancel import' }))
  expect(cancel).toHaveBeenCalledOnce()
  expect(apply).not.toHaveBeenCalled()
})

test('switching to a different preset permits independent copies, without retaining stale direction choices', async () => {
  const user = userEvent.setup()
  const apply = vi.fn()
  render(
    <PresetRegexImportDialog
      scripts={[{ id: 'mark', placement: [2], findRegex: '/x/g' }]}
      review={{
        linked: [
          {
            name: 'Personal',
            id: 'copy',
            stage: 'receive',
            action: 'replace',
            pattern: 'x',
            replacement: '',
            source_script_id: 'mark',
          },
        ],
        separate: [],
        changed: new Set(['copy']),
        relinkedValue: '',
      }}
      onClose={vi.fn()}
      onImport={apply}
    />
  )
  const confirm = screen.getByRole('button', { name: 'Apply to channel' })
  expect(confirm).toBeDisabled()
  expect(screen.getByText('Differs from file')).toBeVisible()
  const independent = screen.getByRole('radio', {
    name: 'Treat as a different preset',
  })
  independent.focus()
  await user.keyboard(' ')
  expect(independent).toBeChecked()
  expect(screen.getByText('Independent copy')).toBeVisible()
  const receive = screen.getByRole('switch', {
    name: 'Import receive-side rules',
  })
  expect(receive).not.toBeChecked()
  await user.click(receive)
  await user.click(
    screen.getByRole('radio', { name: 'Keep using channel copies' })
  )
  expect(receive).toHaveAttribute('aria-disabled', 'true')
  expect(receive).not.toBeChecked()
  await user.click(independent)
  expect(receive).not.toBeChecked()
  await user.click(receive)
  await user.click(confirm)
  expect(apply).toHaveBeenCalledWith(['receive'], false)
})

test('Chinese locale translates every visible preset regex import choice and warning', async () => {
  const i18n = createInstance()
  await i18n.init({
    lng: 'zhCN',
    fallbackLng: 'en',
    resources: { en, zhCN: zh },
    keySeparator: false,
    interpolation: { escapeValue: false },
  })
  render(
    <I18nextProvider i18n={i18n}>
      <PresetRegexImportDialog
        scripts={[
          {
            scriptName: 'HTML',
            placement: [2],
            findRegex: '/x/g',
            replaceString: '<div>reply</div>',
          },
        ]}
        onClose={vi.fn()}
        onImport={vi.fn()}
      />
    </I18nextProvider>
  )
  expect(
    screen.getByRole('alertdialog', { name: '导入预设内的正则脚本？' })
  ).toBeVisible()
  expect(screen.getByRole('switch', { name: '导入接收侧规则' })).toBeChecked()
  expect(screen.getByText('接收侧规则')).toBeVisible()
  expect(screen.getByText('发送侧规则')).toBeVisible()
  expect(
    screen.getByText(/请选择要复制到此渠道正则规则中的内置脚本/)
  ).toBeVisible()
  expect(screen.getByText(/在返回客户端前处理上游回复内容/)).toBeVisible()
  expect(screen.getByText(/处理发往上游的消息/)).toBeVisible()
  expect(screen.getByText(/部分接收侧规则会生成 HTML/)).toBeVisible()
  expect(screen.getByRole('button', { name: '仅导入预设' })).toBeVisible()
  expect(screen.getByRole('button', { name: '导入正则规则' })).toBeVisible()
  expect(screen.queryByText(/The preset is ready/)).not.toBeInTheDocument()
})
