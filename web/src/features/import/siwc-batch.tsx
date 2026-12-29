import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { Check } from 'lucide-react'
import { toast } from 'sonner'
import { isCodexVm, vmHasAccount, pendingCodex } from '@/lib/vm-kind'
import { useNow } from '@/hooks/use-now'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { NodeChip } from '@/features/vm/node-chip'
import { vmsListQueryOptions } from '@/features/vm/queries'
import {
  errorText,
  generateSiwcLink,
  matchSiwcCallbacks,
  SIWC_AGENT_NAME,
  type SiwcRow,
  submitSiwcCallbacks,
} from '@/features/vm/siwc'
import { SiwcLinkActions } from '@/features/vm/siwc-panel'

function canSignIn(vm: Vm): boolean {
  if (vm.can_import_credential != null) return vm.can_import_credential
  return Boolean(vm.proxy?.host || vm.proxy_id)
}

/** 空槽从 SIWC 开始，已有 SIWC 的槽继续 Codex OAuth。 */
export function SiwcBatch() {
  const qc = useQueryClient()
  const dash = useQuery(dashboardQueryOptions())
  const now = useNow(1000)
  const [agentName, setAgentName] = useState(SIWC_AGENT_NAME)
  const [rows, setRows] = useState<Record<string, SiwcRow>>({})
  const [text, setText] = useState('')
  const [submitting, setSubmitting] = useState(false)

  // 本页处理过的槽上号后不再是空槽，仍留在列表里显示结果。
  const vms = (dash.data?.vms || []).filter(
    (vm) =>
      rows[vm.id] ||
      (isCodexVm(vm) && !vm.gemini && (!vmHasAccount(vm) || pendingCodex(vm)))
  )
  const links = Object.values(rows).flatMap((row) => row.link ?? [])
  const lines = matchSiwcCallbacks(text, links, now)
  const ready = lines.flatMap((line) => (line.link ? [line] : []))
  const issues = lines.filter((line) => line.issue)

  const patch = (id: string, row: SiwcRow) =>
    setRows((current) => ({ ...current, [id]: row }))

  async function generate(vm: Vm) {
    const id = vm.id
    const codex =
      (rows[id]?.pendingCodex ?? pendingCodex(vm)) &&
      vm.siwc?.refresh_error !== 'reauth_required'
    patch(id, { busy: true, pendingCodex: codex })
    try {
      patch(id, {
        pendingCodex: codex,
        link: await generateSiwcLink(id, agentName, codex ? 'codex' : 'siwc'),
      })
    } catch (error) {
      patch(id, { pendingCodex: codex, error: errorText(error) })
    }
  }

  async function submit() {
    setSubmitting(true)
    const results = await submitSiwcCallbacks(ready, patch)
    // 能原样重试的和没对上的行留在输入框里。
    const spent = new Set(results.filter((r) => !r.link).map((r) => r.text))
    setText((current) =>
      current
        .split(/\s+/)
        .filter((line) => line && !spent.has(line))
        .join('\n')
    )
    setSubmitting(false)
    const done = results.filter((r) => r.done).length
    const pending = results.filter((r) => r.pendingCodex && !r.error).length
    const failed = results.length - done - pending
    if (pending) toast.success(`${pending} 台已完成 SIWC，请继续 Codex OAuth`)
    if (done) toast.success(`${done} 台已完成双授权`)
    if (failed) toast.error(`${failed} 台没有完成，原因见列表`)
    await Promise.all([
      qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
      qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
    ])
  }

  return (
    <div className='max-w-3xl space-y-6'>
      <p className='text-sm text-muted-foreground'>
        每台槽先授权 SIWC，再用同一账号完成 Codex
        OAuth。两步完成后才能参与调度。
      </p>
      <div className='max-w-xs space-y-1'>
        <Label htmlFor='siwc-batch-agent'>应用名</Label>
        <Input
          id='siwc-batch-agent'
          value={agentName}
          maxLength={128}
          onChange={(event) => setAgentName(event.target.value)}
          placeholder={SIWC_AGENT_NAME}
        />
      </div>

      <section aria-labelledby='siwc-batch-slots' className='space-y-2'>
        <h2 id='siwc-batch-slots' className='text-sm font-semibold'>
          1. 逐台生成链接并登录
        </h2>
        <p className='text-xs text-muted-foreground'>
          链接 10 分钟内有效，用到哪台再生成哪台。每台登录不同的 ChatGPT 账号。
        </p>
        {vms.length ? (
          <ul className='max-h-[28rem] divide-y overflow-y-auto rounded-lg border'>
            {vms.map((vm) => (
              <SlotRow
                key={vm.id}
                vm={vm}
                row={rows[vm.id] ?? {}}
                disabled={submitting}
                onGenerate={() => void generate(vm)}
              />
            ))}
          </ul>
        ) : (
          <p className='rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground'>
            {dash.isPending
              ? '正在读取槽位…'
              : dash.error
                ? `读取槽位失败：${dash.error.message}`
                : '没有待授权的 GPT 槽，可在“上线一台”里新建。'}
          </p>
        )}
      </section>

      <section aria-labelledby='siwc-batch-callbacks' className='space-y-2'>
        <h2 id='siwc-batch-callbacks' className='text-sm font-semibold'>
          2. 粘贴回调地址
        </h2>
        <Label
          htmlFor='siwc-batch-text'
          className='text-xs font-normal text-muted-foreground'
        >
          授权后浏览器会打不开页面，把地址栏里的完整地址粘贴到这里。每行一个，顺序不限。
        </Label>
        <Textarea
          id='siwc-batch-text'
          rows={5}
          value={text}
          disabled={submitting}
          onChange={(event) => setText(event.target.value)}
          placeholder='http://127.0.0.1:1455/auth/callback?code=...&state=...&client_id=...'
        />
        {lines.length ? (
          <ul className='space-y-0.5 text-xs' aria-live='polite'>
            {ready.length ? (
              <li>已对应：{ready.map((line) => line.link.vmId).join('、')}</li>
            ) : null}
            {issues.map((line, index) => (
              <li key={index} className='text-[color:var(--status-bad)]'>
                第 {lines.indexOf(line) + 1} 个：{line.issue}
              </li>
            ))}
          </ul>
        ) : null}
        <Button
          size='sm'
          disabled={!ready.length || submitting}
          loading={submitting}
          onClick={() => void submit()}
        >
          {ready.length ? `完成 ${ready.length} 台授权` : '完成授权'}
        </Button>
      </section>
    </div>
  )
}

function SlotRow({
  vm,
  row,
  disabled,
  onGenerate,
}: {
  vm: Vm
  row: SiwcRow
  disabled: boolean
  onGenerate: () => void
}) {
  const allowed = canSignIn(vm)
  const second = row.pendingCodex ?? pendingCodex(vm)
  const reauth = vm.siwc?.refresh_error === 'reauth_required'
  return (
    <li className='space-y-2 px-3 py-2.5'>
      <div className='flex flex-wrap items-center gap-2'>
        <span className='text-sm font-medium'>{vm.name || vm.id}</span>
        <NodeChip nodeId={vm.node_id} />
        {vm.siwc?.email ? (
          <span className='text-xs break-all'>{vm.siwc.email}</span>
        ) : null}
        <div className='ms-auto'>
          {row.done || vm.use_siwc ? (
            <span className='inline-flex items-center gap-1 text-xs text-[color:var(--status-ok)]'>
              <Check className='size-3.5' aria-hidden='true' />
              已完成双授权
            </span>
          ) : allowed ? (
            <Button
              size='sm'
              variant={row.link ? 'ghost' : 'outline'}
              disabled={disabled || row.busy}
              loading={row.busy}
              onClick={onGenerate}
            >
              {row.link || row.error
                ? '重新生成'
                : reauth
                  ? '重新授权 SIWC'
                  : second
                    ? '继续 Codex OAuth'
                    : '生成链接'}
            </Button>
          ) : (
            <span className='text-xs text-muted-foreground'>未绑出口</span>
          )}
        </div>
      </div>
      {row.link ? (
        <div className='flex flex-wrap items-center gap-2 text-xs'>
          {row.link.step === 'codex' ? '2 · Codex OAuth' : '1 · SIWC'}
          <SiwcLinkActions link={row.link} />
        </div>
      ) : null}
      {row.error ? (
        <p className='text-xs text-[color:var(--status-bad)]'>{row.error}</p>
      ) : null}
    </li>
  )
}
