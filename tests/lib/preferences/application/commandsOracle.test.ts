// @vitest-environment node
// Preferences の command の条件を崩した実装が落ちる検査（web-slice-oracle-11）。
// - 難易度: cq-086 C2（P-01）・C3（P-02）・C5（P-03）・C9（P-06）
// - 週の目標: cq-088 C2（P-14）・C3（P-15）・C4（P-16）
// - 速度: cq-087 C2（P-07）・C3（P-08）・C5（P-09）・C7（P-10）・C9（P-11）
// - 週の目標の端末: cq-088 C6（slice の条件表には行が無い。契約の条件）
// - 種類をまたぐ重なり: cq-086 C3・C6、cq-087 C3、cq-088 C3・C4（「最新」は同じ種類の要求の中で決まる）
// 公開の command を呼び、port の記録と戻り値で見る。port の決着はテストの側で手で操る。
//
// 検出しない形（条件表・分岐表の行の本文の外）:
// - gateway の patch を呼ぶ時点（呼出と同じ同期区間か、後の microtask か）。
// - 種類の違う要求どうしの patch を送る順。
// - 古い難易度の結果が届く時点（後続の決着を待ってから返す形）。条件は値を定め、時点を定めない。
// - command の組み立て（createPreferencesCommands の呼出）の中だけの端末の読み書き。
// - 戻り値の prototype と、failure・拒否の理由より外側の object の同一性。
// - 古い速度の結果が届く時点（後続の決着を待ってから返す形）。端末の書込はどの時点でも見る。
// - 速度の要求が端末を読む回数と時点（書込の値と、戻した先の値で見る）。
// - 端末の書込か読みが throw する場合の結果と patch の有無（条件の本文に無い。戻しの throw は cq-087 C12 が対象外）。
// - 端末が既にその値のときの書込の回数（要求の書込と戻し）。
// - 要求が未決着の間に別の経路で端末の値が変わったときに戻すかどうか。別の経路の書込と戻しの順序は範囲外
//   （docs/trial-log の web-slice-prefsession-02 plan gate の AV-risk-1）。
// - 難易度の連番を gateway ごとに共有する形。cq-086 C6 の「instance ごと」は slice の条件表に無く、
//   同じ gateway を共有する 2 つの instance は見ていない。
// - 連番が有限の周期で一周する実装。重なりが検査の最大本数を超えるときだけ誤る。
//
// 分類の理由: APP の値の import は createPreferencesCommands だけの unit。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { PlaybackSpeed } from '@/lib/playback/domain/session'
import { createPreferencesCommands } from '@/lib/preferences/application/commands'
import type { LocalSettings } from '@/lib/preferences/application/localSettings'
import type { PreferencesGateway, PreferencesPatch } from '@/lib/preferences/application/ports'
import type { WeeklyGoal } from '@/lib/preferences/domain/settings'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { DifficultyLevel } from '@/lib/shared/difficulty'
import type { Result } from '@/lib/shared/result'

// ---------------------------------------------------------------------------
// 共通の道具: port の記録器
// ---------------------------------------------------------------------------

type PatchResult = Result<void, ApiFailure>

/** 送られた patch 1 件と、その決着の操作。 */
interface SentPatch {
  readonly patch: PreferencesPatch
  readonly resolve: (value: PatchResult) => void
  readonly reject: (reason: unknown) => void
}

interface LocalCall {
  readonly method: keyof LocalSettings
  readonly id?: string
  readonly value?: unknown
}

/** 端末に入れておく速度。既定値（1.0）と違う値にして、既定値を書く誤りが値に現れるようにする。 */
const STORED_SPEED = 1.75

/**
 * gateway と端末の設定の偽物。端末は LocalSettings の全部の口を記録する。
 * get は呼ばれた回数を控えて失敗の Result を返す（余分な取得を待つ実装が、止まらずに assert へ届くように）。
 */
function createPorts() {
  const sent: SentPatch[] = []
  const localCalls: LocalCall[] = []
  const stored = new Map<string, unknown>([['defaultPlaybackSpeed', STORED_SPEED]])
  let getCount = 0

  const gateway: PreferencesGateway = {
    get: () => {
      getCount += 1
      return Promise.resolve({ ok: false, failure: { kind: 'network' } })
    },
    patch: (patch) =>
      new Promise<PatchResult>((resolve, reject) => {
        sent.push({ patch, resolve, reject })
      }),
  }
  const localSettings: LocalSettings = {
    get: (setting) => {
      localCalls.push({ method: 'get', id: setting.id })
      return stored.has(setting.id) ? setting.normalize(stored.get(setting.id)) : setting.default
    },
    set: (setting, value) => {
      localCalls.push({ method: 'set', id: setting.id, value })
      stored.set(setting.id, value)
    },
    clearSubjectScoped: () => {
      localCalls.push({ method: 'clearSubjectScoped' })
      stored.clear()
    },
    subscribe: () => {
      localCalls.push({ method: 'subscribe' })
      return () => undefined
    },
    version: () => {
      localCalls.push({ method: 'version' })
      return 0
    },
  }

  return {
    gateway,
    localSettings,
    sent,
    localCalls,
    stored,
    patches: () => sent.map((call) => call.patch),
    getCount: () => getCount,
  }
}

type Ports = ReturnType<typeof createPorts>

/** 端末の読み書きだけを抜き出す。subscribe・version は設定の値を読みも書きもしない。 */
const readsAndWrites = (calls: ReadonlyArray<LocalCall>): LocalCall[] =>
  calls.filter((call) => call.method === 'get' || call.method === 'set' || call.method === 'clearSubjectScoped')

/** 組み立ての後の command と port。端末の記録は組み立ての分を捨てる。 */
function setup() {
  const ports = createPorts()
  const commands = createPreferencesCommands({ gateway: ports.gateway, localSettings: ports.localSettings })
  ports.localCalls.length = 0
  return { ports, commands }
}

// ---------------------------------------------------------------------------
// 共通の道具: 決着の見本
// ---------------------------------------------------------------------------

type Settlement =
  | { readonly kind: 'ok' }
  | { readonly kind: 'failure'; readonly failure: ApiFailure }
  | { readonly kind: 'reject'; readonly reason: unknown }

/** make は呼ぶたびに新しい failure・理由を作る（先行と後続の結果を同一性で区別するため）。 */
interface Sample {
  readonly label: string
  readonly make: () => Settlement
}

/** 型の union の全部。kind が増えると型検査が落ちる。 */
const FAILURE_SHAPES: { readonly [K in ApiFailure['kind']]: Extract<ApiFailure, { readonly kind: K }> } = {
  network: { kind: 'network' },
  timeout: { kind: 'timeout' },
  unauthorized: { kind: 'unauthorized' },
  forbidden: { kind: 'forbidden' },
  not_found: { kind: 'not_found', subject: 'preferences' },
  conflict: { kind: 'conflict' },
  rate_limited: { kind: 'rate_limited', retryAfterSeconds: 30, scope: 'daily', detail: 'limit' },
  validation: { kind: 'validation', detail: 'invalid', reason: 'rule' },
  server: { kind: 'server', status: 503 },
  unknown: { kind: 'unknown', status: 418 },
}

const OK_SAMPLE: Sample = { label: '成功', make: () => ({ kind: 'ok' }) }

const failureSample = (shape: ApiFailure): Sample => ({
  label: `API 失敗（${shape.kind}）`,
  make: () => ({ kind: 'failure', failure: { ...shape } }),
})

/** 文字列の理由は値で比べられるので、呼ぶたびに違う文字列にする。 */
let reasonSerial = 0
interface RejectSample {
  readonly label: string
  readonly make: () => Extract<Settlement, { readonly kind: 'reject' }>
}

const REJECT_SAMPLES: ReadonlyArray<RejectSample> = [
  { label: '拒否（Error）', make: () => ({ kind: 'reject', reason: new Error('network down') }) },
  { label: '拒否（文字列）', make: () => ({ kind: 'reject', reason: `network down #${++reasonSerial}` }) },
  { label: '拒否（object）', make: () => ({ kind: 'reject', reason: { message: 'network down' } }) },
  { label: '拒否（undefined）', make: () => ({ kind: 'reject', reason: undefined }) },
  { label: '拒否（TypeError）', make: () => ({ kind: 'reject', reason: new TypeError('Failed to fetch') }) },
]

const ALL_SAMPLES: ReadonlyArray<Sample> = [
  OK_SAMPLE,
  ...Object.values(FAILURE_SHAPES).map(failureSample),
  ...REJECT_SAMPLES,
]

/** 成功・API 失敗・拒否の 1 件ずつ。 */
const BRANCH_SAMPLES: ReadonlyArray<Sample> = [OK_SAMPLE, failureSample(FAILURE_SHAPES.server), REJECT_SAMPLES[0]]

// ---------------------------------------------------------------------------
// 共通の道具: 決着の操作と照合
// ---------------------------------------------------------------------------

/** event loop を 1 周させ、そこまでに届いた決着の処理を終わらせる。時間の長さには依らない。 */
const drain = () => new Promise<void>((resolve) => setImmediate(resolve))

/** 照合より先に reject しても未処理にならないようにする。戻すのは元の Promise。 */
function handled<T>(request: Promise<T>): Promise<T> {
  request.catch(() => undefined)
  return request
}

function settleSent(call: SentPatch, settlement: Settlement): void {
  if (settlement.kind === 'reject') call.reject(settlement.reason)
  else if (settlement.kind === 'failure') call.resolve({ ok: false, failure: settlement.failure })
  else call.resolve({ ok: true, value: undefined })
}

/** 中身が patch と同じ要求を 1 件引く。種類や値の違う要求どうしの送信の順は、条件が定めない。 */
function sentOf(ports: Ports, patch: PreferencesPatch): SentPatch {
  const matched = ports.sent.filter((call) => call.patch.kind === patch.kind && call.patch.value === patch.value)
  // 前提の確認。送られていない要求は決着させられない。
  expect(matched).toHaveLength(1)
  return matched[0]
}

/**
 * sends を順に呼んで全部が送られた状態にしてから、arrival の順に 1 件ずつ決着させる。
 * settlements の i 番目は i 番目の要求の決着。1 件の処理が終わってから次を決着させる。
 */
async function runOverlapping<T>(
  ports: Ports,
  sends: ReadonlyArray<() => Promise<T>>,
  settlements: ReadonlyArray<Settlement>,
  arrival: ReadonlyArray<number>,
): Promise<Array<Promise<T>>> {
  const requests = sends.map((send) => handled(send()))
  await drain()
  expect(ports.sent).toHaveLength(sends.length)
  for (const index of arrival) {
    settleSent(ports.sent[index], settlements[index])
    await drain()
  }
  return requests
}

/** 要求が自分の決着の結果を受け取る。failure と拒否の理由は同じもの。 */
async function expectOwnResult<T>(
  request: Promise<Result<T, ApiFailure>>,
  settlement: Settlement,
  success: Result<T, ApiFailure>,
): Promise<void> {
  if (settlement.kind === 'reject') await expect(request).rejects.toBe(settlement.reason)
  else if (settlement.kind === 'ok') await expect(request).resolves.toEqual(success)
  else await expect(request.then((result) => (result.ok ? result : result.failure))).resolves.toBe(settlement.failure)
}

/** 2 本の要求の決着の順。 */
const ARRIVALS = [
  { label: '先行が先に決着（後続は未決着）', order: [0, 1] },
  { label: '後続が先に決着', order: [1, 0] },
] as const

type Overlap = readonly [string, Sample, Sample, ReadonlyArray<number>]

const overlaps = (firsts: ReadonlyArray<Sample>, seconds: ReadonlyArray<Sample>): Overlap[] =>
  firsts.flatMap((first) =>
    seconds.flatMap((second) =>
      ARRIVALS.map(
        (arrival): Overlap => [
          `先行=${first.label}・後続=${second.label}・${arrival.label}`,
          first,
          second,
          arrival.order,
        ],
      ),
    ),
  )

/** 3 本（先行・中間・最新）の決着の順の全部。 */
const THREE_ARRIVALS = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
] as const

/** どの位置の要求も成功・API 失敗・拒否を 1 回ずつ受け取る組。 */
const THREE_SETTLEMENTS = [
  [0, 1, 2],
  [1, 2, 0],
  [2, 0, 1],
] as const

const threeRequestCases = THREE_ARRIVALS.flatMap((arrival) =>
  THREE_SETTLEMENTS.map((branches) => {
    const samples = branches.map((branch) => BRANCH_SAMPLES[branch])
    const label = `${samples.map((sample) => sample.label).join('→')}・決着順 ${arrival.map((i) => i + 1).join('')}`
    return [label, samples, arrival] as const
  }),
)

// ---------------------------------------------------------------------------
// 難易度
// ---------------------------------------------------------------------------

const LEVELS = Object.keys({
  toeic_600: true,
  toeic_900: true,
  ielts_55: true,
  ielts_7: true,
  eiken_2: true,
  eiken_p1: true,
} satisfies Record<DifficultyLevel, true>) as DifficultyLevel[]

/** 先行・中間・最新の値。互いに違い、既定値（toeic_600）とも違う。 */
const [LEVEL_1, LEVEL_2, LEVEL_3] = ['ielts_7', 'eiken_p1', 'eiken_2'] as const

const LATEST = { ok: true, value: { stale: false } } as const
const STALE = { ok: true, value: { stale: true } } as const

const difficultyPatch = (value: DifficultyLevel): PreferencesPatch => ({ kind: 'defaultDifficulty', value })

type Commands = ReturnType<typeof createPreferencesCommands>

const difficultySends = (commands: Commands, levels: ReadonlyArray<DifficultyLevel>) =>
  levels.map((level) => () => commands.setDefaultDifficulty(level))

describe('P-01 cq-086 C2: setDefaultDifficulty は patch を 1 回送り、gateway の get を呼ばない', () => {
  test('cq-086 C2 P-01: 記録器の対照。get を呼ぶと回数に現れる', async () => {
    const { ports } = setup()

    await ports.gateway.get()

    expect(ports.getCount()).toBe(1)
  })

  test.each(
    LEVELS.flatMap((level) => ALL_SAMPLES.map((sample) => [`${level}・${sample.label}`, level, sample] as const)),
  )('cq-086 C2 P-01: 単独の要求 %s', async (_label, level, sample) => {
    const { ports, commands } = setup()
    const settlement = sample.make()

    const [request] = await runOverlapping(ports, difficultySends(commands, [level]), [settlement], [0])

    await expectOwnResult(request, settlement, LATEST)
    expect(ports.patches()).toEqual([difficultyPatch(level)])
    expect(ports.getCount()).toBe(0)
  })

  test.each(overlaps(ALL_SAMPLES, BRANCH_SAMPLES))(
    'cq-086 C2 P-01: 重なった要求 %s',
    async (_label, first, second, arrival) => {
      const { ports, commands } = setup()

      const requests = await runOverlapping(
        ports,
        difficultySends(commands, [LEVEL_1, LEVEL_2]),
        [first.make(), second.make()],
        arrival,
      )
      // 両方の結果が呼び手に届いた後で数える。
      await Promise.allSettled(requests)

      expect(ports.patches()).toEqual([difficultyPatch(LEVEL_1), difficultyPatch(LEVEL_2)])
      expect(ports.getCount()).toBe(0)
    },
  )
})

describe('P-02 cq-086 C3: 最新でない難易度の要求の結果は、決着の順に依らず stale', () => {
  test.each(overlaps(ALL_SAMPLES, BRANCH_SAMPLES))('cq-086 C3 P-02: %s', async (_label, first, second, arrival) => {
    const { ports, commands } = setup()
    const latest = second.make()

    const [older, newer] = await runOverlapping(
      ports,
      difficultySends(commands, [LEVEL_1, LEVEL_2]),
      [first.make(), latest],
      arrival,
    )

    await expect(older).resolves.toEqual(STALE)
    await expectOwnResult(newer, latest, LATEST)
  })

  test.each(
    LEVELS.flatMap((before) =>
      LEVELS.flatMap((after) =>
        ARRIVALS.map((arrival) => [`${before}→${after}・${arrival.label}`, before, after, arrival.order] as const),
      ),
    ),
  )('cq-086 C3 P-02: 値の組 %s（同じ値の続けての要求を含む）', async (_label, before, after, arrival) => {
    const { ports, commands } = setup()

    const [older, newer] = await runOverlapping(
      ports,
      difficultySends(commands, [before, after]),
      [{ kind: 'failure', failure: { kind: 'network' } }, { kind: 'ok' }],
      arrival,
    )

    await expect(older).resolves.toEqual(STALE)
    await expect(newer).resolves.toEqual(LATEST)
    expect(ports.patches()).toEqual([difficultyPatch(before), difficultyPatch(after)])
  })

  test.each(threeRequestCases)('cq-086 C3 P-02: 3 本の要求 %s', async (_label, samples, arrival) => {
    const { ports, commands } = setup()
    const settlements = samples.map((sample) => sample.make())

    const [first, middle, newest] = await runOverlapping(
      ports,
      difficultySends(commands, [LEVEL_1, LEVEL_2, LEVEL_3]),
      settlements,
      arrival,
    )

    await expect(first).resolves.toEqual(STALE)
    await expect(middle).resolves.toEqual(STALE)
    await expectOwnResult(newest, settlements[2], LATEST)
  })

  test.each(
    BRANCH_SAMPLES.flatMap((first) =>
      BRANCH_SAMPLES.map((second) => [`先行=${first.label}・中間=${second.label}`, first, second] as const),
    ),
  )('cq-086 C3 P-02: 中間が決着した後に 3 本目を送っても、先行は stale %s', async (_label, first, second) => {
    const { ports, commands } = setup()
    const middleSettlement = second.make()
    const oldest = handled(commands.setDefaultDifficulty(LEVEL_1))
    const middle = handled(commands.setDefaultDifficulty(LEVEL_2))
    await drain()
    settleSent(ports.sent[1], middleSettlement)
    await drain()
    const newest = handled(commands.setDefaultDifficulty(LEVEL_3))
    await drain()

    settleSent(ports.sent[0], first.make())
    await drain()
    settleSent(ports.sent[2], { kind: 'ok' })

    await expect(oldest).resolves.toEqual(STALE)
    // 中間は、決着した時点では最新だった。
    await expectOwnResult(middle, middleSettlement, LATEST)
    await expect(newest).resolves.toEqual(LATEST)
  })
})

describe('P-03 cq-086 C5: 最新の難易度の要求の拒否は、同じ例外で reject する', () => {
  test.each(
    REJECT_SAMPLES.flatMap((sample) => LEVELS.map((level) => [`${level}・${sample.label}`, level, sample] as const)),
  )('cq-086 C5 P-03: 単独の要求 %s', async (_label, level, sample) => {
    const { ports, commands } = setup()
    const settlement = sample.make()

    const [request] = await runOverlapping(ports, difficultySends(commands, [level]), [settlement], [0])

    await expect(request).rejects.toBe(settlement.reason)
  })

  test.each(overlaps(BRANCH_SAMPLES, REJECT_SAMPLES))(
    'cq-086 C5 P-03: 先行がある最新の要求 %s',
    async (_label, first, second, arrival) => {
      const { ports, commands } = setup()
      const latest = second.make()

      const [, newer] = await runOverlapping(
        ports,
        difficultySends(commands, [LEVEL_1, LEVEL_2]),
        [first.make(), latest],
        arrival,
      )

      await expectOwnResult(newer, latest, LATEST)
    },
  )
})

describe('P-06 cq-086 C9: setDefaultDifficulty は端末の設定を読み書きしない', () => {
  test('cq-086 C9 P-06: 記録器の対照。読みと書きは記録に現れ、速度の command は書込みを残す', async () => {
    const { ports, commands } = setup()

    const speed = commands.setDefaultPlaybackSpeed(1.25)
    await drain()
    settleSent(ports.sent[0], { kind: 'ok' })
    await speed

    expect(readsAndWrites(ports.localCalls)).toContainEqual({
      method: 'set',
      id: 'defaultPlaybackSpeed',
      value: 1.25,
    })

    ports.localCalls.length = 0
    ports.localSettings.get({
      id: 'defaultPlaybackSpeed',
      scope: 'local',
      default: 1.0,
      subjectScoped: true,
      normalize: () => 1.0,
    })
    ports.localSettings.clearSubjectScoped()

    expect(readsAndWrites(ports.localCalls).map((call) => call.method)).toEqual(['get', 'clearSubjectScoped'])
  })

  test.each(ALL_SAMPLES.map((sample) => [sample.label, sample] as const))(
    'cq-086 C9 P-06: 単独の要求 %s',
    async (_label, sample) => {
      const { ports, commands } = setup()
      const settlement = sample.make()

      const [request] = await runOverlapping(ports, difficultySends(commands, [LEVEL_1]), [settlement], [0])

      await expectOwnResult(request, settlement, LATEST)
      expect(readsAndWrites(ports.localCalls)).toEqual([])
    },
  )

  test.each(overlaps(ALL_SAMPLES, BRANCH_SAMPLES))(
    'cq-086 C9 P-06: 重なった要求 %s',
    async (_label, first, second, arrival) => {
      const { ports, commands } = setup()

      const [older] = await runOverlapping(
        ports,
        difficultySends(commands, [LEVEL_1, LEVEL_2]),
        [first.make(), second.make()],
        arrival,
      )

      await expect(older).resolves.toEqual(STALE)
      expect(readsAndWrites(ports.localCalls)).toEqual([])
    },
  )
})

// ---------------------------------------------------------------------------
// 週の目標
// ---------------------------------------------------------------------------

const GOALS = Object.keys({ 3: true, 5: true, 7: true, 10: true } satisfies Record<WeeklyGoal, true>).map(
  Number,
) as WeeklyGoal[]

/** 先行・中間・最新の値。互いに違い、既定値（3）とも違う。 */
const [GOAL_1, GOAL_2, GOAL_3] = [5, 7, 10] as const

const SAVED = { ok: true, value: undefined } as const

const goalPatch = (value: WeeklyGoal): PreferencesPatch => ({ kind: 'weeklyGoal', value })

const goalSends = (commands: Commands, goals: ReadonlyArray<WeeklyGoal>) =>
  goals.map((goal) => () => commands.setWeeklyGoal(goal))

const singleGoalCases = GOALS.flatMap((goal) =>
  ALL_SAMPLES.map((sample) => [`${goal}・${sample.label}`, goal, sample] as const),
)

describe('P-14 cq-088 C2: setWeeklyGoal は patch を 1 回送り、gateway の get を呼ばない', () => {
  test.each(singleGoalCases)('cq-088 C2 P-14: 単独の要求 %s', async (_label, goal, sample) => {
    const { ports, commands } = setup()
    const settlement = sample.make()

    const [request] = await runOverlapping(ports, goalSends(commands, [goal]), [settlement], [0])

    await expectOwnResult(request, settlement, SAVED)
    expect(ports.patches()).toEqual([goalPatch(goal)])
    expect(ports.getCount()).toBe(0)
  })

  test.each(overlaps(ALL_SAMPLES, BRANCH_SAMPLES))(
    'cq-088 C2 P-14: 重なった要求 %s',
    async (_label, first, second, arrival) => {
      const { ports, commands } = setup()

      const requests = await runOverlapping(
        ports,
        goalSends(commands, [GOAL_1, GOAL_2]),
        [first.make(), second.make()],
        arrival,
      )
      await Promise.allSettled(requests)

      expect(ports.patches()).toEqual([goalPatch(GOAL_1), goalPatch(GOAL_2)])
      expect(ports.getCount()).toBe(0)
    },
  )
})

describe('P-15 cq-088 C3: 続けた週の目標の要求は、どちらも自分の結果を受け取る', () => {
  // 後続の側も全部の種類を流す。
  const cases = [
    ...overlaps(ALL_SAMPLES, BRANCH_SAMPLES),
    ...overlaps(
      BRANCH_SAMPLES,
      ALL_SAMPLES.filter((sample) => !BRANCH_SAMPLES.some((branch) => branch.label === sample.label)),
    ),
  ]

  test.each(cases)('cq-088 C3 P-15: %s', async (_label, first, second, arrival) => {
    const { ports, commands } = setup()
    const settlements = [first.make(), second.make()]

    const [older, newer] = await runOverlapping(ports, goalSends(commands, [GOAL_1, GOAL_2]), settlements, arrival)

    await expectOwnResult(older, settlements[0], SAVED)
    await expectOwnResult(newer, settlements[1], SAVED)
  })

  test.each(
    GOALS.flatMap((before) =>
      GOALS.flatMap((after) =>
        ARRIVALS.map((arrival) => [`${before}→${after}・${arrival.label}`, before, after, arrival.order] as const),
      ),
    ),
  )('cq-088 C3 P-15: 値の組 %s（同じ値の続けての要求を含む）', async (_label, before, after, arrival) => {
    const { ports, commands } = setup()
    const settlements: Settlement[] = [
      { kind: 'failure', failure: { kind: 'network' } },
      { kind: 'reject', reason: new Error('network down') },
    ]

    const [older, newer] = await runOverlapping(ports, goalSends(commands, [before, after]), settlements, arrival)

    await expectOwnResult(older, settlements[0], SAVED)
    await expectOwnResult(newer, settlements[1], SAVED)
    expect(ports.patches()).toEqual([goalPatch(before), goalPatch(after)])
  })

  test.each(threeRequestCases)('cq-088 C3 P-15: 3 本の要求 %s', async (_label, samples, arrival) => {
    const { ports, commands } = setup()
    const settlements = samples.map((sample) => sample.make())

    const requests = await runOverlapping(
      ports,
      goalSends(commands, [GOAL_1, GOAL_2, GOAL_3]),
      settlements,
      arrival,
    )

    await expectOwnResult(requests[0], settlements[0], SAVED)
    await expectOwnResult(requests[1], settlements[1], SAVED)
    await expectOwnResult(requests[2], settlements[2], SAVED)
  })
})

describe('P-16 cq-088 C4: setWeeklyGoal は API 失敗を同じ failure で返し、拒否はそのまま reject する', () => {
  test.each(singleGoalCases.filter(([, , sample]) => sample !== OK_SAMPLE))(
    'cq-088 C4 P-16: %s',
    async (_label, goal, sample) => {
      const { ports, commands } = setup()
      const settlement = sample.make()

      const [request] = await runOverlapping(ports, goalSends(commands, [goal]), [settlement], [0])

      await expectOwnResult(request, settlement, SAVED)
    },
  )
})

// 読みと書きが記録に現れる対照は P-06 に在る（同じ createPorts の記録器）。
describe('cq-088 C6: setWeeklyGoal は端末の設定を読み書きしない', () => {
  test.each(ALL_SAMPLES.map((sample) => [sample.label, sample] as const))(
    'cq-088 C6: 単独の要求 %s',
    async (_label, sample) => {
      const { ports, commands } = setup()
      const settlement = sample.make()

      const [request] = await runOverlapping(ports, goalSends(commands, [GOAL_1]), [settlement], [0])

      await expectOwnResult(request, settlement, SAVED)
      expect(readsAndWrites(ports.localCalls)).toEqual([])
    },
  )

  test.each(overlaps(ALL_SAMPLES, BRANCH_SAMPLES))(
    'cq-088 C6: 重なった要求 %s',
    async (_label, first, second, arrival) => {
      const { ports, commands } = setup()

      const requests = await runOverlapping(
        ports,
        goalSends(commands, [GOAL_1, GOAL_2]),
        [first.make(), second.make()],
        arrival,
      )
      // 両方の結果が呼び手に届いた後で見る。
      await Promise.allSettled(requests)

      expect(readsAndWrites(ports.localCalls)).toEqual([])
    },
  )

  test.each(threeRequestCases)('cq-088 C6: 3 本の要求 %s', async (_label, samples, arrival) => {
    const { ports, commands } = setup()

    const requests = await runOverlapping(
      ports,
      goalSends(commands, [GOAL_1, GOAL_2, GOAL_3]),
      samples.map((sample) => sample.make()),
      arrival,
    )
    await Promise.allSettled(requests)

    expect(readsAndWrites(ports.localCalls)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 速度
// ---------------------------------------------------------------------------

const SPEED_ID = 'defaultPlaybackSpeed'

const SPEEDS = Object.keys({
  0.5: true,
  0.75: true,
  1: true,
  1.25: true,
  1.5: true,
  1.75: true,
  2: true,
  2.5: true,
} satisfies Record<PlaybackSpeed, true>).map(Number) as PlaybackSpeed[]

/** 先行・中間・最新の値。互いに違い、変更前の値（STORED_SPEED）と既定値（1.0）のどちらとも違う。 */
const [SPEED_1, SPEED_2, SPEED_3] = [1.25, 2.0, 0.75] as const

/** 2 つの値のどちらとも違う変更前の値。 */
const otherSpeed = (...used: ReadonlyArray<PlaybackSpeed>): PlaybackSpeed =>
  ([1.75, 0.5, 2.5] as const).find((speed) => !used.includes(speed)) ?? STORED_SPEED

/** 違う値の順つきの組の全部（昇順・降順と、既定値を含む）。 */
const SPEED_PAIRS = SPEEDS.flatMap((first) =>
  SPEEDS.filter((second) => second !== first).map((second) => [first, second] as const),
)

const speedPatch = (value: PlaybackSpeed): PreferencesPatch => ({ kind: 'defaultPlaybackSpeed', value })

/** 端末への書込の列。速度の set は値で、ほかの書込は呼出そのもので並べる（列の照合で現れる）。 */
const writtenValues = (calls: ReadonlyArray<LocalCall>): unknown[] =>
  calls
    .filter((call) => call.method === 'set' || call.method === 'clearSubjectScoped')
    .map((call) => (call.method === 'set' && call.id === SPEED_ID ? call.value : call))

/** 端末へ values を順に書いた後の見え方。 */
const wrote = (...values: PlaybackSpeed[]) => ({ value: values.at(-1), writes: values })

/**
 * 速度の command と port。端末の見え方（今の値と書込の値の列）と、patch が送られた時点の書込の列を控える。
 * 変更前の値は組み立ての後に入れる（組み立ての時の値を控えて戻す実装は、違う値を書く）。
 */
function speedSetup(before: PlaybackSpeed = STORED_SPEED) {
  const ports = createPorts()
  const writes = () => writtenValues(ports.localCalls)
  const device = () => ({ value: ports.stored.get(SPEED_ID), writes: writes() })
  const writesAtSend: unknown[][] = []
  const gateway: PreferencesGateway = {
    get: () => ports.gateway.get(),
    patch: (patch) => {
      writesAtSend.push(writes())
      return ports.gateway.patch(patch)
    },
  }
  const commands = createPreferencesCommands({ gateway, localSettings: ports.localSettings })
  ports.stored.set(SPEED_ID, before)
  ports.localCalls.length = 0

  /** atReceipt は、呼び手が結果か例外を受け取った時点の端末の見え方。 */
  const issue = (speed: PlaybackSpeed) => {
    const request = commands.setDefaultPlaybackSpeed(speed)
    return { request, atReceipt: request.then(device, device) }
  }

  return { ports, gateway, commands, device, issue, writesAtSend }
}

type SpeedSetup = ReturnType<typeof speedSetup>

/** 前提の確認。要求が送られ、それ以外に patch が無いこと（外れたら timeout でなくここで落とす）。 */
async function expectSent(speed: SpeedSetup, count: number): Promise<void> {
  await drain()
  expect(speed.ports.sent).toHaveLength(count)
}

/** i 番目に送られた要求を決着させ、その処理が終わった時点の端末の見え方を返す。 */
async function settleSpeed(speed: SpeedSetup, index: number, settlement: Settlement) {
  // 前提の確認。送られていない要求は決着させられない。
  expect(speed.ports.sent.length).toBeGreaterThan(index)
  settleSent(speed.ports.sent[index], settlement)
  await drain()
  return speed.device()
}

/**
 * 先行（SPEED_1）と後続（SPEED_2）を続けて呼び、arrival の順に決着させる。
 * 呼んだ直後・決着のたび・残った timer を全部流した後の端末の見え方を返す。
 */
async function runTwoSpeeds(first: Settlement, second: Settlement, arrival: ReadonlyArray<number>) {
  const speed = speedSetup()
  const older = speed.issue(SPEED_1)
  const atFirstCall = speed.device()
  const newer = speed.issue(SPEED_2)
  const atSecondCall = speed.device()
  await expectSent(speed, 2)
  const steps = []
  for (const index of arrival) steps.push(await settleSpeed(speed, index, [first, second][index]))
  // 書込を timer に回す実装の分も数える。
  await vi.advanceTimersByTimeAsync(2_147_483_647) // setTimeout の遅れの上限。短い量だと、それより後へ回した書込を見逃す。
  return { speed, older, newer, atFirstCall, atSecondCall, steps, atEnd: speed.device() }
}

const BOTH_WRITTEN = wrote(SPEED_1, SPEED_2)
/** 後続の失敗で、後続が書く直前の値（先行の値）へ戻した後。 */
const SECOND_REVERTED = wrote(SPEED_1, SPEED_2, SPEED_1)

/** 決着のたびの端末。後続が失敗で決着した時だけ戻り、先行の決着では何も変わらない。 */
const expectedSteps = (second: Settlement, arrival: ReadonlyArray<number>) =>
  arrival.map((_, step) =>
    second.kind !== 'ok' && arrival.slice(0, step + 1).includes(1) ? SECOND_REVERTED : BOTH_WRITTEN,
  )

/** 後続の側も全部の種類を流す組。 */
const speedOverlapCases = [
  ...overlaps(ALL_SAMPLES, BRANCH_SAMPLES),
  ...overlaps(
    BRANCH_SAMPLES,
    ALL_SAMPLES.filter((sample) => !BRANCH_SAMPLES.some((branch) => branch.label === sample.label)),
  ),
]

const NOT_OK_SAMPLES = ALL_SAMPLES.filter((sample) => sample !== OK_SAMPLE)
const FAILED_BRANCH_SAMPLES = BRANCH_SAMPLES.filter((sample) => sample !== OK_SAMPLE)

describe('速度（cq-087）', () => {
  // setTimeout だけを止める（drain の setImmediate は動かす）。timer に回した書込は、流すまで起きない。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  describe('P-07 cq-087 C2: 端末へ先に書き、patch を 1 回送り、gateway の get を呼ばない', () => {
    test('cq-087 C2 P-07: 記録器の対照。command へ渡す gateway の get を呼ぶと回数に現れる', async () => {
      const { ports, gateway } = speedSetup()

      await gateway.get()

      expect(ports.getCount()).toBe(1)
    })

    test.each(
      SPEEDS.flatMap((value) => ALL_SAMPLES.map((sample) => [`${value}・${sample.label}`, value, sample] as const)),
    )('cq-087 C2 P-07: 単独の要求 %s', async (_label, value, sample) => {
      const speed = speedSetup(otherSpeed(value))
      const settlement = sample.make()

      const { request } = speed.issue(value)
      // 呼出が戻った時点（同期区間）で、端末には新しい値がある。
      expect(speed.device()).toEqual(wrote(value))
      await expectSent(speed, 1)
      await settleSpeed(speed, 0, settlement)
      await expectOwnResult(request, settlement, LATEST)
      await vi.advanceTimersByTimeAsync(2_147_483_647)

      expect(speed.writesAtSend).toEqual([[value]])
      expect(speed.ports.patches()).toEqual([speedPatch(value)])
      expect(speed.ports.getCount()).toBe(0)
    })

    test.each(
      SPEEDS.flatMap((value) => BRANCH_SAMPLES.map((sample) => [`${value}・${sample.label}`, value, sample] as const)),
    )('cq-087 C2 P-07: 端末の値と同じ速度の要求も送る %s', async (_label, value, sample) => {
      const speed = speedSetup(value)
      const settlement = sample.make()

      const { request } = speed.issue(value)
      await expectSent(speed, 1)
      await settleSpeed(speed, 0, settlement)
      await expectOwnResult(request, settlement, LATEST)

      expect(speed.ports.patches()).toEqual([speedPatch(value)])
      expect(speed.ports.getCount()).toBe(0)
      expect(speed.device().value).toBe(value)
    })

    test.each(speedOverlapCases)('cq-087 C2 P-07: 重なった要求 %s', async (_label, first, second, arrival) => {
      const run = await runTwoSpeeds(first.make(), second.make(), arrival)
      await Promise.allSettled([run.older.request, run.newer.request])

      expect(run.atFirstCall).toEqual(wrote(SPEED_1))
      expect(run.atSecondCall).toEqual(BOTH_WRITTEN)
      // どちらの patch も、その値を端末へ書いた後で送られる。
      expect(run.speed.writesAtSend[0]).toContain(SPEED_1)
      expect(run.speed.writesAtSend[1]).toContain(SPEED_2)
      expect(run.speed.ports.patches()).toEqual([speedPatch(SPEED_1), speedPatch(SPEED_2)])
      expect(run.speed.ports.getCount()).toBe(0)
    })
  })

  describe('P-08 cq-087 C3: 最新でない速度の要求の結果は stale で、端末へ反映しない', () => {
    // 決着順 [先行, 後続] は「後続が未決着」、[後続, 先行] は「後続が成功・API 失敗・拒否で決着した後」。
    test.each(speedOverlapCases)('cq-087 C3 P-08: %s', async (_label, first, second, arrival) => {
      const latest = second.make()

      const run = await runTwoSpeeds(first.make(), latest, arrival)

      await expect(run.older.request).resolves.toEqual(STALE)
      await expectOwnResult(run.newer.request, latest, LATEST)
      expect(run.steps).toEqual(expectedSteps(latest, arrival))
      expect(run.atEnd).toEqual(expectedSteps(latest, arrival)[1])
    })

    test.each(
      SPEEDS.flatMap((value) =>
        FAILED_BRANCH_SAMPLES.flatMap((first) =>
          ARRIVALS.map(
            (arrival) => [`${value}・先行=${first.label}・${arrival.label}`, value, first, arrival.order] as const,
          ),
        ),
      ),
    )('cq-087 C3 P-08: 同じ値の続けての要求 %s', async (_label, value, first, arrival) => {
      const speed = speedSetup(otherSpeed(value))
      const settlements: Settlement[] = [first.make(), { kind: 'ok' }]
      const older = speed.issue(value)
      const newer = speed.issue(value)
      await expectSent(speed, 2)

      for (const index of arrival) await settleSpeed(speed, index, settlements[index])
      // stale の結果を timer の後で返す形も、ここで届かせる（条件は時点を定めない）。
      await vi.advanceTimersByTimeAsync(0)

      await expect(older.request).resolves.toEqual(STALE)
      await expect(newer.request).resolves.toEqual(LATEST)
      expect(speed.ports.patches()).toEqual([speedPatch(value), speedPatch(value)])
      // 同じ値を書き直すかは定めない（値だけを見る）。
      expect(speed.device().value).toBe(value)
    })

    const otherRequests: ReadonlyArray<readonly [string, (speed: SpeedSetup) => Promise<unknown>]> = [
      ['難易度の要求', (speed) => speed.commands.setDefaultDifficulty('ielts_7')],
      ['週の目標の要求', (speed) => speed.commands.setWeeklyGoal(10)],
      [
        '別の instance の速度の要求',
        // 端末を分けて、速度の要求の連番だけを見る。
        () => speedSetup().commands.setDefaultPlaybackSpeed(SPEED_3),
      ],
    ]

    test.each(
      otherRequests.flatMap(([name, send]) =>
        BRANCH_SAMPLES.map((sample) => [`${name}・速度=${sample.label}`, send, sample] as const),
      ),
    )('cq-087 C3 P-08: ほかの連番の要求が後に在っても、速度の要求は最新のまま %s', async (_label, send, sample) => {
      const speed = speedSetup()
      const settlement = sample.make()
      const own = speed.issue(SPEED_1)
      void handled(send(speed))
      await drain()

      // 後の要求が先に送られていてもよいので、速度の要求は中身で引く。
      settleSent(sentOf(speed.ports, speedPatch(SPEED_1)), settlement)
      await drain()

      await expectOwnResult(own.request, settlement, LATEST)
      expect(speed.device()).toEqual(settlement.kind === 'ok' ? wrote(SPEED_1) : wrote(SPEED_1, STORED_SPEED))
    })
  })

  describe('P-09 cq-087 C5: 最新の速度の要求の拒否は、端末を戻してから同じ例外で reject する', () => {
    test.each(
      REJECT_SAMPLES.flatMap((sample) => SPEEDS.map((value) => [`${value}・${sample.label}`, value, sample] as const)),
    )('cq-087 C5 P-09: 単独の要求 %s', async (_label, value, sample) => {
      const before = otherSpeed(value)
      const speed = speedSetup(before)
      const settlement = sample.make()
      const own = speed.issue(value)
      await expectSent(speed, 1)

      await settleSpeed(speed, 0, settlement)

      await expect(own.request).rejects.toBe(settlement.reason)
      await expect(own.atReceipt).resolves.toEqual(wrote(value, before))
    })

    test.each(overlaps(BRANCH_SAMPLES, REJECT_SAMPLES))(
      'cq-087 C5 P-09: 先行がある最新の要求 %s',
      async (_label, first, second, arrival) => {
        const latest = second.make()

        const run = await runTwoSpeeds(first.make(), latest, arrival)

        await expectOwnResult(run.newer.request, latest, LATEST)
        await expect(run.newer.atReceipt).resolves.toEqual(SECOND_REVERTED)
      },
    )
  })

  describe('P-10 cq-087 C7: 後続の決着前に届く先行の失敗は、端末へ何も書かない', () => {
    test.each(
      NOT_OK_SAMPLES.flatMap((first) =>
        BRANCH_SAMPLES.map((second) => [`先行=${first.label}・後続=${second.label}`, first, second] as const),
      ),
    )('cq-087 C7 P-10: %s', async (_label, first, second) => {
      const latest = second.make()

      const run = await runTwoSpeeds(first.make(), latest, [0, 1])

      await expect(run.older.request).resolves.toEqual(STALE)
      expect(run.steps[0]).toEqual(BOTH_WRITTEN)
      expect(run.atEnd).toEqual(expectedSteps(latest, [0, 1])[1])
    })
  })

  describe('P-11 cq-087 C9: 戻す値は、その要求が書く直前の値', () => {
    test.each(
      SPEED_PAIRS.flatMap(([first, second]) =>
        FAILED_BRANCH_SAMPLES.map(
          (sample) => [`${first}→${second}・後続=${sample.label}`, first, second, sample] as const,
        ),
      ),
    )('cq-087 C9 P-11: 先行が未決着の値の組 %s', async (_label, first, second, sample) => {
      const speed = speedSetup(otherSpeed(first, second))
      const settlement = sample.make()
      speed.issue(first)
      const newer = speed.issue(second)
      await expectSent(speed, 2)

      await settleSpeed(speed, 1, settlement)

      await expectOwnResult(newer.request, settlement, LATEST)
      await expect(newer.atReceipt).resolves.toEqual(wrote(first, second, first))
    })

    test.each(NOT_OK_SAMPLES.map((sample) => [sample.label, sample] as const))(
      'cq-087 C9 P-11: 先行が未決着の後続の失敗の全種類 %s',
      async (_label, sample) => {
        const speed = speedSetup()
        const settlement = sample.make()
        speed.issue(SPEED_1)
        const newer = speed.issue(SPEED_2)
        await expectSent(speed, 2)

        await settleSpeed(speed, 1, settlement)

        await expectOwnResult(newer.request, settlement, LATEST)
        await expect(newer.atReceipt).resolves.toEqual(SECOND_REVERTED)
      },
    )

    test.each(
      SPEEDS.flatMap((value) =>
        FAILED_BRANCH_SAMPLES.map((sample) => [`${value}・後続=${sample.label}`, value, sample] as const),
      ),
    )('cq-087 C9 P-11: 先行と後続が同じ値 %s', async (_label, value, sample) => {
      const speed = speedSetup(otherSpeed(value))
      const settlement = sample.make()
      speed.issue(value)
      const newer = speed.issue(value)
      await expectSent(speed, 2)

      await settleSpeed(speed, 1, settlement)
      await vi.advanceTimersByTimeAsync(2_147_483_647)

      await expectOwnResult(newer.request, settlement, LATEST)
      // 直前の値が同じなので、書込の回数は定めない。
      expect(speed.device().value).toBe(value)
    })

    test.each(threeRequestCases)('cq-087 C9 P-11: 3 本の要求 %s', async (_label, samples, arrival) => {
      const speed = speedSetup()
      const settlements = samples.map((sample) => sample.make())
      const requests = [SPEED_1, SPEED_2, SPEED_3].map(speed.issue)
      await expectSent(speed, 3)
      const allWritten = wrote(SPEED_1, SPEED_2, SPEED_3)
      // 最新が失敗したら、中間が書いた値へ戻る。先行と中間の決着では何も書かない。
      const reverted = wrote(SPEED_1, SPEED_2, SPEED_3, SPEED_2)
      expect(speed.device()).toEqual(allWritten)

      const steps = []
      for (const index of arrival) steps.push(await settleSpeed(speed, index, settlements[index]))
      await vi.advanceTimersByTimeAsync(2_147_483_647)

      const expected = arrival.map((_, step) =>
        settlements[2].kind !== 'ok' && arrival.slice(0, step + 1).some((index) => index === 2) ? reverted : allWritten,
      )
      expect(steps).toEqual(expected)
      expect(speed.device()).toEqual(expected[2])
      await expect(requests[0].request).resolves.toEqual(STALE)
      await expect(requests[1].request).resolves.toEqual(STALE)
      await expectOwnResult(requests[2].request, settlements[2], LATEST)
    })

    test.each(
      BRANCH_SAMPLES.flatMap((middle) =>
        BRANCH_SAMPLES.flatMap((first) =>
          BRANCH_SAMPLES.map(
            (newest) => [`中間=${middle.label}・先行=${first.label}・最新=${newest.label}`, middle, first, newest] as const,
          ),
        ),
      ),
    )('cq-087 C9 P-11: 中間が決着した後に 3 本目を送る %s', async (_label, middle, first, newest) => {
      const speed = speedSetup()
      const settlements = [first.make(), middle.make(), newest.make()]
      speed.issue(SPEED_1)
      speed.issue(SPEED_2)
      await expectSent(speed, 2)
      await settleSpeed(speed, 1, settlements[1])
      // 中間が失敗していれば、端末は中間が書く直前の値（先行の値）に戻っている。
      const beforeNewest = settlements[1].kind === 'ok' ? SPEED_2 : SPEED_1
      const soFar = settlements[1].kind === 'ok' ? [SPEED_1, SPEED_2] : [SPEED_1, SPEED_2, SPEED_1]
      const third = speed.issue(SPEED_3)
      await expectSent(speed, 3)

      await expect(settleSpeed(speed, 0, settlements[0])).resolves.toEqual(wrote(...soFar, SPEED_3))
      await settleSpeed(speed, 2, settlements[2])

      await expectOwnResult(third.request, settlements[2], LATEST)
      await expect(third.atReceipt).resolves.toEqual(
        settlements[2].kind === 'ok' ? wrote(...soFar, SPEED_3) : wrote(...soFar, SPEED_3, beforeNewest),
      )
    })

    test.each(
      BRANCH_SAMPLES.flatMap((first) =>
        FAILED_BRANCH_SAMPLES.map((second) => [`先の要求=${first.label}・後の要求=${second.label}`, first, second] as const),
      ),
    )('cq-087 C9 P-11: 要求の間に端末の値が別の経路で変わった %s', async (_label, first, second) => {
      const external = 2.5
      const speed = speedSetup()
      const settlement = second.make()
      speed.issue(SPEED_1)
      await expectSent(speed, 1)
      await settleSpeed(speed, 0, first.make())
      speed.ports.stored.set(SPEED_ID, external)
      speed.ports.localCalls.length = 0

      const later = speed.issue(SPEED_2)
      await expectSent(speed, 2)
      await settleSpeed(speed, 1, settlement)

      await expectOwnResult(later.request, settlement, LATEST)
      await expect(later.atReceipt).resolves.toEqual(wrote(SPEED_2, external))
    })
  })
})

// ---------------------------------------------------------------------------
// 種類をまたぐ重なり
// ---------------------------------------------------------------------------

// 「最新」は同じ種類の要求の中で決まる。難易度の連番は速度・週の目標の要求と別（cq-086 C6）、
// 速度の連番は難易度と別（cq-087 C3）、週の目標は連番を持たない（cq-088 C3）。

/** 種類を選ばずに扱う要求 1 件。success は、その種類の最新の要求が成功で受け取る値。 */
interface MixedRequest {
  readonly name: string
  readonly patch: PreferencesPatch
  readonly send: (commands: Commands) => Promise<Result<unknown, ApiFailure>>
  readonly success: Result<unknown, ApiFailure>
}

const difficultyRequest = (value: DifficultyLevel): MixedRequest => ({
  name: `難易度 ${value}`,
  patch: difficultyPatch(value),
  send: (commands) => commands.setDefaultDifficulty(value),
  success: LATEST,
})
const speedRequest = (value: PlaybackSpeed): MixedRequest => ({
  name: `速度 ${value}`,
  patch: speedPatch(value),
  send: (commands) => commands.setDefaultPlaybackSpeed(value),
  success: LATEST,
})
const goalRequest = (value: WeeklyGoal): MixedRequest => ({
  name: `週の目標 ${value}`,
  patch: goalPatch(value),
  send: (commands) => commands.setWeeklyGoal(value),
  success: SAVED,
})

/**
 * 端末への書込の値の列。速度の要求は呼んだ順に書き、最後の速度の要求が失敗で決着していたら、
 * その要求が書く直前の値を書き戻す。ほかの種類の要求は何も書かない。
 */
function mixedWrites(
  requests: ReadonlyArray<MixedRequest>,
  settlements: ReadonlyArray<Settlement>,
  settled: ReadonlyArray<number>,
): unknown[] {
  const speeds = requests.flatMap(({ patch }, index) =>
    patch.kind === 'defaultPlaybackSpeed' ? [{ index, value: patch.value }] : [],
  )
  const written: unknown[] = speeds.map((speed) => speed.value)
  const latest = speeds.at(-1)
  if (latest && settled.includes(latest.index) && settlements[latest.index].kind !== 'ok') {
    written.push(speeds.at(-2)?.value ?? STORED_SPEED)
  }
  return written
}

/**
 * requests を順に呼び、arrival の順に決着させて、決着のたびの端末の書込を見る。
 * 最後に、stale の番号の要求は stale を、ほかは自分の決着の結果を受け取ることを見る。
 */
async function runMixed(
  requests: ReadonlyArray<MixedRequest>,
  settlements: ReadonlyArray<Settlement>,
  arrival: ReadonlyArray<number>,
  stale: ReadonlyArray<number> = [],
): Promise<void> {
  const { ports, commands } = setup()
  const results = requests.map((request) => handled(request.send(commands)))
  await drain()
  expect(ports.sent).toHaveLength(requests.length)
  expect(writtenValues(ports.localCalls)).toEqual(mixedWrites(requests, settlements, []))

  for (const [step, index] of arrival.entries()) {
    settleSent(sentOf(ports, requests[index].patch), settlements[index])
    await drain()
    expect(writtenValues(ports.localCalls)).toEqual(mixedWrites(requests, settlements, arrival.slice(0, step + 1)))
  }

  for (const [index, request] of requests.entries()) {
    if (stale.includes(index)) await expect(results[index]).resolves.toEqual(STALE)
    else await expectOwnResult(results[index], settlements[index], request.success)
  }
  expect(ports.getCount()).toBe(0)
  // 速度の要求が無ければ、読みもしない（cq-086 C9・cq-088 C6）。速度の要求の読みの回数は定めない。
  if (requests.every(({ patch }) => patch.kind !== 'defaultPlaybackSpeed')) {
    expect(readsAndWrites(ports.localCalls)).toEqual([])
  }
}

const ONE_OF_EACH = [difficultyRequest(LEVEL_1), speedRequest(SPEED_1), goalRequest(GOAL_1)]

describe('cq-086 C3・C6、cq-087 C3、cq-088 C3・C4: 別の種類の要求は、互いの結果を変えない', () => {
  // 決着順 [先行, 後続] は「後続が未決着」、[後続, 先行] は「後続が成功・API 失敗・拒否で決着した後」。
  const pairs = ONE_OF_EACH.flatMap((first) =>
    ONE_OF_EACH.filter((second) => second !== first).map(
      (second) => [`${first.name}→${second.name}`, first, second] as const,
    ),
  )

  describe.each(pairs)('%s', (_pair, first, second) => {
    test.each(overlaps(ALL_SAMPLES, BRANCH_SAMPLES))(
      'どちらも自分の結果を受け取る %s',
      async (_label, firstSample, secondSample, arrival) => {
        await runMixed([first, second], [firstSample.make(), secondSample.make()], arrival)
      },
    )
  })

  // THREE_ARRIVALS は 3 つの並べ方の全部なので、呼ぶ順にも使う。
  const orders = THREE_ARRIVALS.map((order) => order.map((index) => ONE_OF_EACH[index]))

  describe.each(orders.map((requests) => [requests.map((request) => request.name).join('→'), requests] as const))(
    '%s',
    (_order, requests) => {
      test.each(threeRequestCases)('3 本とも自分の結果を受け取る %s', async (_label, samples, arrival) => {
        await runMixed(
          requests,
          samples.map((sample) => sample.make()),
          arrival,
        )
      })
    },
  )
})

describe('cq-086 C3、cq-087 C3: 別の種類の要求が挟まっても、同じ種類の古い要求は stale', () => {
  const sameKind = [
    [difficultyRequest(LEVEL_1), difficultyRequest(LEVEL_2), [speedRequest(SPEED_1), goalRequest(GOAL_1)]],
    [speedRequest(SPEED_1), speedRequest(SPEED_2), [difficultyRequest(LEVEL_1), goalRequest(GOAL_1)]],
  ] as const

  const cases = sameKind.flatMap(([older, newer, others]) =>
    others.flatMap((other) =>
      // older は常に先頭（番号 0）。別の種類の要求が、後ろに来る場合と間に来る場合。
      [
        [older, newer, other],
        [older, other, newer],
      ].map((requests) => [requests.map((request) => request.name).join('→'), requests] as const),
    ),
  )

  describe.each(cases)('%s', (_order, requests) => {
    test.each(threeRequestCases)('%s', async (_label, samples, arrival) => {
      await runMixed(
        requests,
        samples.map((sample) => sample.make()),
        arrival,
        [0],
      )
    })
  })
})

// ---------------------------------------------------------------------------
// 決着の後の続けての要求
// ---------------------------------------------------------------------------

describe('cq-086 C2・C4、cq-087 C2、cq-088 C2: 決着の後に同じ値をもう一度要求しても、patch を送り、自分の結果を返す', () => {
  // timer に回した get も、流し切って数える。
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'setInterval'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const requests = [difficultyRequest(LEVEL_1), speedRequest(SPEED_1), goalRequest(GOAL_1)]

  describe.each(requests.map((request) => [request.name, request] as const))('%s', (_name, request) => {
    test.each(
      BRANCH_SAMPLES.flatMap((first) =>
        BRANCH_SAMPLES.map((second) => [`1 回目=${first.label}・2 回目=${second.label}`, first, second] as const),
      ),
    )('%s', async (_label, first, second) => {
      const { ports, commands } = setup()

      for (const [index, sample] of [first, second].entries()) {
        const settlement = sample.make()
        const own = handled(request.send(commands))
        await drain()
        // 前提の確認。送られていない要求は決着させられない。
        expect(ports.sent).toHaveLength(index + 1)
        settleSent(ports.sent[index], settlement)
        await expectOwnResult(own, settlement, request.success)
      }
      await vi.advanceTimersByTimeAsync(2_147_483_647)

      expect(ports.patches()).toEqual([request.patch, request.patch])
      expect(ports.getCount()).toBe(0)
    })
  })
})
