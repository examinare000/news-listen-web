// 招待の作成中の入力欄の無効化（cq-026 C7「作成の送信中はボタンと入力欄を無効」の入力欄の側。検査 ID W12-01）。
// ボタンの無効と 2 回目の不送信は page.oracle.test.tsx が持つので、ここでは作成の form の入力欄 3 つだけを見る。
// 欄は役割とアクセシブル名で都度引き、無効は toBeDisabled() で見る（disabled の付け方や state の持ち方は固定しない）。
//
// 検出しない形:
// - 作成の form に後から足した入力欄（FIELDS に列挙した欄だけを見る）。
// - 送信中の一部の時点だけ欄が有効に戻る崩れ（POST が未解決の時点を 1 回見る。成功後の一覧の再取得中は見ない）。
// - readOnly や aria-disabled だけで操作を止める形は、無効と数えずに落とす。
// - API の失敗の種類によって決着の後も無効のまま残る形（失敗は network と reject だけ。条件の「作成の送信中」の外）。
// - 作成ボタンのクリック以外の入口（Enter・submit の直接発火）から送ったときの無効化。
import { describe, test, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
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

const FIELDS = [
  { role: 'textbox', name: 'メモ' },
  { role: 'spinbutton', name: '最大使用回数' },
  { role: 'spinbutton', name: '有効期限（日数）' },
] as const

const field = ({ role, name }: (typeof FIELDS)[number]) => screen.getByRole(role, { name })

function expectAllFields(state: 'disabled' | 'enabled') {
  for (const target of FIELDS) {
    const assertion = expect(field(target), `${target.name} が ${state} でない`)
    if (state === 'disabled') assertion.toBeDisabled()
    else assertion.toBeEnabled()
  }
}

const EXISTING_INVITE = {
  id: 'inv1',
  note: 'for alice',
  created_by: 'admin',
  max_uses: 1,
  use_count: 0,
  used_by: [],
  expires_at: null,
  revoked_at: null,
  created_at: '2026-07-01T00:00:00Z',
  status: 'active',
}

// 値は FIELDS と同じ順。null は既定値のまま触らない。末尾は送信の前から一覧に在る招待。
const INPUTS: ReadonlyArray<readonly [string, ReadonlyArray<string | null>, ReadonlyArray<typeof EXISTING_INVITE>]> = [
  ['全欄が既定値・一覧が空', [null, null, null], []],
  ['全欄を入力・一覧に 1 件', ['for bob', '3', '7'], [EXISTING_INVITE]],
]

const SETTLEMENTS: ReadonlyArray<readonly [string, (deferred: Deferred) => void]> = [
  ['成功で解決', (d) => d.resolve({ ok: true, value: RECEIPT })],
  ['失敗 Result', (d) => d.resolve({ ok: false, failure: { kind: 'network' } })],
  ['reject', (d) => d.reject(new Error('boom'))],
]

describe.each(INPUTS)('cq-026 C7 W12-01 招待の作成（%s）', (_inputs, values, invites) => {
  test.each(SETTLEMENTS)(
    'cq-026 C7 W12-01: 入力欄は未解決の間は無効で、%s の後は有効に戻る',
    async (_name, settle) => {
      gw.respond('GET', INVITES_PATH, { ok: true, value: { invites } })
      await renderPage()
      for (const invite of invites) await screen.findByRole('button', { name: `${invite.note} を失効` })
      for (const [index, value] of values.entries()) {
        if (value === null) continue
        await userEvent.clear(field(FIELDS[index]))
        await userEvent.type(field(FIELDS[index]), value)
      }
      expectAllFields('enabled')

      await userEvent.click(screen.getByRole('button', { name: '招待コードを作成' }))
      await waitFor(() => expect(pending).toHaveLength(1))
      expectAllFields('disabled')

      settle(pending[0])
      await waitFor(() => expectAllFields('enabled'))

      // 決着の後の 2 回目の送信でも同じ。
      await userEvent.click(screen.getByRole('button', { name: '招待コードを作成' }))
      await waitFor(() => expect(pending).toHaveLength(2))
      expectAllFields('disabled')

      settle(pending[1])
      await waitFor(() => expectAllFields('enabled'))
    },
  )
})
