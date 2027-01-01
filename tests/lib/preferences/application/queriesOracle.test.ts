// @vitest-environment node
// Preferences の query の失敗の伝え方を崩した実装が落ちる検査（cq-089 C4。web-slice-oracle-11 の P-19）。
// 手書きの PreferencesGateway fake を渡す。infrastructure・context・page は値で import しない。
//
// 検出しない形（条件表・分岐表の行の本文の外）:
// - 失敗の値（failure・拒否の理由）の凍結の有無（検査の範囲は成功時の値に限る）。
// - 失敗を包む Result の object が gateway の返した object と同じかどうか。条件は failure の参照を定める。
// - 同じ参照のまま failure・拒否の理由の中身を書き換える形。
// - gateway の呼出の回数（呼出の列は queries.test.ts が見る）。
import { describe, expect, test } from 'vitest'
import { createPreferencesQueries } from '@/lib/preferences/application/queries'
import type { PreferencesGateway, ServerPreferencesRecord } from '@/lib/preferences/application/ports'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

type GetResult = Result<ServerPreferencesRecord, ApiFailure>

type Answer = () => Promise<GetResult>

/** get は呼ばれた順に answers を 1 つずつ使う。答えの Promise は呼ばれた時に作る。 */
function queriesAnswering(...answers: ReadonlyArray<Answer>) {
  let next = 0
  const gateway: PreferencesGateway = {
    get: () => answers[next++]?.() ?? Promise.reject(new Error('想定より多い get')),
    patch: () => Promise.reject(new Error('patch は query から呼ばれない')),
  }
  return createPreferencesQueries({ gateway })
}

const success: Answer = () =>
  Promise.resolve({
    ok: true,
    value: { defaultDifficulty: 'ielts_7', weeklyGoal: 5, defaultPlaybackSpeed: 1.5, digest: { enabled: true, articleCount: 7 } },
  })

const failing =
  (failure: ApiFailure): Answer =>
  () =>
    Promise.resolve({ ok: false, failure })

/** Error でない理由でも拒否できるよう、throw で作る。 */
const rejecting =
  (reason: unknown): Answer =>
  async () => {
    await Promise.resolve()
    throw reason
  }

/** 拒否や成功に変える実装が assert で落ちるように、解決して失敗の Result であることも比べる。 */
async function failureOf(pending: Promise<unknown>): Promise<unknown> {
  await expect(pending).resolves.toHaveProperty('ok', false)
  return ((await pending) as { failure: unknown }).failure
}

class GatewayError extends Error {
  readonly code = 'E_GATEWAY'
}

const REJECTION_REASONS: ReadonlyArray<readonly [string, unknown]> = [
  ['Error', new Error('offline')],
  ['Error の subclass', new GatewayError('offline')],
  ['文字列', 'offline'],
  ['素の object', { code: 'offline' }],
  ['undefined', undefined],
  ['TypeError', new TypeError('Failed to fetch')],
]

// kind が増えたら型検査がここを落とす。
const FAILURES: { readonly [K in ApiFailure['kind']]: Extract<ApiFailure, { kind: K }> } = {
  network: { kind: 'network' },
  timeout: { kind: 'timeout' },
  unauthorized: { kind: 'unauthorized' },
  forbidden: { kind: 'forbidden' },
  not_found: { kind: 'not_found', subject: 'preferences' },
  conflict: { kind: 'conflict' },
  rate_limited: { kind: 'rate_limited', retryAfterSeconds: 30, scope: 'daily', detail: 'limit' },
  validation: { kind: 'validation', detail: 'invalid', reason: 'schema' },
  server: { kind: 'server', status: 503 },
  unknown: { kind: 'unknown', status: 418 },
}

describe('P-19 cq-089 C4: getServerPreferences は gateway の失敗をそのまま渡す', () => {
  test.each(REJECTION_REASONS)('P-19 cq-089 C4: 拒否の理由が %s でも、同じ値で reject する', async (_label, reason) => {
    const queries = queriesAnswering(rejecting(reason))

    await expect(queries.getServerPreferences()).rejects.toBe(reason)
  })

  test.each(Object.values(FAILURES))('P-19 cq-089 C4: $kind の failure は同じ参照で返す', async (failure) => {
    const queries = queriesAnswering(failing(failure))

    expect(await failureOf(queries.getServerPreferences())).toBe(failure)
  })

  test('P-19 cq-089 C4: 同じ queries の前の成功・失敗に依らず、その回の failure と拒否の理由を渡す', async () => {
    const firstFailure: ApiFailure = { kind: 'server', status: 500 }
    const secondFailure: ApiFailure = { kind: 'network' }
    const firstReason = new Error('first')
    const secondReason = new Error('second')
    const queries = queriesAnswering(
      success,
      failing(firstFailure),
      rejecting(firstReason),
      failing(secondFailure),
      rejecting(secondReason),
    )

    expect((await queries.getServerPreferences()).ok).toBe(true)
    expect(await failureOf(queries.getServerPreferences())).toBe(firstFailure)
    await expect(queries.getServerPreferences()).rejects.toBe(firstReason)
    expect(await failureOf(queries.getServerPreferences())).toBe(secondFailure)
    await expect(queries.getServerPreferences()).rejects.toBe(secondReason)
  })

  test.each([
    ['先行', [0, 1]],
    ['後続', [1, 0]],
  ] as const)('P-19 cq-089 C4: 2 本が未決着で%sから決着しても、それぞれ自分の failure と拒否の理由を受ける', async (_label, order) => {
    const failures: ReadonlyArray<ApiFailure> = [{ kind: 'timeout' }, { kind: 'conflict' }]
    const reasons = [new Error('earlier'), new Error('later')]
    const failureAnswers = [0, 1].map(() => Promise.withResolvers<GetResult>())
    const rejectionAnswers = [0, 1].map(() => Promise.withResolvers<GetResult>())
    const failed = queriesAnswering(...failureAnswers.map((answer) => () => answer.promise))
    const rejected = queriesAnswering(...rejectionAnswers.map((answer) => () => answer.promise))

    const received = [0, 1].map(() => failureOf(failed.getServerPreferences()))
    const checks = [0, 1].map((i) => expect(rejected.getServerPreferences()).rejects.toBe(reasons[i]))
    for (const i of order) {
      failureAnswers[i].resolve({ ok: false, failure: failures[i] })
      rejectionAnswers[i].reject(reasons[i])
    }

    expect(await received[0]).toBe(failures[0])
    expect(await received[1]).toBe(failures[1])
    await Promise.all(checks)
  })
})
