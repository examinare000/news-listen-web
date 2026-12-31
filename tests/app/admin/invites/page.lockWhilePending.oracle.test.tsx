// 招待の作成の送信中の無効化（cq-026 C7「作成の要求が未解決の間は作成ボタンと入力欄を無効」。検査 ID W14-B）。
// page.inputsDisabled.oracle.test.tsx は送信の直後の 1 時点を、クリックで送った要求について見る。
// ここでは入力欄 3 つと作成ボタンを、時間が経った後・Enter と form の submit で送った要求・2 件目以降の要求でも見る。
// 時刻は fake timer で進める。userEvent と waitFor が止まらないように shouldAdvanceTime を併せて使う
// （ここで見るのは「無効のまま」だけなので、実時間の分だけ時刻が余計に進んでも結果は変わらない）。
//
// 検出しない形:
// - 送信から 1 時間より後に有効へ戻る形。登録順で 21 個目以降の timer で一瞬だけ戻り、また無効になる形。
// - timer と失効後の一覧の取り直し以外のきっかけで戻る形（送信中の focus・pointer の操作、失効の取り消しや失敗、
//   一覧の取り直しの失敗、window や document のイベントなど）。
// - 5 件目以降の要求。下に挙げた以外の入力値の組（最大使用回数が 100 を超えるときだけ戻る形など）や、
//   一覧が 2 件以上のときだけ戻る形。
// - 大きい値・入力の誤りの後・失効の 3 つは、ボタンのクリックで送る 1 件目だけを見る（互いの組み合わせも見ない）。
// - 作成の form に後から足した入力欄。readOnly や aria-disabled だけで操作を止める形は、無効と数えずに落とす。
// - 決着の後の状態（次を送る前提としてボタンが有効に戻るのを待つだけ）。2 回目の不送信は page.oracle.test.tsx が持つ。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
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
const ONE_HOUR = 60 * 60 * 1000
const MAX_TIMER_STEPS = 20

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
let running: Promise<void> | undefined

// 時間切れになっても test の本体は止まらず走り続け、screen と pending を通して次の test の画面を操作する。
// 本体を覚えておき、後始末で終わりまで待ってから次の test へ進む。
const tracked =
  <A extends unknown[]>(body: (...args: A) => Promise<void>) =>
  (...args: A) =>
    (running = body(...args))

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  gw = createGatewayDouble()
  holder.gw = gw
  pending = []
  gw.respondWith(
    'POST',
    INVITES_PATH,
    () =>
      new Promise((resolve, reject) => {
        pending.push({ resolve, reject })
      }),
  )
})

afterEach(async () => {
  // 本体の失敗はその test の結果として報告済みなので、ここでは終わりだけを待つ。
  await running?.catch(() => {})
  running = undefined
  cleanup()
  for (const deferred of pending) deferred.resolve({ ok: false, failure: { kind: 'network' } })
  pending = []
  vi.useRealTimers()
})

const FIELDS = [
  { role: 'textbox', name: 'メモ' },
  { role: 'spinbutton', name: '最大使用回数' },
  { role: 'spinbutton', name: '有効期限（日数）' },
] as const

const field = ({ role, name }: (typeof FIELDS)[number]) => screen.getByRole(role, { name })

function createForm(): HTMLFormElement {
  const form = field(FIELDS[0]).closest('form')
  if (form === null) throw new Error('作成の form が無い')
  return form
}

// 送信中の文言は条件が定めないので、作成の form の中のボタンとして引く。
const createButton = () => within(createForm()).getByRole('button')

function expectLocked(when: string) {
  for (const target of FIELDS) {
    expect(field(target), `${when}: ${target.name} が無効でない`).toBeDisabled()
  }
  expect(createButton(), `${when}: 作成ボタンが無効でない`).toBeDisabled()
}

/** 要求が未解決のまま、登録された timer を 1 つずつ発火させて毎回見て、最後に 1 時間先も見る。 */
async function expectLockedWhilePending(request: string) {
  expectLocked(`${request}の直後`)
  for (let step = 1; step <= MAX_TIMER_STEPS && vi.getTimerCount() > 0; step += 1) {
    await act(() => vi.advanceTimersToNextTimerAsync())
    expectLocked(`${request}の後の ${step} 個目の timer`)
  }
  await act(() => vi.advanceTimersByTimeAsync(ONE_HOUR))
  expectLocked(`${request}の 1 時間後`)
}

const ENTRIES: ReadonlyArray<readonly [string, (user: UserEvent) => Promise<void>]> = [
  ['作成ボタンのクリック', (user) => user.click(createButton())],
  ...FIELDS.map(
    (target) =>
      [
        `${target.name}の欄で Enter`,
        async (user: UserEvent) => {
          await user.click(field(target))
          await user.keyboard('{Enter}')
        },
      ] as const,
  ),
  [
    'form の submit',
    () => {
      fireEvent.submit(createForm())
      return Promise.resolve()
    },
  ],
]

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

type Settlement = readonly [string, (deferred: Deferred) => void]

const SUCCESS: Settlement = ['成功', (d) => d.resolve({ ok: true, value: RECEIPT })]
const FAILURE: Settlement = ['失敗 Result', (d) => d.resolve({ ok: false, failure: { kind: 'network' } })]
const REJECTION: Settlement = ['reject', (d) => d.reject(new Error('boom'))]

// 決着の 3 形を順に回し、どの形の直後の要求も 2 件目として見る。
const HISTORIES = [
  [SUCCESS, FAILURE, REJECTION],
  [FAILURE, REJECTION, SUCCESS],
  [REJECTION, SUCCESS, FAILURE],
].map((settlements) => [settlements.map(([name]) => name).join(' → '), settlements] as const)

async function renderPage(invites: ReadonlyArray<typeof EXISTING_INVITE>) {
  gw.respond('GET', INVITES_PATH, { ok: true, value: { invites } })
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
  for (const invite of invites) await screen.findByRole('button', { name: `${invite.note} を失効` })
}

async function fill(user: UserEvent, values: ReadonlyArray<string | null>) {
  for (const [index, value] of values.entries()) {
    if (value === null) continue
    await user.clear(field(FIELDS[index]))
    await user.type(field(FIELDS[index]), value)
  }
}

describe.each(INPUTS)('cq-026 C7 W14-B 招待の作成（%s）', (_inputs, values, invites) => {
  describe.each(ENTRIES)('%sで送る', (_entry, send) => {
    test.each(HISTORIES)(
      'cq-026 C7 W14-B: 1〜4 件目の要求は、未解決の間は時間が経っても欄とボタンが無効（決着は %s の順）',
      tracked(async (_history: string, settlements: ReadonlyArray<Settlement>) => {
        const user = userEvent.setup({ delay: null, advanceTimers: vi.advanceTimersByTime })
        await renderPage(invites)

        for (let index = 0; index <= settlements.length; index += 1) {
          if (index > 0) {
            settlements[index - 1][1](pending[index - 1])
            await waitFor(() => expect(createButton()).toBeEnabled())
          }
          await fill(user, values)
          await send(user)
          await waitFor(() => expect(pending).toHaveLength(index + 1))

          await expectLockedWhilePending(`${index + 1} 件目`)
        }
      }),
    )
  })
})

// 上の組み合わせの外の状況。どれもボタンのクリックで 1 件送る。
describe('cq-026 C7 W14-B 招待の作成（値と送信の前後の操作）', () => {
  const setUp = () => userEvent.setup({ delay: null, advanceTimers: vi.advanceTimersByTime })

  async function sendByClick(user: UserEvent) {
    await user.click(createButton())
    await waitFor(() => expect(pending).toHaveLength(1))
  }

  test('cq-026 C7 W14-B: 大きい値を入れた要求でも、未解決の間は欄とボタンが無効', tracked(async () => {
    const user = setUp()
    await renderPage([])
    await fill(user, ['for carol', '100', '365'])
    await sendByClick(user)

    await expectLockedWhilePending('大きい値の要求')
  }))

  test.each([
    ['最大使用回数', FIELDS[1], '1'],
    ['有効期限（日数）', FIELDS[2], ''],
  ])(
    'cq-026 C7 W14-B: %s の入力の誤りを 1 回出した後の要求でも、未解決の間は欄とボタンが無効',
    tracked(async (_name: string, target: (typeof FIELDS)[number], valid: string) => {
      const user = setUp()
      await renderPage([])
      // クリックは欄の min=1 の検証で止まるので、誤りは form の submit で起こす。
      fireEvent.change(field(target), { target: { value: '0' } })
      fireEvent.submit(createForm())
      expect(pending).toHaveLength(0)
      fireEvent.change(field(target), { target: { value: valid } })
      await sendByClick(user)

      await expectLockedWhilePending('誤りの後の要求')
    }),
  )

  test('cq-026 C7 W14-B: 未解決の間に招待を失効させて一覧を取り直しても、欄とボタンは無効', tracked(async () => {
    const user = setUp()
    await renderPage([EXISTING_INVITE])
    await sendByClick(user)

    const revoke = screen.getByRole('button', { name: `${EXISTING_INVITE.note} を失効` })
    // 送信中は失効も始められなくする作りなら、このきっかけは起こらない。
    if (!revoke.matches(':disabled')) {
      gw.respond('DELETE', `${INVITES_PATH}/${EXISTING_INVITE.id}`, { ok: true, value: undefined })
      gw.respond('GET', INVITES_PATH, { ok: true, value: { invites: [{ ...EXISTING_INVITE, status: 'revoked' }] } })
      await user.click(revoke)
      await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '確認' }))
      // 取り直した一覧が画面に反映されると、失効のボタンが消える。
      await waitFor(() => expect(revoke).not.toBeInTheDocument())
    }

    await expectLockedWhilePending('失効の操作')
  }))
})
