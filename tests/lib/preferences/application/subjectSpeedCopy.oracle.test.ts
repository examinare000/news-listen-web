// @vitest-environment node
// `SubjectSpeedCopy.copy` は `void` で、呼び手へ reject しない（cq-093 C1。web-slice-repair-02 の S-05）。
// 決着値と reject の有無を、呼んだ直後に付けた観測で経路ごとに見る。local の書込の assert は、狙った経路を通ったことの確認である。
//
// 検出しない形（条件表・分岐表の行の本文の外）:
// - 端末への書込（local.set）が throw した後の決着値（分岐表の copy の行に無い経路）。
// - 取得の port が Promise を返さず同期で throw した後の決着値（分岐表の「—」。現物の query は async で、reject になる）。
// - currentSubject 自体が throw する呼び方。
// - copy が決着しない形（timeout でしか落ちず、assert では落ちない）。
//
// 分類の理由: infrastructure を値で import しない unit。local と queries は呼出を記録する手書きの fake。
import { describe, expect, test } from 'vitest'
import { createSubjectSpeedCopy } from '@/lib/preferences/application/subjectSpeedCopy'
import type { PreferencesQueries } from '@/lib/preferences/application/queries'
import { defaultPlaybackSpeed } from '@/lib/preferences/domain/settings'
import type { PlaybackSpeed } from '@/lib/playback/domain/session'
import type { ApiFailure } from '@/lib/shared/apiFailure'

type ServerPreferences = Awaited<ReturnType<PreferencesQueries['getServerPreferences']>>
type Subject = { readonly userId: string | null } | null

/** 値の組。組 1・2 は端末の値・サーバーの値・既定値（1.0）が互いに違う。組 3〜6 は一致のしかたの残り全部。 */
interface Values {
  readonly label: string
  readonly userA: string
  readonly userB: string
  readonly serverSpeed: PlaybackSpeed
  readonly localSpeed: PlaybackSpeed
}

const VALUES: readonly Values[] = [
  { label: '組 1', userA: 'u-1', userB: 'u-2', serverSpeed: 1.25, localSpeed: 1.75 },
  { label: '組 2', userA: 'listener-9', userB: 'listener-3', serverSpeed: 2.0, localSpeed: 0.5 },
  { label: '組 3 3 つとも一致', userA: 'u-7', userB: 'u-8', serverSpeed: 1.0, localSpeed: 1.0 },
  { label: '組 4 サーバーと端末が一致', userA: 'u-5', userB: 'u-6', serverSpeed: 1.5, localSpeed: 1.5 },
  { label: '組 5 サーバーが既定値', userA: 'u-9', userB: 'u-4', serverSpeed: 1.0, localSpeed: 2.5 },
  { label: '組 6 端末が既定値', userA: 'u-3', userB: 'u-0', serverSpeed: 0.75, localSpeed: 1.0 },
]

/** kind を 1 つでも落とすと型検査が落ちる。 */
const FAILURES = {
  network: { kind: 'network' },
  timeout: { kind: 'timeout' },
  unauthorized: { kind: 'unauthorized' },
  forbidden: { kind: 'forbidden' },
  not_found: { kind: 'not_found', subject: 'preferences' },
  conflict: { kind: 'conflict' },
  rate_limited: { kind: 'rate_limited', retryAfterSeconds: 30, scope: 'daily', detail: 'slow down' },
  validation: { kind: 'validation', detail: 'bad value', reason: 'rule' },
  server: { kind: 'server', status: 503 },
  unknown: { kind: 'unknown', status: 418 },
} as const satisfies { [K in ApiFailure['kind']]: Extract<ApiFailure, { kind: K }> }

const REJECTION_REASONS: ReadonlyArray<readonly [string, unknown]> = [
  ['Error', new Error('boom')],
  ['Error の派生', new TypeError('fetch failed')],
  ['文字列', 'offline'],
  ['object', { status: 500 }],
  ['undefined', undefined],
  ['null', null],
]

type Fetch =
  | { readonly kind: 'ok' }
  | { readonly kind: 'failure'; readonly failure: ApiFailure }
  | { readonly kind: 'reject'; readonly reason: unknown }

interface Scenario {
  readonly name: string
  readonly atStart: (values: Values) => Subject
  readonly atSettle: (values: Values) => Subject
  readonly fetch: Fetch
  readonly writes: boolean
  /** 取得の決着の直前に forget を呼ぶ（production は主体を替える前に必ず呼ぶ）。 */
  readonly forgets?: boolean
}

const asA = (values: Values): Subject => ({ userId: values.userA })
const asB = (values: Values): Subject => ({ userId: values.userB })
const asNoUserId = (): Subject => ({ userId: null })
const gone = (): Subject => null

const unchanged = (name: string, fetch: Fetch): Scenario => ({ name, atStart: asA, atSettle: asA, fetch, writes: false })

const SCENARIOS: readonly Scenario[] = [
  { name: '成功して書いた後', atStart: asA, atSettle: asA, fetch: { kind: 'ok' }, writes: true },
  { name: 'userId が null の主体のまま成功して書いた後', atStart: asNoUserId, atSettle: asNoUserId, fetch: { kind: 'ok' }, writes: true },
  { name: '主体が別の userId へ替わった', atStart: asA, atSettle: asB, fetch: { kind: 'ok' }, writes: false },
  { name: 'userId の無い主体が userId を持つ主体へ替わった', atStart: asNoUserId, atSettle: asA, fetch: { kind: 'ok' }, writes: false },
  { name: '主体が消えた', atStart: asA, atSettle: gone, fetch: { kind: 'ok' }, writes: false },
  { name: '主体の userId が null になった', atStart: asA, atSettle: asNoUserId, fetch: { kind: 'ok' }, writes: false },
  { name: '呼ぶ前から主体が無い', atStart: gone, atSettle: gone, fetch: { kind: 'ok' }, writes: false },
  ...Object.values(FAILURES).map((failure) => unchanged(`取得の失敗の Result ${failure.kind}`, { kind: 'failure', failure })),
  // gateway の 404 は subject を持たない形で返る。
  unchanged('取得の失敗の Result not_found（subject なし）', { kind: 'failure', failure: { kind: 'not_found' } }),
  ...(
    [
      ['成功', { kind: 'ok' }],
      ['失敗の Result', { kind: 'failure', failure: FAILURES.network }],
      ['拒否', { kind: 'reject', reason: new Error('boom') }],
    ] as const
  ).map(([label, fetch]): Scenario => ({
    name: `取得の間に forget して主体が替わった後の${label}`,
    atStart: asA,
    atSettle: asB,
    fetch,
    writes: false,
    forgets: true,
  })),
  ...REJECTION_REASONS.map(([label, reason]) => unchanged(`取得の拒否（理由は ${label}）`, { kind: 'reject', reason })),
]

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

type Settlement =
  | { readonly status: 'pending' }
  | { readonly status: 'fulfilled'; readonly value: unknown }
  | { readonly status: 'rejected'; readonly reason: unknown }

const PENDING: Settlement = { status: 'pending' }
const RESOLVED_VOID: Settlement = { status: 'fulfilled', value: undefined }

/** 戻りの Promise の決着を記録する。reject もここで受けるので、決着は値として比べられる。 */
function observe(returned: Promise<unknown>) {
  let settlement: Settlement = PENDING
  const done = returned.then(
    (value) => {
      settlement = { status: 'fulfilled', value }
    },
    (reason: unknown) => {
      settlement = { status: 'rejected', reason }
    },
  )
  return { done, current: () => settlement }
}

/** 予約済みの非同期の処理に実行の機会を与える。「起きないこと」の確認には使わない。 */
const nextMacrotask = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function createWorld(values: Values) {
  let onFetch: () => Promise<ServerPreferences>
  const sets: Array<{ id: string; value: unknown }> = []
  const speed = createSubjectSpeedCopy({
    queries: {
      getServerPreferences: () => onFetch(),
    },
    local: {
      get: <T>(setting: { normalize: (raw: unknown) => T }): T => setting.normalize(values.localSpeed),
      set: <T>(setting: { id: string }, next: T): void => {
        sets.push({ id: setting.id, value: next })
      },
      clearSubjectScoped: (): void => {},
    },
  })

  const settleFetch = (gate: ReturnType<typeof deferred<ServerPreferences>>, fetch: Fetch): void => {
    if (fetch.kind === 'reject') {
      gate.reject(fetch.reason)
      return
    }
    gate.resolve(
      fetch.kind === 'failure'
        ? { ok: false, failure: fetch.failure }
        : {
            ok: true,
            value: {
              defaultDifficulty: 'toeic_600',
              weeklyGoal: 5,
              defaultPlaybackSpeed: values.serverSpeed,
              digest: { enabled: false, articleCount: 5 },
            },
          },
    )
  }

  /** 呼び、取得の決着の直前に主体を替え、決着させる。決着の前後の観測を返す。 */
  const run = async (scenario: Scenario) => {
    const gate = deferred<ServerPreferences>()
    const fetched = deferred<void>()
    onFetch = () => {
      fetched.resolve()
      return gate.promise
    }
    let subject = scenario.atStart(values)
    let fetchSettled = false
    const readsAfterFetch: Subject[] = []
    const returned = speed.copy(() => {
      if (fetchSettled) readsAfterFetch.push(subject)
      return subject
    })
    const returnedThenable = typeof (returned as { then?: unknown } | undefined)?.then === 'function'
    const observed = observe(Promise.resolve(returned))
    // 取得を呼ばずに終える実装でも止まらないように、copy の決着とも競わせる。
    await Promise.race([fetched.promise, observed.done])
    const beforeFetchSettled = observed.current()

    subject = scenario.atSettle(values)
    fetchSettled = true
    if (scenario.forgets) speed.forget()
    settleFetch(gate, scenario.fetch)
    await observed.done

    return { returnedThenable, beforeFetchSettled, afterFetchSettled: observed.current(), readsAfterFetch }
  }

  /**
   * 同じ主体で 2 回続けて呼び、両方の取得を指定の順に決着させる。
   * 呼出を直列化する実装では 2 本目の取得が後から呼ばれるので、開放した後の取得はすぐ決着させる。
   */
  const runOverlapped = async (fetch: Fetch, order: 'called' | 'reversed') => {
    const waiting: Array<() => void> = []
    let released = false
    onFetch = () => {
      const gate = deferred<ServerPreferences>()
      const answer = () => settleFetch(gate, fetch)
      if (released) answer()
      else waiting.push(answer)
      return gate.promise
    }
    const subject = () => ({ userId: values.userA })
    const calls = [observe(speed.copy(subject)), observe(speed.copy(subject))]
    await nextMacrotask()
    const beforeFetchSettled = calls.map((call) => call.current())

    released = true
    for (const answer of order === 'called' ? waiting : waiting.reverse()) {
      answer()
      await nextMacrotask()
    }
    await Promise.all(calls.map((call) => call.done))

    return { beforeFetchSettled, afterFetchSettled: calls.map((call) => call.current()) }
  }

  return { run, runOverlapped, sets }
}

describe.each(VALUES)('cq-093 C1 S-05 — copy は void で reject しない（$label ）', (values) => {
  const written = { id: defaultPlaybackSpeed.id, value: values.serverSpeed }
  const success = SCENARIOS[0]

  test.each(SCENARIOS)('$name : 戻りの Promise は undefined で決着し reject しない', async (scenario) => {
    const world = createWorld(values)
    const expectedSets: Array<typeof written> = []

    // 同じ経路を、写しの印が無い状態と、成功の写しで印が付いた状態の両方で通す。間の成功は「書かない」の対照でもある。
    for (const step of [scenario, success, scenario]) {
      const outcome = await world.run(step)

      expect(outcome.returnedThenable).toBe(true)
      expect([PENDING, RESOLVED_VOID]).toContainEqual(outcome.beforeFetchSettled)
      expect(outcome.afterFetchSettled).toStrictEqual(RESOLVED_VOID)

      if (step.writes) expectedSets.push(written)
      expect(world.sets).toEqual(expectedSets)
      // 主体の照合まで進んだことの確認（取得が成功した経路だけが現在の主体を読み直す必要がある）。
      if (step.fetch.kind === 'ok' && step.atStart(values) !== null) {
        expect(outcome.readsAfterFetch.at(-1)).toStrictEqual(step.atSettle(values))
      }
    }
  })

  // production は結果を待たずに呼ぶので重なる。reject すると未処理の拒否になる。
  test.each(
    (
      [
        ['成功', { kind: 'ok' }],
        ['失敗の Result', { kind: 'failure', failure: FAILURES.network }],
        ['拒否', { kind: 'reject', reason: new Error('boom') }],
      ] as const
    ).flatMap(([label, fetch]) => [
      { label, fetch, order: 'called' as const, orderLabel: '呼んだ順' },
      { label, fetch, order: 'reversed' as const, orderLabel: '逆順' },
    ]),
  )('重ねて呼んで取得が $orderLabel に$label で決着しても、どちらも undefined で決着する', async ({ fetch, order }) => {
    const world = createWorld(values)

    const outcome = await world.runOverlapped(fetch, order)

    for (const before of outcome.beforeFetchSettled) expect([PENDING, RESOLVED_VOID]).toContainEqual(before)
    expect(outcome.afterFetchSettled).toStrictEqual([RESOLVED_VOID, RESOLVED_VOID])
    // 狙った経路の確認。書く回数は定めない（後の呼出だけが書く形もある）。
    expect(world.sets.at(-1)).toEqual(fetch.kind === 'ok' ? written : undefined)
  })
})
