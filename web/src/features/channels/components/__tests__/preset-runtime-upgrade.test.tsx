import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'

import { runtimeChanges } from '../../lib/preset-runtime-upgrade'
import {
  needsUpgradeReview,
  planPresetUpgrade,
  resolveUpgrade,
} from '../../lib/preset-upgrade'
import { importPresetConfiguration } from '../../lib/sillytavern-editor'
import { PresetUpgradeDialog } from '../dialogs/preset-upgrade-dialog'

afterEach(cleanup)

const helper = {
  id: 'a',
  type: 'script',
  enabled: true,
  name: 'Reading mode',
  content: 'const secret=1',
}
const raw = {
  prompts: [{ identifier: 'main', name: 'Style', content: 'Example' }],
  prompt_order: [
    { character_id: 100001, order: [{ identifier: 'main', enabled: true }] },
  ],
  extensions: {
    SPreset: {
      ChatSquash: { enabled: false, role: 'system' },
      FinalRequestProcessing: { enabled: true, script: 'return request' },
      ToolBindings: { main: { enabled: true, code: 'return secret' } },
      OutputPreprocessing: {
        enabled: true,
        script: 'return reply',
        consumeToolCalls: true,
        toolCallFormatter: { enabled: true, script: 'return content' },
      },
    },
    tavern_helper: {
      scripts: [helper, { ...helper, id: 'b', name: 'Second' }],
    },
  },
}
async function upgrade(mode: string, update: (preset: typeof raw) => void) {
  const old = (
    await planPresetUpgrade('', { preset: raw, script_runtime: mode })
  ).candidate
  const saved = JSON.stringify(old)
  const next = structuredClone(raw)
  update(next)
  return planPresetUpgrade(
    saved,
    await importPresetConfiguration(next, saved, 'new.json')
  )
}

test('a preset with unchanged prompts explains each changed SPreset step before applying', async () => {
  const plan = await upgrade('spreset-v1', (p) => {
    const ext = p.extensions.SPreset
    ext.ChatSquash.enabled = true
    ext.FinalRequestProcessing.script = 'return secret'
    ext.OutputPreprocessing.enabled = false
    ext.OutputPreprocessing.toolCallFormatter.script = 'return secret'
    ext.ToolBindings.main.enabled = false
  })
  expect(needsUpgradeReview(plan)).toBe(true)
  expect(plan.changes).toHaveLength(0)
  const apply = vi.fn()
  const user = userEvent.setup()
  render(<PresetUpgradeDialog plan={plan} onApply={apply} onClose={vi.fn()} />)
  const summary = within(
    screen.getByRole('region', { name: 'Processing changes' })
  )
  for (const [step, state] of [
    ['History merging', 'Enabled'],
    ['Request processing', 'Changed'],
    ['Output processing', 'Disabled'],
    ['Tool call formatter', 'Changed'],
    ['Tool definitions', 'Disabled'],
  ]) {
    expect(summary.getByText(step).closest('li')).toHaveTextContent(state)
  }
  expect(screen.queryByText(/secret|return reply/)).toBeNull()
  expect(apply).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Apply and check' }))
  expect(apply.mock.calls[0][0].preset).toEqual(plan.candidate.preset)
})

test('removing SPreset warns about the missing runtime without switching to a bundled helper', async () => {
  const plan = await upgrade('spreset-v1', (p) =>
    Reflect.deleteProperty(p.extensions, 'SPreset')
  )
  expect(needsUpgradeReview(plan)).toBe(true)
  expect(plan.runtimeChanges).toContainEqual({
    step: 'spreset',
    state: 'missing',
  })
  expect(resolveUpgrade(plan, new Set(), false).script_runtime).toBe(
    'spreset-v1'
  )
})

test('bundled scripts report code and order changes without including code or inactive siblings', async () => {
  const plan = await upgrade('tavern-v1', (p) => {
    const scripts = p.extensions.tavern_helper.scripts
    scripts[0].content = 'const secret=2'
    scripts.reverse()
    scripts.push({ ...helper, id: 'ignored', enabled: false })
  })
  expect(needsUpgradeReview(plan)).toBe(true)
  expect(plan.runtimeChanges).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        step: 'helper',
        state: 'changed',
        name: 'Reading mode',
      }),
      { step: 'order', state: 'changed' },
    ])
  )
  expect(JSON.stringify(plan.runtimeChanges)).not.toMatch(/secret|ignored/)
})

test.each(['', 'spreset-v1', 'tavern-v1'])(
  'inactive, metadata-only or unselected changes in mode %s need no script review',
  async (mode) => {
    const plan = await upgrade(mode, (p) => {
      p.extensions.SPreset.ChatSquash.role = 'assistant'
      p.extensions.tavern_helper.scripts[0].name = 'Renamed'
      if (mode !== 'spreset-v1') {
        p.extensions.SPreset.FinalRequestProcessing.enabled = false
      }
      if (mode !== 'tavern-v1') {
        p.extensions.tavern_helper.scripts[0].content = 'new code'
      }
    })
    expect(plan.runtimeChanges).toEqual([])
    expect(needsUpgradeReview(plan)).toBe(false)
  }
)

test('tool bindings use the normal trigger and effective switches, not author defaults alone', () => {
  const before = { preset: raw, script_runtime: 'spreset-v1' }
  const disabled = { ...before, entry_overrides: { main: false } }
  const next = structuredClone(raw)
  next.extensions.SPreset.ToolBindings.main.code = 'changed'
  expect(runtimeChanges(disabled, { ...disabled, preset: next })).toEqual([])
  Object.assign(next.prompts[0], { injection_trigger: ['continue'] })
  expect(runtimeChanges(before, { ...before, preset: next })).toEqual([
    { step: 'tools', state: 'disabled' },
  ])
  Object.assign(next.prompts[0], { injection_trigger: ['normal'] })
  expect(runtimeChanges(before, { ...before, preset: next })).toEqual([
    { step: 'tools', state: 'changed' },
  ])
})

test('disabled folders stop the active helper and module differences do not expose contents or paths', () => {
  const config = (enabled: boolean, code: string) => ({
    script_runtime: 'tavern-v1',
    script_modules: { 'private-path': code },
    preset: {
      ...raw,
      extensions: {
        tavern_helper: {
          scripts: [{ type: 'folder', enabled, scripts: [helper] }],
        },
      },
    },
  })
  const changes = runtimeChanges(
    config(true, 'private-before'),
    config(false, 'private-after')
  )
  expect(changes).toEqual([
    { step: 'helper', state: 'disabled', id: 'a', name: 'Reading mode' },
    { step: 'modules', state: 'changed' },
  ])
})

test('turning off a tool entry in the upgrade choices refreshes the processing summary', async () => {
  const user = userEvent.setup()
  const old = structuredClone(raw)
  old.prompts[0].content = '<<<|catgodml|radio:Tone:Main>>>\nExample'
  old.prompts.push({
    identifier: 'other',
    content: '<<<|catgodml|radio:Tone:Other>>>\nExample',
    name: 'Other',
  })
  old.prompt_order[0].order.push({ identifier: 'other', enabled: false })
  const base = await planPresetUpgrade('', {
    preset: old,
    script_runtime: 'spreset-v1',
  })
  const saved = JSON.stringify({
    ...base.candidate,
    entry_overrides: { main: true, other: false },
  })
  const updated = structuredClone(old)
  updated.prompt_order[0].order[0].enabled = false
  updated.prompt_order[0].order[1].enabled = true
  const plan = await planPresetUpgrade(
    saved,
    await importPresetConfiguration(updated, saved, 'next.json')
  )
  render(
    <PresetUpgradeDialog plan={plan} onApply={vi.fn()} onClose={vi.fn()} />
  )
  expect(screen.queryByText('Tool definitions')).toBeNull()
  await user.click(screen.getByRole('radio', { name: /Follow preset/ }))
  expect(screen.getByText('Tool definitions').closest('li')).toHaveTextContent(
    'Disabled'
  )
  await user.click(screen.getByRole('radio', { name: /Keep original value/ }))
  expect(screen.queryByText('Tool definitions')).toBeNull()
})
