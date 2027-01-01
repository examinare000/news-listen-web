// 単語テストの公開 query（vocabularyTestView）は、読んでも何も起こさない（learning:ctr-03-b。web-slice-oracle-06）。
// 状態へは公開の command だけで到達させる。記録器は queries・gateway・wait・shuffle の呼出で、command が同じ記録器に残る対照を持つ。
// 状態を作る helper は view を読まない。最初の読みで副作用を起こす実装を、検査の読みより前に済ませないようにするため。
//
// 検出しない形:
// - 4 回目以降の読みで初めて呼出を出す実装。
// - 読みから 1 回の macrotask より後まで遅らせた呼出（timer で遅らせる形）。
// - fake を通らない副作用（乱数・時刻・storage）。session は依存を fake でしか受けない。
// - 読みの中で dispose と同じ世代の切替をする形は、保留中の処理がある状態（取得中の LD・RL・SB）でだけ分かる。
// - 読みを覚えておき、保留中の処理が無いまま次の command を呼んだときに余計な呼出を出す形。
// - 経路を 2 段以上重ねて作った状態でだけ崩れる形。
//
// 分類の理由: vocabularyTestSession.ts（APP）だけを値で import する unit。
import { describe, expect, test, vi } from 'vitest'
import { createVocabularyTestSession } from '@/lib/learning/application/vocabularyTestSession'
import type { VocabularyTestWordRecord } from '@/lib/learning/application/ports'
import type { VocabularyTestView } from '@/lib/learning/application/readModels'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

type Words = ReadonlyArray<VocabularyTestWordRecord>
type Fetched = Result<Words, ApiFailure>
type Sent = Result<void, ApiFailure>

const WORDS: Words = [
  { vocabularyId: 'v-m', term: 'harbor', meaning: '港', example: 'Ships rest in the harbor.', distractors: ['丘', '橋', '塔'] },
  { vocabularyId: 'v-c', term: 'meadow', meaning: '草原', example: 'Sheep graze in the meadow.', distractors: ['洞窟'] },
  { vocabularyId: 'v-t', term: 'lantern', meaning: '提灯', example: 'A lantern lit the path.', distractors: ['風鈴', '扇子'] },
]

const DONE: Sent = { ok: true, value: undefined }
const FAILED: { readonly ok: false; readonly failure: ApiFailure } = { ok: false, failure: { kind: 'server', status: 503 } }
const fetched = (value: Words): Fetched => ({ ok: true, value })

function harness() {
  const fetches: Array<{ readonly resolve: (value: Fetched) => void }> = []
  const submits: Array<{ readonly resolve: (value: Sent) => void }> = []
  const waits: Array<{ readonly resolve: () => void }> = []
  let shuffles = 0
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
    shuffle: (choices) => {
      shuffles += 1
      return [...choices.slice(1), choices[0]]
    },
  })
  const calls = () => ({ fetches: fetches.length, submits: submits.length, waits: waits.length, shuffles })
  return { session, fetches, submits, waits, calls }
}

type Harness = ReturnType<typeof harness>

function last<T>(items: ReadonlyArray<T>): T {
  const item = items.at(-1)
  if (item === undefined) throw new Error('呼出が記録されていない')
  return item
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

/** 呼出が since から増えていないこと。 */
function expectNoNewCalls(h: Harness, since: ReturnType<Harness['calls']>): void {
  expect(h.calls()).toStrictEqual(since)
}

describe('learning:ctr-03-b 判定の対照', () => {
  test.each([
    ['取得', (h: Harness) => void h.session.startVocabularyTest()],
    [
      '送信・待ち',
      (h: Harness) => {
        h.submits.push({ resolve: () => undefined })
        h.waits.push({ resolve: () => undefined })
      },
    ],
  ])('learning:ctr-03-b 対照: %s の呼出が増えると判定が落ちる', (_name, act) => {
    const h = harness()
    const since = h.calls()

    act(h)

    expect(() => expectNoNewCalls(h, since)).toThrow()
  })
})

// command の呼出は await せず、fake の決着の後に flush で流し切る。
async function startWith(h: Harness, response: Fetched): Promise<void> {
  void h.session.startVocabularyTest()
  last(h.fetches).resolve(response)
  await flush()
}

async function assess(h: Harness, known: boolean): Promise<void> {
  void h.session.assessVocabulary(known)
  await flush()
}

async function toRetest(h: Harness): Promise<void> {
  await startWith(h, fetched(WORDS))
  for (const known of [false, true, false]) await assess(h, known)
}

async function toSubmitting(h: Harness): Promise<void> {
  await startWith(h, fetched(WORDS))
  for (const known of [true, true, true]) await assess(h, known)
}

async function answerAndAdvance(h: Harness, choice: string): Promise<void> {
  void h.session.answerRetest(choice)
  last(h.waits).resolve()
  await flush()
}

async function toLastRetestWord(h: Harness): Promise<void> {
  await toRetest(h)
  await answerAndAdvance(h, '港')
}

async function toSubmittingByRetest(h: Harness): Promise<void> {
  await toLastRetestWord(h)
  await answerAndAdvance(h, '扇子')
}

async function respond(h: Harness, response: Sent): Promise<void> {
  last(h.submits).resolve(response)
  await flush()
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

/** 保留中の処理が残る状態では、読んだ後にそれが 1 回だけ反映され、新しい呼出が出ないことを見る。 */
type Finish = () => Promise<void>
const nothing: Finish = () => Promise.resolve()

const finishPending =
  (h: Harness, respondPending: () => void, applied: Partial<VocabularyTestView>): Finish =>
  async () => {
    const listener = vi.fn()
    h.session.subscribe(listener)
    const since = h.calls()
    respondPending()
    await flush()
    expectNoNewCalls(h, since)
    expect(h.session.vocabularyTestView()).toMatchObject(applied)
    expect(listener).toHaveBeenCalledTimes(1)
  }

const finishSend = (h: Harness): Finish => finishPending(h, () => last(h.submits).resolve(DONE), { phase: 'result' })

const inFlightFetch = (h: Harness): Finish => {
  void h.session.startVocabularyTest()
  return finishPending(h, () => last(h.fetches).resolve(fetched(WORDS)), { phase: 'self-assessment' })
}

const at = (reaching: (h: Harness) => Promise<void>) => async (h: Harness) => {
  await reaching(h)
  return nothing
}

const sending = (reaching: (h: Harness) => Promise<void>) => async (h: Harness) => {
  await reaching(h)
  return finishSend(h)
}

interface State {
  readonly name: string
  readonly reach: (h: Harness) => Promise<Finish>
  readonly label: Partial<VocabularyTestView>
}

const loading: Partial<VocabularyTestView> = { phase: 'loading' }
const result: Partial<VocabularyTestView> = { phase: 'result' }
const loadError: Partial<VocabularyTestView> = { phase: 'error', errorReason: 'load' }
const submitError: Partial<VocabularyTestView> = { phase: 'error', errorReason: 'submit' }

// 表 A の 9 状態。同じ状態でも、作る経路ごとに別に流す。
const STATES: ReadonlyArray<State> = [
  { name: 'LD 初期', reach: () => Promise.resolve(nothing), label: loading },
  { name: 'LD 取得中', reach: (h) => Promise.resolve(inFlightFetch(h)), label: loading },
  {
    name: 'LD 再開中',
    reach: async (h) => {
      await toResult(h)
      return inFlightFetch(h)
    },
    label: loading,
  },
  {
    name: 'LD 再取得中',
    reach: async (h) => {
      await startWith(h, FAILED)
      return inFlightFetch(h)
    },
    label: loading,
  },
  { name: 'EM', reach: at((h) => startWith(h, fetched([]))), label: { phase: 'empty' } },
  { name: 'SA', reach: at((h) => startWith(h, fetched(WORDS))), label: { phase: 'self-assessment', currentTerm: 'harbor' } },
  {
    name: 'SA 最後の語',
    reach: at(async (h) => {
      await startWith(h, fetched(WORDS))
      for (const known of [false, true]) await assess(h, known)
    }),
    label: { phase: 'self-assessment', currentTerm: 'lantern' },
  },
  { name: 'RT', reach: at(toRetest), label: { phase: 'retest', currentTerm: 'harbor', isAnswerLocked: false } },
  { name: 'RT 最後の語', reach: at(toLastRetestWord), label: { phase: 'retest', currentTerm: 'lantern', isAnswerLocked: false } },
  {
    name: 'RL',
    reach: async (h) => {
      await toRetest(h)
      void h.session.answerRetest('港')
      return finishPending(h, () => last(h.waits).resolve(), { phase: 'retest', currentTerm: 'lantern' })
    },
    label: { phase: 'retest', currentTerm: 'harbor', isAnswerLocked: true },
  },
  {
    name: 'RL 最後の語',
    reach: async (h) => {
      await toLastRetestWord(h)
      void h.session.answerRetest('扇子')
      return async () => {
        const since = h.calls()
        last(h.waits).resolve()
        await flush()
        expect(h.calls()).toStrictEqual({ ...since, submits: since.submits + 1 })
        await finishSend(h)()
      }
    },
    label: { phase: 'retest', currentTerm: 'lantern', isAnswerLocked: true },
  },
  { name: 'SB', reach: sending(toSubmitting), label: { phase: 'submitting' } },
  { name: 'SB 再テストから', reach: sending(toSubmittingByRetest), label: { phase: 'submitting' } },
  { name: 'SB 再送中', reach: sending(toResubmitting), label: { phase: 'submitting' } },
  { name: 'RS', reach: at(toResult), label: result },
  { name: 'RS 再テストから', reach: at(toResultByRetest), label: result },
  { name: 'RS 再送から', reach: at(toResultByResend), label: result },
  { name: 'EL', reach: at((h) => startWith(h, FAILED)), label: loadError },
  { name: 'EL 再開から', reach: at(toReloadError), label: loadError },
  { name: 'ES', reach: at(toSubmitError), label: submitError },
  { name: 'ES 再テストから', reach: at(toSubmitErrorByRetest), label: submitError },
  { name: 'ES 再送失敗から', reach: at(toSubmitErrorByResend), label: submitError },
]

describe('learning:ctr-03-b: vocabularyTestView を読んでも、取得・送信・待ち・乱数を呼ばず、通知しない', () => {
  test.each(STATES)('learning:ctr-03-b — $name で 3 回読む', async ({ reach, label }) => {
    const h = harness()
    const finish = await reach(h)
    const listener = vi.fn()
    h.session.subscribe(listener)
    const since = h.calls()

    const views = [h.session.vocabularyTestView(), h.session.vocabularyTestView(), h.session.vocabularyTestView()]
    await flush()

    expectNoNewCalls(h, since)
    expect(listener).not.toHaveBeenCalled()
    for (const view of views) expect(view).toMatchObject(label)
    await finish()
  })

  test('learning:ctr-03-b 対照: command は同じ記録器に取得・乱数・待ち・送信を残す', async () => {
    const h = harness()

    await toRetest(h)
    expect(h.calls()).toStrictEqual({ fetches: 1, submits: 0, waits: 0, shuffles: 2 })

    for (const choice of ['港', '扇子']) {
      void h.session.answerRetest(choice)
      last(h.waits).resolve()
      await flush()
    }
    expect(h.calls()).toStrictEqual({ fetches: 1, submits: 1, waits: 2, shuffles: 2 })

    await respond(h, FAILED)
    void h.session.submitVocabularyTest()
    expect(h.calls()).toStrictEqual({ fetches: 1, submits: 2, waits: 2, shuffles: 2 })
  })
})
