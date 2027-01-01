// @vitest-environment node
// W15-F learning:ctr-02-L-c: getDashboard の 3 つの取得の成功・失敗の 8 組のうち、
// immutability.learningQueries.oracle.test.ts の COMBOS に無い 3 組で、返る値が深く凍結されていることを見る。
// 組ごとに凍結を変える実装（例: 本体と due が失敗のときだけ語彙を凍結しない）を見逃さないための補い。
// 失敗は失敗の Result で起こす。
//
// 検出しない形:
// - この 3 組で、失敗の起こし方が reject・同期例外のときにだけ現れる形。
// - 呼出の間で前の戻りを使い回す形（この 3 組では参照を比べない。読むのは 1 回）。
// - 2 回目以降の呼出から初めて凍結しなくなる形。
// - 成功の値の中身（0 件・null の項目など）に依る形（各 slot の値は 1 種類）。
// - prototype に足した property・getter（own property だけを辿る）。
//
// 分類の理由: queries.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createLearningQueries } from '@/lib/learning/application/queries'
import type { LearningGateway } from '@/lib/learning/application/ports'
import type { DashboardSnapshot, VocabularySummary } from '@/lib/learning/application/readModels'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

/** 凍結されていない object の path。列挙できない項目も辿る。 */
function unfrozenPaths(value: unknown, path = '$'): string[] {
  if (value === null || typeof value !== 'object') return []
  const own = Object.isFrozen(value) ? [] : [path]
  return own.concat(
    Reflect.ownKeys(value).flatMap((key) => unfrozenPaths(Reflect.get(value, key), `${path}.${String(key)}`)),
  )
}

const unused = (): Promise<never> => Promise.reject(new Error('この query は呼ばない'))

const answer = <T,>(succeeds: boolean, value: T): Promise<Result<T, ApiFailure>> =>
  Promise.resolve(succeeds ? { ok: true, value } : { ok: false, failure: { kind: 'network' } })

const snapshot = (): DashboardSnapshot => ({
  streak: { days: 7, todayListened: false, lastListenedDay: '2026-12-15' },
  totalEpisodes: 41,
  vocabularyAcquired: 13,
  currentDifficulty: 'ielts_55',
  weeklyGoal: { goalEpisodes: 6, completedThisWeek: 2, history: [{ week: '2026-W50', goal: 4, completed: 3 }] },
  monthly: [{ month: '2026-11', activeDays: 8 }],
  quiz: {
    quizzedEpisodes: 5,
    averageCorrectRate: 0.62,
    trend: [{ gradedAt: '2026-12-09T03:00:00Z', gradedDay: '2026-12-09', correctRate: 0.4 }],
  },
  achievements: [{ id: 'streak_7', unlockedAt: '2026-12-10' }],
})

const vocabulary = (): VocabularySummary => ({
  count: 1,
  items: [{ id: 'v8', term: 'brisk', meaning: '活発な', registeredAt: '2026-12-08T00:00:00Z', registeredDay: '2026-12-08' }],
})

describe('W15-F learning:ctr-02-L-c getDashboard は、ちょうど 2 つの slot が失敗する 3 組でも深く凍結した値を返す', () => {
  test.each([
    { cell: '本体と due が失敗・語彙が成功', body: false, words: true, due: false },
    { cell: '本体と語彙が失敗・due が成功', body: false, words: false, due: true },
    { cell: '語彙と due が失敗・本体が成功', body: true, words: false, due: false },
  ])('W15-F learning:ctr-02-L-c [$cell] 外側と null でない各 object が凍結されている', async ({ body, words, due }) => {
    const gateway: LearningGateway = {
      registerTerm: unused,
      submitQuiz: unused,
      listRegisteredTerms: unused,
      getListeningStreak: unused,
      getDifficultySuggestion: unused,
      getVocabularyTestSession: unused,
      submitVocabularyTestResults: unused,
      getLearningDashboard: () => answer(body, snapshot()),
      getVocabularySummary: () => answer(words, vocabulary()),
      countDueTestItems: () => answer(due, 4),
    }
    const queries = createLearningQueries({ gateway, seenAchievements: { read: () => new Set<string>() } })

    const read = await queries.getDashboard()

    expect(unfrozenPaths(read), '凍結').toStrictEqual([])
    // 意図した組を読んでいることの確認。
    expect(read).toStrictEqual({
      dashboard: body ? { ...snapshot(), newlyUnlocked: ['streak_7'] } : null,
      vocabulary: words ? vocabulary() : null,
      dueTestCount: due ? 4 : null,
    })
  })
})
