// 「後から始めた開始が勝つ。古い解決は何も変えずに { ok: true } を返し、取得した音源を 1 回だけ解放する」
// （cq-071 C8）のうち、次の 3 つの形を見る（web-slice-oracle-17）。
//
// W17-A: 古い空のキューへの addToQueue・playNext × 後発の startEpisode。後発の戻り値 { ok: true } は開始しても
// 捨てても同じなので、後発の回が実際に開始して current になることを見る。古い側が先に決着する順と、後発が先に
// 成功する順の両方を流す。
//
// W17-B: 古い skipToNext の解決待ちの間に主体の離脱だけがある（別の開始を挟まない）。古い側の戻り値は成功でも
// 失敗でも { ok: true } で、離脱の後の状態を変えず、得た音源を 1 回解放する。
//
// W17-C: 古い skipToNext × 後発の skipToNext・空のキューへの addToQueue・playNext で、後発が先に成功する順。
// 多くの組では待機列の先頭が変わるので世代と先頭の照合（cq-077 C5）のどちらでも解放されるが、後発の playNext が
// 別の回を足す組は、後発の開始の後に先頭が古い側の回へ戻り、開始しないのは世代だけになる。失敗の形は
// 先頭の照合より前に戻るので、どの組でも世代だけが { ok: true } にする。
//
// 「空のキュー」は production の判定と同じく current が無いこと（要素が残っていても当たる）。
// 既存のテストファイルは変えないので、局所の道具は coordinatorOvertake.oracle.test.ts・
// coordinatorStaleAfterQueueOrLeave.oracle.test.ts から複写している。
//
// 検出しない形:
// - 開始が 3 つ以上重なる形。ただし自動の待ち中の起点の W17-C は、自動の開始・古い skipToNext・後発の skipToNext の
//   3 つが重なる。この自動の解決は決着させないので、3 つ目の解決が決着する形は見ない。
// - 後発が失敗する形。coordinatorCommands.oracle.test.ts の C-02・C-20、coordinatorOvertake.oracle.test.ts、
//   coordinatorStaleAfterQueueOrLeave.oracle.test.ts の W16-A が一部の組を見るが、次の 2 つはそれらも見ていない。
//   (a) 古い skipToNext × 失敗する後発の skipToNext・空のキューへの addToQueue・playNext で、キュー操作を
//       挟まない形（キュー操作を挟む形だけを W16-A が見る）。
//   (b) W17-A の組で、古い側が先に決着してから後発の startEpisode が失敗する順。
// - 後発が取得の経路で決着する形。
// - 後発の回が loading の後に playing へ進むこと（古い決着が後発の自動の play の購読を壊す形）。
// - 古い側が先に決着する順の、後発の開始の後のキュー全体（current だけを見る）。
// - W17-A・W17-C で、古い側の決着の前にキュー操作を挟む形。
// - 後発の解決待ちの間の ended の自動送り（古い決着が待ちの数を崩す形。cq-071 C10 の領域）。
// - 古い決着の後の port の呼出の順・回数（開始・失敗の反映と位置の書込み・送信だけを比べる）と、
//   取得の経路の取り込み（adopt）の有無。
// - 古い決着が、後から作り直した再開の確認の保留・控え・Reporter の記録を消す形。
// - 取得の失敗（ApiFailure）の種類ごとの違い（timeout の 1 種だけ）。
// - W17-B の離脱の前後のキュー操作（coordinatorStaleAfterQueueOrLeave.oracle.test.ts の W16-B の領域）。
//
// 作れない組:
// - W17-C の後発が空のキューへの addToQueue・playNext で、session の回がある起点。公開の command では、
//   session が idle でない間は current が無くならない。空のキューの起点は、古い skipToNext が解決する回が無い。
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
// 起点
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

const erroredByAudio: Origin = {
  name: 'errored（音声の error）',
  setup: async (w) => {
    await playingWithQueue(w, 'm', 't', 'c')
    w.audio.fireError()
    await settle()
  },
}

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

/** 再生が終わり、次の t の自動の開始が解決を待っている。この解決は決着させない。 */
const autoPending: Origin = {
  name: '自動の待ち中（ended の後）',
  setup: async (w) => {
    await playingWithQueue(w, 'm', 't', 'c')
    w.holdFetch('t')
    await endPlayback(w)
  },
}

const emptyOrigin: Origin = { name: '空のキュー', setup: () => Promise.resolve() }

/** 前の追加の失敗で、current が無いまま要素 v・f が残る。 */
const leftover: Origin = {
  name: 'current が無い・失敗した追加が残るキュー',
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

const SESSION_ORIGINS: ReadonlyArray<Origin> = [playing, paused, loading, erroredByAudio, erroredByAuto, ended, autoPending]

// ---------------------------------------------------------------------------
// 解決の保留と決着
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
    reject: () => held.reject(new Error('cache read failed')),
  }
}

interface Held {
  settleNow(): Promise<void>
  /** 音源を得る決着だけが持つ解放口。 */
  readonly release: (() => void) | null
}

interface Settlement {
  readonly name: string
  /** 現行の世代のまま決着したときの戻り値（対照）。 */
  readonly current: StartResult
  hold(w: PlaybackWorld, id: string): Held
}

const OK: StartResult = { ok: true }
const FETCH_FAILED: StartResult = { ok: false, notice: 'fetch_failed' }

const heldWithoutAudio = (decide: () => void): Held => ({
  release: null,
  settleNow: async () => {
    decide()
    await settle()
  },
})

const SETTLEMENTS: ReadonlyArray<Settlement> = [
  {
    name: '保存済みの経路の成功',
    current: OK,
    hold: (w, id) => {
      const held = holdStored(w, id)
      return { ...heldWithoutAudio(held.succeed), release: held.release }
    },
  },
  {
    name: '取得の経路の成功（音源なし）',
    current: OK,
    hold: (w, id) => {
      const held = w.holdFetch(id)
      return heldWithoutAudio(() => held.resolve({ ok: true, value: playable(id) }))
    },
  },
  {
    name: '保存値なし',
    current: FETCH_FAILED,
    hold: (w, id) => heldWithoutAudio(holdStored(w, id).fail),
  },
  {
    name: '取得の失敗',
    current: FETCH_FAILED,
    hold: (w, id) => {
      const held = w.holdFetch(id)
      return heldWithoutAudio(() => held.resolve({ ok: false, failure: { kind: 'timeout' } }))
    },
  },
  {
    name: '再生できない回',
    current: { ok: false, notice: 'not_playable' },
    hold: (w, id) => {
      const held = w.holdFetch(id)
      return heldWithoutAudio(() =>
        held.resolve({
          ok: true,
          value: { kind: 'generating', id, title: `wip ${id}`, difficulty: 'toeic_600', createdAt: '2026-02-02' },
        }),
      )
    },
  },
  {
    name: 'オフラインで未保存',
    current: { ok: false, notice: 'offline_uncached' },
    hold: (w, id) => {
      const held = w.holdHas(id)
      return {
        release: null,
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
  {
    name: '保存庫の有無の読みの reject',
    current: FETCH_FAILED,
    hold: (w, id) => {
      const held = w.holdHas(id)
      return heldWithoutAudio(() => held.reject(new Error('cache open failed')))
    },
  },
  {
    name: '保存庫の読み出しの reject',
    current: FETCH_FAILED,
    hold: (w, id) => heldWithoutAudio(holdStored(w, id).reject),
  },
]

const namedSettlements = SETTLEMENTS.map((s) => [s.name, s] as const)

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

/** 古い側を決着させ、戻り値が { ok: true } で何も変えず、得た音源を 1 回解放することを見る。 */
async function expectStaleDecision(w: PlaybackWorld, held: Held, old: Promise<StartResult>): Promise<void> {
  const before = observe(w)

  await held.settleNow()

  expect(await old).toEqual(OK)
  expect(w.session.state()).toBe(before.state)
  expect(observe(w)).toEqual(before)
  if (held.release !== null) expect(held.release).toHaveBeenCalledTimes(1)
}

/** 後発を成功で決着させ、後発の回が開始したことを見る。同じ id を解決し合う組があるので、音源でも見分ける。 */
async function expectNewerStarts(
  w: PlaybackWorld,
  newer: ReturnType<typeof holdStored>,
  result: Promise<StartResult>,
  target: string,
): Promise<void> {
  const before = startedIds(w)

  newer.succeed()
  expect(await result).toEqual(OK)
  await settle()

  expect(startedIds(w)).toEqual([...before, target])
  expect(w.start.mock.lastCall?.[0].audioHandle).toBe(newer.handle)
  expect(stateOf(w)).toEqual({ status: 'loading', id: target })
  expect(currentId(w)).toBe(target)
  expect(newer.release).not.toHaveBeenCalled()
}

// ---------------------------------------------------------------------------
// W17-A: 古い空の addToQueue・playNext × 後発の startEpisode
// ---------------------------------------------------------------------------
type EmptyAdd = '空の addToQueue' | '空の playNext'

const EMPTY_ADD: Record<EmptyAdd, (w: PlaybackWorld, id: string) => Promise<StartResult>> = {
  '空の addToQueue': (w, id) => w.coordinator.addToQueue(entry(id)),
  '空の playNext': (w, id) => w.coordinator.playNext(entry(id)),
}

const ADD_ROWS = (['空の addToQueue', '空の playNext'] as const).flatMap((old) => [
  ...[emptyOrigin, leftover, stopped].map((origin) => ({ old, origin, oldId: 'b', target: 'd' })),
  // 同じ回を 2 つの入口が解決し合う組。
  { old, origin: emptyOrigin, oldId: 'b', target: 'b' },
])

describe.each(
  ADD_ROWS.map((row) => [`古い ${row.old} × 後発 startEpisode（${row.origin.name}・解決は ${row.oldId} と ${row.target}）`, row] as const),
)('cq-071 C8 W17-A: %s', (_title, row) => {
  async function bothPending(settlement: Settlement) {
    const w = createPlaybackWorld()
    await row.origin.setup(w)
    const held = settlement.hold(w, row.oldId)
    const old = EMPTY_ADD[row.old](w, row.oldId)
    await settle()
    const newer = holdStored(w, row.target)
    const result = w.coordinator.startEpisode(row.target)
    await settle()
    return { w, held, old, newer, result }
  }

  test.each(namedSettlements)('cq-071 C8 W17-A: 古い側が先に%sで決着しても、後発の回が開始する', async (_name, settlement) => {
    const { w, held, old, newer, result } = await bothPending(settlement)

    await expectStaleDecision(w, held, old)
    await expectNewerStarts(w, newer, result, row.target)

    if (held.release !== null) expect(held.release).toHaveBeenCalledTimes(1)
  })

  test.each(namedSettlements)('cq-071 C8 W17-A: 後発の回が開始した後の古い%sは、何も変えない', async (_name, settlement) => {
    const { w, held, old, newer, result } = await bothPending(settlement)

    await expectNewerStarts(w, newer, result, row.target)
    await expectStaleDecision(w, held, old)

    expect(newer.release).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// W17-B: 古い skipToNext × 主体の離脱だけ
// ---------------------------------------------------------------------------
const SKIP_ROWS = [
  ...SESSION_ORIGINS.map((origin) => ({ origin, oldId: 't' })),
  { origin: leftover, oldId: 'v' },
]

async function pendingSkip(origin: Origin, oldId: string, settlement: Settlement) {
  const w = createPlaybackWorld()
  await origin.setup(w)
  const held = settlement.hold(w, oldId)
  const old = w.coordinator.skipToNext()
  await settle()
  return { w, held, old }
}

describe.each(SKIP_ROWS.map((row) => [row.origin.name, row] as const))(
  'cq-071 C8 W17-B: 古い skipToNext × 主体の離脱だけ（%s）',
  (_title, row) => {
    test.each(namedSettlements)(
      'cq-071 C8 W17-B: 離脱の後の古い%sは { ok: true } で何も変えない',
      async (_name, settlement) => {
        const { w, held, old } = await pendingSkip(row.origin, row.oldId, settlement)
        w.coordinator.stopForSubjectLeave()
        await settle()

        await expectStaleDecision(w, held, old)
      },
    )

    // 離脱が無ければ同じ決着が反映・通知されること（上の「何も変えない」が空振りでない証拠）。
    test.each(namedSettlements)('cq-071 C8 W17-B: 対照 — 離脱が無ければ%sはその開始の結果になる', async (_name, settlement) => {
      const { w, held, old } = await pendingSkip(row.origin, row.oldId, settlement)
      const before = startedIds(w)

      await held.settleNow()

      expect(await old).toEqual(settlement.current)
      expect(startedIds(w)).toEqual(settlement.current.ok ? [...before, row.oldId] : before)
    })
  },
)

// ---------------------------------------------------------------------------
// W17-C: 古い skipToNext × 後発が先に成功
// ---------------------------------------------------------------------------
type Later = 'skipToNext' | EmptyAdd

const LATER: Record<Later, (w: PlaybackWorld, id: string) => Promise<StartResult>> = {
  skipToNext: (w) => w.coordinator.skipToNext(),
  ...EMPTY_ADD,
}

const OVERTAKEN_SKIP_ROWS: ReadonlyArray<{
  readonly later: Later
  readonly origin: Origin
  readonly oldId: string
  readonly target: string
}> = [
  ...SKIP_ROWS.map(({ origin, oldId }) => ({ later: 'skipToNext' as const, origin, oldId, target: oldId })),
  ...(['空の addToQueue', '空の playNext'] as const).flatMap((later) =>
    ['d', 'v'].map((target) => ({ later, origin: leftover, oldId: 'v', target })),
  ),
]

describe.each(
  OVERTAKEN_SKIP_ROWS.map(
    (row) => [`古い skipToNext × 後発 ${row.later}（${row.origin.name}・解決は ${row.oldId} と ${row.target}）`, row] as const,
  ),
)('cq-071 C8 W17-C: %s', (_title, row) => {
  test.each(namedSettlements)(
    'cq-071 C8 W17-C: 後発が先に成功した後の古い%sは { ok: true } で何も変えない',
    async (_name, settlement) => {
      const { w, held, old } = await pendingSkip(row.origin, row.oldId, settlement)
      const newer = holdStored(w, row.target)
      const result = LATER[row.later](w, row.target)
      await settle()

      await expectNewerStarts(w, newer, result, row.target)
      await expectStaleDecision(w, held, old)

      expect(newer.release).not.toHaveBeenCalled()
    },
  )
})
