import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from '@/lib/api'
import {
  canRefreshCredential,
  credEndpointOf,
  credTypeFromMode,
  credTypeLabel,
  credTypeOf,
} from '@/lib/cred-type'
import { slotUnboundLabel, vmHasAccount } from '@/lib/vm-kind'
import {
  accountStatus,
  accountUsable,
  availabilityStateOf,
  credentialStatus,
  poolStatus,
} from '@/lib/vm-status'
import { SiwcBatch } from '@/features/import/siwc-batch'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { CodexCredentialPanel } from './codex-credential-panel'
import { vmSchedulableProps } from './schedulable-switch'
import {
  generateSiwcLink,
  matchSiwcCallbacks,
  type SiwcLink,
  type SiwcRow,
  submitSiwcCallbacks,
} from './siwc'
import { slotAction, slotQuota, slotReason } from './vm-brief-model'
import { needsAttention } from './vm-rack-model'

vi.mock('@/lib/api', async (original) => ({
  ...(await original<typeof import('@/lib/api')>()),
  api: vi.fn(),
}))

const NOW = 1_800_000_000_000
const link = (n: number, expiresAt = NOW + 600_000): SiwcLink => ({
  step: 'siwc',
  vmId: `vm-c-0${n}`,
  sessionId: `session-${n}`,
  state: `state-${n}`,
  authUrl: `https://auth.example.invalid/${n}`,
  expiresAt,
})
const callback = (state: string) =>
  `http://127.0.0.1:1455/auth/callback?code=code-${state}&state=${state}&client_id=app_1`

const empty = {
  id: 'vm-c-01',
  name: '空槽一',
  platform: 'openai',
  has_token: false,
  schedulable: false,
  schedule_state: 'unschedulable',
  unschedulable_reason: 'no_credential',
  can_import_credential: true,
} as Vm
const signedIn = {
  ...empty,
  id: 'vm-c-02',
  name: '已上号',
  email: 'siwc@example.invalid',
  credential_mode: 'siwc',
  siwc: {
    email: 'siwc@example.invalid',
    expires_at: NOW + 3_600_000,
    refreshed_at: '2027-01-15T08:00:00.000Z',
    refresh_error: null,
  },
} as Vm
const ended = {
  ...signedIn,
  siwc: { ...signedIn.siwc, refresh_error: 'reauth_required' },
} as Vm
const paired: Vm = {
  ...signedIn,
  use_siwc: true,
  has_token: true,
  has_refresh: true,
  schedulable: true,
  schedule_state: 'on',
  availability_state: 'available',
  unschedulable_reason: null,
}

beforeEach(() => void vi.mocked(api).mockReset())

function render(node: React.ReactNode, vms: Vm[] = []) {
  const client = new QueryClient()
  client.setQueryData(dashboardQueryOptions().queryKey, { vms } as never)
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  )
}

describe('批量回调地址匹配', () => {
  it('按 state 对应，乱序也能对上', () => {
    const lines = matchSiwcCallbacks(
      `${callback('state-2')}\n\n  ${callback('state-1')}  `,
      [link(1), link(2)],
      NOW
    )
    expect(lines.map((line) => line.link?.vmId)).toEqual(['vm-c-02', 'vm-c-01'])
  })

  it('重复、过期、对不上和不完整的行各自报错，不影响其他行', () => {
    const lines = matchSiwcCallbacks(
      [
        callback('state-1'),
        callback('state-1'),
        callback('state-2'),
        callback('state-9'),
        'code-only',
        callback('state-3').replace('127.0.0.1', 'localhost'),
        callback('state-3'),
      ].join('\n'),
      [link(1), link(2, NOW), link(3)],
      NOW
    )
    expect(lines.map((line) => line.issue ?? line.link?.vmId)).toEqual([
      'vm-c-01',
      '重复',
      'vm-c-02 的链接已过期，请重新生成',
      '没有对应的授权链接',
      '不是完整的回调地址',
      '不是完整的回调地址',
      'vm-c-03',
    ])
  })
})

describe('批量提交', () => {
  it('一台失败不影响其他台，只有服务不可用时能原样重试', async () => {
    vi.mocked(api).mockImplementation(async (path) => {
      if (String(path).includes('vm-c-02'))
        throw new ApiError('授权被拒绝', 400, 'siwc_rejected')
      if (String(path).includes('vm-c-03'))
        throw new ApiError('稍后重试', 502, 'siwc_unavailable')
      return {}
    })
    const links = [link(1), link(2), link(3), link(4)]
    const rows: Record<string, SiwcRow> = {}
    const results = await submitSiwcCallbacks(
      links.map((item) => ({ link: item, text: callback(item.state) })),
      (id, row) => (rows[id] = row)
    )
    expect(rows).toEqual({
      'vm-c-01': { pendingCodex: true },
      'vm-c-02': { pendingCodex: false, link: undefined, error: '授权被拒绝' },
      'vm-c-03': { pendingCodex: false, link: links[2], error: '稍后重试' },
      'vm-c-04': { pendingCodex: true },
    })
    expect(results.filter((r) => r.link).map((r) => r.text)).toEqual([
      callback('state-3'),
    ])
    expect(api).toHaveBeenCalledTimes(4)
    expect(vi.mocked(api).mock.calls[0]).toEqual([
      '/api/panel/vms/vm-c-01/oauth/exchange-code',
      {
        method: 'POST',
        body: JSON.stringify({
          session_id: 'session-1',
          code: callback('state-1'),
          flavor: 'siwc',
        }),
      },
    ])
  })

  it('应用名留空时用默认值', async () => {
    vi.mocked(api).mockResolvedValue({
      auth_url: 'https://auth.example.invalid',
      session_id: 's',
      state: 't',
      expires_at: NOW,
    })
    await generateSiwcLink('vm-c-01', '  ')
    expect(vi.mocked(api).mock.calls[0][1]?.body).toBe(
      JSON.stringify({ flavor: 'siwc', agent_name: 'vm2api' })
    )
  })

  it('列出可继续授权的 GPT 槽，未绑出口的不能生成链接', () => {
    const html = render(<SiwcBatch />, [
      empty,
      signedIn,
      { ...empty, id: 'vm-c-03', name: '有凭证', has_token: true } as Vm,
      { ...empty, id: 'vm-04', name: 'Claude 槽', platform: 'anthropic' } as Vm,
      {
        ...empty,
        id: 'vm-c-05',
        name: '没出口',
        can_import_credential: false,
      } as Vm,
    ])
    expect(html).toContain('空槽一')
    expect(html).toContain('没出口')
    expect(html).toContain('未绑出口')
    expect(html.match(/生成链接/g)).toHaveLength(1 + 1) // 标题一次，按钮一次
    expect(html).toContain('继续 Codex OAuth')
    expect(html).toContain('siwc@example.invalid')
    for (const name of ['有凭证', 'Claude 槽']) expect(html).not.toContain(name)
  })
})

describe('SIWC 槽的标识', () => {
  it('不是空槽，也不是可用账号', () => {
    expect(vmHasAccount(signedIn)).toBe(true)
    expect(vmHasAccount(empty)).toBe(false)
    expect(slotUnboundLabel({ siwc: signedIn.siwc })).toBe('未绑定邮箱')
    expect(availabilityStateOf(signedIn)).toBe('unavailable')
    // 后端判定字段再乐观，也不能显示成可用。
    expect(
      availabilityStateOf({ ...signedIn, availability_state: 'available' })
    ).toBe('unavailable')
    expect(accountUsable(signedIn)).toBe(false)
    expect(needsAttention(signedIn)).toBe(false)
    expect(needsAttention(ended)).toBe(true)
  })

  it('状态、类型和操作', () => {
    for (const status of [accountStatus, poolStatus]) {
      expect(status(signedIn).text).toBe('SIWC · 待完成 Codex OAuth')
      expect(status(ended)).toMatchObject({ key: 'bad', cls: 'bad' })
    }
    expect(credentialStatus(signedIn).text).toBe('有效')
    expect(credentialStatus(ended).text).toBe('需重新授权 SIWC')
    expect(credTypeLabel(credTypeOf(signedIn))).toBe('SIWC')
    expect(credTypeFromMode('siwc')).toBe('siwc')
    expect(credEndpointOf(signedIn)).toBe('siwc')
    expect(canRefreshCredential(signedIn)).toBe(true)
    expect(vmSchedulableProps(signedIn)).toMatchObject({
      disabled: true,
      schedulable: false,
      unschedulableText: '完成 Codex OAuth 后可开启调度',
    })
    expect(slotQuota(signedIn, NOW)).toMatchObject({ kind: 'text' })
    expect(slotAction(signedIn)).toEqual({
      kind: 'reauth',
      label: '继续 Codex OAuth',
    })
    expect(slotAction(ended)).toEqual({ kind: 'reauth', label: '重新授权' })
  })

  it('面板显示账号和刷新按钮，收起其他添加方式', () => {
    const html = render(<CodexCredentialPanel vm={signedIn} />)
    expect(html).toContain('SIWC · 待完成 Codex OAuth')
    expect(html).toContain('siwc@example.invalid')
    expect(html).toContain('刷新凭证')
    expect(html).toContain('继续 Codex OAuth')
    expect(render(<CodexCredentialPanel vm={ended} />)).not.toContain(
      '继续 Codex OAuth'
    )
    expect(html).toContain('ChatGPT 设置')
    expect(html).not.toContain('role="tab"')
    expect(render(<CodexCredentialPanel vm={empty} />)).toContain('SIWC')
  })
})

it('第二步只接受 Codex 完整回调，生成链接与换票都绑定 SIWC', async () => {
  vi.mocked(api).mockResolvedValue({
    auth_url: 'https://auth.example.invalid',
    session_id: 'session-2',
    state: 'state-2',
    expires_at: NOW + 600_000,
  })
  const next = await generateSiwcLink('vm-c-02', 'ignored', 'codex')
  const auth = { flavor: 'codex', use_siwc: true }
  expect(JSON.parse(String(vi.mocked(api).mock.calls[0][1]?.body))).toEqual(
    auth
  )
  const url = 'http://localhost:1455/auth/callback?code=two&state=state-2'
  const lines = matchSiwcCallbacks(
    [callback('state-2'), url, callback('state-1')].join(' '),
    [link(1), next],
    NOW
  )
  expect(lines.map((l) => l.link?.step)).toEqual([undefined, 'codex', 'siwc'])
  const results = await submitSiwcCallbacks(
    [{ text: url, link: next }],
    vi.fn()
  )
  expect(results[0].done).toBe(true)
  expect(JSON.parse(String(vi.mocked(api).mock.calls[1][1]?.body))).toEqual({
    session_id: 'session-2',
    code: url,
    ...auth,
  })
})

it('双授权完成后恢复 Codex 调度与额度，SIWC 单独失效不影响 Codex', () => {
  expect(availabilityStateOf(paired)).toBe('available')
  expect(accountUsable(paired)).toBe(true)
  expect(vmSchedulableProps(paired)).toMatchObject({
    disabled: false,
    schedulable: true,
  })
  expect(slotAction(paired)).toEqual({ kind: 'switch' })
  expect(slotQuota(paired, NOW).kind).toBe('readings')
  const html = render(<CodexCredentialPanel vm={paired} />)
  expect(html).toContain('已完成双授权')
  expect(html).toContain('重新授权 Codex OAuth')
  expect(html).not.toContain('继续 Codex OAuth')
  const failed = { ...paired, siwc: ended.siwc }
  expect(accountUsable(failed)).toBe(true)
  expect(slotQuota(failed, NOW).kind).toBe('readings')
  expect(slotAction(failed)).toEqual({ kind: 'reauth', label: '重新授权 SIWC' })
  expect(render(<CodexCredentialPanel vm={failed} />)).toContain(
    '刷新 Codex OAuth'
  )
})

it.each([
  [ended.siwc, undefined, '需重新授权 SIWC'],
  [paired.siwc, 'oauth_revoked', '需重新授权 OAuth'],
  [ended.siwc, 'oauth_revoked', '需重新授权 SIWC\\OAuth'],
] as const)('列表、详情和授权面板一致显示 $2', (siwc, error, text) => {
  const vm: Vm = {
    ...paired,
    siwc,
    refresh_error: error,
    schedule_state: error ? 'unschedulable' : 'on',
    availability_state: error ? 'unavailable' : 'available',
    unschedulable_reason: error,
  }
  expect(slotReason(vm, NOW)).toBe(text)
  expect(accountStatus(vm).text).toBe(text)
  expect(slotAction(vm).kind).toBe('reauth')
  const html = render(<CodexCredentialPanel vm={vm} />)
  expect(html).toContain(text)
  expect(html).not.toContain('已完成双授权')
})

it.each([
  { refresh_error: 'oauth_revoked' },
  { unschedulable_reason: 'oauth_invalid_grant' },
  { unavailable_reasons: ['auth_dead'] },
  { has_token: false, has_refresh: false },
])('已配对的 OAuth 失效时提示重新授权 %j', (state) => {
  const vm = { ...paired, ...state }
  expect(slotReason(vm, NOW)).toBe('需重新授权 OAuth')
  expect(slotAction(vm)).toEqual({ kind: 'reauth', label: '重新授权 OAuth' })
})

it.each(['reauth', 'verify_account'])('区分健康检查要求的操作 %s', (action) => {
  const vm: Vm = {
    ...paired,
    health_mode: 'enforce',
    health_verdict: {
      credential: { kind: 'needs_user_action', action },
      capacity: [],
      path: { kind: 'ok' },
      schedulability: { kind: 'blocked' },
      findings: [],
    },
  }
  expect(slotReason(vm, NOW)).toBe(
    action === 'reauth' ? '需重新授权 OAuth' : '需验证账号'
  )
})

it('首次配对、临时刷新失败、可续期和代理故障均不算掉授权', () => {
  for (const vm of [
    signedIn,
    { ...paired, siwc: { refresh_error: 'unavailable' as const } },
    {
      ...paired,
      expires_at: '2020-01-01T00:00:00Z',
      refresh_error: 'refresh_failed',
    },
    {
      ...paired,
      schedule_state: 'unschedulable' as const,
      unschedulable_reason: 'proxy_required',
    },
  ]) {
    expect(slotReason(vm, NOW)).not.toContain('需重新授权')
    expect(render(<CodexCredentialPanel vm={vm} />)).not.toContain('需重新授权')
  }
})
