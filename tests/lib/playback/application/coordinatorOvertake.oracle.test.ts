// 再生の開始の追い越し（cq-071 C8。web-slice-oracle-12 の W12-02）の検査。
// 「後から始めた開始が勝つ。古い解決は何も変えずに { ok: true } を返し、取得した音源を 1 回だけ解放する」のうち、
// 古い側が利用者の開始（startEpisode・空のキューへの addToQueue・空のキューへの playNext）で、
// 後発が skipToNext・retry・空のキューへの addToQueue・空のキューへの playNext の組を見る。
// 世代を進める行は入口ごとに別なので、後発が startEpisode の検査（coordinatorCommands.oracle.test.ts の C-02）は代表にならない。
// 既存のテストファイルは変えないので、局所の道具は coordinatorCommands.oracle.test.ts から複写している。
//
// 「空のキュー」は production の判定と同じく current が無いこと（要素が残っていても当たる）。
// 古い addToQueue・playNext は自分の要素を入れるが current は決めないので、後発の追加も「空のキューへの」開始になる。
//
// 成立しない組（2 つ）: 古い空の addToQueue・playNext × 後発の retry。古い追加の解決を待つ間は session が idle で、
// retry は errored でなければ戻る（coordinator.ts の retry の最初の判定）ので、後発の「開始」にならない。
//
// 検出しない形:
// - 古い解決が取得の経路（network。音源なし）で成功するときの、端末の記録の取り込み（adopt）の有無。
// - 開始が 3 つ以上重なる形、後発を 2 段にする形。
// - 自動送りの解決が古くなる形（coordinatorCommands.oracle.test.ts の C-02 が見る）。
// - 後発の失敗の形は保存値なし（fetch_failed）だけ。retry の再失敗で session.fail に渡す reason の中身は見ない。
// - 古い解決の後の port の呼出の順・回数（開始・失敗の反映と位置の書込み・送信だけを比べる）。
// - 古い解決が再開の確認の保留を消す形（条件の「状態・キュー・view・通知」のうち、確認を出した状態は作らない）。
// - 古い解決が Reporter の記録を reset する形（以後の位置の報告は見ない）。
// - 古い解決が待ちの数を崩し、以後の ended の自動送りだけが変わる形（cq-071 C10 の領域）。
//
// 分類の理由: tests/helpers/playbackWorld を通して APP の coordinator・session・positionReporter・positionOutbox を値で import する unit。
import { describe, expect, test, vi } from 'vitest'
import type { StartResult } from '@/lib/playback/application/ports'
import {
  createPlaybackWorld,
  currentId,
  endPlayback,
  entry,
  playable,
  playingWithQueue,
  settle,
  startedIds,
  stateOf,
  type PlaybackWorld,
} from '../../../helpers/playbackWorld'

// ---------------------------------------------------------------------------
// 状態の作り方
// ---------------------------------------------------------------------------
interface Origin {
  readonly name: string
  setup(w: PlaybackWorld): Promise<void>
}

const playing: Origin = { name: 'playing', setup: (w) => playingWithQueue(w, 'm', 't', 'c') }

const paused: Origin = {
  name: 'paused',
  setup: async (w) => {
    await playingWithQueue(w, 'm', 't', 'c')
    w.session.pause()
  },
}

const loading: Origin = {
  name: 'loading',
  setup: async (w) => {
    await w.coordinator.startEpisode('m')
    await w.coordinator.addToQueue(entry('t'))
    await w.coordinator.addToQueue(entry('c'))
  },
}

async function audioError(w: PlaybackWorld, ...waiting: string[]): Promise<void> {
  await playingWithQueue(w, 'm', ...waiting)
  w.audio.fireError()
  await settle()
}

const erroredByAudio: Origin = { name: 'errored（音声の error）', setup: (w) => audioError(w, 't', 'c') }
const erroredByAudioLast: Origin = { name: 'errored（音声の error・待機列が空）', setup: (w) => audioError(w) }

const erroredByAuto: Origin = {
  name: 'errored（自動の次の取得の失敗）',
  setup: async (w) => {
    await playingWithQueue(w, 'a', 'm', 't', 'c')
    w.fetchFailures.set('m', { kind: 'network' })
    await endPlayback(w)
    w.fetchFailures.delete('m')
  },
}

const ended: Origin = {
  name: 'ended（利用者の開始が失敗・待ち無し）',
  setup: async (w) => {
    await playingWithQueue(w, 'm', 't', 'c')
    const held = w.holdFetch('x')
    const pending = w.coordinator.startEpisode('x')
    await endPlayback(w)
    held.resolve({ ok: false, failure: { kind: 'server', status: 503 } })
    await pending
  },
}

const emptyOrigin: Origin = { name: '空のキュー', setup: () => Promise.resolve() }

/** 前の追加の失敗で、current が無いまま要素 v・f が残る。 */
const leftover: Origin = {
  name: '失敗した追加が残るキュー',
  setup: async (w) => {
    for (const id of ['v', 'f']) {
      w.fetchFailures.set(id, { kind: 'network' })
      expect(await w.coordinator.addToQueue(entry(id))).toEqual({ ok: false, notice: 'fetch_failed' })
    }
  },
}

const stopped: Origin = {
  name: '主体離脱の停止の後',
  setup: async (w) => {
    await playingWithQueue(w, 'a', 'g')
    w.coordinator.stopForSubjectLeave()
  },
}

// ---------------------------------------------------------------------------
// 古い側と後発
// ---------------------------------------------------------------------------
type Old = 'startEpisode' | '空の addToQueue' | '空の playNext'

const OLD: Record<Old, (w: PlaybackWorld, id: string) => Promise<StartResult>> = {
  startEpisode: (w, id) => w.coordinator.startEpisode(id),
  '空の addToQueue': (w, id) => w.coordinator.addToQueue(entry(id)),
  '空の playNext': (w, id) => w.coordinator.playNext(entry(id)),
}

type Later = 'skipToNext' | 'retry' | '空の addToQueue' | '空の playNext'

interface LaterEntry {
  run(w: PlaybackWorld, target: string): Promise<StartResult | void>
  /** 後発の戻り値。retry は値を返さない。 */
  readonly succeeded: StartResult | undefined
  readonly failed: StartResult | undefined
}

const OK: StartResult = { ok: true }
const FETCH_FAILED: StartResult = { ok: false, notice: 'fetch_failed' }

const LATER: Record<Later, LaterEntry> = {
  skipToNext: { run: (w) => w.coordinator.skipToNext(), succeeded: OK, failed: FETCH_FAILED },
  retry: { run: (w) => w.coordinator.retry(), succeeded: undefined, failed: undefined },
  '空の addToQueue': { run: (w, id) => w.coordinator.addToQueue(entry(id)), succeeded: OK, failed: FETCH_FAILED },
  '空の playNext': { run: (w, id) => w.coordinator.playNext(entry(id)), succeeded: OK, failed: FETCH_FAILED },
}

interface Row {
  readonly old: Old
  readonly later: Later
  readonly origin: Origin
  /** 後発が解決する回。 */
  readonly target: string
  /** 古い側が解決する回。 */
  readonly oldId: string
}

const rows = (old: Old, later: Later, table: ReadonlyArray<readonly [Origin, string]>, oldId = 'b'): ReadonlyArray<Row> =>
  table.map(([origin, target]) => ({ old, later, origin, target, oldId }))

/** 空の追加を 2 回重ねる組の後発の回は d。 */
const ADDED: ReadonlyArray<readonly [Origin, string]> = [
  [emptyOrigin, 'd'],
  [leftover, 'd'],
  [stopped, 'd'],
]

const ROWS: ReadonlyArray<Row> = [
  ...rows('startEpisode', 'skipToNext', [
    [playing, 't'],
    [paused, 't'],
    [loading, 't'],
    [erroredByAudio, 't'],
    [erroredByAuto, 't'],
    [ended, 't'],
    [leftover, 'v'],
  ]),
  ...rows('startEpisode', 'retry', [
    [erroredByAudio, 'm'],
    [erroredByAudioLast, 'm'],
    [erroredByAuto, 'm'],
  ]),
  ...rows('startEpisode', '空の addToQueue', ADDED),
  ...rows('startEpisode', '空の playNext', ADDED),
  // 古い追加が入れた b は current を持たない待機列に並ぶ。addToQueue は末尾、playNext は先頭。
  ...rows('空の addToQueue', 'skipToNext', [
    [emptyOrigin, 'b'],
    [leftover, 'v'],
    [stopped, 'b'],
  ]),
  ...rows('空の addToQueue', '空の addToQueue', ADDED),
  ...rows('空の addToQueue', '空の playNext', ADDED),
  ...rows('空の playNext', 'skipToNext', [
    [emptyOrigin, 'b'],
    [leftover, 'b'],
    [stopped, 'b'],
  ]),
  ...rows('空の playNext', '空の addToQueue', ADDED),
  ...rows('空の playNext', '空の playNext', ADDED),
  // 同じ回を 2 つの入口が解決し合う組。
  ...rows('startEpisode', 'retry', [[erroredByAudio, 'm']], 'm'),
  ...rows('startEpisode', 'skipToNext', [[playing, 't']], 't'),
  ...rows('startEpisode', '空の addToQueue', [[emptyOrigin, 'b']]),
  ...rows('startEpisode', '空の playNext', [[emptyOrigin, 'b']]),
  ...rows('空の addToQueue', '空の addToQueue', [[emptyOrigin, 'b']]),
  ...rows('空の addToQueue', '空の playNext', [[emptyOrigin, 'b']]),
  ...rows('空の playNext', '空の addToQueue', [[emptyOrigin, 'b']]),
  ...rows('空の playNext', '空の playNext', [[emptyOrigin, 'b']]),
]

// ---------------------------------------------------------------------------
// 解決の保留
// ---------------------------------------------------------------------------

/** 保存済みの経路の解決を保留する。release はこの解決で得た音源の解放口。 */
function holdStored(w: PlaybackWorld, id: string) {
  w.saved.add(id)
  const release = vi.fn<() => void>()
  const handle = { release }
  const held = w.holdGet(id)
  return {
    release,
    handle,
    succeed: () => held.resolve(w.cached(id, { audioHandle: handle })),
    fail: () => held.resolve(null),
  }
}

interface OldSettlement {
  readonly name: string
  /** 現行の世代のまま決着したときの戻り値（対照）。 */
  readonly current: StartResult
  /** 古くなって決着したときの音源の解放回数。 */
  readonly releases: number
  hold(w: PlaybackWorld, id: string): { readonly release: () => void; settleNow(): Promise<void> }
}

const noAudio = (): void => {}

const OLD_SETTLEMENTS: ReadonlyArray<OldSettlement> = [
  {
    name: '成功',
    current: OK,
    releases: 1,
    hold: (w, id) => {
      const held = holdStored(w, id)
      return {
        release: held.release,
        settleNow: async () => {
          held.succeed()
          await settle()
        },
      }
    },
  },
  {
    name: '取得の経路の成功（音源なし）',
    current: OK,
    releases: 0,
    hold: (w, id) => {
      const held = w.holdFetch(id)
      return {
        release: noAudio,
        settleNow: async () => {
          held.resolve({ ok: true, value: playable(id) })
          await settle()
        },
      }
    },
  },
  {
    name: '取得の失敗',
    current: FETCH_FAILED,
    releases: 0,
    hold: (w, id) => {
      const held = w.holdFetch(id)
      return {
        release: noAudio,
        settleNow: async () => {
          held.resolve({ ok: false, failure: { kind: 'timeout' } })
          await settle()
        },
      }
    },
  },
  {
    name: '再生できない回',
    current: { ok: false, notice: 'not_playable' },
    releases: 0,
    hold: (w, id) => {
      const held = w.holdFetch(id)
      return {
        release: noAudio,
        settleNow: async () => {
          held.resolve({
            ok: true,
            value: { kind: 'generating', id, title: `wip ${id}`, difficulty: 'toeic_600', createdAt: '2026-02-02' },
          })
          await settle()
        },
      }
    },
  },
  {
    name: 'オフラインで未保存',
    current: { ok: false, notice: 'offline_uncached' },
    releases: 0,
    hold: (w, id) => {
      const held = w.holdHas(id)
      return {
        release: noAudio,
        settleNow: async () => {
          // 接続の有無は保存庫の応答の後に読まれるので、決着が流れ切るまで切ったままにする。
          w.env.online = false
          held.resolve(false)
          await settle()
          w.env.online = true
        },
      }
    },
  },
]

// ---------------------------------------------------------------------------
// 観測
// ---------------------------------------------------------------------------

/** 利用者と端末・サーバーに見える結果。 */
function observe(w: PlaybackWorld) {
  return {
    state: w.session.state(),
    queue: w.coordinator.queueView(),
    view: w.coordinator.playbackView(),
    notified: w.notified.mock.calls.length,
    started: startedIds(w),
    failed: w.fail.mock.calls.length,
    written: w.write.mock.calls.length,
    sent: w.updatePosition.mock.calls.length + w.markCompleted.mock.calls.length,
  }
}

function expectUnchanged(w: PlaybackWorld, before: ReturnType<typeof observe>): void {
  const after = observe(w)
  expect(after.state).toBe(before.state)
  expect(after).toEqual(before)
}

/** 古い側を保留し、その決着の前に後発を始めて、後発も保留する。 */
async function overtaken(row: Row, settlement: OldSettlement) {
  const w = createPlaybackWorld()
  await row.origin.setup(w)
  const held = settlement.hold(w, row.oldId)
  const oldResult = OLD[row.old](w, row.oldId)
  await settle()
  const newer = holdStored(w, row.target)
  const newerResult = LATER[row.later].run(w, row.target)
  await settle()

  /** 古い側を決着させ、戻り値・不変・解放の回数を見る。 */
  const settleOld = async (): Promise<void> => {
    const before = observe(w)
    await held.settleNow()
    expect(await oldResult).toEqual({ ok: true })
    expectUnchanged(w, before)
    if (settlement.releases === 1) expect(held.release).toHaveBeenCalledTimes(1)
  }

  return { w, newer, newerResult, settleOld, release: held.release }
}

type Overtaken = Awaited<ReturnType<typeof overtaken>>

/** 後発を成功で決着させ、後発の回が開始したことを見る。同じ id を解決し合う組があるので、音源でも見分ける。 */
async function newerSucceeds(row: Row, { w, newer, newerResult }: Overtaken): Promise<void> {
  const before = startedIds(w)
  newer.succeed()
  expect(await newerResult).toEqual(LATER[row.later].succeeded)
  await settle()

  expect(stateOf(w)).toEqual({ status: 'loading', id: row.target })
  expect(currentId(w)).toBe(row.target)
  expect(startedIds(w)).toEqual([...before, row.target])
  expect(w.start.mock.lastCall?.[0].audioHandle).toBe(newer.handle)
  expect(newer.release).not.toHaveBeenCalled()
}

/** 後発を失敗で決着させ、後発の失敗の扱い（retry は errored、ほかは通知を返すだけ）になることを見る。 */
async function newerFails(row: Row, { w, newer, newerResult }: Overtaken): Promise<void> {
  const before = observe(w)
  const current = currentId(w)
  newer.fail()
  expect(await newerResult).toEqual(LATER[row.later].failed)
  await settle()

  expect(currentId(w)).toBe(current)
  expect(startedIds(w)).toEqual(before.started)
  if (row.later === 'retry') {
    expect(stateOf(w)).toEqual({ status: 'errored', id: row.target })
    expect(w.fail).toHaveBeenCalledTimes(before.failed + 1)
  } else {
    expect(w.session.state()).toBe(before.state)
    expect(w.fail).toHaveBeenCalledTimes(before.failed)
  }
}

const NEWER_OUTCOMES = [
  ['後発が成功', newerSucceeds],
  ['後発が失敗', newerFails],
] as const

// ===========================================================================
const titled = ROWS.map((row) => [`古い ${row.old} × 後発 ${row.later}（${row.origin.name}・解決は ${row.oldId} と ${row.target}）`, row] as const)

describe.each(titled)('cq-071 C8 W12-02: %s', (_title, row) => {
  describe.each(OLD_SETTLEMENTS.map((s) => [s.name, s] as const))('古い側の決着は%s', (_name, settlement) => {
    test.each(NEWER_OUTCOMES)('cq-071 C8 W12-02: %s → 古い側の順で、古い解決は何も変えない', async (_outcome, decide) => {
      const run = await overtaken(row, settlement)

      await decide(row, run)
      await run.settleOld()

      expect(run.release).not.toBe(run.newer.release)
      expect(run.newer.release).not.toHaveBeenCalled()
    })

    test.each(NEWER_OUTCOMES)('cq-071 C8 W12-02: 古い側 → %s の順でも、後発が勝つ', async (_outcome, decide) => {
      const run = await overtaken(row, settlement)

      await run.settleOld()
      await decide(row, run)

      // 後発が先に決着した順（古い側の決着の前後で不変を確かめた順）と、キューの結末が同じ。
      const reference = await overtaken(row, settlement)
      await decide(row, reference)
      expect(run.w.coordinator.queueView()).toEqual(reference.w.coordinator.queueView())

      if (settlement.releases === 1) expect(run.release).toHaveBeenCalledTimes(1)
      expect(run.newer.release).not.toHaveBeenCalled()
    })
  })
})

// 後発が無ければ同じ決着が反映・通知されること（上の「何も変えない」が空振りでない証拠）。
const starts = [...new Map(ROWS.map((row) => [`古い ${row.old}（${row.origin.name}）`, row] as const))]

describe.each(starts)('cq-071 C8 W12-02: 対照 — %s に後発が無いとき', (_title, row) => {
  test.each(OLD_SETTLEMENTS.map((s) => [s.name, s] as const))(
    'cq-071 C8 W12-02: %sの決着はその開始の結果になる',
    async (_name, settlement) => {
      const w = createPlaybackWorld()
      await row.origin.setup(w)
      const held = settlement.hold(w, row.oldId)
      const result = OLD[row.old](w, row.oldId)
      await settle()
      const before = startedIds(w)

      await held.settleNow()

      expect(await result).toEqual(settlement.current)
      expect(startedIds(w)).toEqual(settlement.current.ok ? [...before, row.oldId] : before)
    },
  )
})
