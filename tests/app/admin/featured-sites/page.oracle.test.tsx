// おすすめサイト画面の条件（web-slice-oracle-04）。
// - cq-028 C3（分岐表 B）: 一覧の読み込み中・並べ替えの保留中は作成ボタンが無効で、クリックと form の submit の
//   直後に POST が出ない。解決後は同じ操作で 1 件出る（同じ記録器の対照）。
// - cq-031 C7（分岐表 C）: 並べ替えの後の一覧の取り直しの回数、取り直した一覧の表示、失敗の文言が残ること。
// 呼出の記録は gateway double（全 request を記録してから応答する）。
import { describe, test, expect, beforeEach, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import AdminFeaturedSitesPage from '@/app/(app)/admin/featured-sites/page'
import { ApiClientProvider } from '@/contexts/ApiClientProvider'
import { PreferencesProvider } from '@/contexts/PreferencesProvider'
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

const SITES_PATH = '/api/backend/admin/featured-sites'
const REORDER_ERROR = '並び替えに失敗しました'

const site = (id: string, name: string, order: number) => ({
  id,
  name,
  url: `https://example.com/${id}`,
  thumbnail_url: null,
  description: null,
  order,
})
const INITIAL = [site('hn', 'Hacker News', 0), site('rss', 'RSS Feed', 1), site('third', 'Third Source', 2)]
// 取り直しで返す一覧。画面が手元で並べ替えても作れない内容にして、取り直した値の表示だと分かるようにする。
const RELOADED = [site('third', 'Third Source', 0), site('srv', 'Server Only', 1)]
const listOf = (sites: ReadonlyArray<unknown>): Result<unknown, ApiFailure> => ({ ok: true, value: { sites } })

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

function deferred() {
  let resolve: (value: Result<unknown, ApiFailure>) => void = () => undefined
  const promise = new Promise<Result<unknown, ApiFailure>>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

let gw: GatewayDouble

const count = (method: string) => gw.calls.filter((c) => c.method === method && c.path.startsWith(SITES_PATH)).length
const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))

function renderPage() {
  render(
    <ApiClientProvider>
      <PreferencesProvider store={memoryStore()}>
        <AdminFeaturedSitesPage />
      </PreferencesProvider>
    </ApiClientProvider>,
  )
  const add = screen.getByRole('button', { name: '追加' })
  const form = add.closest('form')
  if (form === null) throw new Error('作成の form が無い')
  return { add, form }
}

async function renderLoaded() {
  const page = renderPage()
  await flush()
  expect(screen.queryByText('Hacker News')).toBeInTheDocument()
  expect(page.add).toBeEnabled()
  return page
}

type Page = ReturnType<typeof renderPage>

function putHandler(handler: () => Promise<Result<unknown, ApiFailure>>): void {
  for (const { id } of INITIAL) gw.respondWith('PUT', `${SITES_PATH}/${id}`, handler)
}

/** 読み込み中・並べ替えの保留中の状態を作る。release はその状態を成功で解決し、後続の処理を流し切る。 */
const BUSY_STATES: ReadonlyArray<readonly [string, () => Promise<{ page: Page; release: () => Promise<void> }>]> = [
  [
    '一覧の読み込み中',
    () => {
      const list = deferred()
      gw.respondWith('GET', SITES_PATH, () => list.promise)
      const page = renderPage()
      return Promise.resolve({
        page,
        release: async () => {
          await act(async () => list.resolve(listOf(INITIAL)))
          expect(screen.queryByText('Hacker News')).toBeInTheDocument()
        },
      })
    },
  ],
  [
    '並べ替えの保留中',
    async () => {
      const put = deferred()
      putHandler(() => put.promise)
      const page = await renderLoaded()
      await userEvent.click(screen.getByRole('button', { name: 'RSS Feed を下へ移動' }))
      expect(count('PUT')).toBe(1)
      return {
        page,
        release: async () => {
          await act(async () => put.resolve({ ok: true, value: {} }))
          await flush()
          expect(count('GET')).toBe(2)
        },
      }
    },
  ],
]

// name と URL が空だと handler が送らずに戻るので、「送らない」が空振りにならないよう先に埋める。
// 打鍵の再現は見ないので change で入れる（userEvent.type は全体実行の負荷で 5 秒の timeout に当たった）。
function fillForm() {
  fireEvent.change(screen.getByLabelText('サイト名'), { target: { value: 'New Site' } })
  fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://new.example.com' } })
}

const SENDS: ReadonlyArray<readonly [string, (page: Page) => Promise<void>]> = [
  ['クリック', ({ add }) => userEvent.click(add)],
  [
    'form の submit',
    ({ form }) => {
      fireEvent.submit(form)
      return Promise.resolve()
    },
  ],
]

beforeEach(() => {
  gw = createGatewayDouble()
  holder.gw = gw
  gw.respond('GET', SITES_PATH, listOf(INITIAL))
  gw.respond('POST', SITES_PATH, { ok: true, value: {} })
})

describe.each(BUSY_STATES)('cq-028 C3 作成: %s', (_state, enter) => {
  test('cq-028 C3: 作成ボタンは無効', async () => {
    const { page } = await enter()

    expect(page.add).toBeDisabled()
  })

  test('cq-028 C3: 解決後は作成ボタンが有効に戻る', async () => {
    const { page, release } = await enter()

    await release()

    expect(page.add).toBeEnabled()
  })

  describe.each(SENDS)('cq-028 C3 %s', (_send, send) => {
    test('cq-028 C3: 直後に POST が 0 件', async () => {
      const { page } = await enter()
      fillForm()

      await send(page)
      await flush()

      expect(count('POST')).toBe(0)
    })

    test('cq-028 C3: 解決後は POST が 1 件出る', async () => {
      const { page, release } = await enter()
      fillForm()
      await release()
      expect(page.add).toBeEnabled()

      await send(page)
      await flush()

      expect(count('POST')).toBe(1)
    })
  })
})

interface Outcome {
  readonly name: string
  /** 失敗させる PUT の番号（0 始まり）。null は全部成功。 */
  readonly failAt: number | null
  readonly fail: () => Promise<Result<unknown, ApiFailure>>
}

const failureResult = () => Promise.resolve<Result<unknown, ApiFailure>>({ ok: false, failure: { kind: 'conflict' } })
const rejection = () => Promise.reject<Result<unknown, ApiFailure>>(new Error('boom'))

const OUTCOMES: ReadonlyArray<Outcome> = [
  { name: '初回の PUT の失敗 Result', failAt: 0, fail: failureResult },
  { name: '2 件目の PUT の失敗 Result', failAt: 1, fail: failureResult },
  { name: '初回の PUT の reject', failAt: 0, fail: rejection },
  { name: '2 件目の PUT の reject', failAt: 1, fail: rejection },
  // 初回と 2 件目の成功は同じ 1 回の操作で通る。失敗の側の「文言が出る」の対照。
  { name: '全部の PUT の成功', failAt: null, fail: failureResult },
]

const shownRows = () =>
  screen.getAllByRole('button', { name: /を下へ移動/ }).map((button) => button.getAttribute('aria-label'))

describe.each([
  ['up', 'RSS Feed を上へ移動'],
  ['down', 'RSS Feed を下へ移動'],
])('cq-031 C7 並べ替え %s', (_direction, moveButton) => {
  test.each(OUTCOMES)('cq-031 C7: $name の後は一覧を 1 回取り直して表示し、失敗の文言は失敗の時だけ残る', async (outcome) => {
    const reload = deferred()
    let gets = 0
    gw.respondWith('GET', SITES_PATH, () => {
      gets += 1
      return gets === 1 ? Promise.resolve(listOf(INITIAL)) : reload.promise
    })
    let puts = 0
    putHandler(() => {
      const index = puts
      puts += 1
      return index === outcome.failAt ? outcome.fail() : Promise.resolve({ ok: true, value: {} })
    })
    const page = await renderLoaded()

    await userEvent.click(screen.getByRole('button', { name: moveButton }))
    await flush()
    expect(count('GET')).toBe(2)
    expect(count('PUT')).toBe(outcome.failAt === null ? 2 : outcome.failAt + 1)
    // 取り直しの解決を後にして、取り直しの完了より前に出した文言が消される実装も見分ける。
    await act(async () => reload.resolve(listOf(RELOADED)))
    await flush()
    expect(page.add).toBeEnabled()

    expect(shownRows()).toEqual(['Third Source を下へ移動', 'Server Only を下へ移動'])
    expect(count('GET')).toBe(2)
    if (outcome.failAt === null) expect(screen.queryByText(REORDER_ERROR)).not.toBeInTheDocument()
    else expect(screen.queryByText(REORDER_ERROR)).toBeInTheDocument()
  })
})
