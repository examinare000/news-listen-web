// 次へ送り（cq-077 C6）と再試行（cq-072 C5）の「解決待ちの間に後の開始があれば、開始せず解放する」を、
// 2 つの開始を両方とも解決待ちにして古い側を先に決着させる順で見る（web-slice-oracle-15 の W15-D）。
// 後の側が先に決着する順だけでは、後の開始が決着して初めて古い側を捨てる実装が通る。skipToNext 同士は、
// 後の側が先に決着すると待機列の先頭が変わり、先頭の照合（cq-077 C5）でも解放されるので、世代を見分けない。
// 組は、古い skipToNext × 後の skipToNext・retry・startEpisode・空のキューへの addToQueue・playNext と、
// 古い retry × 後の skipToNext・startEpisode。古い側の決着は、保存済みの経路の成功・取得の経路の成功・失敗。
// 後の側が startEpisode の組は取得の経路の成功だけを流す。保存済みの経路の成功と失敗、retry 同士は
// coordinatorCommands.oracle.test.ts にある。
// 古い決着の前後で比べるのは、session の状態・queue・view・開始した回・失敗の反映の回数・位置の書込みと送信の回数・
// 購読者への通知の回数。
// 既存のテストファイルは変えないので、局所の道具は coordinatorOvertake.oracle.test.ts から複写している。
//
// 古い skipToNext の戻り値 { ok: true } は cq-071 C8、retry の解決値 undefined は playback:ctr-01-b の定め。
// 後の playNext が解決中の回と別の id を足す形は、待機列の先頭が変わる。古い側が成功するときは先頭の照合
// （cq-077 C5）だけでも解放されて世代を見分けないので、照合より先に戻る失敗の側だけを流す（cq-071 C8）。
//
// 作れない組:
// - current が無い起点の retry（古い側・後の側とも）。retry は current が無ければ戻る。
// - 自動の待ち中の起点の retry。session は ended で、retry は errored でなければ戻る。
// - session の回がある起点の、空のキューへの addToQueue・playNext（自動の待ち中を含む）。公開の command では、
//   session が idle でない間は current が無くならない。
//
// 検出しない形:
// - 開始が 3 つ以上重なる形。
// - 古い側の失敗の形は保存値なし（fetch_failed）だけ。
// - 後の側が失敗する形と、後の側が取得の経路で決着する形。
// - 自動の待ち中の起点で捨てた自動の解決は決着させない。
// - 古い決着が待ちの数を崩し、後の側が開始した後の ended の自動送りだけが変わる形（cq-071 C10 の領域）。
// - 古い決着が再開の確認の保留を消す形・Reporter の記録を reset する形。
// - 古い解決の後の port の呼出の順・回数（上に挙げた開始・失敗の反映と位置の書込み・送信を除く）と、
//   取得の経路の取り込み（adopt）の有無。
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

// ---------------------------------------------------------------------------
// 組
// ---------------------------------------------------------------------------
type Old = 'skipToNext' | 'retry'
type Later = Old | 'startEpisode' | '空の addToQueue' | '空の playNext'

type Run = (w: PlaybackWorld, id: string) => Promise<StartResult | void>

const RUN: Record<Later, Run> = {
  skipToNext: (w) => w.coordinator.skipToNext(),
  retry: (w) => w.coordinator.retry(),
  startEpisode: (w, id) => w.coordinator.startEpisode(id),
  '空の addToQueue': (w, id) => w.coordinator.addToQueue(entry(id)),
  '空の playNext': (w, id) => w.coordinator.playNext(entry(id)),
}

const OK: StartResult = { ok: true }
/** 開始が反映されたとき、または古くなって捨てたときの解決値。 */
const RESOLVED: Record<Later, StartResult | undefined> = {
  skipToNext: OK,
  retry: undefined,
  startEpisode: OK,
  '空の addToQueue': OK,
  '空の playNext': OK,
}

const CONDITION: Record<Old, string> = { skipToNext: 'cq-077 C6', retry: 'cq-072 C5' }

interface Row {
  readonly condition: string
  readonly old: Old
  readonly later: Later
  readonly origin: Origin
  /** 古い側が解決する回。 */
  readonly oldId: string
  /** 後の側が解決する回。 */
  readonly target: string
  readonly settlements: ReadonlyArray<OldSettlement>
}

const rows = (
  old: Old,
  later: Later,
  origins: ReadonlyArray<Origin>,
  oldId: string,
  target: string,
  settlements: ReadonlyArray<OldSettlement> = [STORED, NETWORK, FAILURE],
  condition: string = CONDITION[old],
): ReadonlyArray<Row> => origins.map((origin) => ({ condition, old, later, origin, oldId, target, settlements }))

// ---------------------------------------------------------------------------
// 解決の保留と観測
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
  /** 古い側の解決を保留する。release は音源を得る決着だけが持つ。 */
  hold(w: PlaybackWorld, id: string): { readonly settleNow: () => void; readonly release: (() => void) | null }
}

const STORED: OldSettlement = {
  name: '保存済みの経路で成功',
  hold: (w, id) => {
    const held = holdStored(w, id)
    return { settleNow: held.succeed, release: held.release }
  },
}

/** 保存していない回なので、取得の経路になる（音源なし）。 */
const NETWORK: OldSettlement = {
  name: '取得の経路で成功',
  hold: (w, id) => {
    const held = w.holdFetch(id)
    return { settleNow: () => held.resolve({ ok: true, value: playable(id) }), release: null }
  },
}

const FAILURE: OldSettlement = {
  name: '失敗',
  hold: (w, id) => ({ settleNow: holdStored(w, id).fail, release: null }),
}

// ---------------------------------------------------------------------------
// 組の一覧
// ---------------------------------------------------------------------------
const SESSION_ORIGINS: ReadonlyArray<Origin> = [playing, paused, loading, erroredByAudio, erroredByAuto, ended, autoPending]
const ERRORED: ReadonlyArray<Origin> = [erroredByAudio, erroredByAuto]

const ROWS: ReadonlyArray<Row> = [
  ...rows('skipToNext', 'skipToNext', SESSION_ORIGINS, 't', 't'),
  ...rows('skipToNext', 'skipToNext', [leftover], 'v', 'v'),
  ...rows('retry', 'skipToNext', ERRORED, 'm', 't'),
  ...rows('skipToNext', 'retry', ERRORED, 't', 'm'),
  ...rows('skipToNext', '空の addToQueue', [leftover], 'v', 'd'),
  ...rows('skipToNext', '空の addToQueue', [leftover], 'v', 'v'),
  ...rows('skipToNext', '空の playNext', [leftover], 'v', 'v'),
  ...rows('skipToNext', '空の playNext', [leftover], 'v', 'd', [FAILURE], 'cq-071 C8'),
  ...rows('skipToNext', 'startEpisode', SESSION_ORIGINS, 't', 'd', [NETWORK]),
  ...rows('skipToNext', 'startEpisode', [leftover], 'v', 'd', [NETWORK]),
  ...rows('retry', 'startEpisode', ERRORED, 'm', 'd', [NETWORK]),
]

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

/** 古い側と後の側を、この順に始めて両方とも解決待ちにする。 */
async function bothPending(row: Row, settlement: OldSettlement) {
  const w = createPlaybackWorld()
  await row.origin.setup(w)
  const older = settlement.hold(w, row.oldId)
  const oldResult = RUN[row.old](w, row.oldId)
  await settle()
  const newer = holdStored(w, row.target)
  const newerResult = RUN[row.later](w, row.target)
  await settle()
  return { w, older, oldResult, newer, newerResult }
}

async function newerStarts(row: Row, { w, newer, newerResult }: Awaited<ReturnType<typeof bothPending>>): Promise<void> {
  const before = startedIds(w)
  newer.succeed()
  expect(await newerResult).toEqual(RESOLVED[row.later])
  await settle()

  expect(startedIds(w)).toEqual([...before, row.target])
  expect(w.start.mock.lastCall?.[0].audioHandle).toBe(newer.handle)
  expect(stateOf(w)).toEqual({ status: 'loading', id: row.target })
  expect(currentId(w)).toBe(row.target)
  expect(newer.release).not.toHaveBeenCalled()
}

// ===========================================================================
const titled = ROWS.map(
  (row) =>
    [
      `${row.condition} W15-D: 古い ${row.old} × 後の ${row.later}（${row.origin.name}・解決は ${row.oldId} と ${row.target}）`,
      row,
    ] as const,
)

describe.each(titled)('%s', (_title, row) => {
  test.each(row.settlements.map((settlement) => [settlement.name, settlement] as const))(
    `${row.condition} W15-D: 古い側が先に%sしても開始せず何も変えず、後の側が開始する`,
    async (_name, settlement) => {
      const run = await bothPending(row, settlement)
      const { w, older, oldResult } = run
      const before = observe(w)

      older.settleNow()
      const resolved = await oldResult
      await settle()

      expect.soft(startedIds(w)).toEqual(before.started)
      // 音源を得る決着は 1 回、ほかは解放するものが無い。
      const releases = older.release === null ? [] : [older.release]
      for (const release of releases) expect.soft(release).toHaveBeenCalledTimes(1)
      expect(resolved).toEqual(RESOLVED[row.old])
      expect(observe(w)).toEqual(before)

      await newerStarts(row, run)
      for (const release of releases) expect(release).toHaveBeenCalledTimes(1)
    },
  )
})
