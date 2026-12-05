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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { Route as ModelsRoute } from '@/routes/_authenticated/system-settings/models/$section'
import { Route as OperationsRoute } from '@/routes/_authenticated/system-settings/operations/$section'
import { Route as PoliciesRoute } from '@/routes/_authenticated/system-settings/request-policies/$section'
import { Route as PolicyIndexRoute } from '@/routes/_authenticated/system-settings/request-policies/index'
import { Route as SecurityRoute } from '@/routes/_authenticated/system-settings/security/$section'

import { RequestPolicies } from '..'
import {
  defaultRequestPolicySettings,
  type RequestPolicySettings,
} from '../defaults'

type PolicyBeforeLoad = (context: { params: { section: string } }) => void

let queryClient: QueryClient
let settings: RequestPolicySettings

function optionsResponse() {
  return {
    success: true,
    data: Object.entries(settings).map(([key, value]) => ({
      key,
      value: String(value),
    })),
  }
}

async function renderPolicies(path: string) {
  const root = createRootRoute()
  const authenticated = createRoute({
    getParentRoute: () => root,
    id: '_authenticated',
  })
  const policyRoute = createRoute({
    getParentRoute: () => authenticated,
    path: '/system-settings/request-policies/$section',
    beforeLoad: PoliciesRoute.options.beforeLoad as PolicyBeforeLoad,
    component: RequestPolicies,
  })
  const routes = [
    policyRoute,
    createRoute({
      getParentRoute: () => authenticated,
      path: '/system-settings/request-policies/',
      beforeLoad: PolicyIndexRoute.options.beforeLoad as () => void,
    }),
    createRoute({
      getParentRoute: () => authenticated,
      path: '/system-settings/models/$section',
      beforeLoad: ModelsRoute.options.beforeLoad as PolicyBeforeLoad,
    }),
    createRoute({
      getParentRoute: () => authenticated,
      path: '/system-settings/security/$section',
      beforeLoad: SecurityRoute.options.beforeLoad as PolicyBeforeLoad,
    }),
    createRoute({
      getParentRoute: () => authenticated,
      path: '/request-processing',
    }),
    createRoute({
      getParentRoute: () => authenticated,
      path: '/system-settings/operations/$section',
      beforeLoad: OperationsRoute.options.beforeLoad as PolicyBeforeLoad,
    }),
  ]
  const router = createRouter({
    routeTree: root.addChildren([authenticated.addChildren(routes)]),
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  )
  await act(() => router.load())
  return router
}

beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => undefined)
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  settings = {
    ...defaultRequestPolicySettings,
    RetryTimes: 2,
    AutomaticRetryStatusCodes: '429,500-503',
    AutomaticDisableChannelEnabled: true,
    AutomaticEnableChannelEnabled: true,
    'monitor_setting.auto_test_channel_enabled': true,
    'channel_affinity_setting.rules': JSON.stringify([
      {
        name: 'Existing session rule',
        model_regex: ['gpt-.*'],
        path_regex: ['/v1/chat/completions'],
        key_sources: [{ type: 'request_header', key: 'X-Session-ID' }],
        ttl_seconds: 600,
        skip_retry_on_failure: true,
        include_using_group: true,
        include_model_name: false,
        include_rule_name: true,
        param_override_template: { temperature: 0 },
      },
    ]),
  }
  vi.spyOn(api, 'patch').mockResolvedValue({
    data: {
      success: true,
      data: { options: {} },
    },
  })
  vi.spyOn(api, 'get').mockImplementation(async (url) => {
    if (url === '/api/channel/models_enabled') {
      return {
        data: { success: true, data: ['破限/gemini-3.8-flash', 'other-model'] },
      }
    }
    if (url === '/api/option/') return { data: optionsResponse() }
    if (url === '/api/option/request_policy') {
      return {
        data: {
          success: true,
          data: {
            options: Object.fromEntries(
              Object.entries(settings).map(([key, value]) => [
                key,
                String(value),
              ])
            ),
          },
        },
      }
    }
    return {
      data: {
        success: true,
        data: {
          enabled: false,
          total: 0,
          unknown: 0,
          by_rule_name: {},
          cache_capacity: 100000,
          cache_algo: 'lru',
        },
      },
    }
  })
  vi.spyOn(api, 'put').mockResolvedValue({ data: { success: true } })
})

afterEach(() => {
  cleanup()
  queryClient.clear()
})

describe('request policy settings', () => {
  it('selects an enabled client model and saves it alongside a retained alias', async () => {
    const rule = {
      name: 'Scoped rule',
      enabled: true,
      scope: 'exclude',
      models: ['old-alias'],
      stages: ['upstream'],
      target: 'body',
      kind: 'contains',
      pattern: 'busy',
      action: 'observe',
    }
    const original = JSON.stringify({ enabled: true, rules: [rule] })
    Object.assign(settings, { ContentFailoverConfig: original })
    const selected = JSON.stringify({
      enabled: true,
      rules: [{ ...rule, models: ['old-alias', '破限/gemini-3.8-flash'] }],
    })
    vi.mocked(api.patch).mockResolvedValue({
      data: {
        success: true,
        data: { options: { ContentFailoverConfig: selected } },
      },
    })
    await renderPolicies('/system-settings/request-policies/content')
    await userEvent.click(
      await screen.findByRole('button', { name: rule.name })
    )
    const picker = screen.getByRole('combobox', {
      name: 'Select models or add custom ones',
    })
    await userEvent.click(picker)
    expect(
      await screen.findByRole('option', { name: 'other-model' })
    ).toBeVisible()
    await userEvent.type(picker, 'flash')
    await userEvent.click(
      await screen.findByRole('option', { name: '破限/gemini-3.8-flash' })
    )
    await userEvent.keyboard('{Escape}')
    await userEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    await waitFor(() =>
      expect(api.patch).toHaveBeenCalledWith('/api/option/request_policy', {
        options: { ContentFailoverConfig: selected },
        previous_content_config: original,
      })
    )
  })
  it('starts a content rule in observation mode and never activates it merely by opening the editor', async () => {
    await renderPolicies('/system-settings/request-policies/content')
    await userEvent.click(
      await screen.findByRole('button', { name: 'Add rule' })
    )
    expect(
      screen.getByRole('combobox', { name: 'On match' })
    ).toHaveTextContent('Observe only')
    expect(
      screen.getByRole('combobox', { name: 'Check for' })
    ).toHaveTextContent('Regex (preset syntax)')
    expect(screen.getByLabelText('Find expression')).toBeVisible()
    expect(
      screen.getByRole('combobox', { name: 'Model scope' })
    ).toHaveTextContent('Selected models only')
    expect(
      screen.getByRole('switch', { name: 'Enable content rules' })
    ).not.toBeChecked()
    expect(api.patch).not.toHaveBeenCalled()
  })
  it('previews the matching text without saving a preset-style expression', async () => {
    const pattern = '/(?<=status: )busy/i'
    Object.assign(settings, {
      ContentFailoverConfig: JSON.stringify({
        enabled: true,
        rules: [
          {
            name: 'Busy status',
            enabled: true,
            kind: 'preset_regex',
            pattern,
            target: 'body',
            stages: ['upstream'],
            scope: 'include',
            models: ['demo'],
            action: 'retry',
          },
        ],
      }),
    })
    vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: true,
        data: { in_scope: true, matched: true, excerpt: 'BUSY' },
      },
    })
    await renderPolicies('/system-settings/request-policies/content')
    await userEvent.click(
      await screen.findByRole('button', { name: 'Busy status' })
    )
    await userEvent.type(screen.getByLabelText('Sample text'), 'status: BUSY')
    await userEvent.click(screen.getByRole('button', { name: 'Test match' }))
    expect(await screen.findByText('BUSY', { selector: 'mark' })).toBeVisible()
    expect(api.post).toHaveBeenCalledWith(
      '/api/option/request_policy/content_preview',
      expect.objectContaining({
        rule: expect.objectContaining({ pattern, kind: 'preset_regex' }),
        sample: 'status: BUSY',
        mode: 'condition',
        stage: 'upstream',
      })
    )
    expect(api.patch).not.toHaveBeenCalled()
    fireEvent.change(screen.getByLabelText('Sample text'), {
      target: { value: 'updated' },
    })
    expect(
      screen.queryByText('BUSY', { selector: 'mark' })
    ).not.toBeInTheDocument()
  })
  it.each([
    [
      'trace',
      { trace: { request_model: 'client-alias', final_attempt_id: 33 } },
    ],
    ['historical attempt', {}],
    ['missing client metadata', { attempts: [] }],
  ])(
    'uses the client model for final-response preview: %s',
    async (scenario, extra) => {
      Object.assign(settings, {
        ContentFailoverConfig: JSON.stringify({
          enabled: true,
          rules: [
            {
              name: 'Alias rule',
              enabled: true,
              models: ['client-alias'],
              stages: ['final'],
              scope: 'include',
              target: 'answer',
              kind: 'contains',
              pattern: 'busy',
              action: 'observe',
            },
          ],
        }),
      })
      await renderPolicies('/system-settings/request-policies/content')
      await userEvent.click(
        await screen.findByRole('button', { name: 'Alias rule' })
      )
      await userEvent.click(
        screen.getByRole('button', { name: 'Check a logged response' })
      )
      await userEvent.type(screen.getByLabelText('Request ID'), 'mapped-log')
      vi.mocked(api.get).mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            model_name: 'upstream-real',
            attempts: [
              {
                id: 33,
                request_model: scenario === 'trace' ? '' : 'client-alias',
                upstream_model: 'upstream-real',
              },
            ],
            client_response_body: '{"choices":[]}',
            client_response_body_size: 14,
            client_response_complete: true,
            client_response_body_encoding: 'utf-8',
            ...extra,
          },
        },
      })
      await userEvent.click(
        screen.getByRole('button', { name: 'Load logged responses' })
      )
      const run = await screen.findByRole('button', { name: 'Test rule' })
      if (scenario === 'missing client metadata') {
        expect(run).toBeDisabled()
        expect(
          screen.getByText(
            'Cannot verify model scope: this log does not identify the client model.'
          )
        ).toBeVisible()
        return
      }
      vi.spyOn(api, 'post').mockResolvedValue({
        data: { success: true, data: { in_scope: true, matched: false } },
      })
      await userEvent.click(run)
      expect(api.post).toHaveBeenCalledWith(
        '/api/option/request_policy/content_preview',
        expect.objectContaining({ model: 'client-alias', stage: 'final' })
      )
    }
  )
  it('tests a log using its original request and labels JSON-only skips without asking for model or format', async () => {
    await renderPolicies('/system-settings/request-policies/content')
    await userEvent.click(
      await screen.findByRole('button', { name: 'Add rule' })
    )
    await userEvent.click(
      screen.getByRole('combobox', { name: 'Request format' })
    )
    await userEvent.click(
      screen.getByRole('option', { name: 'Client requested JSON only' })
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Check a logged response' })
    )
    await userEvent.type(screen.getByLabelText('Request ID'), 'local-example')
    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        success: true,
        data: {
          model_name: 'mapped',
          original_request: {
            complete: true,
            encoding: 'utf-8',
            body: '{"model":"demo","messages":[]}',
          },
          response_body_encoding: 'utf-8',
          response_complete: true,
          response_body_size: 14,
          response_body: '{"choices":[]}',
        },
      },
    })
    await userEvent.click(
      screen.getByRole('button', { name: 'Load logged responses' })
    )
    expect(await screen.findByText('Ordinary request')).toBeVisible()
    vi.spyOn(api, 'post').mockResolvedValue({
      data: {
        success: true,
        data: { matched: false, in_scope: false, reason: 'request_format' },
      },
    })
    await userEvent.click(screen.getByRole('button', { name: 'Test rule' }))
    expect(
      await screen.findByText(
        'Skipped: this rule requires a JSON request; the sample is an ordinary request.'
      )
    ).toBeVisible()
    expect(api.post).toHaveBeenCalledWith(
      '/api/option/request_policy/content_preview',
      expect.objectContaining({
        model: 'demo',
        stage: 'upstream',
        structured: false,
        mode: 'response',
      })
    )
  })
  it.each([
    ['retry', 'Save Changes'],
    ['health', 'Save Changes'],
    ['affinity', 'Save Changes'],
  ])(
    'opening %s and saving unchanged values does not write options',
    async (section, saveLabel) => {
      await renderPolicies(`/system-settings/request-policies/${section}`)
      const save = await screen.findByRole('button', { name: saveLabel })
      expect(api.put).not.toHaveBeenCalled()
      await userEvent.click(save)
      await waitFor(() => expect(save).toBeEnabled())
      expect(api.put).not.toHaveBeenCalled()
    }
  )

  it.each([
    [
      'health',
      'Channel test concurrency',
      '4',
      'monitor_setting.channel_test_concurrency',
      4,
    ],
  ])(
    'saving a changed %s field writes only that original option key',
    async (section, label, input, key, value) => {
      await renderPolicies(`/system-settings/request-policies/${section}`)
      fireEvent.change(await screen.findByRole('spinbutton', { name: label }), {
        target: { value: input },
      })
      await userEvent.click(
        screen.getByRole('button', { name: 'Save Changes' })
      )
      await waitFor(() =>
        expect(api.patch).toHaveBeenCalledExactlyOnceWith(
          '/api/option/request_policy',
          { options: { [key]: String(value) } }
        )
      )
    }
  )

  it('invalid retry status ranges show validation and do not write options', async () => {
    await renderPolicies('/system-settings/request-policies/retry')
    const codes = await screen.findByRole('textbox', {
      name: 'Auto-retry status codes',
    })
    expect(codes).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Advanced settings' })
    ).not.toBeInTheDocument()
    fireEvent.change(codes, { target: { value: '599-500' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
    expect(codes).toHaveAttribute('aria-invalid', 'true')
    expect(api.put).not.toHaveBeenCalled()
  })

  it('a rejected save keeps the edited retry value and allows another save', async () => {
    vi.mocked(api.patch).mockResolvedValue({
      data: { success: false, message: 'Save rejected' },
    })
    await renderPolicies('/system-settings/request-policies/retry')
    const retries = await screen.findByRole('spinbutton', {
      name: 'Maximum retries',
    })
    fireEvent.change(retries, { target: { value: '4' } })
    await userEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Save Changes' })).toBeEnabled()
    )
    expect(retries).toHaveValue(4)
    await userEvent.click(screen.getByRole('button', { name: 'Save Changes' }))
    await waitFor(() => expect(api.patch).toHaveBeenCalledTimes(2))
  })

  it('failed initial loading shows a retry action instead of editable fallback values', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('Unavailable'))
    await renderPolicies('/system-settings/request-policies/retry')
    expect(await screen.findByText('Failed to load settings')).toBeVisible()
    expect(screen.queryByRole('spinbutton')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(
      await screen.findByRole('spinbutton', {
        name: 'Maximum retries',
      })
    ).toHaveValue(2)
    expect(api.put).not.toHaveBeenCalled()
  })

  it('turning scheduled checks off explains recovery without changing the recovery setting', async () => {
    await renderPolicies('/system-settings/request-policies/health')
    await userEvent.click(
      await screen.findByRole('switch', { name: 'Scheduled channel tests' })
    )
    expect(
      screen.getByText(
        'Scheduled recovery is off. Bulk channel tests can still re-enable automatically disabled channels.'
      )
    ).toBeVisible()
    expect(
      screen.getByRole('switch', { name: 'Re-enable on success' })
    ).toBeChecked()
    expect(api.put).not.toHaveBeenCalled()
  })

  it('the affinity cache section opens with the keyboard and keeps the existing values', async () => {
    await renderPolicies('/system-settings/request-policies/affinity')
    const toggle = await screen.findByRole('button', {
      name: 'Affinity cache settings',
    })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    toggle.focus()
    await userEvent.keyboard('{Enter}')
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(
      screen.getByRole('spinbutton', { name: 'Maximum cached sessions' })
    ).toHaveValue(100000)
    expect(
      screen.getByRole('spinbutton', {
        name: 'Default session lifetime (seconds)',
      })
    ).toHaveValue(3600)
    expect(api.put).not.toHaveBeenCalled()
  })

  it.each([
    '/system-settings/security/sensitive-words',
    '/system-settings/request-policies/filtering',
  ])(
    '%s opens request processing, where sensitive words live now',
    async (path) => {
      const router = await renderPolicies(path)
      await waitFor(() =>
        expect(router.state.location.pathname).toBe('/request-processing')
      )
    }
  )

  it.each([
    ['/system-settings/models/channel-affinity', 'routing'],
    ['/system-settings/models/routing-reliability', 'routing'],
    ['/system-settings/operations/monitoring', 'health'],
    ['/system-settings/request-policies/', 'routing'],
    ['/system-settings/request-policies/unknown', 'routing'],
  ])('%s opens the corresponding policy page', async (path, section) => {
    const router = await renderPolicies(path)
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(
        `/system-settings/request-policies/${section}`
      )
    )
    expect(api.put).not.toHaveBeenCalled()
  })
})
