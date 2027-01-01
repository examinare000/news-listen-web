// 単語テスト session の command の戻り値・非受付・送信・再送・世代の切替の条件を崩した実装が落ちる検査
// （cq-060 C1・C2、cq-061 C3、cq-062 C2・C3、cq-063 C1・C3・C4、cq-064 C3、learning:ctr-01-d2・d3、learning:ctr-16-g。web-slice-oracle-06）。
// 状態へは公開の command だけで到達させる。queries・gateway・wait・shuffle は手書きの fake。
// 呼出の戻りは直接 await せず settle で受ける。余計な送信や待ちを足した実装が、timeout でなく assert で落ちるようにするため。
//
// 検出しない形:
// - 失敗の Result の外側の object と失敗値の凍結・複製（web-dec-241 で検査の範囲外。値の一致だけを見る）。
// - gateway・queries・wait が reject または同期 throw する場合（対象の条件に無い）。
// - dispose そのものの呼出が通知や view の作り直しをする形のうち、保留中の処理が無いときだけ起きるもの。
// - 1 つの session で取得を 5 回以上、送信を 6 回以上重ねたときにだけ崩れる形。
// - 世代を切り替えた後、新しい世代の応答が先に戻り、そのあとで古い応答が戻る順序（流すのは古い応答が先の順）。
// - wait に渡す時間（既存の CI-VT15 が持つ）。
// - 出題の語の中身による分岐（語の打ち切りは domain の条件）。
// - 古い送信応答・古い待ちの解決で、view と通知を変えずに内部の state だけを進める形（世代の切替では view と listener を見る）。
// - 再送の本文を 1 周目の回答に固定する形（再開した 2 周目の送信の失敗からの再送は流さない）。
// - 初回の送信が 429（rate_limited）のときだけ、以後の再送を受け付けない形（429 の初回失敗の後の再送は流さない）。
// - 非受付の呼出を覚えておき、保留中の処理が無いまま次の command を呼んだときに余計な呼出を出す形。
// - 経路を 2 段以上重ねて作った状態（再テストの後に再開した loading など）でだけ崩れる形。
// - 先頭と最後以外の、特定の何語目かだけで分岐する形（状態は先頭の語と最後の語を流す）。
//
// 表 C のうち次の 4 マス（保留中の処理 × startVocabularyTest）は該当なし。submitting は送信の決着でだけ、
// retest のロックは待ちの解決でだけ抜け、dispose は state を変えないので、保留中に start が受け付けられる状態にならない。
// 代わりに表 A で、保留中の start が何も起こさず、その後に保留の処理が 1 回だけ反映されることを見る。
// - 最後の自己評価の送信: `cq-060 C1 — SB で startVocabularyTest()`
// - 最後の answerRetest の送信: `cq-060 C1 — SB 再テストから で startVocabularyTest()`
// - 再送: `cq-060 C1 — SB 再送中 で startVocabularyTest()`
// - answerRetest の待機: `cq-060 C1 — RL で startVocabularyTest()`・`cq-060 C1 — RL 最後の語 で startVocabularyTest()`
//
// 分類の理由: vocabularyTestSession.ts（APP）だけを値で import する unit。
import { describe, expect, test, vi, type Mock } from 'vitest'
import { createVocabularyTestSession, type VocabularyTestSession } from '@/lib/learning/application/vocabularyTestSession'
import type { VocabularyTestAnswerRecord, VocabularyTestWordRecord } from '@/lib/learning/application/ports'
import type { VocabularyTestView } from '@/lib/learning/application/readModels'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

// ---------------------------------------------------------------------------
// 見本
// ---------------------------------------------------------------------------
type Words = ReadonlyArray<VocabularyTestWordRecord>
type Fetched = Result<Words, ApiFailure>
type Sent = Result<void, ApiFailure>
type Body = ReadonlyArray<VocabularyTestAnswerRecord>

// id は昇順・降順・逆順のどれとも違う並び。語ごとに全項目が違う。
const WORDS: Words = [
  { vocabularyId: 'v-m', term: 'harbor', meaning: '港', example: 'Ships rest in the harbor.', distractors: ['丘', '橋', '塔'] },
  { vocabularyId: 'v-c', term: 'meadow', meaning: '草原', example: 'Sheep graze in the meadow.', distractors: ['洞窟'] },
  { vocabularyId: 'v-t', term: 'lantern', meaning: '提灯', example: 'A lantern lit the path.', distractors: ['風鈴', '扇子'] },
  { vocabularyId: 'v-f', term: 'orchard', meaning: '果樹園', example: 'Apples fill the orchard.', distractors: ['温室', '納屋', '水車'] },
]

// shuffle の fake は左へ 1 つ回す。並べ替えや反転をする実装と区別するため。
const HARBOR_CHOICES = ['丘', '橋', '塔', '港']
const LANTERN_CHOICES = ['風鈴', '扇子', '提灯']

const DONE: Sent = { ok: true, value: undefined }
const RATE_LIMITED: ApiFailure = { kind: 'rate_limited', retryAfterSeconds: 42, scope: 'daily', detail: 'daily limit reached' }
const SERVER: ApiFailure = { kind: 'server', status: 503 }
const NETWORK: ApiFailure = { kind: 'network' }
const failed = (failure: ApiFailure): { readonly ok: false; readonly failure: ApiFailure } => ({ ok: false, failure })
const fetched = (value: Words): Fetched => ({ ok: true, value })

/** 全語「知っている」の送信の本文。 */
const ALL_KNOWN_BODY: Body = [
  { vocabularyId: 'v-m', selfKnown: true, retestCorrect: null },
  { vocabularyId: 'v-c', selfKnown: true, retestCorrect: null },
  { vocabularyId: 'v-t', selfKnown: true, retestCorrect: null },
  { vocabularyId: 'v-f', selfKnown: true, retestCorrect: null },
]

/** meadow だけ「知っている」。再テストは harbor 正解・lantern 誤答で、orchard の正誤は引数。 */
const retestBody = (orchardCorrect: boolean): Body => [
  { vocabularyId: 'v-m', selfKnown: false, retestCorrect: true },
  { vocabularyId: 'v-c', selfKnown: true, retestCorrect: null },
  { vocabularyId: 'v-t', selfKnown: false, retestCorrect: false },
  { vocabularyId: 'v-f', selfKnown: false, retestCorrect: orchardCorrect },
]

const BASE: VocabularyTestView = {
  phase: 'loading',
  errorReason: null,
  currentTerm: null,
  currentExample: null,
  progress: null,
  choices: [],
  isAnswerLocked: false,
  retestFeedback: null,
  summary: null,
}
const viewOf = (over: Partial<VocabularyTestView>): VocabularyTestView => ({ ...BASE, ...over })
const selfAssessmentView = (index: number, total: number): VocabularyTestView =>
  viewOf({
    phase: 'self-assessment',
    currentTerm: WORDS[index].term,
    currentExample: WORDS[index].example,
    progress: { position: index + 1, total },
  })
const retestView = (term: string, choices: ReadonlyArray<string>, position: number, total: number): VocabularyTestView =>
  viewOf({ phase: 'retest', currentTerm: term, progress: { position, total }, choices })
const resultView = (knownCount: number, retestCount: number, retestCorrectCount: number): VocabularyTestView =>
  viewOf({ phase: 'result', summary: { knownCount, retestCount, retestCorrectCount } })
const SUBMIT_ERROR = viewOf({ phase: 'error', errorReason: 'submit' })
const LOAD_ERROR = viewOf({ phase: 'error', errorReason: 'load' })

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------
function harness() {
  const fetches: Array<{ readonly resolve: (value: Fetched) => void }> = []
  const submits: Array<{ readonly body: Body; readonly resolve: (value: Sent) => void }> = []
  const waits: Array<{ readonly resolve: () => void }> = []
  const shuffles: ReadonlyArray<string>[] = []
  const session = createVocabularyTestSession({
    queries: {
      getVocabularyTestSession: () =>
        new Promise((resolve) => {
          fetches.push({ resolve })
        }),
    },
    gateway: {
      submitVocabularyTestResults: (body) =>
        new Promise((resolve) => {
          submits.push({ body, resolve })
        }),
    },
    wait: () =>
      new Promise<void>((resolve) => {
        waits.push({ resolve })
      }),
    shuffle: (choices) => {
      shuffles.push(choices)
      return [...choices.slice(1), choices[0]]
    },
  })
  const calls = () => ({ fetches: fetches.length, submits: submits.length, waits: waits.length, shuffles: shuffles.length })
  return { session, fetches, submits, waits, calls }
}

type Harness = ReturnType<typeof harness>

function last<T>(items: ReadonlyArray<T>): T {
  const item = items.at(-1)
  if (item === undefined) throw new Error('呼出が記録されていない')
  return item
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** 呼出が決着していれば戻りを、していなければ 'pending' を返す。 */
function settle<T>(promise: Promise<T>): Promise<T | 'pending'> {
  return Promise.race([promise, flush().then(() => 'pending' as const)])
}

async function start(h: Harness, words: Words): Promise<void> {
  const pending = h.session.startVocabularyTest()
  last(h.fetches).resolve(fetched(words))
  await pending
}

async function assessEach(h: Harness, knowns: ReadonlyArray<boolean>): Promise<void> {
  for (const known of knowns) await h.session.assessVocabulary(known)
}

/** meadow だけ「知っている」にして再テストに入る（harbor・lantern・orchard）。 */
async function toRetest(h: Harness): Promise<void> {
  await start(h, WORDS)
  await assessEach(h, [false, true, false, false])
}

async function answerAndAdvance(h: Harness, choice: string): Promise<void> {
  const pending = h.session.answerRetest(choice)
  last(h.waits).resolve()
  await pending
}

async function toLastRetestWord(h: Harness): Promise<void> {
  await toRetest(h)
  await answerAndAdvance(h, '港')
  await answerAndAdvance(h, '扇子')
}

async function toLastAssessment(h: Harness): Promise<void> {
  await start(h, WORDS)
  await assessEach(h, [true, true, true])
}

/** 送信を保留した状態を作る。pending を object に包むのは、async 関数が Promise を待たないようにするため。 */
async function sendByAssess(h: Harness): Promise<{ pending: Promise<Sent> }> {
  await toLastAssessment(h)
  return { pending: h.session.assessVocabulary(true) }
}

async function sendByRetest(h: Harness, choice = '果樹園'): Promise<{ pending: Promise<Sent> }> {
  await toLastRetestWord(h)
  const pending = h.session.answerRetest(choice)
  last(h.waits).resolve()
  await flush()
  return { pending }
}

/** 送信の起点を指定して、その送信を失敗させた error(submit) にする。 */
async function failSend(h: Harness, send: (h: Harness) => Promise<{ pending: Promise<Sent> }>, failure: ApiFailure = NETWORK): Promise<void> {
  const { pending } = await send(h)
  last(h.submits).resolve(failed(failure))
  await pending
}

const toSubmitError = (h: Harness) => failSend(h, sendByAssess)
const toSubmitErrorByRetest = (h: Harness) => failSend(h, sendByRetest)

async function sendByResend(h: Harness): Promise<{ pending: Promise<Sent> }> {
  await toSubmitError(h)
  return { pending: h.session.submitVocabularyTest() }
}

async function sendByResendAfterRetest(h: Harness): Promise<{ pending: Promise<Sent> }> {
  await toSubmitErrorByRetest(h)
  return { pending: h.session.submitVocabularyTest() }
}

const toSubmitErrorByResend = (h: Harness) => failSend(h, sendByResend)

async function sendBySecondResend(h: Harness): Promise<{ pending: Promise<Sent> }> {
  await toSubmitErrorByResend(h)
  return { pending: h.session.submitVocabularyTest() }
}

async function succeedSend(h: Harness, send: (h: Harness) => Promise<{ pending: Promise<Sent> }>): Promise<void> {
  const { pending } = await send(h)
  last(h.submits).resolve(DONE)
  await pending
}

const toResult = (h: Harness) => succeedSend(h, sendByAssess)
const toResultByRetest = (h: Harness) => succeedSend(h, sendByRetest)
const toResultByResend = (h: Harness) => succeedSend(h, sendByResend)

async function toLoadError(h: Harness, failure: ApiFailure = NETWORK): Promise<void> {
  const pending = h.session.startVocabularyTest()
  last(h.fetches).resolve(failed(failure))
  await pending
}

/** result からの再開が失敗した error(load)。 */
async function toReloadError(h: Harness): Promise<void> {
  await toResult(h)
  await toLoadError(h)
}

// ---------------------------------------------------------------------------
// 「何も起きない」の判定
// ---------------------------------------------------------------------------
interface Mark {
  readonly view: VocabularyTestView
  readonly calls: ReturnType<Harness['calls']>
  readonly listener: Mock<() => void>
}

function mark(h: Harness): Mark {
  const listener = vi.fn<() => void>()
  h.session.subscribe(listener)
  return { view: h.session.vocabularyTestView(), calls: h.calls(), listener }
}

/** mark の後、fake の呼出が増えず、view が同じ参照のままで、通知も無いこと。 */
function expectUntouched(h: Harness, since: Mark): void {
  expect(h.calls()).toStrictEqual(since.calls)
  expect(h.session.vocabularyTestView()).toBe(since.view)
  expect(since.listener).not.toHaveBeenCalled()
}

// ---------------------------------------------------------------------------
// 表 A の状態
// ---------------------------------------------------------------------------
// 同じ phase でも、作る経路ごとに別の状態にする。経路（起点・何語目か・何度目か）で分岐する実装と区別するため。
type StateName =
  | 'LD 初期'
  | 'LD 取得中'
  | 'LD 再開中'
  | 'LD 再取得中'
  | 'EM'
  | 'SA'
  | 'SA 最後の語'
  | 'RT'
  | 'RT 最後の語'
  | 'RL'
  | 'RL 最後の語'
  | 'SB'
  | 'SB 再テストから'
  | 'SB 再送中'
  | 'RS'
  | 'RS 再テストから'
  | 'RS 再送から'
  | 'EL'
  | 'EL 再開から'
  | 'ES'
  | 'ES 再テストから'
  | 'ES 再送失敗から'

/** 保留中の処理が残る状態では、それを終わらせて、呼出が割り込んでも 1 回ずつ反映され、新しい呼出が出ないことを見る。 */
type Finish = () => Promise<void>
const nothing: Finish = () => Promise.resolve()

const finishPending =
  (h: Harness, pending: Promise<Sent>, respond: () => void, applied: VocabularyTestView): Finish =>
  async () => {
    const since = mark(h)
    respond()
    expect(await settle(pending)).toStrictEqual(DONE)
    expect(h.calls()).toStrictEqual(since.calls)
    expect(h.session.vocabularyTestView()).toStrictEqual(applied)
    expect(since.listener).toHaveBeenCalledTimes(1)
  }

const finishSend = (h: Harness, pending: Promise<Sent>, applied: VocabularyTestView): Finish =>
  finishPending(h, pending, () => last(h.submits).resolve(DONE), applied)

const inFlightFetch = (h: Harness): Finish => {
  const pending = h.session.startVocabularyTest()
  return finishPending(h, pending, () => last(h.fetches).resolve(fetched(WORDS)), selfAssessmentView(0, 4))
}

const at = (reaching: (h: Harness) => Promise<void>) => async (h: Harness) => {
  await reaching(h)
  return nothing
}

const REACH: Readonly<Record<StateName, (h: Harness) => Promise<Finish>>> = {
  'LD 初期': () => Promise.resolve(nothing),
  'LD 取得中': (h) => Promise.resolve(inFlightFetch(h)),
  'LD 再開中': async (h) => {
    await toResult(h)
    return inFlightFetch(h)
  },
  'LD 再取得中': async (h) => {
    await toLoadError(h)
    return inFlightFetch(h)
  },
  EM: at((h) => start(h, [])),
  SA: at((h) => start(h, WORDS)),
  'SA 最後の語': at(async (h) => {
    await start(h, WORDS)
    await assessEach(h, [false, true, false])
  }),
  RT: at(toRetest),
  'RT 最後の語': at(toLastRetestWord),
  RL: async (h) => {
    await toRetest(h)
    const pending = h.session.answerRetest('港')
    return finishPending(h, pending, () => last(h.waits).resolve(), retestView('lantern', LANTERN_CHOICES, 2, 3))
  },
  'RL 最後の語': async (h) => {
    await toLastRetestWord(h)
    const pending = h.session.answerRetest('果樹園')
    return async () => {
      const since = mark(h)
      last(h.waits).resolve()
      await flush()
      expect(h.calls()).toStrictEqual({ ...since.calls, submits: since.calls.submits + 1 })
      expect(since.listener).toHaveBeenCalledTimes(1)
      await finishSend(h, pending, resultView(1, 3, 2))()
    }
  },
  SB: async (h) => finishSend(h, (await sendByAssess(h)).pending, resultView(4, 0, 0)),
  'SB 再テストから': async (h) => finishSend(h, (await sendByRetest(h)).pending, resultView(1, 3, 2)),
  'SB 再送中': async (h) => finishSend(h, (await sendByResend(h)).pending, resultView(4, 0, 0)),
  RS: at(toResult),
  'RS 再テストから': at(toResultByRetest),
  'RS 再送から': at(toResultByResend),
  EL: at((h) => toLoadError(h)),
  'EL 再開から': at(toReloadError),
  ES: at(toSubmitError),
  'ES 再テストから': at(toSubmitErrorByRetest),
  'ES 再送失敗から': at(toSubmitErrorByResend),
}

const LABEL: Readonly<Record<StateName, Partial<VocabularyTestView>>> = {
  'LD 初期': { phase: 'loading' },
  'LD 取得中': { phase: 'loading' },
  'LD 再開中': { phase: 'loading' },
  'LD 再取得中': { phase: 'loading' },
  EM: { phase: 'empty' },
  SA: { phase: 'self-assessment', currentTerm: 'harbor' },
  'SA 最後の語': { phase: 'self-assessment', currentTerm: 'orchard' },
  RT: { phase: 'retest', currentTerm: 'harbor', isAnswerLocked: false },
  'RT 最後の語': { phase: 'retest', currentTerm: 'orchard', isAnswerLocked: false },
  RL: { phase: 'retest', currentTerm: 'harbor', isAnswerLocked: true },
  'RL 最後の語': { phase: 'retest', currentTerm: 'orchard', isAnswerLocked: true },
  SB: { phase: 'submitting' },
  'SB 再テストから': { phase: 'submitting' },
  'SB 再送中': { phase: 'submitting' },
  RS: { phase: 'result', summary: { knownCount: 4, retestCount: 0, retestCorrectCount: 0 } },
  'RS 再テストから': { phase: 'result', summary: { knownCount: 1, retestCount: 3, retestCorrectCount: 2 } },
  'RS 再送から': { phase: 'result', summary: { knownCount: 4, retestCount: 0, retestCorrectCount: 0 } },
  EL: { phase: 'error', errorReason: 'load' },
  'EL 再開から': { phase: 'error', errorReason: 'load' },
  ES: { phase: 'error', errorReason: 'submit' },
  'ES 再テストから': { phase: 'error', errorReason: 'submit' },
  'ES 再送失敗から': { phase: 'error', errorReason: 'submit' },
}

/** 条件に合う状態を全部挙げる。経路を足すと、非受付の検査にも自動で入る。 */
const statesWhere = (match: (label: Partial<VocabularyTestView>) => boolean): StateName[] =>
  (Object.keys(LABEL) as StateName[]).filter((name) => match(LABEL[name]))

async function reach(state: StateName): Promise<{ h: Harness; finish: Finish }> {
  const h = harness()
  const finish = await REACH[state](h)
  expect(h.session.vocabularyTestView()).toMatchObject(LABEL[state])
  return { h, finish }
}

describe('判定の対照', () => {
  test('cq-061 C3 対照: 呼出が増える・view が変わる・通知されると、判定が落ちる', async () => {
    const sent = await reach('ES')
    const beforeSend = mark(sent.h)
    void sent.h.session.submitVocabularyTest()

    expect(() => expectUntouched(sent.h, beforeSend)).toThrow()
    expect(sent.h.calls().submits).toBe(beforeSend.calls.submits + 1)
    expect(sent.h.session.vocabularyTestView()).not.toBe(beforeSend.view)
    expect(beforeSend.listener).toHaveBeenCalledTimes(1)
  })

  test('cq-060 C1 対照: 決着していない呼出は pending、決着した呼出は戻りになる', async () => {
    const h = harness()
    const pending = h.session.startVocabularyTest()

    expect(await settle(pending)).toBe('pending')
    last(h.fetches).resolve(fetched(WORDS))
    expect(await settle(pending)).toStrictEqual(DONE)
  })
})

/** 受け付けない呼出: 成功の Result を直ちに返し、何も起こさない。保留中の処理は後でそのまま反映される。 */
async function expectIgnored(state: StateName, call: (session: VocabularyTestSession) => Promise<Sent>): Promise<void> {
  const { h, finish } = await reach(state)
  const since = mark(h)

  const result = await settle(call(h.session))

  expectUntouched(h, since)
  expect(result).toStrictEqual(DONE)
  await finish()
}

// ---------------------------------------------------------------------------
// #1: assessVocabulary の非受付
// ---------------------------------------------------------------------------
describe('cq-061 C3（ctr-16 b・learning:ctr-01-d2）: self-assessment 以外の assessVocabulary は何も起こさない', () => {
  const states = statesWhere((label) => label.phase !== 'self-assessment')

  test.each(states.flatMap((state) => [true, false].map((known) => [state, known] as const)))(
    'cq-061 C3 — %s で assessVocabulary(%s)',
    async (state, known) => {
      await expectIgnored(state, (session) => session.assessVocabulary(known))
    },
  )
})

// ---------------------------------------------------------------------------
// #2: 受け付けた自己評価の戻りと遷移
// ---------------------------------------------------------------------------
describe('learning:ctr-01-d2: 送信を出さない自己評価は、同じ呼出が成功の Result を返す', () => {
  test.each([true, false])('learning:ctr-01-d2 — 途中の語（known=%s）: 次の語へ進む', async (known) => {
    const { h } = await reach('SA')
    const before = h.calls()

    const result = await settle(h.session.assessVocabulary(known))

    expect(result).toStrictEqual(DONE)
    expect(h.calls()).toStrictEqual(before)
    expect(h.session.vocabularyTestView()).toStrictEqual(selfAssessmentView(1, 4))
  })

  test.each([
    { known: true, total: 2 },
    { known: false, total: 3 },
  ])('learning:ctr-01-d2 — 最後の語（known=$known）から retest に入る', async ({ known, total }) => {
    const h = harness()
    await start(h, WORDS)
    await assessEach(h, [false, true, false])
    const before = h.calls()

    const result = await settle(h.session.assessVocabulary(known))

    expect(result).toStrictEqual(DONE)
    expect(h.calls()).toStrictEqual({ ...before, shuffles: before.shuffles + total })
    expect(h.session.vocabularyTestView()).toStrictEqual(retestView('harbor', HARBOR_CHOICES, 1, total))
  })
})

describe('learning:ctr-01-d2（表 B）: 最後の語の自己評価が出した送信の戻りは、同じ呼出が返す', () => {
  test('learning:ctr-01-d2 — 成功の送信: 成功の Result と result の view', async () => {
    const h = harness()
    await toLastAssessment(h)
    const before = h.calls()
    const pending = h.session.assessVocabulary(true)
    expect(h.calls()).toStrictEqual({ ...before, submits: before.submits + 1 })
    expect(last(h.submits).body).toStrictEqual(ALL_KNOWN_BODY)

    expect(await settle(pending)).toBe('pending')
    const sent = h.calls()
    last(h.submits).resolve(DONE)

    expect(await settle(pending)).toStrictEqual(DONE)
    expect(h.calls()).toStrictEqual(sent)
    expect(h.session.vocabularyTestView()).toStrictEqual(resultView(4, 0, 0))
  })

  test.each([SERVER, RATE_LIMITED])('learning:ctr-01-d2 — 失敗の送信（$kind）: 同じ失敗の Result と error(submit) の view', async (failure) => {
    const h = harness()
    await toLastAssessment(h)
    const before = h.calls()
    const pending = h.session.assessVocabulary(true)
    const sent = h.calls()
    expect(sent).toStrictEqual({ ...before, submits: before.submits + 1 })

    last(h.submits).resolve(failed(failure))

    expect(await settle(pending)).toStrictEqual(failed(failure))
    expect(h.calls()).toStrictEqual(sent)
    expect(h.session.vocabularyTestView()).toStrictEqual(SUBMIT_ERROR)
  })
})

// ---------------------------------------------------------------------------
// #3: answerRetest の非受付
// ---------------------------------------------------------------------------
describe('cq-062 C2・ctr-16 b: retest のロック前以外の answerRetest は待ちも送信もしない', () => {
  const states = statesWhere((label) => !(label.phase === 'retest' && label.isAnswerLocked === false))

  test.each(states.flatMap((state) => ['港', '塔'].map((choice) => [state, choice] as const)))(
    'cq-062 C2 — %s で answerRetest(%s)',
    async (state, choice) => {
      await expectIgnored(state, (session) => session.answerRetest(choice))
    },
  )
})

// ---------------------------------------------------------------------------
// #4: retest の answerRetest の戻り
// ---------------------------------------------------------------------------
describe('cq-062 C3・learning:ctr-01-d3: 最後の語の answerRetest は、送信の戻りを同じ呼出が返す', () => {
  test.each([
    { answer: '果樹園', correct: true, correctCount: 2 },
    { answer: '納屋', correct: false, correctCount: 1 },
  ])('learning:ctr-01-d3 — 回答 $answer で送信が成功: 成功の Result と result の view', async ({ answer, correct, correctCount }) => {
    const h = harness()
    await toLastRetestWord(h)
    const before = h.calls()
    const pending = h.session.answerRetest(answer)
    last(h.waits).resolve()
    await flush()
    expect(h.calls()).toStrictEqual({ ...before, waits: before.waits + 1, submits: before.submits + 1 })
    expect(last(h.submits).body).toStrictEqual(retestBody(correct))

    expect(await settle(pending)).toBe('pending')
    const sent = h.calls()
    last(h.submits).resolve(DONE)

    expect(await settle(pending)).toStrictEqual(DONE)
    expect(h.calls()).toStrictEqual(sent)
    expect(h.session.vocabularyTestView()).toStrictEqual(resultView(1, 3, correctCount))
  })

  test.each([
    { answer: '果樹園', failure: RATE_LIMITED },
    { answer: '納屋', failure: SERVER },
  ])('cq-062 C3 — 回答 $answer で送信が失敗（$failure.kind）: 同じ失敗の Result と error(submit) の view', async ({ answer, failure }) => {
    const h = harness()
    await toLastRetestWord(h)
    const before = h.calls()
    const pending = h.session.answerRetest(answer)
    last(h.waits).resolve()
    await flush()
    const sent = h.calls()
    expect(sent).toStrictEqual({ ...before, waits: before.waits + 1, submits: before.submits + 1 })

    last(h.submits).resolve(failed(failure))

    expect(await settle(pending)).toStrictEqual(failed(failure))
    expect(h.calls()).toStrictEqual(sent)
    expect(h.session.vocabularyTestView()).toStrictEqual(SUBMIT_ERROR)
  })

  test.each(['港', '塔'])('learning:ctr-01-d3 — 途中の語（回答 %s）: 送信せず成功の Result を返して次の語へ進む', async (choice) => {
    const { h } = await reach('RT')
    const before = h.calls()
    const pending = h.session.answerRetest(choice)
    last(h.waits).resolve()

    expect(await settle(pending)).toStrictEqual(DONE)
    expect(h.calls()).toStrictEqual({ ...before, waits: before.waits + 1 })
    expect(h.session.vocabularyTestView()).toStrictEqual(retestView('lantern', LANTERN_CHOICES, 2, 3))
  })
})

// ---------------------------------------------------------------------------
// #6: 再送の本文
// ---------------------------------------------------------------------------
describe('cq-063 C1: 再送の本文は初回と同じ順・同じ内容', () => {
  test.each([
    { origin: '最後の自己評価', send: sendByAssess, body: ALL_KNOWN_BODY, summary: resultView(4, 0, 0) },
    { origin: '最後の answerRetest', send: sendByRetest, body: retestBody(true), summary: resultView(1, 3, 2) },
  ])('cq-063 C1 — $origin の送信が失敗した後の再送', async ({ send, body, summary }) => {
    const h = harness()
    const { pending } = await send(h)
    last(h.submits).resolve(failed(SERVER))
    await pending
    const before = h.calls()

    const resent = h.session.submitVocabularyTest()

    expect(h.calls()).toStrictEqual({ ...before, submits: before.submits + 1 })
    expect(h.submits.map((s) => s.body)).toStrictEqual([body, body])
    const sent = h.calls()
    last(h.submits).resolve(DONE)
    expect(await settle(resent)).toStrictEqual(DONE)
    expect(h.calls()).toStrictEqual(sent)
    expect(h.session.vocabularyTestView()).toStrictEqual(summary)
  })

  test('cq-063 C1 — 再送が続けて失敗しても本文は変わらず、各呼出はその回の失敗の Result を返す', async () => {
    const h = harness()
    const { pending } = await sendByRetest(h)
    last(h.submits).resolve(failed(NETWORK))
    await pending

    // rate_limited の前にも後にも別の種類を置く。失敗を覚えて返し続ける実装や、種類でまとめる実装と区別するため。
    for (const failure of [SERVER, RATE_LIMITED, NETWORK]) {
      const before = h.calls()
      const resent = h.session.submitVocabularyTest()
      expect(h.calls()).toStrictEqual({ ...before, submits: before.submits + 1 })
      last(h.submits).resolve(failed(failure))
      expect(await settle(resent)).toStrictEqual(failed(failure))
      expect(h.calls()).toStrictEqual({ ...before, submits: before.submits + 1 })
      expect(h.session.vocabularyTestView()).toStrictEqual(SUBMIT_ERROR)
    }
    const before = h.calls()
    const succeeded = h.session.submitVocabularyTest()
    expect(h.calls()).toStrictEqual({ ...before, submits: before.submits + 1 })
    last(h.submits).resolve(DONE)

    expect(await settle(succeeded)).toStrictEqual(DONE)
    expect(h.calls()).toStrictEqual({ ...before, submits: before.submits + 1 })
    expect(h.submits.map((s) => s.body)).toStrictEqual(Array.from({ length: 5 }, () => retestBody(true)))
  })
})

// ---------------------------------------------------------------------------
// #7: submitVocabularyTest の非受付
// ---------------------------------------------------------------------------
describe('cq-063 C3（learning:ctr-01-d4）: error(submit) 以外の submitVocabularyTest は何も起こさない', () => {
  const states = statesWhere((label) => label.errorReason !== 'submit')

  test.each(states)('cq-063 C3 — %s で submitVocabularyTest()', async (state) => {
    await expectIgnored(state, (session) => session.submitVocabularyTest())
  })

  test('cq-063 C3 対照: ES では同じ記録器に送信が 1 件増え、view が submitting に変わる', async () => {
    const { h } = await reach('ES')
    const before = h.calls()

    const pending = h.session.submitVocabularyTest()

    expect(h.calls()).toStrictEqual({ ...before, submits: before.submits + 1 })
    expect(h.session.vocabularyTestView()).toStrictEqual(viewOf({ phase: 'submitting' }))
    last(h.submits).resolve(DONE)
    expect(await settle(pending)).toStrictEqual(DONE)
  })
})

// ---------------------------------------------------------------------------
// #5・#8・#11: 保留中の処理 × 世代の切替（表 C）
// ---------------------------------------------------------------------------
interface Held {
  readonly pending: Promise<Sent>
  /** 保留している処理を決着させる。 */
  readonly respond: () => void
  /** 切り替えないときに反映される view。 */
  readonly applied: VocabularyTestView
  /** 呼び手が受け取る戻り。世代を切り替えても同じ。 */
  readonly returned: Sent
}

type Arm = (h: Harness) => Promise<Held>

const FETCH_ORIGINS: ReadonlyArray<readonly [string, (h: Harness) => Promise<void>]> = [
  ['初期 loading', () => Promise.resolve()],
  ['result からの再開', toResult],
  ['error(load) からの再取得', (h) => toLoadError(h)],
  ['再テスト後の result からの再開', toResultByRetest],
  ['再送後の result からの再開', toResultByResend],
  ['再開に失敗した error(load) からの再取得', toReloadError],
]

const FETCH_OUTCOMES: ReadonlyArray<readonly [string, Fetched, VocabularyTestView, Sent]> = [
  ['3 語の成功', fetched(WORDS.slice(0, 3)), selfAssessmentView(0, 3), DONE],
  ['0 語の成功', fetched([]), viewOf({ phase: 'empty' }), DONE],
  ['失敗', failed(RATE_LIMITED), LOAD_ERROR, failed(RATE_LIMITED)],
]

const FETCH_CASES = FETCH_ORIGINS.flatMap(([origin, prepare]) =>
  FETCH_OUTCOMES.map(([outcome, response, applied, returned]) => ({
    name: `${origin}の取得 × ${outcome}`,
    arm: (async (h) => {
      await prepare(h)
      const pending = h.session.startVocabularyTest()
      const fetch = last(h.fetches)
      expect(h.session.vocabularyTestView()).toStrictEqual(BASE)
      return { pending, respond: () => fetch.resolve(response), applied, returned }
    }) satisfies Arm,
  })),
)

const SEND_CASES = [
  { row: 'cq-064 C3・ctr-16', name: '最後の自己評価の送信', send: sendByAssess, summary: resultView(4, 0, 0) },
  { row: 'cq-064 C3・learning:ctr-16-g', name: '最後の answerRetest の送信', send: sendByRetest, summary: resultView(1, 3, 2) },
  { row: 'cq-064 C3・cq-063 C4', name: '再送', send: sendByResend, summary: resultView(4, 0, 0) },
  { row: 'cq-064 C3・learning:ctr-16-g', name: '誤答で終える answerRetest の送信', send: (h: Harness) => sendByRetest(h, '納屋'), summary: resultView(1, 3, 1) },
  { row: 'cq-064 C3・cq-063 C4', name: '再テスト後の再送', send: sendByResendAfterRetest, summary: resultView(1, 3, 2) },
  { row: 'cq-064 C3・cq-063 C4', name: '2 度目の再送', send: sendBySecondResend, summary: resultView(4, 0, 0) },
].flatMap(({ row, name, send, summary }) =>
  [
    { outcome: '成功', response: DONE, applied: summary },
    { outcome: '失敗', response: failed(SERVER), applied: SUBMIT_ERROR },
  ].map(({ outcome, response, applied }) => ({
    row,
    name: `${name} × ${outcome}`,
    arm: (async (h) => {
      const { pending } = await send(h)
      const submit = last(h.submits)
      expect(h.session.vocabularyTestView()).toStrictEqual(viewOf({ phase: 'submitting' }))
      return { pending, respond: () => submit.resolve(response), applied, returned: response }
    }) satisfies Arm,
  })),
)

/** 切り替えた後に応答が戻っても、view は同じ参照で通知されず、呼び手は応答どおりの戻りを受け取る。 */
async function expectDiscardedAfterDispose(arm: Arm): Promise<void> {
  const h = harness()
  const held = await arm(h)
  const since = mark(h)

  h.session.dispose()
  held.respond()
  const result = await settle(held.pending)

  expectUntouched(h, since)
  expect(result).toStrictEqual(held.returned)
}

async function expectAppliedWithoutSwitch(arm: Arm): Promise<void> {
  const h = harness()
  const held = await arm(h)
  const since = mark(h)

  held.respond()

  expect(await settle(held.pending)).toStrictEqual(held.returned)
  expect(h.calls()).toStrictEqual(since.calls)
  expect(h.session.vocabularyTestView()).not.toBe(since.view)
  expect(h.session.vocabularyTestView()).toStrictEqual(held.applied)
  expect(since.listener).toHaveBeenCalledTimes(1)
}

describe('cq-064 C3・ctr-16（表 C）: 出題の取得の古い応答は view も通知も変えない', () => {
  test.each(FETCH_CASES)('cq-064 C3・ctr-16 — $name × dispose', async ({ arm }) => {
    await expectDiscardedAfterDispose(arm)
  })

  test.each(FETCH_CASES)('cq-064 C3・ctr-16 — $name × startVocabularyTest', async ({ arm }) => {
    const h = harness()
    const held = await arm(h)
    const before = h.calls()

    const restarted = h.session.startVocabularyTest()
    expect(h.calls()).toStrictEqual({ ...before, fetches: before.fetches + 1 })
    const since = mark(h)
    held.respond()
    const result = await settle(held.pending)

    expectUntouched(h, since)
    expect(result).toStrictEqual(held.returned)
    // 対照: 新しい世代の応答は、同じ listener に届く。
    last(h.fetches).resolve(fetched(WORDS))
    expect(await settle(restarted)).toStrictEqual(DONE)
    expect(h.calls()).toStrictEqual(since.calls)
    expect(h.session.vocabularyTestView()).toStrictEqual(selfAssessmentView(0, 4))
    expect(since.listener).toHaveBeenCalledTimes(1)
  })

  test.each(FETCH_CASES)('cq-064 C3 対照: $name を切り替えなければ反映して通知する', async ({ arm }) => {
    await expectAppliedWithoutSwitch(arm)
  })
})

describe('cq-064 C3・cq-063 C4・learning:ctr-16-g（表 B・表 C）: 送信の古い応答は view も通知も変えない', () => {
  test.each(SEND_CASES)('$row — $name × dispose', async ({ arm }) => {
    await expectDiscardedAfterDispose(arm)
  })

  test.each(SEND_CASES)('$row 対照: $name を切り替えなければ反映して通知する', async ({ arm }) => {
    await expectAppliedWithoutSwitch(arm)
  })
})

describe('cq-064 C3・ctr-16（表 C）: answerRetest の待ちの古い解決は view も通知も変えない', () => {
  const waiting = [
    { name: '途中の語', prepare: toRetest, choice: '港', applied: retestView('lantern', LANTERN_CHOICES, 2, 3), sends: 0 },
    { name: '最後の語', prepare: toLastRetestWord, choice: '果樹園', applied: viewOf({ phase: 'submitting' }), sends: 1 },
    { name: '誤答した途中の語', prepare: toRetest, choice: '塔', applied: retestView('lantern', LANTERN_CHOICES, 2, 3), sends: 0 },
    { name: '誤答した最後の語', prepare: toLastRetestWord, choice: '納屋', applied: viewOf({ phase: 'submitting' }), sends: 1 },
  ]

  test.each(waiting)('cq-064 C3・ctr-16 — $name の待ち × dispose', async ({ prepare, choice }) => {
    const h = harness()
    await prepare(h)
    const pending = h.session.answerRetest(choice)
    expect(h.session.vocabularyTestView().isAnswerLocked).toBe(true)
    const wait = last(h.waits)
    const since = mark(h)

    h.session.dispose()
    wait.resolve()
    const result = await settle(pending)

    expectUntouched(h, since)
    expect(result).toStrictEqual(DONE)
  })

  test.each(waiting)('cq-064 C3 対照: $name の待ちを切り替えなければ進んで通知する', async ({ prepare, choice, applied, sends }) => {
    const h = harness()
    await prepare(h)
    const pending = h.session.answerRetest(choice)
    const since = mark(h)

    last(h.waits).resolve()
    await flush()

    expect(h.session.vocabularyTestView()).not.toBe(since.view)
    expect(h.session.vocabularyTestView()).toStrictEqual(applied)
    expect(since.listener).toHaveBeenCalledTimes(1)
    expect(h.calls()).toStrictEqual({ ...since.calls, submits: since.calls.submits + sends })
    if (sends > 0) last(h.submits).resolve(DONE)
    expect(await settle(pending)).toStrictEqual(DONE)
  })
})

// ---------------------------------------------------------------------------
// #15・#16: startVocabularyTest の戻り
// ---------------------------------------------------------------------------
describe('cq-060 C1（learning:ctr-01-d1）: 受け付ける 3 状態の取得成功は、同じ呼出が成功の Result を返す', () => {
  const cases = FETCH_ORIGINS.flatMap(([origin, prepare]) => [
    { origin, prepare, count: 0, expected: viewOf({ phase: 'empty' }) },
    { origin, prepare, count: 3, expected: selfAssessmentView(0, 3) },
  ])

  test.each(cases)('cq-060 C1 — $origin × $count 語', async ({ prepare, count, expected }) => {
    const h = harness()
    await prepare(h)
    const before = h.calls()

    const pending = h.session.startVocabularyTest()

    expect(h.calls()).toStrictEqual({ ...before, fetches: before.fetches + 1 })
    expect(h.session.vocabularyTestView()).toStrictEqual(BASE)
    const requested = h.calls()
    last(h.fetches).resolve(fetched(WORDS.slice(0, count)))
    expect(await settle(pending)).toStrictEqual(DONE)
    expect(h.calls()).toStrictEqual(requested)
    expect(h.session.vocabularyTestView()).toStrictEqual(expected)
  })
})

describe('cq-060 C1（表 A の現物が受け付けない状態）: 成功の Result を返し、取得を増やさない', () => {
  // loading・result・error(load) は受け付ける（#15・#16）。
  const states = statesWhere((label) => label.phase !== 'loading' && label.phase !== 'result' && label.errorReason !== 'load')

  test.each(states)('cq-060 C1 — %s で startVocabularyTest()', async (state) => {
    await expectIgnored(state, (session) => session.startVocabularyTest())
  })
})

describe('cq-060 C2（learning:ctr-01-d1）: 受け付ける 3 状態の取得失敗は、同じ呼出が同じ失敗の Result を返す', () => {
  const cases = FETCH_ORIGINS.flatMap(([origin, prepare]) => [RATE_LIMITED, SERVER].map((failure) => ({ origin, prepare, failure })))

  test.each(cases)('cq-060 C2 — $origin × $failure.kind', async ({ prepare, failure }) => {
    const h = harness()
    await prepare(h)
    const before = h.calls()

    const pending = h.session.startVocabularyTest()

    expect(h.calls()).toStrictEqual({ ...before, fetches: before.fetches + 1 })
    expect(h.session.vocabularyTestView()).toStrictEqual(BASE)
    const requested = h.calls()
    last(h.fetches).resolve(failed(failure))
    expect(await settle(pending)).toStrictEqual(failed(failure))
    expect(h.calls()).toStrictEqual(requested)
    expect(h.session.vocabularyTestView()).toStrictEqual(LOAD_ERROR)
  })

  test('cq-060 C2 — 再取得が続けて失敗しても、各呼出はその回の失敗の Result を返す', async () => {
    const h = harness()

    for (const failure of [NETWORK, RATE_LIMITED, SERVER, NETWORK]) {
      const before = h.calls()
      const pending = h.session.startVocabularyTest()
      last(h.fetches).resolve(failed(failure))
      expect(await settle(pending)).toStrictEqual(failed(failure))
      expect(h.calls()).toStrictEqual({ ...before, fetches: before.fetches + 1 })
      expect(h.session.vocabularyTestView()).toStrictEqual(LOAD_ERROR)
    }
  })
})
