// @vitest-environment node
// Admin の query が失敗の時も書込系を呼ばないこと（admin:ctr-03-a。web-slice-oracle-04）。
// gateway の全 method は「記録してから型に合う値を返す」ので、呼出を握りつぶす実装でも記録に残る。
//
// 分類の理由: queries.ts と commands.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createAdminCommands } from '@/lib/admin/application/commands'
import { createAdminQueries } from '@/lib/admin/application/queries'
import type { AdminQueries } from '@/lib/admin/application/queries'
import type { AdminGateway } from '@/lib/admin/application/ports'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

const WRITE_METHODS = [
  'createUser',
  'updateUser',
  'deleteUser',
  'createInvite',
  'revokeInvite',
  'createFeaturedSite',
  'updateFeaturedSite',
  'deleteFeaturedSite',
]
const OK_VOID = { ok: true, value: undefined } as const
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

type Read = () => Promise<Result<never, ApiFailure>>

/** read は 4 つの読込 method の応答。 */
function harness(read: Read = () => Promise.reject(new Error('not used'))) {
  const calls: string[] = []
  const record = <T>(name: string, result: T): T => {
    calls.push(name)
    return result
  }
  const write = <T>(name: string, value: T) => record(name, Promise.resolve(value))
  const gateway: AdminGateway = {
    listUsers: () => record('listUsers', read()),
    listInvites: () => record('listInvites', read()),
    listFeaturedSites: () => record('listFeaturedSites', read()),
    getMetrics: () => record('getMetrics', read()),
    createUser: () => write('createUser', OK_VOID),
    updateUser: () => write('updateUser', OK_VOID),
    deleteUser: () => write('deleteUser', OK_VOID),
    createInvite: () => write('createInvite', { ok: true, value: { id: 'i1', code: 'CODE', inviteUrl: 'https://example.com/i' } }),
    revokeInvite: () => write('revokeInvite', OK_VOID),
    createFeaturedSite: () => write('createFeaturedSite', OK_VOID),
    updateFeaturedSite: () => write('updateFeaturedSite', OK_VOID),
    deleteFeaturedSite: () => write('deleteFeaturedSite', OK_VOID),
  }
  const writes = () => calls.filter((name) => WRITE_METHODS.includes(name))
  return { queries: createAdminQueries({ gateway }), commands: createAdminCommands({ gateway }), calls, writes }
}

describe('admin:ctr-03-a 記録器の対照', () => {
  test('admin:ctr-03-a: command を呼ぶと書込系 8 method の記録が残る', async () => {
    const { commands, writes } = harness()
    const input = { name: 'N', url: 'https://example.com', thumbnailUrl: undefined, description: undefined, category: 'culture' } as const

    await commands.createUser({ username: 'u', password: 'p', displayName: undefined, role: 'user' })
    await commands.updateUser('u', { role: 'admin' })
    await commands.deleteUser('u')
    await commands.createInvite({ note: undefined, maxUses: undefined, expiresInDays: undefined })
    await commands.revokeInvite('i')
    await commands.createFeaturedSite([], input)
    await commands.updateFeaturedSite([], 's', input)
    await commands.deleteFeaturedSite('s')

    expect(writes()).toEqual(WRITE_METHODS)
  })
})

const QUERIES: ReadonlyArray<keyof AdminQueries> = ['listUsers', 'listInvites', 'listFeaturedSites', 'getMetrics']

// not_found の分岐を持つのは指標だけ（一覧の 3 query は分岐表 D で該当なし）。
const FAILURES: ReadonlyArray<readonly [keyof AdminQueries, ApiFailure]> = [
  ...QUERIES.map((name): [keyof AdminQueries, ApiFailure] => [name, { kind: 'network' }]),
  ['getMetrics', { kind: 'not_found' }],
]

describe('admin:ctr-03-a getMetrics の成功（対照）', () => {
  test('admin:ctr-03-a: getMetrics の成功は値を返し、書込系を呼ばない', async () => {
    const value = {
      date: '2026-11-01',
      d7: { rate: 0.5, retained: 5, eligible: 10 },
      d30: { rate: 0.2, retained: 2, eligible: 10 },
      completion: { rateStarted: 0.4, rateDelivered: 0.3 },
      weeklyStar: { avgPerActiveUser: 1.5 },
    }
    const { queries, calls, writes } = harness(() => Promise.resolve({ ok: true, value } as never))

    const result = await queries.getMetrics()
    await flush()

    expect(result).toEqual({ ok: true, value })
    expect(calls).toContain('getMetrics')
    expect(writes()).toEqual([])
  })
})

describe('admin:ctr-03-a query の失敗は書込系を呼ばず、gateway の失敗をそのまま返す', () => {
  test.each(FAILURES)('admin:ctr-03-a: %s の失敗 Result %o', async (name, failure) => {
    const failed = { ok: false, failure } as const
    const { queries, calls, writes } = harness(() => Promise.resolve(failed))

    const result = await queries[name]()
    await flush()

    expect(result).toBe(failed)
    expect(calls).toContain(name)
    expect(writes()).toEqual([])
  })

  test.each(QUERIES)('admin:ctr-03-a: %s の reject', async (name) => {
    const error = new Error('boom')
    const { queries, calls, writes } = harness(() => Promise.reject(error))

    await expect(queries[name]()).rejects.toBe(error)
    await flush()

    expect(calls).toContain(name)
    expect(writes()).toEqual([])
  })
})
