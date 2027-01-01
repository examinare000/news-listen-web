// 招待の作成の多重送信（cq-026 C7。web-slice-oracle-04 の分岐表 A: 入口 2 × 状態 4）。
// POST の回数は gateway double の記録で数える。「増えない」は、同じ記録器で 1 件目と解決後の 2 件目が出る対照と対にする。
//
// 見ない範囲: 保留中に form の submit イベントを直接送る経路は見ない。`handleCreate` に再入のガードが無く、
// 現物は POST を重ねて出す（2026-12-25 実測: 3 回の submit で 3 件）。production の考慮漏れとして web #223 にした
// （対応はリファクタ完了後）。このマスは決定 web-dec-245 で分母から外した。
import { describe, test, expect, beforeEach, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import AdminInvitesPage from '@/app/(app)/admin/invites/page'
import { ApiClientProvider } from '@/contexts/ApiClientProvider'
import { PreferencesProvider } from '@/contexts/PreferencesProvider'
import { ToastProvider } from '@/components/ui/Toast'
import type { KeyValueStore } from '@/lib/platform/keyValueStore'
import type { Result } from '@/lib/shared/result'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import { createGatewayDouble } from '../../../helpers/gatewayDouble'
import type { GatewayDouble } from '../../../helpers/gatewayDouble'

const holder = vi.hoisted(() => ({ gw: undefined as GatewayDouble | undefined }))
vi.mock('@/lib/api/gateway', () => ({ createGateway: () => holder.gw }))

vi.mock('@/contexts/AuthProvider', () => {
  const user = { username: 'admin', role: 'admin', displayName: 'Admin' }
  return { useAuth: () => ({ status: 'authenticated', user, session: { kind: 'authenticated', user } }) }
})

const INVITES_PATH = '/api/backend/admin/invites'
const RECEIPT = { id: 'inv2', code: 'CODE', invite_url: 'https://example.com/signup?invite=CODE' }

const memoryStore = (): KeyValueStore => {
  const data = new Map<string, string>()
  return {
    get: (key) => data.get(key) ?? null,
    set: (key, value) => {
      data.set(key, value)
      return true
    },
    remove: (key) => {
      data.delete(key)
    },
  }
}

interface Deferred {
  readonly resolve: (value: Result<unknown, ApiFailure>) => void
  readonly reject: (reason: unknown) => void
}

let gw: GatewayDouble
let pending: Deferred[]

const postCount = () => gw.calls.filter((c) => c.method === 'POST' && c.path === INVITES_PATH).length

async function renderPage() {
  render(
    <ApiClientProvider>
      <PreferencesProvider store={memoryStore()}>
        <ToastProvider>
          <AdminInvitesPage />
        </ToastProvider>
      </PreferencesProvider>
    </ApiClientProvider>,
  )
  await waitFor(() => expect(gw.calls.some((c) => c.method === 'GET' && c.path === INVITES_PATH)).toBe(true))
  // 作成中は文言が「作成中…」に変わるので、同じ要素を持ち続ける。
  const button = screen.getByRole('button', { name: '招待コードを作成' })
  const form = button.closest('form')
  if (form === null) throw new Error('作成の form が無い')
  return { button, form }
}

beforeEach(() => {
  gw = createGatewayDouble()
  holder.gw = gw
  pending = []
  gw.respond('GET', INVITES_PATH, { ok: true, value: { invites: [] } })
  gw.respondWith(
    'POST',
    INVITES_PATH,
    () =>
      new Promise((resolve, reject) => {
        pending.push({ resolve, reject })
      }),
  )
})

type Page = Awaited<ReturnType<typeof renderPage>>

const ENTRIES: ReadonlyArray<readonly [string, (page: Page) => Promise<void>]> = [
  ['作成ボタンのクリック', ({ button }) => userEvent.click(button)],
  [
    'form の submit',
    ({ form }) => {
      fireEvent.submit(form)
      return Promise.resolve()
    },
  ],
]

const SETTLEMENTS: ReadonlyArray<readonly [string, (deferred: Deferred) => void]> = [
  ['成功で解決', (d) => d.resolve({ ok: true, value: RECEIPT })],
  ['失敗 Result', (d) => d.resolve({ ok: false, failure: { kind: 'network' } })],
  ['reject', (d) => d.reject(new Error('boom'))],
]

describe('cq-026 C7 招待の作成ボタンのクリックの繰り返し', () => {
  test('cq-026 C7: 保留中にボタンを繰り返し押しても POST は 1 件のままで、ボタンは無効', async () => {
    const page = await renderPage()

    await userEvent.click(page.button)
    expect(postCount()).toBe(1)
    await userEvent.click(page.button)
    await userEvent.click(page.button)

    expect(postCount()).toBe(1)
    expect(page.button).toBeDisabled()
  })
})

describe.each(ENTRIES)('cq-026 C7 招待の%sの解決後', (_entry, send) => {
  test.each(SETTLEMENTS)('cq-026 C7: %s の後はボタンが有効に戻り、次の 1 回で 2 件目の POST が出る', async (_name, settle) => {
    const page = await renderPage()
    await send(page)
    expect(page.button).toBeDisabled()

    settle(pending[0])
    await waitFor(() => expect(page.button).toBeEnabled())
    expect(postCount()).toBe(1)
    await send(page)

    expect(postCount()).toBe(2)
  })
})
