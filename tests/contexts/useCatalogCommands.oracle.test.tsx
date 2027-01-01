// unstar の進行中の抑止は gateway ごとであること（cq-039 C7 = catalog:ctr-07。web-slice-oracle-05 の分岐表 A）。
// 実物の ApiClientProvider と hook を gateway ごとに 1 つずつ描き、DELETE は保留して gateway double の記録で数える。
//
// 検出しない形:
// - 1 つの hook のまま gateway が差し替わったとき（再描画をまたぐ切り替え）の抑止の持ち越し。
// - 解決した後の別の gateway との干渉（見るのは、両方が保留中に始まる組だけ）。
//
// 分類の理由: contexts の hook と ApiClientProvider を結合して検証する integration。
import React from 'react'
import { describe, expect, test } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { ApiClientProvider } from '@/contexts/ApiClientProvider'
import { useCatalogCommands } from '@/contexts/useCatalogCommands'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'
import { createGatewayDouble } from '../helpers/gatewayDouble'

const PATH = '/api/backend/articles/a1/star'
const DONE: Result<unknown, ApiFailure> = { ok: true, value: { status: 'unstarred', article_id: 'a1' } }

function mount() {
  const gateway = createGatewayDouble()
  let resolve!: (value: Result<unknown, ApiFailure>) => void
  let reject!: (reason: unknown) => void
  gateway.respondWith(
    'DELETE',
    PATH,
    () =>
      new Promise((res, rej) => {
        resolve = res
        reject = rej
      }),
  )
  const { result } = renderHook(() => useCatalogCommands(), {
    wrapper: ({ children }) => <ApiClientProvider gateway={gateway}>{children}</ApiClientProvider>,
  })
  return {
    unstar: () => result.current.unstarArticle('a1'),
    deletes: () => gateway.calls.filter((c) => c.method === 'DELETE' && c.path === PATH).length,
    resolve: (value: Result<unknown, ApiFailure>) => resolve(value),
    reject: (reason: unknown) => reject(reason),
  }
}

/** run の後、act の中で積まれた処理を流し切る。 */
function flushAct(run: () => void = () => undefined) {
  return act(() => {
    run()
    return Promise.resolve()
  })
}

describe('cq-039 C7 catalog:ctr-07 unstar の進行中の抑止', () => {
  test('cq-039 C7: 対照。同じ gateway の再操作は ignored で、DELETE は 1 回', async () => {
    const a = mount()

    const first = a.unstar()
    const second = a.unstar()
    await flushAct()

    expect(a.deletes()).toBe(1)
    await expect(second).resolves.toEqual({ kind: 'ignored' })
    await flushAct(() => a.resolve(DONE))
    await expect(first).resolves.toEqual({ ok: true, value: undefined })
  })

  test('cq-039 C7: 別の gateway の同じ ID は受け付け、各 gateway に DELETE が 1 回で、両方が成功', async () => {
    const a = mount()
    const b = mount()

    const first = a.unstar()
    const second = b.unstar()
    await flushAct()

    expect(a.deletes()).toBe(1)
    expect(b.deletes()).toBe(1)
    await flushAct(() => {
      b.resolve(DONE)
      a.resolve(DONE)
    })
    await expect(first).resolves.toEqual({ ok: true, value: undefined })
    await expect(second).resolves.toEqual({ ok: true, value: undefined })
  })

  test.each(['A', 'B'] as const)('cq-039 C7: 別の gateway の片方（%s）の失敗 Result は、他方の成功に影響しない', async (failingSide) => {
    const a = mount()
    const b = mount()
    const failure: ApiFailure = { kind: 'server', status: 503 }

    const results = { A: a.unstar(), B: b.unstar() }
    await flushAct()

    expect(a.deletes()).toBe(1)
    expect(b.deletes()).toBe(1)
    const [failing, other] = failingSide === 'A' ? [a, b] : [b, a]
    await flushAct(() => failing.resolve({ ok: false, failure }))
    await flushAct(() => other.resolve(DONE))
    await expect(results[failingSide]).resolves.toEqual({ ok: false, failure })
    await expect(results[failingSide === 'A' ? 'B' : 'A']).resolves.toEqual({ ok: true, value: undefined })
  })

  test.each(['A', 'B'] as const)('cq-039 C7: 別の gateway の片方（%s）の reject は、他方の成功に影響しない', async (failingSide) => {
    const a = mount()
    const b = mount()
    const error = new Error(`boom ${failingSide}`)

    const results = { A: a.unstar(), B: b.unstar() }
    // reject を受ける前に handler を付けて、unhandled にしない。
    const settled = { A: results.A.catch((e: unknown) => e), B: results.B.catch((e: unknown) => e) }
    await flushAct()

    expect(a.deletes()).toBe(1)
    expect(b.deletes()).toBe(1)
    const [failing, other] = failingSide === 'A' ? [a, b] : [b, a]
    await flushAct(() => failing.reject(error))
    await flushAct(() => other.resolve(DONE))
    await expect(settled[failingSide]).resolves.toBe(error)
    await expect(settled[failingSide === 'A' ? 'B' : 'A']).resolves.toEqual({ ok: true, value: undefined })
  })
})
