import { queryOptions } from '@tanstack/react-query'
import { api, ApiError } from '@/lib/api'
import type { CommitResult } from '@/features/vm/credential-panel'

export const SIWC_AGENT_NAME = 'vm2api'

export type SiwcTermsSection = {
  title: string
  text: string
}

export type SiwcTermsDocument = {
  product: string
  version: string
  title: string
  official_terms_url: string
  lawyer_reviewed: boolean
  sections: SiwcTermsSection[]
  confirmation: string
}

export type SiwcTermsConsent = {
  accepted: boolean
  accepted_version: string | null
  accepted_at: string | null
  accepted_by: string | null
  withdrawn_at: string | null
}

export type SiwcTermsState = {
  enabled: boolean
  terms: SiwcTermsDocument
  consent: SiwcTermsConsent
  usable: boolean
}

export const SIWC_TERMS_QUERY_KEY = ['siwc', 'terms'] as const

export function fetchSiwcTerms() {
  return api<SiwcTermsState>('/api/panel/siwc/terms')
}

export function acceptSiwcTerms(version: string, confirmation: string) {
  return api<SiwcTermsState>('/api/panel/siwc/terms/accept', {
    method: 'POST',
    body: JSON.stringify({ version, confirmation }),
  })
}

export function siwcTermsQueryOptions() {
  return queryOptions({
    queryKey: SIWC_TERMS_QUERY_KEY,
    queryFn: fetchSiwcTerms,
    staleTime: 60_000,
    retry: false,
  })
}

export function isSiwcTermsRequiredError(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'siwc_terms_required'
}

export type SiwcLink = {
  step: 'siwc' | 'codex'
  vmId: string
  proxyId?: string
  sessionId: string
  state: string
  authUrl: string
  expiresAt: number
}

export async function generateSiwcLink(
  vmId: string,
  agentName: string,
  step: SiwcLink['step'] = 'siwc',
  proxyId?: string
): Promise<SiwcLink> {
  const data = await api<{
    auth_url: string
    session_id: string
    state: string
    expires_at: number
    proxy_id?: string
  }>(`/api/panel/vms/${encodeURIComponent(vmId)}/oauth/generate-auth-url`, {
    method: 'POST',
    body: JSON.stringify({
      flavor: step,
      ...(step === 'codex'
        ? { use_siwc: true }
        : { agent_name: agentName.trim() || SIWC_AGENT_NAME }),
      expected_proxy_id: proxyId,
    }),
  })
  return {
    vmId,
    step,
    proxyId: data.proxy_id,
    sessionId: data.session_id,
    state: data.state,
    authUrl: data.auth_url,
    expiresAt: data.expires_at,
  }
}

export function exchangeSiwcCallback(link: SiwcLink, callbackUrl: string) {
  return api<CommitResult>(
    `/api/panel/vms/${encodeURIComponent(link.vmId)}/oauth/exchange-code`,
    {
      method: 'POST',
      body: JSON.stringify({
        session_id: link.sessionId,
        expected_proxy_id: link.proxyId,
        code: callbackUrl.trim(),
        flavor: link.step,
        ...(link.step === 'codex' && { use_siwc: true }),
      }),
    }
  )
}

export type CallbackLine =
  | { text: string; link: SiwcLink; issue?: undefined }
  | { text: string; link?: undefined; issue: string }

export function matchSiwcCallbacks(
  text: string,
  links: readonly SiwcLink[],
  now: number
): CallbackLine[] {
  const byState = new Map(links.map((link) => [link.state, link]))
  const seen = new Set<string>()
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((line) => {
      const url = URL.canParse(line) ? new URL(line) : null
      const state = url?.searchParams.get('state')
      if (
        !url ||
        !state ||
        !url.searchParams.get('code') ||
        url.hash ||
        url.searchParams.has('error') ||
        url.searchParams.getAll('state').length !== 1 ||
        url.searchParams.getAll('code').length !== 1
      )
        return { text: line, issue: '不是完整的回调地址' }
      const link = byState.get(state)
      if (!link) return { text: line, issue: '没有对应的授权链接' }
      const host = link.step === 'codex' ? 'localhost' : '127.0.0.1'
      if (url.origin + url.pathname !== `http://${host}:1455/auth/callback`)
        return { text: line, issue: '不是完整的回调地址' }
      if (seen.has(state)) return { text: line, issue: '重复' }
      seen.add(state)
      if (link.expiresAt <= now)
        return { text: line, issue: `${link.vmId} 的链接已过期，请重新生成` }
      return { text: line, link }
    })
}

/** 批量列表里一台槽的状态。 */
export type SiwcRow = {
  busy?: boolean
  pendingCodex?: boolean
  done?: boolean
  link?: SiwcLink
  error?: string
}

export const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error)

export function submitSiwcCallbacks(
  ready: readonly { text: string; link: SiwcLink }[],
  onRow: (vmId: string, row: SiwcRow) => void,
  verify?: (link: SiwcLink) => Promise<void>
): Promise<(SiwcRow & { text: string })[]> {
  return Promise.all(
    ready.map(async ({ text, link }) => {
      onRow(link.vmId, { link, busy: true })
      let row: SiwcRow
      try {
        if (verify) await verify(link)
        await exchangeSiwcCallback(link, text)
        row = link.step === 'codex' ? { done: true } : { pendingCodex: true }
      } catch (error) {
        const reusable =
          error instanceof ApiError && error.code === 'siwc_unavailable'
        row = {
          pendingCodex: link.step === 'codex',
          link: reusable ? link : undefined,
          error: errorText(error),
        }
      }
      onRow(link.vmId, row)
      return { ...row, text }
    })
  )
}
