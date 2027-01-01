// 並べ替えの command の条件（cq-031 C1〜C5・C8、ctr-01/admin c・d。web-slice-oracle-04 の分岐表 C）。
// gateway の全 method は「記録してから型に合う値を返す」ので、呼出を握りつぶす実装でも記録に残る。
//
// 分類の理由: commands.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createAdminCommands } from '@/lib/admin/application/commands'
import type { AdminGateway, FeaturedSiteWrite } from '@/lib/admin/application/ports'
import type { FeaturedSiteRow } from '@/lib/admin/application/readModels'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

type Direction = 'up' | 'down'
type Call = { readonly name: string; readonly args: ReadonlyArray<unknown> }
type VoidResult = Result<void, ApiFailure>

const OK: VoidResult = { ok: true, value: undefined }
const CONFLICT: VoidResult = { ok: false, failure: { kind: 'conflict' } }
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** respond は updateFeaturedSite の index 番目（0 始まり）の応答を決める。 */
function harness(respond: (index: number) => Promise<VoidResult> = () => Promise.resolve(OK)) {
  const calls: Call[] = []
  const record = <T>(name: string, args: ReadonlyArray<unknown>, value: T): Promise<T> => {
    calls.push({ name, args })
    return Promise.resolve(value)
  }
  let puts = 0
  const gateway: AdminGateway = {
    listUsers: (...args) => record('listUsers', args, { ok: true, value: [] }),
    createUser: (...args) => record('createUser', args, OK),
    updateUser: (...args) => record('updateUser', args, OK),
    deleteUser: (...args) => record('deleteUser', args, OK),
    listInvites: (...args) => record('listInvites', args, { ok: true, value: [] }),
    createInvite: (...args) =>
      record('createInvite', args, { ok: true, value: { id: 'i1', code: 'CODE', inviteUrl: 'https://example.com/i' } }),
    revokeInvite: (...args) => record('revokeInvite', args, OK),
    listFeaturedSites: (...args) => record('listFeaturedSites', args, { ok: true, value: [] }),
    createFeaturedSite: (...args) => record('createFeaturedSite', args, OK),
    updateFeaturedSite: (...args) => {
      calls.push({ name: 'updateFeaturedSite', args })
      const index = puts
      puts += 1
      return respond(index)
    },
    deleteFeaturedSite: (...args) => record('deleteFeaturedSite', args, OK),
    getMetrics: (...args) =>
      record('getMetrics', args, {
        ok: true,
        value: {
          date: '2026-11-01',
          d7: { rate: null, retained: null, eligible: null },
          d30: { rate: null, retained: null, eligible: null },
          completion: { rateStarted: null, rateDelivered: null },
          weeklyStar: { avgPerActiveUser: null },
        },
      }),
  }
  return { commands: createAdminCommands({ gateway }), gateway, calls }
}

// category は行ごとに違う値にする。全行が同じ値だと、固定値や別の行の値を送る実装を見分けられない。
const CATEGORY_OF: Readonly<Record<string, FeaturedSiteRow['category']>> = {
  a: 'tech',
  b: 'business',
  c: 'entertainment',
  d: 'culture',
}

// thumbnailUrl と description が空の行と値のある行を混ぜ、空文字の変換と値の保持の両方を各入力で通す。
const row = (id: string, order: number, filled: boolean): FeaturedSiteRow => ({
  id,
  name: `name-${id}`,
  url: `https://example.com/${id}`,
  thumbnailUrl: filled ? `https://example.com/${id}.png` : '',
  description: filled ? `desc-${id}` : '',
  category: CATEGORY_OF[id],
  order,
})
const sitesOf = (...orders: ReadonlyArray<number>): FeaturedSiteRow[] =>
  orders.map((order, index) => row('abcd'[index], order, index % 2 === 0))

const bodyOf = (site: FeaturedSiteRow, order: number): FeaturedSiteWrite => ({
  name: site.name,
  url: site.url,
  thumbnailUrl: site.thumbnailUrl === '' ? undefined : site.thumbnailUrl,
  description: site.description === '' ? undefined : site.description,
  category: site.category,
  order,
})

/** 期待する PUT の列。ids は送る順、順番 = 入れ替え後の位置。 */
const putsOf = (sites: ReadonlyArray<FeaturedSiteRow>, expected: ReadonlyArray<readonly [string, number]>): Call[] =>
  expected.map(([id, order]) => ({
    name: 'updateFeaturedSite',
    args: [id, bodyOf(sites.find((site) => site.id === id) as FeaturedSiteRow, order)],
  }))

interface Case {
  readonly input: string
  readonly orders: ReadonlyArray<number>
  readonly direction: Direction
  readonly id: string
  readonly moved: boolean
  readonly puts: ReadonlyArray<readonly [string, number]>
}

const CASES: ReadonlyArray<Case> = [
  { input: '端の行', orders: [0, 1, 2], direction: 'up', id: 'a', moved: false, puts: [] },
  { input: '端の行', orders: [0, 1, 2], direction: 'down', id: 'c', moved: false, puts: [] },
  { input: '不在の ID', orders: [0, 1, 2], direction: 'up', id: 'zzz', moved: false, puts: [] },
  { input: '不在の ID', orders: [0, 1, 2], direction: 'down', id: 'zzz', moved: false, puts: [] },
  { input: '差分が空', orders: [1, 0], direction: 'up', id: 'b', moved: true, puts: [] },
  { input: '差分が空', orders: [1, 0], direction: 'down', id: 'a', moved: true, puts: [] },
  { input: '可動', orders: [0, 1, 2], direction: 'up', id: 'b', moved: true, puts: [['b', 0], ['a', 1]] },
  { input: '可動', orders: [0, 1, 2], direction: 'down', id: 'b', moved: true, puts: [['c', 1], ['b', 2]] },
  { input: '欠番のある order の可動', orders: [0, 3, 5, 9], direction: 'up', id: 'c', moved: true, puts: [['c', 1], ['b', 2], ['d', 3]] },
  { input: '欠番のある order の可動', orders: [0, 3, 5, 9], direction: 'down', id: 'b', moved: true, puts: [['c', 1], ['b', 2], ['d', 3]] },
]

describe('cq-031 記録器の対照', () => {
  test('cq-031: gateway の 12 method はどれも呼べば記録に残る', async () => {
    const { gateway, calls } = harness()
    const names = Object.keys(gateway) as Array<keyof AdminGateway>

    for (const name of names) await (gateway[name] as () => Promise<unknown>)()

    expect(names).toHaveLength(12)
    expect(calls.map((call) => call.name)).toEqual(names)
  })
})

describe('cq-031 C1 C2 C3 C5 C8 ctr-01/admin c: 入力と方向ごとの PUT と moved', () => {
  test.each(CASES)('cq-031 C1 C2 C3 C5 C8: $input の $direction', async ({ orders, direction, id, moved, puts }) => {
    const sites = sitesOf(...orders)
    const rows = [...sites]
    const before = structuredClone(sites)
    const { commands, calls } = harness()

    const result = await commands.reorderFeaturedSites(sites, id, direction)

    expect(result).toStrictEqual({ ok: true, value: { moved } })
    expect(calls).toStrictEqual(putsOf(before, puts))
    // 入力の配列と行は変わらない。
    expect(sites).toStrictEqual(before)
    sites.forEach((site, index) => expect(site).toBe(rows[index]))
  })
})

// 4 行とも order が位置とずれるので、PUT は 4 件になり、2 件目以降の後にも次の PUT が残る。
const GAPPED = [10, 20, 30, 40] as const
const GAPPED_PUTS: ReadonlyArray<readonly [string, number]> = [['a', 0], ['c', 1], ['b', 2], ['d', 3]]

describe.each([
  ['up', 'c'],
  ['down', 'b'],
] as const)('cq-031 C4 ctr-01/admin d: PUT の決着（%s）', (direction, id) => {
  // 入力を書き換える実装の影響が次のテストへ持ち越さないように、入力も期待値もテストごとに作る。
  const run = (respond?: (index: number) => Promise<VoidResult>) => {
    const context = harness(respond)
    return { ...context, start: () => context.commands.reorderFeaturedSites(sitesOf(...GAPPED), id, direction) }
  }
  const firstPuts = (length: number) => putsOf(sitesOf(...GAPPED), GAPPED_PUTS.slice(0, length))

  test('cq-031 C4 C5: 全部の成功（初回・2 件目以降）は 4 件を順に送って moved: true（対照）', async () => {
    const { calls, start } = run()

    expect(await start()).toStrictEqual({ ok: true, value: { moved: true } })
    expect(calls).toStrictEqual(firstPuts(4))
  })

  test.each([
    ['初回', 0],
    ['2 件目', 1],
    ['3 件目', 2],
  ])('cq-031 C4: %s の PUT の保留中は次の PUT が出ず、解決すると続きを送る', async (_name, held) => {
    let release: (value: VoidResult) => void = () => undefined
    const pending = new Promise<VoidResult>((resolve) => {
      release = resolve
    })
    const { calls, start } = run((index) => (index === held ? pending : Promise.resolve(OK)))

    const result = start()
    await flush()
    expect(calls).toStrictEqual(firstPuts(held + 1))

    release(OK)
    await result
    expect(calls).toStrictEqual(firstPuts(4))
  })

  const POSITIONS = [
    ['初回', 0],
    ['2 件目', 1],
    ['3 件目', 2],
    ['最後', 3],
  ] as const

  test.each(POSITIONS)('cq-031 C4: %s の PUT の失敗 Result の後は PUT を送らず、同じ失敗を返す', async (_name, failAt) => {
    const { calls, start } = run((index) => Promise.resolve(index === failAt ? CONFLICT : OK))

    const result = await start()
    await flush()

    expect(result).toBe(CONFLICT)
    expect(calls).toStrictEqual(firstPuts(failAt + 1))
  })

  test.each(POSITIONS)('cq-031 C4: %s の PUT の reject の後は PUT を送らず、同じ理由で reject する', async (_name, failAt) => {
    const error = new Error('boom')
    const { calls, start } = run((index) => (index === failAt ? Promise.reject(error) : Promise.resolve(OK)))

    await expect(start()).rejects.toBe(error)
    await flush()

    expect(calls).toStrictEqual(firstPuts(failAt + 1))
  })
})
