import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'

import { helperDigest } from '../../lib/preset-script-preparation'
import {
  needsUpgradeReview,
  planPresetUpgrade,
  resolveUpgrade,
} from '../../lib/preset-upgrade'
import { importPresetConfiguration } from '../../lib/sillytavern-editor'
import { PresetUpgradeDialog } from '../dialogs/preset-upgrade-dialog'

afterEach(cleanup)

const preset = {
  prompts: [{ identifier: 'main', name: 'Main', content: 'Sample' }],
  prompt_order: [
    { character_id: 100001, order: [{ identifier: 'main', enabled: true }] },
  ],
}

const script = {
  id: 'reader',
  name: 'My reader',
  type: 'script',
  content: 'const n=1',
  enabled: true,
}
const withScript = (item: typeof script) => ({
  ...preset,
  extensions: { tavern_helper: { scripts: [item] } },
})

test.each([
  ['new ID', { ...script, id: 'replacement' }, 'Missing'],
  [
    'changed source',
    { ...script, content: 'const n=2' },
    'Script code changed',
  ],
  ['inactive', { ...script, enabled: false }, 'Disabled'],
] as const)(
  'a companion with %s cannot silently lose its selection on upgrade',
  async (_, incoming, reason) => {
    const digest = await helperDigest(script.content)
    const saved = JSON.stringify({
      preset: withScript(script),
      script_runtime: 'spreset-v1',
      companion_scripts: { reader: digest },
    })
    const config = await importPresetConfiguration(
      withScript(incoming),
      saved,
      'new.json'
    )
    const plan = await planPresetUpgrade(saved, config)
    expect(plan.changes).toHaveLength(0)
    expect(needsUpgradeReview(plan)).toBe(true)
    expect(() => resolveUpgrade(plan, new Set(), false)).toThrow(
      /deactivation/i
    )
    const user = userEvent.setup()
    const apply = vi.fn()
    render(
      <PresetUpgradeDialog plan={plan} onClose={vi.fn()} onApply={apply} />
    )
    expect(screen.getByText(/My reader/)).toBeVisible()
    expect(screen.getByText(reason)).toBeVisible()
    expect(screen.queryByText(/const n=|[a-f0-9]{64}/)).toBeNull()
    const confirm = screen.getByRole('button', { name: 'Apply' })
    expect(confirm).toBeDisabled()
    await user.click(
      screen.getByRole('checkbox', { name: 'Continue with these scripts off' })
    )
    await user.click(confirm)
    expect(apply.mock.calls[0][0]).toMatchObject({
      preset: withScript(incoming),
      script_runtime: 'spreset-v1',
    })
    expect(apply.mock.calls[0][0].companion_scripts).toEqual({})
  }
)

test('a matching companion remains selected across a rename without an extra confirmation', async () => {
  const digest = await helperDigest(script.content)
  const saved = JSON.stringify({
    preset: withScript(script),
    script_runtime: 'spreset-v1',
    companion_scripts: { reader: digest },
  })
  const config = await importPresetConfiguration(
    withScript({ ...script, name: 'After rename' }),
    saved,
    'new.json'
  )
  const plan = await planPresetUpgrade(saved, config)
  expect(plan.lostCompanions).toEqual([])
  expect(needsUpgradeReview(plan)).toBe(false)
  expect(resolveUpgrade(plan, new Set(), false).companion_scripts).toEqual({
    reader: digest,
  })
})

test('when only late entries conflict, jump to the first, keep individual decisions and bulk-apply only the undecided ones', async () => {
  const user = userEvent.setup()
  const prompts = Array.from({ length: 161 }, (_, i) => ({
    identifier: `e${i}`,
    name: `Row ${i + 1}`,
    content: 'Base',
  }))
  const original = {
    prompts,
    prompt_order: [
      {
        character_id: 100001,
        order: prompts.map(({ identifier }) => ({ identifier, enabled: true })),
      },
    ],
  }
  const local = (await planPresetUpgrade('', { preset: original })).candidate
  const revised = structuredClone(original)
  const incoming = structuredClone(original)
  for (const row of revised.prompts.slice(-3)) row.content = 'Mine'
  for (const row of incoming.prompts) row.content = 'Theirs'
  const plan = await planPresetUpgrade(
    JSON.stringify({ ...local, preset: revised }),
    { preset: incoming }
  )
  const apply = vi.fn()
  render(<PresetUpgradeDialog plan={plan} onClose={vi.fn()} onApply={apply} />)
  expect(screen.queryByText('Row 1')).toBeNull()
  const jump = screen.getByRole('button', {
    name: /Next pending entry/,
  })
  expect(jump).toHaveTextContent('3')
  await user.click(jump)
  const first = within(screen.getByRole('radiogroup', { name: 'Row 159' }))
  expect(
    first.getByRole('radio', { name: 'Keep current version' })
  ).toHaveFocus()
  await user.keyboard(' ')
  await user.click(jump)
  const second = within(screen.getByRole('radiogroup', { name: 'Row 160' }))
  expect(
    second.getByRole('radio', { name: 'Keep current version' })
  ).toHaveFocus()
  await user.click(second.getByRole('radio', { name: 'Use new file' }))
  expect(jump).toHaveTextContent('1')
  const reveal = screen.getByRole('button', { name: /Other changed entries/ })
  await user.click(reveal)
  expect(reveal).toHaveAttribute('aria-expanded', 'true')
  await user.click(screen.getByRole('checkbox', { name: 'Row 1' }))
  await user.click(reveal)
  await user.click(
    screen.getByRole('button', { name: /Keep current for unresolved entries/ })
  )
  expect(
    first.getByRole('radio', { name: 'Keep current version' })
  ).toBeChecked()
  expect(second.getByRole('radio', { name: 'Use new file' })).toBeChecked()
  await user.click(screen.getByRole('button', { name: 'Apply' }))
  const result = apply.mock.calls[0][0].preset as typeof original
  expect(result.prompts.slice(-3).map((p) => p.content)).toEqual([
    'Mine',
    'Theirs',
    'Mine',
  ])
  expect(result.prompts[0].content).toBe('Base')
  expect(result.prompts[1].content).toBe('Theirs')
})
