// @vitest-environment node
// Learning の query は、成功でも失敗でも読むだけ（web-slice-oracle-07 の条件表 #4・#6・#11。cq-057 C3・cq-059 C3・learning:ctr-03-a）。
// gateway と既読の store の全部の呼出を 1 本の記録に取り、表 B の入力ごとに、戻りと呼出の全体を比べる。
// 決着の後は時計を進め、同じ instance で成功の呼出を 1 回足して、後から送る・後で書く実装が無いことも見る。
// query の deps の型は read だけだが、実物の store は write・clear を持つので、fake も全部を渡す。
//
// 検出しない形:
// - 失敗を覚えて、流した呼出の並び（長いものでも 7 回）より後で初めて書く・送る実装。
// - 同時に走る呼出の間で、片方の結果をもう片方の戻りにする実装（追い越された取得）。失敗の並びは順に 1 本ずつ流す。
// - 成功の応答が回ごとに違うときに、前の回の値を返す実装（成功の応答は毎回同じ。条件に無いので足していない）。
// - gateway・store を通らない副作用（module の変数・localStorage の直接の参照）。
// - 失敗の Result の参照の同一性（web-dec-241。値の一致だけを見る）。
// - タイマーを使わず、実時間の I/O を待ってから送る実装。
//
// 分類の理由: queries.ts・commands.ts・vocabularyTestSession.ts（APP）だけを値で import する unit。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createLearningCommands } from '@/lib/learning/application/commands'
import { createLearningQueries, type LearningQueries } from '@/lib/learning/application/queries'
import { createVocabularyTestSession } from '@/lib/learning/application/vocabularyTestSession'
import type { LearningGateway, SeenAchievementsStore, SuggestionRecord } from '@/lib/learning/application/ports'
import type { DashboardSnapshot, StreakSummary, VocabularySummary } from '@/lib/learning/application/readModels'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------
type Kind = 'ok' | 'fail' | 'reject' | 'throw'

/** 1 回目の呼出から順に使う結果。尽きた後は成功。 */
type Script = Partial<Record<ReadName, ReadonlyArray<Kind>>>

type ReadName =
  | 'listRegisteredTerms'
  | 'getListeningStreak'
  | 'getLearningDashboard'
  | 'getVocabularySummary'
  | 'countDueTestItems'
  | 'getDifficultySuggestion'
  | 'getVocabularyTestSession'

const WRITES = [
  'registerTerm',
  'submitQuiz',
  'submitVocabularyTestResults',
  'seen.write',
  'seen.clear',
] as const

const STREAK: StreakSummary = { days: 4, todayListened: true, lastListenedDay: '2026-12-23' }
const SNAPSHOT: DashboardSnapshot = {
  streak: STREAK,
  totalEpisodes: 19,
  vocabularyAcquired: 6,
  currentDifficulty: 'toeic_900',
  weeklyGoal: null,
  monthly: [
    { month: '2026-11', activeDays: 9 },
    { month: '2026-12', activeDays: 3 },
    { month: '2026-09', activeDays: 14 },
  ],
  quiz: { quizzedEpisodes: 1, averageCorrectRate: 0.9, trend: [] },
  achievements: [
    { id: 'streak_7', unlockedAt: '2026-12-11' },
    { id: 'completed_50', unlockedAt: '2026-12-02' },
    { id: 'first_quiz_correct', unlockedAt: '2026-12-18' },
    { id: 'streak_100', unlockedAt: '2026-10-05' },
  ],
}
const SUMMARY: VocabularySummary = {
  count: 3,
  items: [
    { id: 'v4', term: 'keen', meaning: '鋭い', registeredAt: '2026-12-06T00:00:00Z', registeredDay: '2026-12-06' },
    { id: 'v7', term: 'dim', meaning: '薄暗い', registeredAt: '2026-12-01T00:00:00Z', registeredDay: '2026-12-01' },
    { id: 'v2', term: 'lax', meaning: '緩い', registeredAt: '2026-12-15T00:00:00Z', registeredDay: '2026-12-15' },
  ],
}
const WORDS = [
  { vocabularyId: 'v9', term: 'lull', meaning: '小康', example: 'e9', distractors: ['d1', 'd2'] },
  { vocabularyId: 'v1', term: 'mend', meaning: '直す', example: 'e1', distractors: [] },
  { vocabularyId: 'v5', term: 'nip', meaning: '挟む', example: 'e5', distractors: ['d3'] },
]

// 失敗の種類を読みごとに変える（429 の前後に別の種類が来る）。
const FAILURES: Readonly<Record<ReadName, ApiFailure>> = {
  listRegisteredTerms: { kind: 'network' },
  getListeningStreak: { kind: 'rate_limited', retryAfterSeconds: 30, scope: 'daily', detail: 'busy' },
  getLearningDashboard: { kind: 'server', status: 503 },
  getVocabularySummary: { kind: 'rate_limited', retryAfterSeconds: undefined, scope: 'unknown', detail: 'slow' },
  countDueTestItems: { kind: 'unauthorized' },
  getDifficultySuggestion: { kind: 'timeout' },
  getVocabularyTestSession: { kind: 'validation', detail: 'invalid' },
}

interface Values {
  readonly terms?: ReadonlyArray<string>
  readonly streak?: StreakSummary
  readonly suggestion?: SuggestionRecord
  readonly words?: typeof WORDS
  /** 失敗 Result の種類を呼出の順に指定する（無い回は読みごとの既定）。 */
  readonly failures?: ReadonlyArray<ApiFailure>
  /** 全部の読みの失敗 Result を、この 1 つにする。 */
  readonly failure?: ApiFailure
  /** reject の理由を作る（既定は Error）。 */
  readonly reason?: (message: string) => Error
  readonly snapshot?: DashboardSnapshot
  readonly summary?: VocabularySummary
  readonly due?: number
  readonly seen?: ReadonlyArray<string>
}

function harness(script: Script = {}, values: Values = {}) {
  const log: string[] = []
  const counts = new Map<ReadName, number>()
  const answer = <T,>(name: ReadName, value: T): Promise<Result<T, ApiFailure>> => {
    log.push(name)
    const at = counts.get(name) ?? 0
    counts.set(name, at + 1)
    const kind = script[name]?.[at] ?? 'ok'
    if (kind === 'throw') throw new Error(`${name} sync throw`)
    if (kind === 'reject') {
      return Promise.reject(values.reason?.(`${name} rejected`) ?? new Error(`${name} rejected`))
    }
    return Promise.resolve(
      kind === 'ok' ? { ok: true, value } : { ok: false, failure: values.failures?.[at] ?? values.failure ?? FAILURES[name] },
    )
  }
  const record = (name: (typeof WRITES)[number]) => {
    log.push(name)
  }
  const gateway: LearningGateway = {
    registerTerm: () => {
      record('registerTerm')
      return Promise.resolve({ ok: true, value: undefined })
    },
    submitQuiz: () => {
      record('submitQuiz')
      return Promise.resolve({ ok: true, value: { correct: 0, total: 0, results: [] } })
    },
    submitVocabularyTestResults: () => {
      record('submitVocabularyTestResults')
      return Promise.resolve({ ok: true, value: undefined })
    },
    listRegisteredTerms: () => answer('listRegisteredTerms', values.terms ?? ['yield', 'apt', 'moot']),
    getListeningStreak: () => answer('getListeningStreak', values.streak ?? STREAK),
    getLearningDashboard: () => answer('getLearningDashboard', values.snapshot ?? SNAPSHOT),
    getVocabularySummary: () => answer('getVocabularySummary', values.summary ?? SUMMARY),
    countDueTestItems: () => answer('countDueTestItems', values.due ?? 5),
    getDifficultySuggestion: () =>
      answer('getDifficultySuggestion', values.suggestion ?? { hasSuggestion: true, suggested: 'eiken_2', reason: 'r' }),
    getVocabularyTestSession: () => answer('getVocabularyTestSession', values.words ?? WORDS),
  }
  const seenAchievements: SeenAchievementsStore = {
    read: () => {
      log.push('seen.read')
      return new Set(values.seen ?? ['completed_50'])
    },
    write: () => record('seen.write'),
    clear: () => record('seen.clear'),
  }
  return {
    log,
    gateway,
    seenAchievements,
    queries: createLearningQueries({ gateway, seenAchievements }),
    commands: createLearningCommands({ gateway, seenAchievements }),
  }
}

const writesIn = (log: ReadonlyArray<string>) => log.filter((name) => (WRITES as ReadonlyArray<string>).includes(name))
/** 読みの呼出（既読の read は変更ではないので除く）。順は固定しない。 */
const readsIn = (log: ReadonlyArray<string>) =>
  log.filter((name) => name !== 'seen.read' && !(WRITES as ReadonlyArray<string>).includes(name)).sort()
const twice = (...names: ReadName[]) => [...names, ...names].sort()

/** 予約された後続があれば走らせる。 */
async function passTime(): Promise<void> {
  await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
}

type Outcome = { readonly returned: unknown } | { readonly thrown: string }

async function outcomeOf(call: () => Promise<unknown>): Promise<Outcome> {
  try {
    return { returned: await call() }
  } catch (error) {
    return { thrown: error instanceof Error ? error.message : String(error) }
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

// ---------------------------------------------------------------------------
// 対照
// ---------------------------------------------------------------------------
describe('対照: 同じ記録器に、command の送信と書込みが残る', () => {
  test('#4・#11 対照: registerTerm・submitQuiz・markAchievementsSeen・store の clear は記録される', async () => {
    const { commands, seenAchievements, log } = harness()

    await commands.registerTerm('p1', 'apt')
    await commands.submitQuiz('p1', [1])
    await commands.markAchievementsSeen(['streak_7'])
    seenAchievements.clear()

    expect(writesIn(log)).toStrictEqual(['registerTerm', 'submitQuiz', 'seen.write', 'seen.clear'])
  })

  test('#6 対照: 単語テストの回答を送る command は submitVocabularyTestResults を記録する', async () => {
    const { queries, gateway, log } = harness({}, { words: [WORDS[0]] })
    const session = createVocabularyTestSession({
      queries,
      gateway,
      wait: () => Promise.resolve(),
      shuffle: (choices) => choices,
    })

    await session.startVocabularyTest()
    await session.assessVocabulary(true)
    await passTime()

    expect(writesIn(log)).toStrictEqual(['submitVocabularyTestResults'])
  })
})

// ---------------------------------------------------------------------------
// #11 登録語・ストリーク・難易度提案
// ---------------------------------------------------------------------------
interface EntryCase {
  readonly cell: string
  readonly kind: Kind
  readonly values?: Values
  readonly expected: Outcome
}

/** 1 回目が表の入力、2 回目が成功。戻り・変更系 0 件・読みの呼出が 2 回だけ、を比べる。 */
async function expectReadOnly(
  name: ReadName,
  { kind, values }: EntryCase,
  call: (queries: LearningQueries) => Promise<unknown>,
  expected: ReadonlyArray<Outcome>,
): Promise<void> {
  const { queries, log } = harness({ [name]: [kind] }, values)

  const first = await outcomeOf(() => call(queries))
  await passTime()
  const writesAfterFirst = writesIn(log)
  const second = await outcomeOf(() => call(queries))
  await passTime()

  expect([first, second]).toStrictEqual(expected)
  expect(writesAfterFirst).toStrictEqual([])
  expect(writesIn(log)).toStrictEqual([])
  expect(readsIn(log)).toStrictEqual(twice(name))
  expect(vi.getTimerCount()).toBe(0)
}

describe('#11 learning:ctr-03-a getRegisteredTerms', () => {
  const found: Outcome = { returned: { ok: true, value: new Set(['yield', 'apt', 'moot']) } }

  test.each<EntryCase>([
    { cell: '成功（非空）', kind: 'ok', expected: found },
    { cell: '成功（空）', kind: 'ok', values: { terms: [] }, expected: { returned: { ok: true, value: new Set() } } },
    { cell: '成功（1 件）', kind: 'ok', values: { terms: ['solo'] }, expected: { returned: { ok: true, value: new Set(['solo']) } } },
    { cell: '失敗 Result', kind: 'fail', expected: { returned: { ok: false, failure: FAILURES.listRegisteredTerms } } },
    { cell: 'reject', kind: 'reject', expected: { thrown: 'listRegisteredTerms rejected' } },
  ])('#11 learning:ctr-03-a [表B getRegisteredTerms/$cell] 戻りはそのままで、送信・write・clear は 0 件', async (entry) => {
    const success: Outcome = entry.values === undefined ? found : entry.expected

    await expectReadOnly('listRegisteredTerms', entry, (queries) => queries.getRegisteredTerms(), [entry.expected, success])
  })
})

describe('#11 learning:ctr-03-a getStreak', () => {
  const PREVIOUS: ReadonlyArray<{ readonly input: string; readonly previous: StreakSummary | null; readonly up: boolean }> = [
    { input: '初回', previous: null, up: false },
    { input: '増加', previous: { days: 1, todayListened: true, lastListenedDay: '2026-12-20' }, up: true },
    { input: '同日数', previous: { days: 4, todayListened: false, lastListenedDay: '2026-12-22' }, up: false },
    { input: '減少', previous: { days: 12, todayListened: true, lastListenedDay: '2026-12-01' }, up: false },
  ]

  test.each(
    PREVIOUS.flatMap((entry) => (['ok', 'fail', 'reject'] as const).map((kind) => ({ ...entry, kind }))),
  )('#11 learning:ctr-03-a [表B getStreak/$input] 1 回目 $kind: 戻りは view か null で、送信・write・clear は 0 件', async ({ input, previous, up, kind }) => {
    const view: Outcome = { returned: { ...STREAK, justIncreased: up } }
    const expected: Outcome = kind === 'ok' ? view : { returned: null }

    await expectReadOnly(
      'getListeningStreak',
      { cell: input, kind, expected },
      (queries) => queries.getStreak(previous),
      [expected, view],
    )
  })

  test.each<{ readonly input: string; readonly previous: StreakSummary | null }>([
    { input: '初回', previous: null },
    { input: '同日数', previous: { days: 0, todayListened: false, lastListenedDay: null } },
    { input: '減少', previous: { days: 5, todayListened: true, lastListenedDay: '2026-12-05' } },
  ])('#11 learning:ctr-03-a [表B getStreak/0・null] $input: 成功の値が 0 日でも、送信・write・clear は 0 件', async ({ previous }) => {
    const zero: StreakSummary = { days: 0, todayListened: false, lastListenedDay: null }
    const view: Outcome = { returned: { ...zero, justIncreased: false } }

    await expectReadOnly(
      'getListeningStreak',
      { cell: '0', kind: 'ok', values: { streak: zero }, expected: view },
      (queries) => queries.getStreak(previous),
      [view, view],
    )
  })
})

describe('#11 learning:ctr-03-a getDifficultySuggestion', () => {
  const offered: Outcome = { returned: { suggested: 'eiken_2', reason: 'r' } }
  const nullSuggested: SuggestionRecord = { hasSuggestion: true, suggested: null, reason: 'keep' }
  const notOffered: SuggestionRecord = { hasSuggestion: false, suggested: null, reason: null }

  test.each<EntryCase>([
    { cell: '成功（非空）', kind: 'ok', expected: offered },
    {
      cell: '成功（suggested null）',
      kind: 'ok',
      values: { suggestion: nullSuggested },
      expected: { returned: { suggested: null, reason: 'keep' } },
    },
    { cell: '成功（提案なし）', kind: 'ok', values: { suggestion: notOffered }, expected: { returned: null } },
    { cell: '失敗 Result', kind: 'fail', expected: { returned: null } },
    { cell: 'reject', kind: 'reject', expected: { returned: null } },
  ])('#11 learning:ctr-03-a [表B getDifficultySuggestion/$cell] 戻りは view か null で、送信・write・clear は 0 件', async (entry) => {
    const success: Outcome = entry.values === undefined ? offered : entry.expected

    await expectReadOnly('getDifficultySuggestion', entry, (queries) => queries.getDifficultySuggestion(), [
      entry.expected,
      success,
    ])
  })
})

// ---------------------------------------------------------------------------
// #4・#11 getDashboard
// ---------------------------------------------------------------------------
const DASHBOARD_READS = ['getLearningDashboard', 'getVocabularySummary', 'countDueTestItems'] as const

const resultOf = (body: Kind, words: Kind, due: Kind) => ({
  dashboard: body === 'ok' ? { ...SNAPSHOT, newlyUnlocked: ['streak_7', 'first_quiz_correct', 'streak_100'] } : null,
  vocabulary: words === 'ok' ? SUMMARY : null,
  dueTestCount: due === 'ok' ? 5 : null,
})

async function expectDashboardReadOnly(body: Kind, words: Kind, due: Kind, values?: Values): Promise<void> {
  const { queries, log } = harness(
    { getLearningDashboard: [body], getVocabularySummary: [words], countDueTestItems: [due] },
    values,
  )

  const first = await outcomeOf(() => queries.getDashboard())
  await passTime()
  const writesAfterFirst = writesIn(log)
  const second = await outcomeOf(() => queries.getDashboard())
  await passTime()

  expect(first).toStrictEqual({ returned: resultOf(body, words, due) })
  expect(second).toStrictEqual({ returned: resultOf('ok', 'ok', 'ok') })
  expect(writesAfterFirst).toStrictEqual([])
  expect(writesIn(log)).toStrictEqual([])
  expect(readsIn(log)).toStrictEqual(twice(...DASHBOARD_READS))
  expect(vi.getTimerCount()).toBe(0)
}

describe('#4 cq-057 C3 本体が取れなくても、既読を書かない・消さない', () => {
  test.each<{ readonly cell: string; readonly body: Kind; readonly words: Kind; readonly due: Kind }>([
    { cell: '本体だけ失敗 Result', body: 'fail', words: 'ok', due: 'ok' },
    { cell: '本体だけ reject', body: 'reject', words: 'ok', due: 'ok' },
    { cell: '全部失敗 Result', body: 'fail', words: 'fail', due: 'fail' },
    { cell: '全部 reject', body: 'reject', words: 'reject', due: 'reject' },
  ])('#4 cq-057 C3 [表B getDashboard/$cell] 既読の write と clear は 0 件', async ({ body, words, due }) => {
    const { queries, log } = harness({
      getLearningDashboard: [body],
      getVocabularySummary: [words],
      countDueTestItems: [due],
    })

    await expect(queries.getDashboard()).resolves.toStrictEqual(resultOf(body, words, due))
    await passTime()

    // 条件が禁じるのは変更だけ。既読の read は数えない。
    expect(log.filter((name) => name === 'seen.write' || name === 'seen.clear')).toStrictEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('#11 learning:ctr-03-a getDashboard', () => {
  test.each<{ readonly cell: string; readonly body: Kind; readonly words: Kind; readonly due: Kind }>([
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
  ])('#11 learning:ctr-03-a [表B getDashboard/$cell] 戻りは失敗した slot だけ null で、送信・write・clear は 0 件', async ({ body, words, due }) => {
    await expectDashboardReadOnly(body, words, due)
  })
})

describe('#11 learning:ctr-03-a getDashboard の成功の値の件数と、既読の混ざり方', () => {
  const EMPTY_SUMMARY: VocabularySummary = { count: 0, items: [] }
  const ONE_SUMMARY: VocabularySummary = { count: 1, items: [SUMMARY.items[0]] }
  const ONE = [{ id: 'streak_30', unlockedAt: '2026-11-07' }]
  const ALL_IDS = SNAPSHOT.achievements.map(({ id }) => id)

  // 既読と未読が混ざる複数件は、上の「全部成功」が流す。
  test.each([
    { cell: '実績が空・語彙も空・件数 0', achievements: [], seen: [], summary: EMPTY_SUMMARY, due: 0, unlocked: [] },
    { cell: '実績が空・既読は残っている', achievements: [], seen: ['streak_7', 'completed_10'], summary: SUMMARY, due: 5, unlocked: [] },
    { cell: '実績 1 件・未読', achievements: ONE, seen: [], summary: ONE_SUMMARY, due: 1, unlocked: ['streak_30'] },
    { cell: '実績 1 件・既読', achievements: ONE, seen: ['streak_30'], summary: SUMMARY, due: 5, unlocked: [] },
    { cell: '実績が複数・全部未読', achievements: SNAPSHOT.achievements, seen: [], summary: SUMMARY, due: 5, unlocked: ALL_IDS },
    { cell: '実績が複数・全部既読', achievements: SNAPSHOT.achievements, seen: ALL_IDS, summary: SUMMARY, due: 5, unlocked: [] },
  ])('#11 learning:ctr-03-a [表B getDashboard/全部成功] $cell: 2 回とも同じ値で、送信・write・clear は 0 件', async ({ achievements, seen, summary, due, unlocked }) => {
    const snapshot: DashboardSnapshot = { ...SNAPSHOT, achievements }
    const { queries, log } = harness({}, { snapshot, seen, summary, due })
    const expected = {
      returned: { dashboard: { ...snapshot, newlyUnlocked: unlocked }, vocabulary: summary, dueTestCount: due },
    }

    const first = await outcomeOf(() => queries.getDashboard())
    await passTime()
    const second = await outcomeOf(() => queries.getDashboard())
    await passTime()

    expect([first, second]).toStrictEqual([expected, expected])
    expect(writesIn(log)).toStrictEqual([])
    expect(readsIn(log)).toStrictEqual(twice(...DASHBOARD_READS))
    expect(vi.getTimerCount()).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// #6 getVocabularyTestSession
// ---------------------------------------------------------------------------
describe('#6 cq-059 C3 出題の取得は、成功でも失敗でも読むだけで、Result は gateway の意味のまま', () => {
  const words: Outcome = { returned: { ok: true, value: WORDS } }
  const failed = (failure: ApiFailure): Outcome => ({ returned: { ok: false, failure } })

  test.each<EntryCase>([
    { cell: '成功（非空）', kind: 'ok', expected: words },
    { cell: '成功（0 語）', kind: 'ok', values: { words: [] }, expected: { returned: { ok: true, value: [] } } },
    { cell: '成功（1 語）', kind: 'ok', values: { words: [WORDS[1]] }, expected: { returned: { ok: true, value: [WORDS[1]] } } },
    { cell: '失敗 Result', kind: 'fail', expected: failed(FAILURES.getVocabularyTestSession) },
    { cell: 'reject', kind: 'reject', expected: { thrown: 'getVocabularyTestSession rejected' } },
  ])('#6 cq-059 C3 [表B getVocabularyTestSession/$cell] 送信と既読の変更は 0 件', async (entry) => {
    const success: Outcome = entry.values === undefined ? words : entry.expected

    await expectReadOnly('getVocabularyTestSession', entry, (queries) => queries.getVocabularyTestSession(), [
      entry.expected,
      success,
    ])
  })
})

// ---------------------------------------------------------------------------
// #6・#11 成功の後の失敗
// ---------------------------------------------------------------------------
describe('#6・#11 成功の後の失敗は、前の回の値を返さず、失敗の種類も変えずに、読むだけ', () => {
  // 429 の前後に別の種類を置く。先頭と末尾は成功。
  const ALTERNATING: ReadonlyArray<ApiFailure> = [
    { kind: 'network' },
    { kind: 'server', status: 500 },
    { kind: 'rate_limited', retryAfterSeconds: 90, scope: 'monthly', detail: 'limit' },
    { kind: 'unauthorized' },
    { kind: 'not_found', subject: 'item' },
  ]
  const SCRIPT: ReadonlyArray<Kind> = ['ok', 'fail', 'fail', 'fail', 'reject', 'fail', 'ok']
  // harness の failures は呼出の回で引くので、成功と reject の回の分を埋める。
  const failures = [ALTERNATING[0], ALTERNATING[1], ALTERNATING[2], ALTERNATING[3], ALTERNATING[0], ALTERNATING[4]]
  const resultFailures = [ALTERNATING[1], ALTERNATING[2], ALTERNATING[3], ALTERNATING[4]]

  async function collect(name: ReadName, call: (queries: LearningQueries) => Promise<unknown>) {
    const { queries, log } = harness({ [name]: SCRIPT }, { failures })
    const outcomes: Outcome[] = []
    for (let at = 0; at < SCRIPT.length; at += 1) {
      outcomes.push(await outcomeOf(() => call(queries)))
      await passTime()
    }
    expect(writesIn(log)).toStrictEqual([])
    expect(readsIn(log)).toStrictEqual(SCRIPT.map(() => name))
    expect(vi.getTimerCount()).toBe(0)
    return outcomes
  }

  const resultOutcomes = (value: unknown, rejected: string): Outcome[] => [
    { returned: { ok: true, value } },
    { returned: { ok: false, failure: resultFailures[0] } },
    { returned: { ok: false, failure: resultFailures[1] } },
    { returned: { ok: false, failure: resultFailures[2] } },
    { thrown: rejected },
    { returned: { ok: false, failure: resultFailures[3] } },
    { returned: { ok: true, value } },
  ]

  const nullOutcomes = (value: unknown): Outcome[] => [
    { returned: value },
    { returned: null },
    { returned: null },
    { returned: null },
    { returned: null },
    { returned: null },
    { returned: value },
  ]

  test('#11 learning:ctr-03-a [表B getRegisteredTerms/成功の後の失敗] 失敗はそのまま返り、前の回の集合を返さない', async () => {
    const outcomes = await collect('listRegisteredTerms', (queries) => queries.getRegisteredTerms())

    expect(outcomes).toStrictEqual(resultOutcomes(new Set(['yield', 'apt', 'moot']), 'listRegisteredTerms rejected'))
  })

  test('#6 cq-059 C3 [表B getVocabularyTestSession/成功の後の失敗] 失敗はそのまま返り、前の回の出題を返さない', async () => {
    const outcomes = await collect('getVocabularyTestSession', (queries) => queries.getVocabularyTestSession())

    expect(outcomes).toStrictEqual(resultOutcomes(WORDS, 'getVocabularyTestSession rejected'))
  })

  test('#11 learning:ctr-03-a [表B getStreak/成功の後の失敗] 失敗は null で、前の回の view を返さない', async () => {
    const outcomes = await collect('getListeningStreak', (queries) => queries.getStreak(null))

    expect(outcomes).toStrictEqual(nullOutcomes({ ...STREAK, justIncreased: false }))
  })

  test('#11 learning:ctr-03-a [表B getDifficultySuggestion/成功の後の失敗] 失敗は null で、前の回の view を返さない', async () => {
    const outcomes = await collect('getDifficultySuggestion', (queries) => queries.getDifficultySuggestion())

    expect(outcomes).toStrictEqual(nullOutcomes({ suggested: 'eiken_2', reason: 'r' }))
  })

  test('#11 learning:ctr-03-a [表B getDashboard/成功の後の失敗] 失敗した slot はその回も null で、前の回の値を返さない', async () => {
    const rounds: ReadonlyArray<readonly [Kind, Kind, Kind]> = [
      ['ok', 'ok', 'ok'],
      ['fail', 'ok', 'reject'],
      ['ok', 'reject', 'fail'],
      ['reject', 'fail', 'ok'],
      ['ok', 'ok', 'ok'],
    ]
    const { queries, log } = harness({
      getLearningDashboard: rounds.map(([body]) => body),
      getVocabularySummary: rounds.map(([, words]) => words),
      countDueTestItems: rounds.map(([, , due]) => due),
    })
    const results: Outcome[] = []
    for (let at = 0; at < rounds.length; at += 1) {
      results.push(await outcomeOf(() => queries.getDashboard()))
      await passTime()
    }

    expect(results).toStrictEqual(rounds.map(([body, words, due]) => ({ returned: resultOf(body, words, due) })))
    expect(writesIn(log)).toStrictEqual([])
    expect(readsIn(log)).toStrictEqual(rounds.flatMap(() => [...DASHBOARD_READS]).sort())
    expect(vi.getTimerCount()).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// #6・#11 失敗の種類と reject の理由の全部
// ---------------------------------------------------------------------------
// ApiFailure の種類が増えたら、ここが型エラーになる。
const EVERY_FAILURE: { readonly [K in ApiFailure['kind']]: Extract<ApiFailure, { readonly kind: K }> } = {
  network: { kind: 'network' },
  timeout: { kind: 'timeout' },
  unauthorized: { kind: 'unauthorized' },
  forbidden: { kind: 'forbidden' },
  not_found: { kind: 'not_found', subject: 'item' },
  conflict: { kind: 'conflict' },
  rate_limited: { kind: 'rate_limited', retryAfterSeconds: 45, scope: 'daily', detail: 'busy' },
  validation: { kind: 'validation', detail: 'bad', reason: 'rule' },
  server: { kind: 'server', status: 500 },
  unknown: { kind: 'unknown', status: 418 },
}

const REASONS: ReadonlyArray<{ readonly label: string; readonly reason: (message: string) => Error }> = [
  { label: 'Error', reason: (message) => new Error(message) },
  { label: 'TypeError', reason: (message) => new TypeError(message) },
  { label: 'AbortError', reason: (message) => new DOMException(message, 'AbortError') },
  { label: 'SyntaxError', reason: (message) => new SyntaxError(message) },
  { label: 'RangeError', reason: (message) => new RangeError(message) },
]

const FOUND: Outcome = { returned: { ok: true, value: new Set(['yield', 'apt', 'moot']) } }
const VIEW: Outcome = { returned: { ...STREAK, justIncreased: false } }
const OFFERED: Outcome = { returned: { suggested: 'eiken_2', reason: 'r' } }
const SESSION: Outcome = { returned: { ok: true, value: WORDS } }

describe('#6・#11 失敗 Result は、どの種類でも同じ扱いで、読むだけ', () => {
  test.each(Object.values(EVERY_FAILURE))('#11 learning:ctr-03-a [表B getRegisteredTerms/失敗 Result] 種類 $kind はそのまま返る', async (failure) => {
    const returned: Outcome = { returned: { ok: false, failure } }

    await expectReadOnly(
      'listRegisteredTerms',
      { cell: failure.kind, kind: 'fail', values: { failure }, expected: returned },
      (queries) => queries.getRegisteredTerms(),
      [returned, FOUND],
    )
  })

  test.each(Object.values(EVERY_FAILURE))('#11 learning:ctr-03-a [表B getStreak/失敗 Result] 種類 $kind は null', async (failure) => {
    await expectReadOnly(
      'getListeningStreak',
      { cell: failure.kind, kind: 'fail', values: { failure }, expected: { returned: null } },
      (queries) => queries.getStreak(null),
      [{ returned: null }, VIEW],
    )
  })

  test.each(Object.values(EVERY_FAILURE))('#11 learning:ctr-03-a [表B getDifficultySuggestion/失敗 Result] 種類 $kind は null', async (failure) => {
    await expectReadOnly(
      'getDifficultySuggestion',
      { cell: failure.kind, kind: 'fail', values: { failure }, expected: { returned: null } },
      (queries) => queries.getDifficultySuggestion(),
      [{ returned: null }, OFFERED],
    )
  })

  test.each(Object.values(EVERY_FAILURE))('#6 cq-059 C3 [表B getVocabularyTestSession/失敗 Result] 種類 $kind はそのまま返る', async (failure) => {
    const returned: Outcome = { returned: { ok: false, failure } }

    await expectReadOnly(
      'getVocabularyTestSession',
      { cell: failure.kind, kind: 'fail', values: { failure }, expected: returned },
      (queries) => queries.getVocabularyTestSession(),
      [returned, SESSION],
    )
  })

  test.each(Object.values(EVERY_FAILURE))('#11 learning:ctr-03-a [表B getDashboard/全部失敗 Result] 種類 $kind はどの slot も null', async (failure) => {
    await expectDashboardReadOnly('fail', 'fail', 'fail', { failure })
  })
})

describe('#6・#11 reject は、理由の型によらず同じ扱いで、読むだけ', () => {
  test.each(REASONS)('#11 learning:ctr-03-a [表B getRegisteredTerms/reject] 理由 $label はそのまま伝わる', async ({ reason }) => {
    const thrown: Outcome = { thrown: 'listRegisteredTerms rejected' }

    await expectReadOnly(
      'listRegisteredTerms',
      { cell: 'reject', kind: 'reject', values: { reason }, expected: thrown },
      (queries) => queries.getRegisteredTerms(),
      [thrown, FOUND],
    )
  })

  test.each(REASONS)('#11 learning:ctr-03-a [表B getStreak/reject] 理由 $label は null', async ({ reason }) => {
    await expectReadOnly(
      'getListeningStreak',
      { cell: 'reject', kind: 'reject', values: { reason }, expected: { returned: null } },
      (queries) => queries.getStreak(null),
      [{ returned: null }, VIEW],
    )
  })

  test.each(REASONS)('#11 learning:ctr-03-a [表B getDifficultySuggestion/reject] 理由 $label は null', async ({ reason }) => {
    await expectReadOnly(
      'getDifficultySuggestion',
      { cell: 'reject', kind: 'reject', values: { reason }, expected: { returned: null } },
      (queries) => queries.getDifficultySuggestion(),
      [{ returned: null }, OFFERED],
    )
  })

  test.each(REASONS)('#6 cq-059 C3 [表B getVocabularyTestSession/reject] 理由 $label はそのまま伝わる', async ({ reason }) => {
    const thrown: Outcome = { thrown: 'getVocabularyTestSession rejected' }

    await expectReadOnly(
      'getVocabularyTestSession',
      { cell: 'reject', kind: 'reject', values: { reason }, expected: thrown },
      (queries) => queries.getVocabularyTestSession(),
      [thrown, SESSION],
    )
  })

  test.each(REASONS)('#11 learning:ctr-03-a [表B getDashboard/全部 reject] 理由 $label はどの slot も null', async ({ reason }) => {
    await expectDashboardReadOnly('reject', 'reject', 'reject', { reason })
  })
})
