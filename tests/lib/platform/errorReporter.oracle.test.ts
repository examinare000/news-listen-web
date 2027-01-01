// createErrorReporter の条件を崩した実装が落ちる検査（cq-096 C1・C2 の「1 回」・C6。web-slice-repair-02 の S-06・S-07）。
// 返された通報の関数を呼び、戻り値と、外へ出た送信の呼出を観測する。
//
// 検出しない形（cq-096 C1・C2・C6 の本文の外、またはこの観測点から見えない形）:
// - reject を握らず未処理の拒否を残す形（cq-096 C4。errorReporter.test.ts が持つ）。vitest は run を失敗にするが assert ではない。
// - 送る内容（path・method・keepalive・noContent・4000 字の切り詰め。C2・C3）と、重複を捨てる形（C5）。
// - 戻り値以外で成否を呼び手へ伝える形（console への出力・事象の発火・report object への書込み）。
// - gateway・fetch・navigator.sendBeacon のどれも通らない送り直し（XMLHttpRequest など）。
// - online・visibilitychange・pagehide などの事象を待って送り直す形。
// - navigator.onLine などの環境の状態が特定の値のときだけ送り直す形（cq-096 の本文は環境の状態を言わない）。
// - 下の「成否が入れ替わる順」より長い履歴（失敗の回数など）が揃ってから、次の通報に相乗りして送り直す形。
// - timer が尽きない実装（setInterval を持つ形）で、timer を進める上限より後に送り直す形。
//
// 分類の理由: errorReporter.test.ts と同じく、createErrorReporter と createGateway を値で import する adapter の検査。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { createErrorReporter } from '@/lib/platform/errorReporter'
import type { ClientErrorReport } from '@/lib/platform/application/errorReporting'
import { createGateway } from '@/lib/api/gateway'
import type { ApiGateway, GatewayJsonRequest, GatewayNoContentRequest, GatewayRequest } from '@/lib/api/gateway'
import type { Result } from '@/lib/shared/result'
import type { ApiFailure } from '@/lib/shared/apiFailure'

type Respond = () => Promise<Result<unknown, ApiFailure>>

// 分岐で扱いを変える実装を逃さないように、全 kind・message の有無と長さ・context の有無を混ぜる。
const REPORTS: ReadonlyArray<ClientErrorReport> = [
  { source: 'web', kind: 'render', message: 'boom', context: { tag: 'short' } },
  { source: 'web', kind: 'global', context: { tag: 'no-message' } },
  { source: 'web', kind: 'window', message: 'w'.repeat(4001), context: { tag: 'long' } },
  { source: 'web', kind: 'unhandledrejection', message: '', context: { tag: 'empty' } },
  { source: 'web', kind: 'render', message: 'no-context' },
]

/** 送った内容がどの通報かを言う目印。 */
const tagOf = (report: ClientErrorReport): string => {
  const tag = report.context?.tag
  return typeof tag === 'string' ? tag : (report.message ?? '')
}

// kind の追加は型で検出する（欠けると型検査が落ちる）。
const FAILURES: { [K in ApiFailure['kind']]: ReadonlyArray<Extract<ApiFailure, { kind: K }>> } = {
  network: [{ kind: 'network' }],
  timeout: [{ kind: 'timeout' }],
  unauthorized: [{ kind: 'unauthorized' }],
  forbidden: [{ kind: 'forbidden' }],
  not_found: [{ kind: 'not_found' }, { kind: 'not_found', subject: 'client-errors' }],
  conflict: [{ kind: 'conflict' }],
  rate_limited: [
    { kind: 'rate_limited', retryAfterSeconds: 30, scope: 'daily', detail: 'slow down' },
    { kind: 'rate_limited', retryAfterSeconds: undefined, scope: 'unknown', detail: '' },
  ],
  validation: [
    { kind: 'validation', detail: 'rule', reason: 'rule' },
    { kind: 'validation', detail: 'schema', reason: 'schema' },
  ],
  server: [
    { kind: 'server', status: 500 },
    { kind: 'server', status: 503 },
  ],
  unknown: [{ kind: 'unknown', status: 418 }],
}

const REASONS: ReadonlyArray<readonly [string, unknown]> = [
  ['Error', new Error('failed')],
  ['TypeError', new TypeError('fetch failed')],
  ['文字列', 'failed'],
  ['object', { status: 503 }],
  ['null', null],
  ['undefined', undefined],
]

interface Outcome {
  name: string
  respond: Respond
}

const SUCCESS: Outcome = { name: '成功する', respond: () => Promise.resolve({ ok: true, value: undefined }) }

const FAILING: ReadonlyArray<Outcome> = [
  // テスト名の `$name` は 40 字で切られるので、中身でなく kind と通し番号で区別する。
  ...Object.values(FAILURES).flatMap((failures: ReadonlyArray<ApiFailure>) =>
    failures.map((failure, index) => ({
      name: `失敗の Result ${failure.kind}#${index + 1} に解決する`,
      respond: (): ReturnType<Respond> => Promise.resolve({ ok: false, failure }),
    })),
  ),
  ...REASONS.map(([label, reason]) => ({
    name: `${label} で reject する`,
    respond: (): ReturnType<Respond> =>
      Promise.resolve().then((): never => {
        throw reason
      }),
  })),
  ...REASONS.map(([label, reason]) => ({
    name: `${label} を同期で throw する`,
    respond: (): ReturnType<Respond> => {
      throw reason
    },
  })),
]

const failsWithResult: Respond = () => Promise.resolve({ ok: false, failure: { kind: 'network' } })
const rejects: Respond = () =>
  Promise.resolve().then((): never => {
    throw new Error('rejected')
  })
const throwsSync: Respond = () => {
  throw new Error('thrown')
}

// 「直前が成功だった失敗」「失敗の後の成功」のような、前の結果を見て送り直す形が現れる並び。
const ORDERS: ReadonlyArray<{ name: string; order: ReadonlyArray<Respond> }> = [
  { name: '失敗の Result→成功→失敗の Result', order: [failsWithResult, SUCCESS.respond, failsWithResult] },
  { name: 'reject→成功→reject', order: [rejects, SUCCESS.respond, rejects] },
  { name: '成功→reject→失敗の Result→成功', order: [SUCCESS.respond, rejects, failsWithResult, SUCCESS.respond] },
  {
    name: '成功→同期 throw→成功→失敗の Result→成功',
    order: [SUCCESS.respond, throwsSync, SUCCESS.respond, failsWithResult, SUCCESS.respond],
  },
]

/** 外へ出た送信。gateway・fetch・sendBeacon のどれを通っても 1 件になる。 */
const sends: string[] = []

// 失敗の間ずっと送り直す実装でも、時間切れでなく assert で落とすための打ち切り。
const SEND_LIMIT = 40
// 実物の gateway は応答が無いと期限で失敗にして送り直しが続くので、fetch 側は成功で打ち切る。
const accepted = () =>
  Promise.resolve({ ok: true, status: 202, json: () => Promise.resolve({}), headers: { get: () => null } })
const never = <T,>(): Promise<T> => new Promise<T>(() => {})

function recordingGateway(respond: Respond): ApiGateway {
  function request(path: string, init: GatewayNoContentRequest): Promise<Result<void, ApiFailure>>
  function request<T>(path: string, init?: GatewayJsonRequest): Promise<Result<T, ApiFailure>>
  function request(_path: string, init?: GatewayRequest): Promise<Result<unknown, ApiFailure>> {
    sends.push(tagOf(init?.body as ClientErrorReport))
    return sends.length > SEND_LIMIT ? never() : respond()
  }
  return { request }
}

function stubFetch(respond: () => Promise<unknown>): void {
  vi.stubGlobal('fetch', (_path: string, init?: RequestInit) => {
    sends.push(tagOf(JSON.parse(init?.body as string) as ClientErrorReport))
    return sends.length > SEND_LIMIT ? accepted() : respond()
  })
}

// timer は偽にして、保留中のものを先頭から進める。待ち時間の長さに依らず、後から送り直す形が現れる。
// 掃除用の setInterval を持つ実装は timer が尽きないので、「全部進める」でなく回数に上限を置く。
const MAX_TIMER_STEPS = 100
const settle = async (): Promise<void> => {
  for (let step = 0; step < MAX_TIMER_STEPS; step += 1) {
    await vi.advanceTimersToNextTimerAsync()
    if (vi.getTimerCount() === 0) return
  }
}

beforeEach(() => {
  sends.length = 0
  vi.useFakeTimers()
  stubFetch(() => Promise.reject(new Error('unexpected direct fetch')))
  Object.defineProperty(navigator, 'sendBeacon', {
    configurable: true,
    value: () => {
      sends.push('sendBeacon')
      return true
    },
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(navigator, 'sendBeacon')
})

describe('cq-096 C1 — S-06: 通報の戻り値は、送信の成否に依らず undefined', () => {
  test.each([SUCCESS, ...FAILING])(
    'cq-096 C1 — S-06: gateway.request が $name とき、通報は例外を出さず undefined を返す',
    async ({ respond }) => {
      const report = createErrorReporter(recordingGateway(respond))

      // 2 件目からは、前の送信が決着した後の呼出になる。
      for (const input of REPORTS) {
        let returned: unknown = 'not returned'
        expect(() => {
          returned = report(input)
        }).not.toThrow()
        expect(returned).toBeUndefined()

        await settle()
        // 前提: この通報が、respond の経路を通っている。
        expect(sends).toContain(tagOf(input))
      }

      // 前の送信が決着する前の呼出。
      let overlapping: unknown[] = []
      expect(() => {
        overlapping = REPORTS.map((input): unknown => report(input))
      }).not.toThrow()
      expect(overlapping).toEqual(REPORTS.map(() => undefined))
      await settle()
    },
  )
})

describe('cq-096 C2・C6 — S-07: 通報 1 回の送信は 1 回で、成否に依らず送り直さない', () => {
  test.each([SUCCESS, ...FAILING])(
    'cq-096 C2・C6 — S-07: gateway.request が $name とき、通報 1 回の送信は 1 回で、2 回呼ぶと 2 回',
    async ({ respond }) => {
      const report = createErrorReporter(recordingGateway(respond))
      const expected: string[] = []

      // 1 件目が「1 回の通報で 1 回」、2 件目以降がその対照（同じ待ち方で、呼んだ分だけ増える）。
      for (const input of REPORTS) {
        report(input)
        await settle()
        expected.push(tagOf(input))

        expect(sends).toEqual(expected)
      }

      // 前の送信の決着を待たずに続けて通報する。
      for (const input of REPORTS) report(input)
      await settle()

      expect(sends.slice(expected.length).sort()).toEqual([...expected].sort())
    },
  )

  test.each(ORDERS)(
    'cq-096 C2・C6 — S-07: 送信の結果が $name の順でも、通報 1 回につき送信は 1 回',
    async ({ order }) => {
      const queue: Respond[] = [...order]
      // 並びを使い切った後の呼出（送り直し）は成功にする。
      const report = createErrorReporter(recordingGateway(() => (queue.shift() ?? SUCCESS.respond)()))
      const inputs = REPORTS.slice(0, order.length)
      const expected: string[] = []

      for (const input of inputs) {
        report(input)
        await settle()
        expected.push(tagOf(input))

        expect(sends).toEqual(expected)
      }

      // 同じ並びを、決着を待たずに重ねて流す。
      queue.push(...order)
      for (const input of inputs) report(input)
      await settle()

      expect(sends.slice(expected.length).sort()).toEqual([...expected].sort())
    },
  )

  // fetch の記録器が実際に数えることの対照を兼ねる（上の検査の「fetch で送り直さない」を空振りにしない）。
  test.each([
    { name: '202 を返す', respond: accepted },
    {
      name: '500 を返す',
      respond: () =>
        Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}), headers: { get: () => null } }),
    },
    { name: 'reject する', respond: () => Promise.reject(new Error('network')) },
    {
      name: '同期で throw する',
      respond: (): Promise<unknown> => {
        throw new Error('sync throw')
      },
    },
  ])(
    'cq-096 C2・C6 — S-07: 実物の gateway の下で fetch が $name とき、通報 1 回の fetch は 1 回で、2 回呼ぶと 2 回',
    async ({ respond }) => {
      stubFetch(respond)
      const report = createErrorReporter(createGateway())

      report(REPORTS[0])
      await settle()
      expect(sends).toEqual([tagOf(REPORTS[0])])

      report(REPORTS[1])
      await settle()
      expect(sends).toEqual([tagOf(REPORTS[0]), tagOf(REPORTS[1])])
    },
  )
})
