// @vitest-environment node
// getDashboard の 3 つの slot の独立（web-slice-oracle-13。条件 cq-057 C1、検査 ID W13-01）。
// 条件: 本体・語彙・期限の件数の各 slot は、失敗・reject・throw なら null（独立）。全体は reject しない。
// 埋めた穴: 本体の取得だけが同期例外で、語彙と件数が成功する入力がどのテストにも無く、
//   本体の同期例外で全 slot を null にして返す実装が通った。3 slot の各々に「その slot だけが失敗」を
//   失敗の 3 形（失敗の Result・reject・同期例外）で与える。単独の失敗は、全部がすぐ決着する組と、
//   成功する slot だけが 1 macrotask 後に決着する組の両方を流す。2 つの失敗は、同じ形どうしも含めて組む。
// production は 3 つを個別に null へ畳むので、書いた時点で通る（characterization）。
// 公開の query（getDashboard）だけを通し、port の呼出の順・回数は見ない。gateway・既読の store は手書きの fake。
//
// 検出しない形:
// - 決着の順や時機で結果が変わる形のうち、上の 2 通りに現れないもの（失敗の slot を成功より
//   後の macrotask で決着させる順、2 つが失敗する組の決着の順、成功する slot どうしの順は作らない）。
// - Error・文字列・undefined・null 以外の理由（素の object・数値など）の reject・同期例外だけを別扱いする形。
// - 失敗の Result の中身（status・scope・reason などの値）で分岐する形のうち、ここで選んだ値では現れないもの。
// - 同じ query を 2 回以上呼んだときにだけ崩れる形（組ごとに作り直し、1 回だけ呼ぶ）。
// - 3 つとも失敗の組（ここでは作らない。既存の queries.test.ts の 8 組に 1 組ある）。
//
// 分類の理由: queries.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createLearningQueries } from '@/lib/learning/application/queries'
import type { LearningGateway } from '@/lib/learning/application/ports'
import type { DashboardResult, DashboardSnapshot, VocabularySummary } from '@/lib/learning/application/readModels'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

type Slot = keyof DashboardResult

type Failing =
  | { readonly how: '失敗 Result'; readonly failure: ApiFailure }
  | { readonly how: 'reject' | '同期例外'; readonly reason: unknown }

/** 名前の無い slot の取得は成功する。 */
type Failures = Partial<Record<Slot, Failing>>

const SNAPSHOT: DashboardSnapshot = {
  streak: { days: 13, todayListened: true, lastListenedDay: '2026-12-30' },
  totalEpisodes: 41,
  vocabularyAcquired: 19,
  currentDifficulty: 'toeic_600',
  weeklyGoal: { goalEpisodes: 4, completedThisWeek: 2, history: [{ week: '2026-W52', goal: 4, completed: 3 }] },
  monthly: [{ month: '2026-12', activeDays: 23 }],
  quiz: { quizzedEpisodes: 5, averageCorrectRate: 0.8, trend: [] },
  achievements: [
    { id: 'first_episode_completed', unlockedAt: '2026-11-02' },
    { id: 'streak_30', unlockedAt: '2026-12-14' },
  ],
}

const SUMMARY: VocabularySummary = {
  count: 1,
  items: [{ id: 'v3', term: 'candid', meaning: '率直な', registeredAt: '2026-12-08T00:00:00Z', registeredDay: '2026-12-08' }],
}

const DUE_TEST_COUNT = 6

/** 全 slot が成功したときの値。 */
const SUCCESS: DashboardResult = {
  dashboard: { ...SNAPSHOT, newlyUnlocked: ['streak_30'] },
  vocabulary: SUMMARY,
  dueTestCount: DUE_TEST_COUNT,
}

function port<T>(value: T, failing: Failing | undefined): () => Promise<Result<T, ApiFailure>> {
  return () => {
    if (failing === undefined) return Promise.resolve({ ok: true, value })
    if (failing.how === '失敗 Result') return Promise.resolve({ ok: false, failure: failing.failure })
    // reject は返した Promise が後で拒否され、同期例外は Promise を返す前に投げる。理由は Error でない値も使う。
    if (failing.how === 'reject') {
      return Promise.resolve().then(() => {
        throw failing.reason
      })
    }
    throw failing.reason
  }
}

const unused = (): Promise<never> => Promise.reject(new Error('この query は呼ばない'))

/** 1 macrotask 後に呼ぶ。先に失敗した slot より後で決着させるのに使う。 */
function afterMacrotask<T>(call: () => Promise<T>): () => Promise<T> {
  return () => new Promise<void>((done) => setTimeout(done, 0)).then(call)
}

function queriesWith(failures: Failures, { delaySuccesses = false } = {}) {
  const slotPort = <T>(slot: Slot, value: T) => {
    const call = port(value, failures[slot])
    return delaySuccesses && failures[slot] === undefined ? afterMacrotask(call) : call
  }
  const gateway: LearningGateway = {
    registerTerm: unused,
    submitQuiz: unused,
    listRegisteredTerms: unused,
    getListeningStreak: unused,
    getLearningDashboard: slotPort('dashboard', SNAPSHOT),
    getVocabularySummary: slotPort('vocabulary', SUMMARY),
    countDueTestItems: slotPort('dueTestCount', DUE_TEST_COUNT),
    getDifficultySuggestion: unused,
    getVocabularyTestSession: unused,
    submitVocabularyTestResults: unused,
  }
  return createLearningQueries({ gateway, seenAchievements: { read: () => new Set(['first_episode_completed']) } })
}

/** 失敗した slot だけが null で、他は成功の値のまま。 */
function expectedWith(failures: Failures): DashboardResult {
  return {
    dashboard: failures.dashboard === undefined ? SUCCESS.dashboard : null,
    vocabulary: failures.vocabulary === undefined ? SUCCESS.vocabulary : null,
    dueTestCount: failures.dueTestCount === undefined ? SUCCESS.dueTestCount : null,
  }
}

// 型で ApiFailure の kind を網羅する（kind が増えたら型検査で落ちる）。
const API_FAILURES = {
  network: { kind: 'network' },
  timeout: { kind: 'timeout' },
  unauthorized: { kind: 'unauthorized' },
  forbidden: { kind: 'forbidden' },
  not_found: { kind: 'not_found' },
  conflict: { kind: 'conflict' },
  rate_limited: { kind: 'rate_limited', retryAfterSeconds: 30, scope: 'daily', detail: 'limit' },
  validation: { kind: 'validation', detail: 'invalid' },
  server: { kind: 'server', status: 503 },
  unknown: { kind: 'unknown', status: 418 },
} as const satisfies { readonly [K in ApiFailure['kind']]: Extract<ApiFailure, { readonly kind: K }> }

const REASONS: ReadonlyArray<{ readonly label: string; readonly reason: unknown }> = [
  { label: 'Error', reason: new Error('boom') },
  { label: '文字列', reason: 'boom' },
  { label: 'undefined', reason: undefined },
  { label: 'null', reason: null },
]

const SINGLE_FAILURES: ReadonlyArray<{ readonly name: string; readonly failing: Failing }> = [
  ...Object.values(API_FAILURES).map((failure) => ({
    name: `失敗 Result（${failure.kind}）`,
    failing: { how: '失敗 Result', failure } as const,
  })),
  ...(['reject', '同期例外'] as const).flatMap((how) =>
    REASONS.map(({ label, reason }) => ({ name: `${how}（${label}）`, failing: { how, reason } })),
  ),
]

const SLOTS = ['dashboard', 'vocabulary', 'dueTestCount'] as const satisfies ReadonlyArray<Slot>

const SINGLE_CASES = SLOTS.flatMap((slot) => SINGLE_FAILURES.map(({ name, failing }) => ({ slot, name, failing })))

const PAIR_FAILINGS: ReadonlyArray<Failing> = [
  { how: '失敗 Result', failure: API_FAILURES.server },
  { how: 'reject', reason: new Error('rejected') },
  { how: '同期例外', reason: new Error('sync throw') },
]

const SLOT_PAIRS = [
  ['dashboard', 'vocabulary'],
  ['dashboard', 'dueTestCount'],
  ['vocabulary', 'dueTestCount'],
] as const satisfies ReadonlyArray<readonly [Slot, Slot]>

// 失敗する 2 slot の各対に、失敗の 3 形の全部の順序対（同じ形どうしを含む）を割り当てる。
const PAIR_CASES = SLOT_PAIRS.flatMap(([first, second]) =>
  PAIR_FAILINGS.flatMap((a) =>
    PAIR_FAILINGS.map((b) => {
      const failures: Failures = { [first]: a, [second]: b }
      return { name: `${first}=${a.how}・${second}=${b.how}`, failures }
    }),
  ),
)

describe('W13-01 cq-057 C1 getDashboard の各 slot は独立に null', () => {
  test.each(SINGLE_CASES)('W13-01 cq-057 C1 $slot だけが$name なら、その slot だけ null', async ({ slot, failing }) => {
    const failures: Failures = { [slot]: failing }

    await expect(queriesWith(failures).getDashboard()).resolves.toStrictEqual(expectedWith(failures))
  })

  test.each(SINGLE_CASES)('W13-01 cq-057 C1 $slot だけが先に$name で決着しても、後で成功した slot は成功の値', async ({ slot, failing }) => {
    const failures: Failures = { [slot]: failing }
    const queries = queriesWith(failures, { delaySuccesses: true })

    await expect(queries.getDashboard()).resolves.toStrictEqual(expectedWith(failures))
  })

  test.each(PAIR_CASES)('W13-01 cq-057 C1 2 つが失敗（$name）なら、残る 1 つは成功の値', async ({ failures }) => {
    await expect(queriesWith(failures).getDashboard()).resolves.toStrictEqual(expectedWith(failures))
  })
})
