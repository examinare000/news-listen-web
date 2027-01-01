// @vitest-environment node
// Learning の query の戻り値の不変性（web-slice-oracle-07 の条件表 #5・#7〜#10。learning:ctr-02-L-a〜e）。
// 「呼ぶたびに新しい object を作り、深く凍結して返す」を、表 B の入力ごとに 4 回読んで（続けて 2 回と、同時に 2 回）確かめる。
// gateway の fake は毎回同じ object を返す（gateway の値や前の戻りを使い回す実装が、参照の一致として現れる）。
// gateway・既読の store は手書きの fake。
//
// 検出しない形:
// - 失敗の Result の外側と失敗値の凍結・複製（web-dec-241 で検査の範囲の外）。
// - 5 回目以降の呼出から初めて前の参照を使い回す実装（同じ入力で読むのは 4 回）。
// - 実行中の gateway の応答を呼出の間で共有し、戻りの object は呼出ごとに作る実装（戻りの別参照は保たれる）。
// - 最初の応答を覚えて、以後はその新しい複製を返す実装（gateway の応答は毎回同じ）。
// - gateway の object を凍結してから複製して返す実装（gateway 側の凍結は観測しない）。
// - prototype に足した property・getter（own property と Set の中身だけを見る）。
// - Set の add・delete が効くこと自体（凍結しても throw しないので、他の戻りへ伝わらないことを見る）。
//
// 分類の理由: queries.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createLearningQueries } from '@/lib/learning/application/queries'
import type { LearningGateway, SuggestionRecord, VocabularyTestWordRecord } from '@/lib/learning/application/ports'
import type { DashboardSnapshot, StreakSummary, VocabularySummary } from '@/lib/learning/application/readModels'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------
/** 凍結されていない object の path。列挙できない項目も辿る。 */
function unfrozenPaths(value: unknown, path = '$'): string[] {
  if (value === null || typeof value !== 'object') return []
  const own = Object.isFrozen(value) ? [] : [path]
  return own.concat(
    Reflect.ownKeys(value).flatMap((key) => unfrozenPaths(Reflect.get(value, key), `${path}.${String(key)}`)),
  )
}

function objectNodes(value: unknown, path = '$', found = new Map<object, string>()): Map<object, string> {
  if (value === null || typeof value !== 'object' || found.has(value)) return found
  found.set(value, path)
  for (const key of Reflect.ownKeys(value)) objectNodes(Reflect.get(value, key), `${path}.${String(key)}`, found)
  return found
}

/** left の object のうち、right のどこかにも同じ参照があるものの path。 */
function sharedPaths(left: unknown, right: unknown): string[] {
  const others = objectNodes(right)
  return [...objectNodes(left)].filter(([node]) => others.has(node)).map(([, path]) => path)
}

/** 全部の読みが期待値と一致し、深く凍結され、互いにも gateway の値とも object を共有しない。 */
function expectFresh(reads: ReadonlyArray<unknown>, expected: unknown, sources: ReadonlyArray<unknown>): void {
  reads.forEach((read, index) => {
    expect(read, `${index + 1} 回目の値`).toStrictEqual(expected)
    expect(unfrozenPaths(read), `${index + 1} 回目の凍結`).toStrictEqual([])
    expect(sharedPaths(read, sources), `${index + 1} 回目と gateway の値の共有`).toStrictEqual([])
    reads.slice(0, index).forEach((earlier, earlierIndex) => {
      expect(sharedPaths(read, earlier), `${earlierIndex + 1} 回目と ${index + 1} 回目の共有`).toStrictEqual([])
    })
  })
}

/** 続けて 2 回と、同時に 2 回読む（前の戻りの使い回しと、実行中の呼出の相乗りの両方を見る）。 */
async function readFourTimes<T>(read: () => Promise<T>): Promise<T[]> {
  const first = await read()
  const second = await read()
  const [third, fourth] = await Promise.all([read(), read()])
  return [first, second, third, fourth]
}

describe('判定の対照', () => {
  test('凍結の判定: 外側・入れ子・列挙できない項目・Set の未凍結を拾う', () => {
    expect(unfrozenPaths({})).toStrictEqual(['$'])
    expect(unfrozenPaths(Object.freeze({ a: [] }))).toStrictEqual(['$.a'])
    expect(unfrozenPaths(Object.freeze(Object.defineProperty({}, 'hidden', { value: {} })))).toStrictEqual(['$.hidden'])
    expect(unfrozenPaths(new Set(['a']))).toStrictEqual(['$'])
    expect(unfrozenPaths(Object.freeze({ a: Object.freeze([Object.freeze({})]), b: null }))).toStrictEqual([])
  })

  test('共有の判定: 位置が違っても、同じ object が両方にあれば拾う', () => {
    const child = Object.freeze({ id: 1 })
    expect(sharedPaths({ a: child }, { b: [child] })).toStrictEqual(['$.a'])
    expect(sharedPaths({ a: { id: 1 } }, { a: { id: 1 } })).toStrictEqual([])
  })

  test('expectFresh は、同じ参照の 2 回・未凍結・gateway の値の 3 つをそれぞれ落とす', () => {
    const value = Object.freeze({ days: 1 })
    expect(() => expectFresh([value, value], { days: 1 }, [])).toThrow()
    expect(() => expectFresh([{ days: 1 }], { days: 1 }, [])).toThrow()
    expect(() => expectFresh([value], { days: 1 }, [value])).toThrow()
    expect(() => expectFresh([value, Object.freeze({ days: 1 })], { days: 1 }, [{ days: 1 }])).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------
const unused = (): Promise<never> => Promise.reject(new Error('この query は呼ばない'))

function queriesWith(overrides: Partial<LearningGateway>, seen: ReadonlyArray<string> = []) {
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

const ok = <T,>(value: T): Promise<Result<T, ApiFailure>> => Promise.resolve({ ok: true, value })

// ---------------------------------------------------------------------------
// #9 getRegisteredTerms
// ---------------------------------------------------------------------------
describe('#9 learning:ctr-02-L-a getRegisteredTerms は呼ぶたびに別の凍結済みの Set', () => {
  test.each([
    { cell: '成功（非空）', terms: ['mango', 'apple', 'zebra', 'kiwi'] },
    { cell: '成功（空）', terms: [] as string[] },
  ])('#9 learning:ctr-02-L-a [表B getRegisteredTerms/$cell] 4 回の読みは内容が同じで、凍結され、別の Set', async ({ terms }) => {
    const source = [...terms]
    const queries = queriesWith({ listRegisteredTerms: () => ok<ReadonlyArray<string>>(source) })

    const reads = await readFourTimes(async () => {
      const result = await queries.getRegisteredTerms()
      if (!result.ok) throw new Error('成功を期待した')
      return result.value
    })

    expectFresh(reads, new Set(terms), [source])
    expect(new Set(reads).size).toBe(4)
  })

  test.each([
    { cell: '成功（非空）', terms: ['pear', 'fig', 'date'] },
    { cell: '成功（空）', terms: [] as string[] },
  ])('#9 learning:ctr-02-L-a [表B getRegisteredTerms/$cell] 1 つの戻りと gateway の配列を書き換えても、ほかの戻りへ伝わらない', async ({ terms }) => {
    const source = [...terms]
    const queries = queriesWith({ listRegisteredTerms: () => ok<ReadonlyArray<string>>(source) })
    const first = await queries.getRegisteredTerms()
    const second = await queries.getRegisteredTerms()
    if (!first.ok || !second.ok) throw new Error('成功を期待した')

    ;(first.value as Set<string>).add('added')
    source.push('pushed')
    const third = await queries.getRegisteredTerms()

    if (!third.ok) throw new Error('成功を期待した')
    expect(second.value).toStrictEqual(new Set(terms))
    expect(third.value).toStrictEqual(new Set([...terms, 'pushed']))
  })
})

// ---------------------------------------------------------------------------
// #8 getStreak
// ---------------------------------------------------------------------------
const summary = (days: number, todayListened: boolean, lastListenedDay: string | null): StreakSummary => ({
  days,
  todayListened,
  lastListenedDay,
})

const STREAK_CASES: ReadonlyArray<{
  readonly cell: string
  readonly previous: StreakSummary | null
  readonly next: StreakSummary
  readonly justIncreased: boolean
}> = [
  { cell: '初回/非空', previous: null, next: summary(6, true, '2026-12-20'), justIncreased: false },
  { cell: '増加/非空', previous: summary(2, true, '2026-12-18'), next: summary(9, false, '2026-12-19'), justIncreased: true },
  { cell: '同日数/非空', previous: summary(4, false, '2026-12-17'), next: summary(4, true, '2026-12-21'), justIncreased: false },
  { cell: '減少/非空', previous: summary(30, true, '2026-12-01'), next: summary(1, false, '2026-12-11'), justIncreased: false },
  { cell: '初回/0・null', previous: null, next: summary(0, false, null), justIncreased: false },
  { cell: '増加/null', previous: summary(0, false, null), next: summary(1, true, null), justIncreased: true },
  { cell: '同日数/0・null', previous: summary(0, false, null), next: summary(0, false, null), justIncreased: false },
  { cell: '減少/0・null', previous: summary(5, true, '2026-12-05'), next: summary(0, false, null), justIncreased: false },
]

describe('#8 learning:ctr-02-L-b getStreak は呼ぶたびに別の凍結済みの view', () => {
  test.each(STREAK_CASES)(
    '#8 learning:ctr-02-L-b [表B getStreak/$cell] 4 回の読みは全項目が同じで、凍結され、別の object',
    async ({ previous, next, justIncreased }) => {
      const source = { ...next }
      const queries = queriesWith({ getListeningStreak: () => ok<StreakSummary>(source) })

      const reads = await readFourTimes(() => queries.getStreak(previous))

      expectFresh(reads, { ...next, justIncreased }, [source, previous])
      expect(new Set(reads).size).toBe(4)
    },
  )

  test.each(STREAK_CASES)(
    '#8 learning:ctr-02-L-b [表B getStreak/$cell] 前の戻りを previous に渡しても、別の object を返し、前の戻りは変わらない',
    async ({ previous, next, justIncreased }) => {
      const queries = queriesWith({ getListeningStreak: () => ok<StreakSummary>({ ...next }) })
      const first = await queries.getStreak(previous)

      const second = await queries.getStreak(first)
      const third = await queries.getStreak(second)

      expectFresh([second, third], { ...next, justIncreased: false }, [first])
      expect(first).toStrictEqual({ ...next, justIncreased })
      expect(new Set([first, second, third]).size).toBe(3)
    },
  )

  test('#8 learning:ctr-02-L-b 対照: previous の違う呼出を同時に走らせても、各戻りは自分の previous で決まる', async () => {
    const queries = queriesWith({ getListeningStreak: () => ok<StreakSummary>(summary(5, true, '2026-12-22')) })

    const views = await Promise.all([
      queries.getStreak(summary(3, true, null)),
      queries.getStreak(summary(8, true, null)),
      queries.getStreak(null),
      queries.getStreak(summary(4, true, null)),
    ])

    expect(views.map((view) => view?.justIncreased)).toStrictEqual([true, false, false, true])
  })
})

// ---------------------------------------------------------------------------
// #10 getDifficultySuggestion
// ---------------------------------------------------------------------------
describe('#10 learning:ctr-02-L-d getDifficultySuggestion は呼ぶたびに別の凍結済みの view', () => {
  test.each<{ readonly cell: string; readonly record: SuggestionRecord }>([
    { cell: 'suggested 非 null', record: { hasSuggestion: true, suggested: 'ielts_7', reason: '正答率が高い' } },
    { cell: 'suggested 非 null・reason null', record: { hasSuggestion: true, suggested: 'toeic_900', reason: null } },
    { cell: 'suggested null', record: { hasSuggestion: true, suggested: null, reason: '聴き直しが多い' } },
  ])('#10 learning:ctr-02-L-d [表B getDifficultySuggestion/$cell] 4 回の読みは値が同じで、凍結され、別の object', async ({ record }) => {
    const source = { ...record }
    const queries = queriesWith({ getDifficultySuggestion: () => ok<SuggestionRecord>(source) })

    const reads = await readFourTimes(() => queries.getDifficultySuggestion())

    expectFresh(reads, { suggested: record.suggested, reason: record.reason }, [source])
    expect(new Set(reads).size).toBe(4)
  })

  test.each<{ readonly cell: string; readonly record: SuggestionRecord }>([
    { cell: '提案なし', record: { hasSuggestion: false, suggested: null, reason: null } },
    { cell: '提案なし・値あり', record: { hasSuggestion: false, suggested: 'eiken_2', reason: '使わない理由' } },
  ])('#10 learning:ctr-02-L-d [表B getDifficultySuggestion/$cell] 4 回の読みはどれも null', async ({ record }) => {
    const queries = queriesWith({ getDifficultySuggestion: () => ok<SuggestionRecord>(record) })

    const reads = await readFourTimes(() => queries.getDifficultySuggestion())

    expect(reads).toStrictEqual([null, null, null, null])
  })
})

// ---------------------------------------------------------------------------
// #7 getVocabularyTestSession
// ---------------------------------------------------------------------------
const word = (vocabularyId: string, distractors: string[]): VocabularyTestWordRecord => ({
  vocabularyId,
  term: `term-${vocabularyId}`,
  meaning: `meaning-${vocabularyId}`,
  example: `example-${vocabularyId}`,
  distractors,
})

describe('#7 learning:ctr-02-L-e getVocabularyTestSession は呼ぶたびに別の凍結済みの配列', () => {
  test.each([
    { cell: '成功（非空・複数語）', ids: ['m7', 'c2', 'x9', 'a4'] },
    { cell: '成功（0 語）', ids: [] as string[] },
  ])('#7 learning:ctr-02-L-e [表B getVocabularyTestSession/$cell] 4 回の読みは値が同じで、深く凍結され、gateway とも互いにも別の配列', async ({ ids }) => {
    const build = (): VocabularyTestWordRecord[] =>
      ids.map((id, index) => word(id, Array.from({ length: (index + 2) % 4 }, (_, at) => `${id}-d${at}`)))
    const source = build()
    const queries = queriesWith({ getVocabularyTestSession: () => ok<ReadonlyArray<VocabularyTestWordRecord>>(source) })

    const reads = await readFourTimes(async () => {
      const result = await queries.getVocabularyTestSession()
      if (!result.ok) throw new Error('成功を期待した')
      return result.value
    })

    expectFresh(reads, build(), [source])
    expect(new Set(reads).size).toBe(4)
  })
})

// ---------------------------------------------------------------------------
// #5 getDashboard
// ---------------------------------------------------------------------------
type Kind = 'ok' | 'fail' | 'reject' | 'throw'

function play<T>(kind: Kind, value: T, failure: ApiFailure, reason: Error): Promise<Result<T, ApiFailure>> {
  if (kind === 'throw') throw reason
  if (kind === 'reject') return Promise.reject(reason)
  return Promise.resolve(kind === 'ok' ? { ok: true, value } : { ok: false, failure })
}

const snapshot = (): DashboardSnapshot => ({
  streak: summary(7, false, '2026-12-15'),
  totalEpisodes: 41,
  vocabularyAcquired: 13,
  currentDifficulty: 'ielts_55',
  weeklyGoal: {
    goalEpisodes: 6,
    completedThisWeek: 2,
    history: [
      { week: '2026-W50', goal: 4, completed: 3 },
      { week: '2026-W48', goal: 9, completed: 1 },
      { week: '2026-W49', goal: 2, completed: 7 },
    ],
  },
  monthly: [
    { month: '2026-11', activeDays: 8 },
    { month: '2026-09', activeDays: 21 },
    { month: '2026-10', activeDays: 5 },
  ],
  quiz: {
    quizzedEpisodes: 5,
    averageCorrectRate: 0.62,
    trend: [
      { gradedAt: '2026-12-09T03:00:00Z', gradedDay: '2026-12-09', correctRate: 0.4 },
      { gradedAt: '2026-12-02T01:00:00Z', gradedDay: '2026-12-02', correctRate: 0.8 },
      { gradedAt: '2026-12-05T07:00:00Z', gradedDay: '2026-12-05', correctRate: 0.6 },
    ],
  },
  achievements: [
    { id: 'streak_7', unlockedAt: '2026-12-10' },
    { id: 'completed_10', unlockedAt: '2026-11-03' },
    { id: 'first_quiz_correct', unlockedAt: '2026-12-01' },
    { id: 'streak_100', unlockedAt: '2026-09-20' },
  ],
})

const vocabulary = (): VocabularySummary => ({
  count: 3,
  items: [
    { id: 'v8', term: 'brisk', meaning: '活発な', registeredAt: '2026-12-08T00:00:00Z', registeredDay: '2026-12-08' },
    { id: 'v3', term: 'arid', meaning: '乾いた', registeredAt: '2026-12-03T00:00:00Z', registeredDay: '2026-12-03' },
    { id: 'v6', term: 'curt', meaning: 'そっけない', registeredAt: '2026-12-12T00:00:00Z', registeredDay: '2026-12-12' },
  ],
})

const COMBOS: ReadonlyArray<{ readonly cell: string; readonly body: Kind; readonly words: Kind; readonly due: Kind }> = [
  { cell: '全部成功', body: 'ok', words: 'ok', due: 'ok' },
  { cell: '語彙だけ同期例外', body: 'ok', words: 'throw', due: 'ok' },
  { cell: '語彙だけ失敗 Result', body: 'ok', words: 'fail', due: 'ok' },
  { cell: '語彙だけ reject', body: 'ok', words: 'reject', due: 'ok' },
  { cell: '本体だけ失敗 Result', body: 'fail', words: 'ok', due: 'ok' },
  { cell: '本体だけ reject', body: 'reject', words: 'ok', due: 'ok' },
  { cell: '残り 1 つの取得だけ失敗 Result', body: 'ok', words: 'ok', due: 'fail' },
  { cell: '残り 1 つの取得だけ reject', body: 'ok', words: 'ok', due: 'reject' },
  { cell: '全部失敗 Result', body: 'fail', words: 'fail', due: 'fail' },
  { cell: '全部 reject', body: 'reject', words: 'reject', due: 'reject' },
]

describe('#5 learning:ctr-02-L-c getDashboard は呼ぶたびに別の、深く凍結した値', () => {
  test.each(COMBOS)(
    '#5 learning:ctr-02-L-c [表B getDashboard/$cell] 4 回の読みは値が同じで、外側と null でない各 object が凍結され、別参照',
    async ({ body, words, due }) => {
      const bodySource = snapshot()
      const wordsSource = vocabulary()
      const queries = queriesWith(
        {
          // reject の理由の型は slot ごとに変える。
          getLearningDashboard: () => play(body, bodySource, { kind: 'server', status: 503 }, new TypeError('body')),
          getVocabularySummary: () =>
            play(words, wordsSource, { kind: 'network' }, new DOMException('words', 'AbortError')),
          countDueTestItems: () => play(due, 4, { kind: 'unauthorized' }, new RangeError('due')),
        },
        ['completed_10'],
      )

      const pending = readFourTimes(() => queries.getDashboard())
      // reject は assert の失敗として出す。
      await expect(pending).resolves.toHaveLength(4)
      const reads = await pending

      expectFresh(
        reads,
        {
          dashboard: body === 'ok' ? { ...snapshot(), newlyUnlocked: ['streak_7', 'first_quiz_correct', 'streak_100'] } : null,
          vocabulary: words === 'ok' ? vocabulary() : null,
          dueTestCount: due === 'ok' ? 4 : null,
        },
        [bodySource, wordsSource],
      )
      expect(new Set(reads).size).toBe(4)
    },
  )
})
