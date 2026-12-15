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
import { api, getFreshAuthHeaders, type ApiRequestConfig } from '@/lib/api'
import {
  createServerError,
  requireServerSuccess,
} from '@/lib/server-error-message'

import type { UsageLog } from './data/schema'
import type { AuditCapture } from './lib/audit-workspace'
import { buildQueryParams } from './lib/query-params'
import { parseTaskArtifactsResponse } from './lib/task-artifacts'
import type {
  AuditReplayMode,
  AuditReplayPreview,
  AuditReplayReceipt,
  AuditReplayResult,
  BodyAudit,
  GetLogsParams,
  GetLogsResponse,
  GetLogStatsParams,
  GetLogStatsResponse,
  GetMidjourneyLogsParams,
  GetTaskLogsParams,
  TaskArtifactsResponse,
  UserInfo,
} from './types'

// ============================================================================
// Generic API Helpers
// ============================================================================

function buildApiPath(endpoint: string, isAdmin: boolean): string {
  return isAdmin ? endpoint : `${endpoint}/self`
}

async function fetchLogs<T>(
  endpoint: string,
  params: T,
  isAdmin: boolean
): Promise<GetLogsResponse> {
  const paramRecord = params as unknown as Record<string, unknown>
  const queryParams = buildQueryParams({
    p: paramRecord.p || 1,
    page_size: paramRecord.page_size || 20,
    ...params,
  })
  const path = buildApiPath(endpoint, isAdmin)
  const res = await api.get(`${path}?${queryParams}`)
  return res.data
}

async function fetchLogStats<T>(
  endpoint: string,
  params: T,
  isAdmin: boolean
): Promise<GetLogStatsResponse> {
  const queryParams = buildQueryParams(
    params as unknown as Record<string, unknown>
  )
  const path = buildApiPath(endpoint, isAdmin)
  const res = await api.get(`${path}/stat?${queryParams}`)
  return res.data
}

// ============================================================================
// Common Log APIs
// ============================================================================

export const getAllLogs = (params: GetLogsParams = {}) =>
  fetchLogs('/api/log', params, true)

export const getUserLogs = (
  params: Omit<GetLogsParams, 'username' | 'channel'> = {}
) => fetchLogs('/api/log', params, false)

export const getLogStats = (params: GetLogStatsParams = {}) =>
  fetchLogStats('/api/log', params, true)

export const getUserLogStats = (
  params: Omit<GetLogStatsParams, 'username' | 'channel'> = {}
) => fetchLogStats('/api/log', params, false)

export async function getBodyAudit(
  requestId: string,
  includeAttemptBodies = false
): Promise<BodyAudit | null> {
  const res = await api.get(
    `/api/log/body-audit/${encodeURIComponent(requestId)}`,
    {
      params: { include_attempt_bodies: includeAttemptBodies },
      validateStatus: (status) => status === 200 || status === 404,
    }
  )
  if (res.status === 404) return null
  requireServerSuccess(res.data)
  if (!res.data?.data) throw new Error('Invalid body audit response')
  return res.data.data as BodyAudit
}

export async function previewBodyAuditReplay(
  requestId: string,
  attemptId: number,
  mode: AuditReplayMode,
  target?: {
    target_channel_id: number
    model_override: string
    user_text?: string
  }
): Promise<AuditReplayPreview> {
  const res = await api.post(
    `/api/log/body-audit/${encodeURIComponent(requestId)}/replay/preview`,
    { attempt_id: attemptId, mode, ...target }
  )
  if (!res.data?.success || !res.data?.data) {
    throw new Error(res.data?.message || 'Failed to preview replay')
  }
  return res.data.data as AuditReplayPreview
}

export interface ReplayTargets {
  unavailable_reason?: string
  text_path?: string
  final_attempt_id?: number
  attempts?: {
    id: number
    channel_id: number
    channel_name: string
    model: string
    status: number
    captured: boolean
  }[]
  channels: {
    id: number
    name: string
    models: string[]
    accepts_original: boolean
  }[]
  original_channel_id: number
  model: string
}
export async function getReplayTargets(
  request: string
): Promise<ReplayTargets> {
  const res = await api.get(
    `/api/log/body-audit/${encodeURIComponent(request)}/replay/targets`
  )
  requireServerSuccess(res.data)
  return res.data.data
}

export async function executeBodyAuditReplay(
  requestId: string,
  confirmationToken: string,
  userText?: string
): Promise<AuditReplayResult> {
  const res = await api.post(
    `/api/log/body-audit/${encodeURIComponent(requestId)}/replay/execute`,
    { confirmation_token: confirmationToken, user_text: userText },
    { timeout: 135000, singleUseAuthorization: true }
  )
  if (!res.data?.success || !res.data?.data) {
    throw new Error(res.data?.message || 'Failed to execute replay')
  }
  return res.data.data as AuditReplayResult
}

export async function getReplayHistory(
  requestId: string
): Promise<AuditReplayReceipt[]> {
  const res = await api.get(
    `/api/log/body-audit/${encodeURIComponent(requestId)}/replay/history`
  )
  requireServerSuccess(res.data)
  return res.data.data.runs
}

export async function getStageDelivery(
  id: string
): Promise<AuditCapture | null> {
  const res = await api.get(`/api/log/body-audit/${encodeURIComponent(id)}`, {
    params: { boundary: 'delivery' },
  })
  requireServerSuccess(res.data)
  return res.data.data ?? null
}

export async function getReplayCapture(
  id: string,
  stage: string,
  attempt?: number
): Promise<AuditCapture | null> {
  const res = await api.get(
    `/api/log/body-audit/${encodeURIComponent(id)}/replay/capture`,
    { params: { stage, attempt: attempt || undefined } }
  )
  requireServerSuccess(res.data)
  return res.data.data ?? null
}

export async function getReplayResult(
  requestId: string,
  run: number
): Promise<AuditReplayResult> {
  const res = await api.get(
    `/api/log/body-audit/${encodeURIComponent(requestId)}/replay/history`,
    { params: { run } }
  )
  requireServerSuccess(res.data)
  return res.data.data
}

/**
 * Stream the logs matching params, newest first. The server sends one JSON
 * log per line and ends with an API response object; a stream that ends
 * without a successful one is a failed export. Resolves with the log count.
 */
export async function exportLogs(
  params: GetLogsParams,
  isAdmin: boolean,
  options: { signal: AbortSignal; onLog: (log: UsageLog) => void }
): Promise<number> {
  const queryParams = buildQueryParams(
    params as unknown as Record<string, unknown>
  )
  const response = await fetch(
    `${buildApiPath('/api/log', isAdmin)}/export?${queryParams}`,
    {
      credentials: 'include',
      headers: await getFreshAuthHeaders(),
      signal: options.signal,
    }
  )
  if (!response.ok || !response.body) {
    const body: unknown = await response.json().catch(() => null)
    throw createServerError(body ?? { status: response.status })
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let result: { success?: unknown; data?: { count?: number } } | null = null
  for (;;) {
    const { done, value } = await reader.read()
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = done ? '' : (lines.pop() ?? '')
    for (const line of lines) {
      if (!line.trim()) continue
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        throw createServerError(null)
      }
      if (typeof parsed.success === 'boolean') result = parsed
      else options.onLog(parsed as UsageLog)
    }
    if (done) break
  }
  if (result?.success !== true) {
    throw createServerError(result)
  }
  return result.data?.count ?? 0
}

export async function getUserInfo(
  userId: number
): Promise<{ success: boolean; message?: string; data?: UserInfo }> {
  const res = await api.get(`/api/user/${userId}`)
  return res.data
}

// ============================================================================
// MjProxy (Drawing) Logs API
// ============================================================================

export const getAllMidjourneyLogs = (params: GetMidjourneyLogsParams) =>
  fetchLogs('/api/mj', params, true)

export const getUserMidjourneyLogs = (params: GetMidjourneyLogsParams) =>
  fetchLogs('/api/mj', params, false)

// ============================================================================
// Task Logs API
// ============================================================================

export const getAllTaskLogs = (params: GetTaskLogsParams) =>
  fetchLogs('/api/task', params, true)

export const getUserTaskLogs = (params: GetTaskLogsParams) =>
  fetchLogs('/api/task', params, false)

const taskArtifactRequestConfig = {
  skipBusinessError: true,
  skipErrorHandler: true,
} satisfies ApiRequestConfig

export async function getTaskArtifacts(taskId: string) {
  const response = await api.get<TaskArtifactsResponse>(
    `/api/task/${encodeURIComponent(taskId)}/artifacts`,
    taskArtifactRequestConfig
  )
  return parseTaskArtifactsResponse(response.data)
}
