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
import { act, cleanup, render, screen } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, expect, test, vi } from 'vitest'

import en from '@/i18n/locales/en.json'
import fr from '@/i18n/locales/fr.json'
import ja from '@/i18n/locales/ja.json'
import ru from '@/i18n/locales/ru.json'
import viLocale from '@/i18n/locales/vi.json'
import zhTW from '@/i18n/locales/zh-TW.json'
import zh from '@/i18n/locales/zh.json'

import { PresetScriptSettings } from '../preset-script-settings'

afterEach(cleanup)

const resources = { en, fr, ja, ru, vi: viLocale, zh, 'zh-TW': zhTW }
const importAndSearchKeys = [
  'Receive',
  'May generate HTML',
  'Unsupported placement · preserved only',
  'Review copied rules',
  'Keep using channel copies',
  'Local IDs link these rules to the channel. The original preset is unchanged.',
  'Some older copies lost their links. Select Keep using channel copies to restore the marked links without changing their switches.',
  'Restore link',
  'Disabled in your preset',
  'Keep edits and switches. Channel copies take priority for matching models and directions.',
  'Treat as a different preset',
  'Both sets may run. Turning off a channel copy will not disable the new built-in rule.',
  'Copies without a unique match stay independent. Check them for duplicate processing.',
  'Copy additional rules to the channel? Leave both switches off to import only the preset.',
  'Independent copy',
  'Differs from file',
  'Existing regex configuration cannot be merged safely.',
  'Tool call formatter',
  'Only import preset',
  'New copies',
  'Disabled copies',
  'Name, direction or reason',
  'Showing {{shown}} / {{disabled}} disabled copies. Selected for import: {{total}}.',
  'Already copied',
  'Display only',
  'Unsupported settings',
  'Invalid SillyTavern regex script',
  'Import regex rules',
  'Import embedded regex scripts?',
  'The preset is ready. Choose which embedded scripts to copy into this channel’s regex rules. Existing rules are kept; identical rules are not added twice.',
  'Import receive-side rules',
  'Import send-side rules',
  'Processes upstream reply content before returning it to the client. Applicable rules buffer streaming responses.',
  'Some response rules generate HTML. The API returns that HTML as text; it does not render it. Review the imported rules if your client expects plain text.',
  'Search entries...',
  'Browser scripts are preserved but not executed.',
  'Choose a JSON preset file',
  'Choose one JSON preset file',
  'Or drop a JSON file here',
  'Preset changed while importing. Import it again to keep the latest edits.',
  '{{count}} regex rules imported. Save the channel to apply them.',
  'Unsupported scripts were imported disabled: {{names}}',
] as const

test.each(Object.entries(resources))(
  'preset import and search use the selected %s language and preserve placeholders',
  (language, resource) => {
    for (const key of importAndSearchKeys) {
      const label = resource.translation[key]
      expect(label, key).toBeTruthy()
      if (language === 'en') expect(label, key).toBe(key)
      else expect(label, key).not.toBe(key)
      if (language !== 'zh' && language !== 'zh-TW') {
        expect(label, key).not.toBe(zh.translation[key])
      }
      expect(label.match(/\{\{\w+\}\}/g), key).toEqual(
        key.match(/\{\{\w+\}\}/g)
      )
    }
  }
)

const presetControlKeys = [
  'Minimum depth',
  'Maximum depth',
  'History merging',
  'Tool reply extraction',
  'Processing changes',
  'Script order',
  'Script modules',
  'Apply and check',
  'Applying starts a sample check. Live requests change only after you save the channel.',
  'These are configuration changes, not execution results.',
  'Next pending entry',
  'These scripts will no longer run with SPreset',
  'Cancel to keep your setup, or review the new files in Script compatibility before selecting scripts again.',
  'Script code changed',
  'Select a version for each entry.',
  'Other changed entries',
  'Keep current version',
  'Use new file',
  'New file',
  'Keep deleted',
  'Accept deletion',
  'Previously off',
  'Enabled before resolving',
  'These entries have duplicate or reserved IDs. Cancel the update and check the preset.',
  'Editing these values does not enable scripts. Only scripts that read them can affect a request.',
  'Cancel import',
  'Recheck results do not match the worldbook. No entries were changed.',
  'Import failed. The current preset was not replaced.',
  'Preset check has warnings. You can still save.',
  'Preserving the previous valid result is enabled. Delivery still depends on the actual reply.',
  'This check used sample context. In exact mode, clients must send _sillytavern_context.',
  'Review preset check',
  'Resolve the preset issue before saving.',
  'Preset check incomplete. Retry before saving.',
  'Preset extras are off',
  'Review the script files before running them.',
  'Enable and check scripts',
  'Only enable trusted scripts. A sample runs now; live requests change after you save the channel.',
  'Undo script selection',
  'Enabling a script mode turns off native tool-text transport.',
  'Request script stage',
  'Request callback ran.',
  'No request callback ran.',
  'Messages changed.',
  'Tools or request settings changed.',
  'Messages, tools and request settings stayed the same.',
  'The request script caught an unsupported operation.',
  'How should this preset be processed?',
  'Choose how this preset handles messages and replies. Only run extras from authors you trust.',
  'Do not use preset extras',
  'The normal preset text still applies.',
  'Use preset settings (SPreset)',
  'Use SPreset settings to organize sent messages, attach preset tools and process replies. Choose this when the author requires SPreset.',
  'Run bundled scripts',
  'Preserved only · cannot run',
  'Some enabled scripts cannot run here. Their files are preserved.',
  'Turn off preset extras or choose a compatible mode before saving.',
  'Run the scripts below that the author enabled. Choose this when the author asks you to enable Tavern Helper scripts.',
  'Both options were found. Only one can run at a time; follow the preset author’s instructions.',
  'No supported preset extras were found. The normal preset text can still be used.',
  'Current draft: preset extras off',
  'Current draft: use preset settings (SPreset)',
  'Current draft: run bundled scripts',
  'The selected option is unavailable',
  'Choose Off or import a preset with SPreset settings.',
  'No author-enabled scripts are available. Choose Off or import a preset with enabled scripts.',
  'Apply these changes, then save the channel for them to take effect.',
  'Some Tavern functions are unavailable. See advanced details for limits.',
  'Bundled script files',
  'Checking and downloading files does not enable scripts or change your choice above.',
  'Files checked',
  'Disabled by author',
  'Not checked',
  'Needs review',
  'Quick options',
  'Writing filters',
  'Preset choices',
  'No matching entry in the active order',
  'Duplicate entry names · no automatic selection',
  'Managed by the original panel · not switched here',
  'Browser only',
  'Search all settings',
  'Changes entries only. Browser mode automation is unavailable.',
  'Use plain text without nested macros.',
  'Compare regex sources',
  'Source for all conflicts',
  'Excludes the current reply',
  'Empty pattern · not run',
  'With current switches',
  'One source applies to all conflicts. Both originals, your overrides and the send and receive switches are kept.',
  'Scope shows eligible messages, not actual matches. Depth 0 is the last message or the current reply.',
  'This menu also rewrites text. Edit the entry directly; browser modes are not applied.',
  'Repeated script IDs',
  'These IDs have no active script in the update. Cancel to keep your current setup.',
  'Continue with these scripts off',
  'Not used in this mode',
  'Check failed',
  'Passing the file check does not guarantee every script function works.',
  'Check and download files',
  'Checking and downloading files…',
  'Advanced details and manual files',
  'This script builds file names while running. Ask the author for a compatible version and the required files; retrying the download alone will not fix it.',
  'A required file is missing. Check and download files, or ask the author for a file bundle.',
  'This script contains an error. Ask the author for a corrected version.',
  'This script uses features that are unavailable here. Ask the author for a compatible version.',
  'This script is too large to check. Ask the author for a smaller version.',
  'This script needs too many linked files. Ask the author for a simplified version.',
  'A required file could not be downloaded. Check the connection and try again, or ask the author for the file.',
  'The file check was cancelled or took too long. Try checking the files again.',
  'This script is saved in an unsupported format. Ask the author for a compatible preset.',
  'This script has a missing or duplicate identifier. Ask the author to correct the preset.',
  'This preset has too many scripts. Ask the author for a version with fewer scripts.',
  'This script could not be checked. Try again or ask the author for a compatible version.',
]

test.each(Object.entries(resources))(
  'the real %s locale provides preset control copy through the translation namespace',
  async (language, resource) => {
    const i18n = createInstance()
    await i18n.init({
      lng: language,
      fallbackLng: false,
      resources: { [language]: resource },
      keySeparator: false,
    })
    expect(Object.keys(resource)).toEqual(['translation'])
    for (const key of presetControlKeys) {
      expect(i18n.exists(key), key).toBe(true)
      expect(i18n.t(key)).toBeTruthy()
      if (language !== 'en') expect(i18n.t(key), key).not.toBe(key)
    }
  }
)

test('the real Chinese resources render controls and update their accessible names after a language change', async () => {
  const i18n = createInstance()
  await i18n.init({
    lng: 'zh',
    fallbackLng: 'en',
    resources,
    keySeparator: false,
  })
  render(
    <I18nextProvider i18n={i18n}>
      <PresetScriptSettings
        config={{ preset: { extensions: { SPreset: { enabled: true } } } }}
        onChange={vi.fn()}
      />
    </I18nextProvider>
  )
  expect(screen.getByRole('radio', { name: '关闭附加功能' })).toBeVisible()
  expect(
    screen.getByRole('radio', { name: '按预设设置处理（SPreset）' })
  ).toBeVisible()
  expect(screen.getByText('当前草稿：关闭附加功能')).toBeVisible()
  await act(async () => {
    await i18n.changeLanguage('en')
  })
  expect(
    screen.getByRole('radio', { name: 'Do not use preset extras' })
  ).toBeVisible()
  expect(screen.queryByRole('radio', { name: '关闭附加功能' })).toBeNull()
})
