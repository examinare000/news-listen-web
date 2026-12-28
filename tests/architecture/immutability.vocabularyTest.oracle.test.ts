// 単語テストの公開 view の同一性・深い凍結・項目の集合・遷移の前後の別参照（cq-064 C1・C2・C4・C5・C6。web-slice-oracle-06）。
// 状態へは公開の command だけで到達させる。queries・gateway・wait・shuffle は手書きの fake。
// 状態を作る helper は view を読まない。「2 回目の読みから別の参照を返す」実装を、検査の読みより前に読み切らないようにするため。
//
// 検出しない形:
// - 4 回目以降の読みから初めて別の参照を返す実装（同じ状態で読むのは 3 回）。
// - prototype に足した property・getter（項目の集合は own property だけを見る）。
// - 表 D に無い遷移（取得中の再開始 LD → LD）だけで参照を使い回す形。
// - 経路を 2 段以上重ねて作った状態（再テストの後に再開した loading など）と、その状態からの遷移でだけ崩れる形。
// - 遷移の後、さらに次の遷移で古い view を書き換える形（比較するのは直前に持っていた view だけ）。
// - retestFeedback の項目の集合（条件は progress と summary）。
//
// 分類の理由: vocabularyTestSession.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createVocabularyTestSession, type VocabularyTestSession } from '@/lib/learning/application/vocabularyTestSession'
import type { VocabularyTestWordRecord } from '@/lib/learning/application/ports'
import type { VocabularyTestView } from '@/lib/learning/application/readModels'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------
function isDeepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true
  return Object.isFrozen(value) && Reflect.ownKeys(value).every((key) => isDeepFrozen(Reflect.get(value, key)))
}

/** 列挙できない property と symbol も含めた項目の集合。 */
function keysOf(value: object): string[] {
  return Reflect.ownKeys(value).map(String).sort()
}

/** 遷移の後: 別の参照が返り、遷移前に持っていた view の中身は変わらない。 */
function expectReplaced(held: VocabularyTestView, snapshot: VocabularyTestView, after: VocabularyTestView): void {
  expect(after).not.toBe(held)
  expect(held).toStrictEqual(snapshot)
}

describe('cq-064 判定の対照', () => {
  test('cq-064 C2 対照: 外側・入れ子・列挙できない項目のどれかが未凍結なら false', () => {
    expect(isDeepFrozen({ choices: Object.freeze([]) })).toBe(false)
    expect(isDeepFrozen(Object.freeze({ choices: [] }))).toBe(false)
    expect(isDeepFrozen(Object.freeze({ choices: Object.freeze([{}]) }))).toBe(false)
    expect(isDeepFrozen(Object.freeze(Object.defineProperty({}, 'hidden', { value: {} })))).toBe(false)
    expect(isDeepFrozen(Object.freeze({ choices: Object.freeze([Object.freeze({})]), summary: null }))).toBe(true)
  })

  test('cq-064 C4 対照: 列挙できない項目と symbol の項目も集合に現れる', () => {
    const value = Object.defineProperty({ b: 1, [Symbol('s')]: 2 }, 'a', { value: 3 })

    expect(keysOf(value)).toStrictEqual(['Symbol(s)', 'a', 'b'])
  })

  test('cq-064 C5 対照: 同じ参照・後から中身が変わる view は落ち、別の参照で元が変わらなければ通る', () => {
    const before = { phase: 'loading' } as VocabularyTestView
    let current = 'loading'
    const live = Object.freeze({
      get phase() {
        return current
      },
    }) as VocabularyTestView
    const liveSnapshot = structuredClone({ phase: live.phase }) as VocabularyTestView
    current = 'empty'

    expect(() => expectReplaced(before, structuredClone(before), before)).toThrow()
    expect(() => expectReplaced(live, liveSnapshot, { ...before })).toThrow()
    expect(() => expectReplaced(before, structuredClone(before), { ...before })).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------
type Words = ReadonlyArray<VocabularyTestWordRecord>
type Fetched = Result<Words, ApiFailure>
type Sent = Result<void, ApiFailure>

// id は昇順・降順・逆順のどれとも違う並び。語ごとに全項目が違う。
const WORDS: Words = [
  { vocabularyId: 'v-m', term: 'harbor', meaning: '港', example: 'Ships rest in the harbor.', distractors: ['丘', '橋', '塔'] },
  { vocabularyId: 'v-c', term: 'meadow', meaning: '草原', example: 'Sheep graze in the meadow.', distractors: ['洞窟'] },
  { vocabularyId: 'v-t', term: 'lantern', meaning: '提灯', example: 'A lantern lit the path.', distractors: ['風鈴', '扇子'] },
  { vocabularyId: 'v-f', term: 'orchard', meaning: '果樹園', example: 'Apples fill the orchard.', distractors: ['温室', '納屋', '水車'] },
]

const DONE: Sent = { ok: true, value: undefined }
const FAILED: { readonly ok: false; readonly failure: ApiFailure } = { ok: false, failure: { kind: 'server', status: 503 } }
const fetched = (value: Words): Fetched => ({ ok: true, value })

function harness() {
  const fetches: Array<{ readonly resolve: (value: Fetched) => void }> = []
  const submits: Array<{ readonly resolve: (value: Sent) => void }> = []
  const waits: Array<{ readonly resolve: () => void }> = []
  const session = createVocabularyTestSession({
    queries: {
      getVocabularyTestSession: () =>
        new Promise((resolve) => {
          fetches.push({ resolve })
        }),
    },
    gateway: {
      submitVocabularyTestResults: () =>
        new Promise((resolve) => {
          submits.push({ resolve })
        }),
    },
    wait: () =>
      new Promise<void>((resolve) => {
        waits.push({ resolve })
      }),
    shuffle: (choices) => [...choices.slice(1), choices[0]],
  })
  return { session, fetches, submits, waits }
}

type Harness = ReturnType<typeof harness>

function last<T>(items: ReadonlyArray<T>): T {
  const item = items.at(-1)
  if (item === undefined) throw new Error('呼出が記録されていない')
  return item
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

// command の呼出は await せず、fake の決着の後に flush で流し切る。
async function startWith(h: Harness, response: Fetched): Promise<void> {
  void h.session.startVocabularyTest()
  last(h.fetches).resolve(response)
  await flush()
}

async function assessEach(h: Harness, knowns: ReadonlyArray<boolean>): Promise<void> {
  for (const known of knowns) {
    void h.session.assessVocabulary(known)
    await flush()
  }
}

async function advance(h: Harness): Promise<void> {
  last(h.waits).resolve()
  await flush()
}

async function respond(h: Harness, response: Sent): Promise<void> {
  last(h.submits).resolve(response)
  await flush()
}

/** meadow だけ「知っている」にして再テストに入る（harbor・lantern・orchard）。 */
async function toRetest(h: Harness): Promise<void> {
  await startWith(h, fetched(WORDS))
  await assessEach(h, [false, true, false, false])
}

async function toLocked(h: Harness): Promise<void> {
  await toRetest(h)
  void h.session.answerRetest('港')
}

async function toLastRetestWord(h: Harness): Promise<void> {
  await toLocked(h)
  await advance(h)
  void h.session.answerRetest('扇子')
  await advance(h)
}

async function toLastLocked(h: Harness, choice = '果樹園'): Promise<void> {
  await toLastRetestWord(h)
  void h.session.answerRetest(choice)
}

async function toLastAssessment(h: Harness): Promise<void> {
  await startWith(h, fetched(WORDS))
  await assessEach(h, [true, true, true])
}

async function toSubmitting(h: Harness): Promise<void> {
  await toLastAssessment(h)
  await assessEach(h, [true])
}

async function toSubmittingByRetest(h: Harness): Promise<void> {
  await toLastLocked(h)
  await advance(h)
}

async function toSubmitError(h: Harness): Promise<void> {
  await toSubmitting(h)
  await respond(h, FAILED)
}

async function toSubmitErrorByRetest(h: Harness): Promise<void> {
  await toSubmittingByRetest(h)
  await respond(h, FAILED)
}

async function toResubmitting(h: Harness): Promise<void> {
  await toSubmitError(h)
  void h.session.submitVocabularyTest()
  await flush()
}

async function toSubmitErrorByResend(h: Harness): Promise<void> {
  await toResubmitting(h)
  await respond(h, FAILED)
}

async function toResult(h: Harness): Promise<void> {
  await toSubmitting(h)
  await respond(h, DONE)
}

async function toResultByRetest(h: Harness): Promise<void> {
  await toSubmittingByRetest(h)
  await respond(h, DONE)
}

async function toResultByResend(h: Harness): Promise<void> {
  await toResubmitting(h)
  await respond(h, DONE)
}

async function toReloadError(h: Harness): Promise<void> {
  await toResult(h)
  await startWith(h, FAILED)
}

const inFlight = (reaching: (h: Harness) => Promise<void>) => async (h: Harness) => {
  await reaching(h)
  void h.session.startVocabularyTest()
}

// ---------------------------------------------------------------------------
// 状態（表 A の 9 状態。同じ状態でも、作る経路ごとに別に流す）
// ---------------------------------------------------------------------------
interface State {
  readonly name: string
  readonly reach: (h: Harness) => Promise<void>
  readonly label: Partial<VocabularyTestView>
}

const STATES: ReadonlyArray<State> = [
  { name: 'LD 初期', reach: () => Promise.resolve(), label: { phase: 'loading' } },
  {
    name: 'LD 取得中',
    reach: (h) => {
      void h.session.startVocabularyTest()
      return Promise.resolve()
    },
    label: { phase: 'loading' },
  },
  { name: 'LD 再開中', reach: inFlight(toResult), label: { phase: 'loading' } },
  { name: 'LD 再取得中', reach: inFlight((h) => startWith(h, FAILED)), label: { phase: 'loading' } },
  { name: 'EM', reach: (h) => startWith(h, fetched([])), label: { phase: 'empty' } },
  { name: 'SA', reach: (h) => startWith(h, fetched(WORDS)), label: { phase: 'self-assessment' } },
  {
    name: 'SA 最後の語',
    reach: async (h) => {
      await startWith(h, fetched(WORDS))
      await assessEach(h, [false, true, false])
    },
    label: { phase: 'self-assessment', currentTerm: 'orchard' },
  },
  { name: 'RT', reach: toRetest, label: { phase: 'retest', isAnswerLocked: false } },
  { name: 'RT 最後の語', reach: toLastRetestWord, label: { phase: 'retest', currentTerm: 'orchard', isAnswerLocked: false } },
  { name: 'RL 最後の語', reach: (h) => toLastLocked(h), label: { phase: 'retest', currentTerm: 'orchard', isAnswerLocked: true } },
  { name: 'RL', reach: toLocked, label: { phase: 'retest', isAnswerLocked: true } },
  { name: 'SB', reach: toSubmitting, label: { phase: 'submitting' } },
  { name: 'SB 再テストから', reach: toSubmittingByRetest, label: { phase: 'submitting' } },
  { name: 'SB 再送中', reach: toResubmitting, label: { phase: 'submitting' } },
  { name: 'RS', reach: toResult, label: { phase: 'result' } },
  { name: 'RS 再テストから', reach: toResultByRetest, label: { phase: 'result' } },
  { name: 'RS 再送から', reach: toResultByResend, label: { phase: 'result' } },
  { name: 'EL', reach: (h) => startWith(h, FAILED), label: { phase: 'error', errorReason: 'load' } },
  { name: 'EL 再開から', reach: toReloadError, label: { phase: 'error', errorReason: 'load' } },
  { name: 'ES', reach: toSubmitError, label: { phase: 'error', errorReason: 'submit' } },
  { name: 'ES 再テストから', reach: toSubmitErrorByRetest, label: { phase: 'error', errorReason: 'submit' } },
  { name: 'ES 再送失敗から', reach: toSubmitErrorByResend, label: { phase: 'error', errorReason: 'submit' } },
]

// ---------------------------------------------------------------------------
// #9・#10: 同一性・凍結・項目の集合
// ---------------------------------------------------------------------------
describe('cq-064 C1: 状態が同じ間は、view を読むたびに同じ参照', () => {
  test.each(STATES)('cq-064 C1 — $name で 3 回読む', async ({ reach, label }) => {
    const h = harness()
    await reach(h)

    const first = h.session.vocabularyTestView()
    const second = h.session.vocabularyTestView()
    const third = h.session.vocabularyTestView()

    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(first).toMatchObject(label)
  })
})

const VIEW_KEYS = [
  'choices',
  'currentExample',
  'currentTerm',
  'errorReason',
  'isAnswerLocked',
  'phase',
  'progress',
  'retestFeedback',
  'summary',
]

describe('cq-064 C2・C4: どの状態の view も深く凍結済みで、項目は 9 個だけ', () => {
  test.each(STATES)('cq-064 C2・C4 — $name の view', async ({ reach, label }) => {
    const h = harness()
    await reach(h)

    const view = h.session.vocabularyTestView()

    expect(view).toMatchObject(label)
    expect(isDeepFrozen(view)).toBe(true)
    expect(keysOf(view)).toStrictEqual(VIEW_KEYS)
  })

  test.each([
    { word: '先頭の語', prepare: toRetest, choice: '塔', correctMeaning: '港' },
    { word: '最後の語', prepare: toLastRetestWord, choice: '納屋', correctMeaning: '果樹園' },
  ])('cq-064 C2 — $word の誤答の合図を出している view も深く凍結済み', async ({ prepare, choice, correctMeaning }) => {
    const h = harness()
    await prepare(h)
    void h.session.answerRetest(choice)

    const view = h.session.vocabularyTestView()

    expect(view.retestFeedback).toStrictEqual({ kind: 'incorrect', correctMeaning })
    expect(isDeepFrozen(view)).toBe(true)
    expect(keysOf(view)).toStrictEqual(VIEW_KEYS)
  })
})

// ---------------------------------------------------------------------------
// #13: progress・summary の項目の集合
// ---------------------------------------------------------------------------
describe('cq-064 C6: progress の項目は position と total だけ', () => {
  const states = [
    { name: 'SA', reach: (h: Harness) => startWith(h, fetched(WORDS)), progress: { position: 1, total: 4 } },
    {
      name: 'SA（2 語目）',
      reach: async (h: Harness) => {
        await startWith(h, fetched(WORDS))
        await assessEach(h, [false])
      },
      progress: { position: 2, total: 4 },
    },
    { name: 'RT', reach: toRetest, progress: { position: 1, total: 3 } },
    { name: 'RL', reach: toLocked, progress: { position: 1, total: 3 } },
    {
      name: 'RT（2 語目）',
      reach: async (h: Harness) => {
        await toLocked(h)
        await advance(h)
      },
      progress: { position: 2, total: 3 },
    },
    {
      name: 'SA（最後の語）',
      reach: async (h: Harness) => {
        await startWith(h, fetched(WORDS))
        await assessEach(h, [false, true, false])
      },
      progress: { position: 4, total: 4 },
    },
    { name: 'RT（最後の語）', reach: toLastRetestWord, progress: { position: 3, total: 3 } },
    { name: 'RL（最後の語）', reach: (h: Harness) => toLastLocked(h), progress: { position: 3, total: 3 } },
  ]

  test.each(states)('cq-064 C6 — $name の progress', async ({ reach, progress }) => {
    const h = harness()
    await reach(h)

    const view = h.session.vocabularyTestView()

    expect(view.progress).toStrictEqual(progress)
    expect(keysOf(view.progress ?? {})).toStrictEqual(['position', 'total'])
  })
})

describe('cq-064 C6: summary の項目は 3 つの件数だけ', () => {
  const states = [
    {
      name: '最後の自己評価から送った result',
      reach: async (h: Harness) => {
        await toSubmitting(h)
        await respond(h, DONE)
      },
      summary: { knownCount: 4, retestCount: 0, retestCorrectCount: 0 },
    },
    {
      name: '再テストから送った result',
      reach: async (h: Harness) => {
        await toLastLocked(h)
        await advance(h)
        await respond(h, DONE)
      },
      summary: { knownCount: 1, retestCount: 3, retestCorrectCount: 2 },
    },
    { name: '再送から送った result', reach: toResultByResend, summary: { knownCount: 4, retestCount: 0, retestCorrectCount: 0 } },
    {
      name: '再テスト後の再送から送った result',
      reach: async (h: Harness) => {
        await toSubmitErrorByRetest(h)
        void h.session.submitVocabularyTest()
        await respond(h, DONE)
      },
      summary: { knownCount: 1, retestCount: 3, retestCorrectCount: 2 },
    },
  ]

  test.each(states)('cq-064 C6 — $name の summary', async ({ reach, summary }) => {
    const h = harness()
    await reach(h)

    const view = h.session.vocabularyTestView()

    expect(view.summary).toStrictEqual(summary)
    expect(keysOf(view.summary ?? {})).toStrictEqual(['knownCount', 'retestCorrectCount', 'retestCount'])
  })
})

// ---------------------------------------------------------------------------
// #12: 表 D の遷移
// ---------------------------------------------------------------------------
interface Transition {
  readonly name: string
  /** 遷移元まで進める。 */
  readonly prepare: (h: Harness) => Promise<void>
  readonly from: Partial<VocabularyTestView>
  readonly act: (h: Harness) => Promise<void>
  readonly to: Partial<VocabularyTestView>
}

const call = (command: (session: VocabularyTestSession) => Promise<Sent>) => async (h: Harness) => {
  void command(h.session)
  await flush()
}
const start = call((session) => session.startVocabularyTest())
const loading: Partial<VocabularyTestView> = { phase: 'loading' }
const loadStarted = (h: Harness) => {
  void h.session.startVocabularyTest()
  return Promise.resolve()
}
const resolveFetch = (response: Fetched) => async (h: Harness) => {
  last(h.fetches).resolve(response)
  await flush()
}

const TRANSITIONS: ReadonlyArray<Transition> = [
  { name: 'LD → EM', prepare: loadStarted, from: loading, act: resolveFetch(fetched([])), to: { phase: 'empty' } },
  { name: 'LD → SA', prepare: loadStarted, from: loading, act: resolveFetch(fetched(WORDS)), to: { phase: 'self-assessment' } },
  { name: 'LD → EL', prepare: loadStarted, from: loading, act: resolveFetch(FAILED), to: { phase: 'error', errorReason: 'load' } },
  {
    name: 'SA → SA（次の語）',
    prepare: (h) => startWith(h, fetched(WORDS)),
    from: { currentTerm: 'harbor' },
    act: call((s) => s.assessVocabulary(false)),
    to: { phase: 'self-assessment', currentTerm: 'meadow' },
  },
  {
    name: 'SA → RT',
    prepare: async (h) => {
      await startWith(h, fetched(WORDS))
      await assessEach(h, [false, true, false])
    },
    from: { phase: 'self-assessment', currentTerm: 'orchard' },
    act: call((s) => s.assessVocabulary(false)),
    to: { phase: 'retest' },
  },
  {
    name: 'SA → SB',
    prepare: toLastAssessment,
    from: { phase: 'self-assessment', currentTerm: 'orchard' },
    act: call((s) => s.assessVocabulary(true)),
    to: { phase: 'submitting' },
  },
  {
    name: 'RT → RL',
    prepare: toRetest,
    from: { phase: 'retest', isAnswerLocked: false },
    act: call((s) => s.answerRetest('塔')),
    to: { phase: 'retest', isAnswerLocked: true },
  },
  {
    name: 'RL → RT（次の語）',
    prepare: toLocked,
    from: { isAnswerLocked: true, currentTerm: 'harbor' },
    act: advance,
    to: { phase: 'retest', isAnswerLocked: false, currentTerm: 'lantern' },
  },
  {
    name: 'RL → SB',
    prepare: toLastLocked,
    from: { isAnswerLocked: true, currentTerm: 'orchard' },
    act: advance,
    to: { phase: 'submitting' },
  },
  { name: 'SB → RS', prepare: toSubmitting, from: { phase: 'submitting' }, act: (h) => respond(h, DONE), to: { phase: 'result' } },
  {
    name: 'SB → ES',
    prepare: toSubmitting,
    from: { phase: 'submitting' },
    act: (h) => respond(h, FAILED),
    to: { phase: 'error', errorReason: 'submit' },
  },
  {
    name: 'ES → SB',
    prepare: toSubmitError,
    from: { phase: 'error', errorReason: 'submit' },
    act: call((s) => s.submitVocabularyTest()),
    to: { phase: 'submitting' },
  },
  {
    name: 'RS → LD',
    prepare: async (h) => {
      await toSubmitting(h)
      await respond(h, DONE)
    },
    from: { phase: 'result' },
    act: start,
    to: loading,
  },
  { name: 'EL → LD', prepare: (h) => startWith(h, FAILED), from: { phase: 'error', errorReason: 'load' }, act: start, to: loading },
]

// 表 D の遷移のうち、遷移元を別の経路で作れるもの。
const loadingAgain: ReadonlyArray<readonly [string, (h: Harness) => Promise<void>]> = [
  ['再開', inFlight(toResult)],
  ['再取得', inFlight((h) => startWith(h, FAILED))],
]
const loadResults: ReadonlyArray<readonly [string, Fetched, Partial<VocabularyTestView>]> = [
  ['EM', fetched([]), { phase: 'empty' }],
  ['SA', fetched(WORDS), { phase: 'self-assessment' }],
  ['EL', FAILED, { phase: 'error', errorReason: 'load' }],
]
const submitting: Partial<VocabularyTestView> = { phase: 'submitting' }
const submitError: Partial<VocabularyTestView> = { phase: 'error', errorReason: 'submit' }
const resubmit = call((s) => s.submitVocabularyTest())

const ROUTE_TRANSITIONS: ReadonlyArray<Transition> = [
  ...loadingAgain.flatMap(([route, prepare]) =>
    loadResults.map(([destination, response, to]) => ({
      name: `LD → ${destination}（${route}）`,
      prepare,
      from: loading,
      act: resolveFetch(response),
      to,
    })),
  ),
  {
    name: 'SA → SA（3 語目）',
    prepare: async (h) => {
      await startWith(h, fetched(WORDS))
      await assessEach(h, [false])
    },
    from: { currentTerm: 'meadow' },
    act: call((s) => s.assessVocabulary(true)),
    to: { phase: 'self-assessment', currentTerm: 'lantern' },
  },
  {
    name: 'SA → RT（最後の語は知っている）',
    prepare: async (h) => {
      await startWith(h, fetched(WORDS))
      await assessEach(h, [false, true, false])
    },
    from: { phase: 'self-assessment', currentTerm: 'orchard' },
    act: call((s) => s.assessVocabulary(true)),
    to: { phase: 'retest' },
  },
  {
    name: 'RT → RL（最後の語）',
    prepare: toLastRetestWord,
    from: { isAnswerLocked: false, currentTerm: 'orchard' },
    act: call((s) => s.answerRetest('果樹園')),
    to: { phase: 'retest', isAnswerLocked: true },
  },
  {
    name: 'RL → RT（3 語目）',
    prepare: async (h) => {
      await toLocked(h)
      await advance(h)
      void h.session.answerRetest('風鈴')
    },
    from: { isAnswerLocked: true, currentTerm: 'lantern' },
    act: advance,
    to: { phase: 'retest', isAnswerLocked: false, currentTerm: 'orchard' },
  },
  {
    name: 'RL → SB（誤答）',
    prepare: (h) => toLastLocked(h, '納屋'),
    from: { isAnswerLocked: true, currentTerm: 'orchard' },
    act: advance,
    to: submitting,
  },
  { name: 'SB → RS（再テストから）', prepare: toSubmittingByRetest, from: submitting, act: (h) => respond(h, DONE), to: { phase: 'result' } },
  { name: 'SB → RS（再送）', prepare: toResubmitting, from: submitting, act: (h) => respond(h, DONE), to: { phase: 'result' } },
  { name: 'SB → ES（再テストから）', prepare: toSubmittingByRetest, from: submitting, act: (h) => respond(h, FAILED), to: submitError },
  { name: 'SB → ES（再送）', prepare: toResubmitting, from: submitting, act: (h) => respond(h, FAILED), to: submitError },
  { name: 'ES → SB（再テストから）', prepare: toSubmitErrorByRetest, from: submitError, act: resubmit, to: submitting },
  { name: 'ES → SB（再送失敗から）', prepare: toSubmitErrorByResend, from: submitError, act: resubmit, to: submitting },
  { name: 'RS → LD（再テストから）', prepare: toResultByRetest, from: { phase: 'result' }, act: start, to: loading },
  { name: 'RS → LD（再送から）', prepare: toResultByResend, from: { phase: 'result' }, act: start, to: loading },
  { name: 'EL → LD（再開から）', prepare: toReloadError, from: { phase: 'error', errorReason: 'load' }, act: start, to: loading },
]

describe('cq-064 C5: 状態が変わったら別の参照を返し、前の view は変わらない', () => {
  test.each([...TRANSITIONS, ...ROUTE_TRANSITIONS])('cq-064 C5 — $name', async ({ prepare, from, act, to }) => {
    const h = harness()
    await prepare(h)
    const held = h.session.vocabularyTestView()
    expect(held).toMatchObject(from)
    const snapshot = structuredClone(held)

    await act(h)
    const after = h.session.vocabularyTestView()

    expect(after).toMatchObject(to)
    expectReplaced(held, snapshot, after)
  })
})
