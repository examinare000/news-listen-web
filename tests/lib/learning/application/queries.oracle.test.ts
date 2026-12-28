// @vitest-environment node
// getDashboard の取得の独立と、未通知の実績の順（web-slice-oracle-07 の条件表 #2・#3。cq-057 C1・C2）。
// #2: 語彙の取得だけが同期例外・失敗 Result・reject でも、他の 2 取得は始まり、語彙の slot だけ null で解決する。
//     本体と件数の決着を保留して、決着の順も両方流す。
// #3: newlyUnlocked は achievements の順のまま（辞書順・逆順・解錠日順のどれとも違う並びを入力にする）。
// gateway・既読の store は手書きの fake。
//
// 検出しない形:
// - 4 件目以降の未読から順が崩れる形のうち、この入力の 5 件で現れないもの（6 件以上で初めて並び替える実装）。
// - 語彙の取得が、本体か件数の決着を待ってから呼ばれる形のうち、同じ macrotask の中で決着なしに呼ぶもの
//   （呼出の開始は、何も決着させずに 1 macrotask 流した時点で見る）。
// - 本体・件数だけの同期例外（表 B の組に無い。既存の queries.test.ts の 8 組が見ている）。
//
// 分類の理由: queries.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createLearningQueries } from '@/lib/learning/application/queries'
import type { LearningGateway } from '@/lib/learning/application/ports'
import type { DashboardSnapshot, VocabularySummary } from '@/lib/learning/application/readModels'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

const unused = (): Promise<never> => Promise.reject(new Error('この query は呼ばない'))

function queriesWith(overrides: Partial<LearningGateway>, seen: ReadonlyArray<string>) {
  const gateway: LearningGateway = {
    registerTerm: unused,
    submitQuiz: unused,
    listRegisteredTerms: unused,
    getListeningStreak: unused,
    getLearningDashboard: unused,
    getVocabularySummary: unused,
    countDueTestItems: unused,
    getDifficultySuggestion: unused,
    getVocabularyTestSession: unused,
    submitVocabularyTestResults: unused,
    ...overrides,
  }
  return createLearningQueries({ gateway, seenAchievements: { read: () => new Set(seen) } })
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const flush = () => new Promise<void>((done) => setTimeout(done, 0))

// id の並びは、辞書順・その逆・解錠日の昇順と降順のどれとも違う。
const ACHIEVEMENTS = [
  { id: 'streak_30', unlockedAt: '2026-12-03' },
  { id: 'first_quiz_correct', unlockedAt: '2026-12-09' },
  { id: 'streak_100', unlockedAt: '2026-10-01' },
  { id: 'completed_10', unlockedAt: '2026-12-21' },
  { id: 'first_episode_completed', unlockedAt: '2026-09-14' },
]

const snapshot = (): DashboardSnapshot => ({
  streak: { days: 8, todayListened: false, lastListenedDay: '2026-12-22' },
  totalEpisodes: 27,
  vocabularyAcquired: 11,
  currentDifficulty: 'eiken_p1',
  weeklyGoal: null,
  monthly: [
    { month: '2026-10', activeDays: 17 },
    { month: '2026-08', activeDays: 2 },
    { month: '2026-09', activeDays: 26 },
  ],
  quiz: { quizzedEpisodes: 3, averageCorrectRate: null, trend: [] },
  achievements: ACHIEVEMENTS.map((achievement) => ({ ...achievement })),
})

const SUMMARY: VocabularySummary = {
  count: 3,
  items: [
    { id: 'v5', term: 'vivid', meaning: '鮮やかな', registeredAt: '2026-12-11T00:00:00Z', registeredDay: '2026-12-11' },
    { id: 'v2', term: 'brittle', meaning: 'もろい', registeredAt: '2026-12-04T00:00:00Z', registeredDay: '2026-12-04' },
    { id: 'v8', term: 'sparse', meaning: 'まばらな', registeredAt: '2026-12-19T00:00:00Z', registeredDay: '2026-12-19' },
  ],
}

type VocabularyFailure = '同期例外' | '失敗 Result' | 'reject'

const FAILURE: ApiFailure = { kind: 'server', status: 502 }

describe('#2 cq-057 C1 語彙の取得だけが崩れても、他の 2 取得は始まり、語彙だけ null で解決する', () => {
  test.each<{ readonly failure: VocabularyFailure; readonly order: 'vocabulary-first' | 'vocabulary-last' }>([
    { failure: '同期例外', order: 'vocabulary-first' },
    { failure: '失敗 Result', order: 'vocabulary-first' },
    { failure: '失敗 Result', order: 'vocabulary-last' },
    { failure: 'reject', order: 'vocabulary-first' },
    { failure: 'reject', order: 'vocabulary-last' },
  ])('#2 cq-057 C1 [表B getDashboard/語彙だけ$failure] 決着の順 $order', async ({ failure, order }) => {
    const started: string[] = []
    const body = deferred<Result<DashboardSnapshot, ApiFailure>>()
    const due = deferred<Result<number, ApiFailure>>()
    const gate = deferred<void>()
    const queries = queriesWith(
      {
        getLearningDashboard: () => {
          started.push('body')
          return body.promise
        },
        getVocabularySummary: () => {
          started.push('vocabulary')
          if (failure === '同期例外') throw new Error('vocabulary sync throw')
          return gate.promise.then((): Result<VocabularySummary, ApiFailure> => {
            if (failure === 'reject') throw new Error('vocabulary rejected')
            return { ok: false, failure: FAILURE }
          })
        },
        countDueTestItems: () => {
          started.push('due')
          return due.promise
        },
      },
      ['streak_100'],
    )
    const settleOthers = () => {
      body.resolve({ ok: true, value: snapshot() })
      due.resolve({ ok: true, value: 6 })
    }

    const pending = queries.getDashboard()
    // 早い段階の reject を unhandled にせず、下の await で観測する。
    pending.catch(() => {})
    await flush()

    expect([...started].sort()).toStrictEqual(['body', 'due', 'vocabulary'])
    if (order === 'vocabulary-first') {
      gate.resolve()
      await flush()
      settleOthers()
    } else {
      settleOthers()
      await flush()
      gate.resolve()
    }

    await expect(pending).resolves.toStrictEqual({
      dashboard: {
        ...snapshot(),
        newlyUnlocked: ['streak_30', 'first_quiz_correct', 'completed_10', 'first_episode_completed'],
      },
      vocabulary: null,
      dueTestCount: 6,
    })
    expect([...started].sort()).toStrictEqual(['body', 'due', 'vocabulary'])
  })
})

describe('#3 cq-057 C2 newlyUnlocked は achievements の順の、既読に無い id', () => {
  test.each([
    {
      name: '既読なし（全部が入力順）',
      seen: [] as string[],
      expected: ['streak_30', 'first_quiz_correct', 'streak_100', 'completed_10', 'first_episode_completed'],
    },
    {
      name: '中ほどの 1 件が既読',
      seen: ['streak_100'],
      expected: ['streak_30', 'first_quiz_correct', 'completed_10', 'first_episode_completed'],
    },
    {
      name: '既読の保存順は入力順と逆で、先頭と末尾が既読',
      seen: ['first_episode_completed', 'streak_30'],
      expected: ['first_quiz_correct', 'streak_100', 'completed_10'],
    },
    {
      name: '対照: 全部が既読なら空',
      seen: ['completed_10', 'streak_30', 'first_episode_completed', 'streak_100', 'first_quiz_correct'],
      expected: [] as string[],
    },
  ])('#3 cq-057 C2 [表B getDashboard/全部成功] $name', async ({ seen, expected }) => {
    const queries = queriesWith(
      {
        getLearningDashboard: () => Promise.resolve({ ok: true, value: snapshot() }),
        getVocabularySummary: () => Promise.resolve({ ok: true, value: SUMMARY }),
        countDueTestItems: () => Promise.resolve({ ok: true, value: 3 }),
      },
      seen,
    )

    const first = await queries.getDashboard()
    const second = await queries.getDashboard()

    expect(first.dashboard?.newlyUnlocked).toStrictEqual(expected)
    expect(second.dashboard?.newlyUnlocked).toStrictEqual(expected)
    expect(first.dashboard?.achievements).toStrictEqual(ACHIEVEMENTS)
    expect(first.vocabulary).toStrictEqual(SUMMARY)
    expect(first.dueTestCount).toBe(3)
  })
})
