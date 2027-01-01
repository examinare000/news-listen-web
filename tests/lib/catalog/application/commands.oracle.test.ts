// bulkStar の ID 列と limit が完了順でなく入力順であること（cq-037 C2・C4 = catalog:ctr-09-a・b。web-slice-oracle-05 の分岐表 A）。
// starArticle は全部を保留し、入力と同じ順と逆の順の 2 通りで 1 件ずつ解決する。
//
// 検出しない形:
// - 入力と同じ順・逆の順のどちらでもない完了順（交差する順など）でだけ崩れる実装。
// - 429 が 3 件以上のときだけ崩れる実装。
//
// 分類の理由: commands.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createCatalogCommands } from '@/lib/catalog/application/commands'
import type { CatalogGateway } from '@/lib/catalog/application/ports'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

type StarResult = Result<{ readonly remaining: number | null }, ApiFailure>

/** 1 件の応答。'reject' は gateway の reject。 */
type Answer = StarResult | 'reject'

const ok = (remaining: number): StarResult => ({ ok: true, value: { remaining } })
const limited = (detail: string, retryAfterSeconds: number, scope: 'monthly' | 'daily'): StarResult => ({
  ok: false,
  failure: { kind: 'rate_limited', retryAfterSeconds, scope, detail },
})
const serverError: StarResult = { ok: false, failure: { kind: 'server', status: 502 } }

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** 全件の starArticle を保留したまま bulkStar を始め、order の順に 1 件ずつ決着させる。 */
async function bulkStar(inputs: ReadonlyArray<readonly [string, Answer]>, order: 'same' | 'reverse') {
  const settlers = new Map<string, () => void>()
  const answers = new Map(inputs)
  const unused = () => Promise.reject(new Error('not used'))
  const gateway: CatalogGateway = {
    listEpisodes: unused,
    getEpisode: unused,
    getFeed: unused,
    getStarredArticles: unused,
    starArticle: (id) =>
      new Promise<StarResult>((resolve, reject) => {
        settlers.set(id, () => {
          const answer = answers.get(id)!
          if (answer === 'reject') reject(new Error(`boom ${id}`))
          else resolve(answer)
        })
      }),
    dismissArticle: unused,
    unstarArticle: unused,
    getSources: unused,
    addSource: unused,
    deleteSource: unused,
    getFeaturedSources: unused,
    getOnboardingStatus: unused,
    getGenerationQuota: unused,
    completeOnboarding: unused,
  }

  const pending = createCatalogCommands({ gateway }).bulkStar(inputs.map(([id]) => id))
  const ids = inputs.map(([id]) => id)
  expect([...settlers.keys()]).toEqual(ids)
  for (const id of order === 'same' ? ids : [...ids].reverse()) {
    settlers.get(id)!()
    await flush()
  }
  return pending
}

describe.each(['same', 'reverse'] as const)('cq-037 bulkStar（完了順 %s）', (order) => {
  // 見本の ID は、入力順が昇順・降順・逆順・失敗の種類でまとめた順のどれとも違うように並べる（並べ替える実装が通らないように）。
  test('cq-037 C2 catalog:ctr-09-a: 全件成功（対照）は starred が入力順で、failed は空', async () => {
    const receipt = await bulkStar(
      [
        ['s4', ok(9)],
        ['s9', ok(8)],
        ['s2', ok(7)],
      ],
      order,
    )

    expect(receipt.starred).toEqual(['s4', 's9', 's2'])
    expect(receipt.failed).toEqual([])
    expect(receipt.limit).toBeNull()
  })

  test('cq-037 C2 catalog:ctr-09-a: 一部失敗は、成功の ID 列と失敗の ID 列がそれぞれ入力順', async () => {
    const receipt = await bulkStar(
      [
        ['f5', serverError],
        ['s4', ok(6)],
        ['f9', 'reject'],
        ['s9', ok(5)],
        ['f1', serverError],
        ['s2', ok(4)],
      ],
      order,
    )

    expect(receipt.starred).toEqual(['s4', 's9', 's2'])
    expect(receipt.failed).toEqual(['f5', 'f9', 'f1'])
    expect(receipt.limit).toBeNull()
  })

  // 429 でない失敗（Result と reject）を、最初の 429 の前と 2 つの 429 の間に置く。
  // 2 つの 429 の ID の大小は組ごとに入れ替え、ID で選ぶ実装がどちらかの組で落ちるようにする。
  test.each([
    [
      '日次が先',
      ['l7', limited('daily limit', 60, 'daily')],
      ['l3', limited('monthly limit', 90000, 'monthly')],
      { period: 'daily', retryAfterSeconds: 60 },
    ],
    [
      '月次が先',
      ['l3', limited('monthly limit', 90001, 'monthly')],
      ['l7', limited('daily limit', 61, 'daily')],
      { period: 'monthly', retryAfterSeconds: 90001 },
    ],
  ] as const)(
    'cq-037 C4 catalog:ctr-09-b: 429 が複数（%s）なら limit は入力順で最初の 429 のもの。ID 列も入力順',
    async (_label, first, second, expected) => {
      const receipt = await bulkStar(
        [
          ['s4', ok(3)],
          ['e2', serverError],
          ['e9', 'reject'],
          first,
          ['e5', serverError],
          ['s9', ok(2)],
          second,
          ['s2', ok(1)],
        ],
        order,
      )

      expect(receipt.limit).toEqual(expected)
      expect(receipt.starred).toEqual(['s4', 's9', 's2'])
      expect(receipt.failed).toEqual(['e2', 'e9', first[0], 'e5', second[0]])
    },
  )
})
