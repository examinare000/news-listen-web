// 解決待ちの古い開始が「開始せず解放する」条件のうち、次の 2 つの形を見る（web-slice-oracle-16）。
//
// W16-A（cq-077 C6）: 古い skipToNext の解決待ちの間に後の開始があり、その後のキュー操作で待機列の先頭が解決した回の
// ままになってから古い側を決着させる。先頭の照合（cq-077 C5）は通り、開始しないのは世代だけになる。キュー操作は、
// 回を足して除去する・前からある回を除去する・reorder で並べ替えて戻す・session の回の除去（拒まれる）。
// 古い側の戻り値と、解決待ちのままの後の開始が決着して開始することは cq-071 C8。
// キュー操作で世代が戻る・見られなくなる形は古い側を問わないので、古い retry（cq-072 C5）・startEpisode・空のキューへの
// addToQueue・playNext（cq-071 C8）・自動の解決（cq-071 C9）にも流す。
//
// W16-B（cq-080 C3）: 自動の開始と利用者の開始（startEpisode・retry・skipToNext・空のキューへの addToQueue・playNext）の
// 解決待ちの間に stopForSubjectLeave を呼び、その後に古い解決を決着させる。開始せず、音源を得る決着は 1 回だけ解放し、
// session・queue・view は離脱の後のまま（cq-080 C1）で、位置の書込みと送信は増えない（cq-080 C2）。
// 古い側が retry なら cq-072 C5、skipToNext なら cq-077 C6 でもあり、待機列が空なら cq-077 C5 でもある。
// 離脱の前に別の開始を挟む形は、その開始が解決待ちのまま・成功で決着・失敗で決着の 3 通りを作る。挟んだ形の古い側は
// 後の開始に追い越された解決でもあるので、利用者の開始の戻り値 { ok: true } も比べる（cq-071 C8。自動の解決を
// 捨てるのは cq-071 C9）。離脱の前のキュー操作（除去・並べ替え・拒まれる除去）の後と、離脱の後に新しい再生を
// 始めて待機列の先頭を古い側の回にした後（先頭の照合だけでは解放されない）も作る。
//
// 検出しない形:
// - 開始が 3 つ以上重なる形。
// - 古い決着の購読者への通知（状態を変えない通知）、port の呼出の順・回数、取得の経路の取り込み（adopt）。
// - 古い決着が待ちの数を崩し、後の開始の後の ended の自動送りだけが変わる形（cq-071 C10 の領域）。
// - 古い決着が、後から作り直した再開の確認の保留・控え・Reporter の記録を消す形。
// - 開始を挟まない形の古い開始の戻り値（playback:ctr-01-a・ctr-01-b の領域。離脱だけでは cq-080 C3 は戻り値を定めない）。
// - キュー操作は下の表の操作を 1 回だけ。2 つ以上の操作の組み合わせと、ほかの並べ替え方は作らない。
// - W16-A の古い側の決着は、保存済みの成功・取得の成功・保存値なし・取得の失敗の 4 種だけ。
// - 後の開始が無く、キュー操作だけを挟む形（開始する側は cq-072 C4 などの領域）。
// - 後の開始を挟む形（W16-B）は下の表の組と、決着の 3 種（保存済みの成功・取得の成功・保存値なし）だけ。
//   挟んだ側の解決は保存済みの経路だけで決着させる。
// - 2 回呼ぶ離脱は、挟まない形の取得の経路の成功だけ。
// - 挟んだ開始とキュー操作を組み合わせる W16-B は回の除去だけで、両方とも解決待ちで古い側を先に決着させる順だけ。
// - 離脱の後の新しい再生は、startEpisode の後に addToQueue で古い側の回を足す 1 通りだけ。離脱して待機列が空のまま
//   古い側が決着する形は、coordinatorResume.oracle.test.ts の R-10 も見ている。
//
// 作れない組:
// - current が無い起点の retry と、自動の待ち中の起点の retry。retry は戻る。
// - current が無いキューで、startEpisode を後の開始にして「足して除去する」形。足すと、それ自体が開始になる
//   （残っている回の除去は作る）。
// - キューが空の起点の startEpisode で、回を除去してから離脱する形。除去する回が無い。
// - キューが空の起点の並べ替え、session に回が無い起点の拒まれる除去。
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
  upNextIds,
  type PlaybackWorld,
} from '../../../helpers/playbackWorld'

// ---------------------------------------------------------------------------
// 起点
// ---------------------------------------------------------------------------
interface Origin {
  readonly name: string
  setup(w: PlaybackWorld): Promise<void>
}

const empty: Origin = { name: '空のキュー', setup: () => Promise.resolve() }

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

/** 前の追加の失敗で、current が無いまま要素 v だけが残る。 */
const leftoverOne: Origin = {
  name: 'current が無い・失敗した追加が 1 つ残るキュー',
  setup: async (w) => {
    w.fetchFailures.set('v', { kind: 'network' })
    expect(await w.coordinator.addToQueue(entry('v'))).toEqual({ ok: false, notice: 'fetch_failed' })
  },
}

const stopped: Origin = {
  name: '前の主体離脱の後',
  setup: async (w) => {
    await playingWithQueue(w, 'm', 't', 'c')
    w.coordinator.stopForSubjectLeave()
  },
}

const SESSION_ORIGINS: ReadonlyArray<Origin> = [playing, paused, loading, erroredByAudio, erroredByAuto, ended, autoPending]
const ERRORED: ReadonlyArray<Origin> = [erroredByAudio, erroredByAuto]

// ---------------------------------------------------------------------------
// 開始と、解決の保留・決着
// ---------------------------------------------------------------------------
type Start = 'startEpisode' | 'skipToNext' | 'retry' | '空の addToQueue' | '空の playNext' | '自動送り'

const RUN: Record<Start, (w: PlaybackWorld, id: string) => Promise<StartResult | void>> = {
  startEpisode: (w, id) => w.coordinator.startEpisode(id),
  skipToNext: (w) => w.coordinator.skipToNext(),
  retry: (w) => w.coordinator.retry(),
  '空の addToQueue': (w, id) => w.coordinator.addToQueue(entry(id)),
  '空の playNext': (w, id) => w.coordinator.playNext(entry(id)),
  自動送り: (w) => endPlayback(w),
}

interface Held {
  settleNow(): void | Promise<void>
  /** 音源を得る決着だけが持つ解放口。 */
  readonly release: (() => void) | null
}

interface Settlement {
  readonly name: string
  hold(w: PlaybackWorld, id: string): Held
}

/** 保存済みの経路の解決を保留する。 */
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

const STORED: Settlement = {
  name: '保存済みの経路で成功',
  hold: (w, id) => {
    const held = holdStored(w, id)
    return { settleNow: held.succeed, release: held.release }
  },
}

/** 保存していない回なので、取得の経路になる（音源なし）。 */
const NETWORK: Settlement = {
  name: '取得の経路で成功',
  hold: (w, id) => {
    const held = w.holdFetch(id)
    return { settleNow: () => held.resolve({ ok: true, value: playable(id) }), release: null }
  },
}

const NO_STORED: Settlement = {
  name: '保存値なしで失敗',
  hold: (w, id) => ({ settleNow: holdStored(w, id).fail, release: null }),
}

const FETCH_FAILURE: Settlement = {
  name: '取得の失敗',
  hold: (w, id) => {
    const held = w.holdFetch(id)
    return { settleNow: () => held.resolve({ ok: false, failure: { kind: 'server', status: 503 } }), release: null }
  },
}

const NOT_PLAYABLE: Settlement = {
  name: '再生できない回',
  hold: (w, id) => {
    const held = w.holdFetch(id)
    const value = { kind: 'generating', id, title: id, difficulty: 'toeic_600', createdAt: '2026-01-01' } as const
    return { settleNow: () => held.resolve({ ok: true, value }), release: null }
  },
}

const OFFLINE: Settlement = {
  name: 'オフラインで未保存',
  hold: (w, id) => {
    const held = w.holdHas(id)
    return {
      settleNow: async () => {
        w.env.online = false
        held.resolve(false)
        await settle()
        w.env.online = true
      },
      release: null,
    }
  },
}

interface Pending {
  readonly held: Held
  readonly result: Promise<StartResult | void>
}

/** 解決を保留してから開始を呼ぶ。 */
async function startPending(w: PlaybackWorld, start: Start, id: string, settlement: Settlement): Promise<Pending> {
  const held = settlement.hold(w, id)
  const result = RUN[start](w, id)
  await settle()
  return { held, result }
}

async function finish({ held, result }: Pending): Promise<StartResult | void> {
  await held.settleNow()
  const resolved = await result
  await settle()
  return resolved
}

/** 利用者と端末・サーバーに見える結果。 */
function observe(w: PlaybackWorld) {
  return {
    state: w.session.state(),
    queue: w.coordinator.queueView(),
    view: w.coordinator.playbackView(),
    started: startedIds(w),
    written: w.write.mock.calls.length,
    sent: w.updatePosition.mock.calls.length + w.markCompleted.mock.calls.length,
  }
}

/** 古い側が、後の開始にも追い越されたときの条件。 */
const overtakenConditionOf = (old: Start): string => (old === '自動送り' ? 'cq-071 C9' : 'cq-071 C8')

/** 追い越された古い側の解決値。retry と自動の解決は値を持たない。 */
const overtakenValueOf = (old: Start): StartResult | undefined =>
  old === 'retry' || old === '自動送り' ? undefined : { ok: true }

/**
 * 古い側を決着させ、開始せず・解放し・決着の前と何も変わらないことを見る。戻り値は呼んだ側が比べる。
 * どの assert も soft なので、前の条件が落ちても後の条件を確かめる。
 */
async function expectInert(w: PlaybackWorld, pending: Pending): Promise<StartResult | void> {
  const before = observe(w)

  const resolved = await finish(pending)

  expect.soft(startedIds(w)).toEqual(before.started)
  if (pending.held.release !== null) expect.soft(pending.held.release).toHaveBeenCalledTimes(1)
  expect.soft(observe(w)).toEqual(before)
  return resolved
}

/** session の回の除去は拒まれる。 */
function refuseRemoval(w: PlaybackWorld): void {
  const sessionId = stateOf(w).id
  expect(sessionId).not.toBeNull()
  const before = w.coordinator.queueView()
  w.coordinator.removeFromQueue(sessionId ?? '')
  expect(w.coordinator.queueView()).toEqual(before)
}

/** 前からある回を除去する。 */
function removeExisting(w: PlaybackWorld, id: string): void {
  expect(upNextIds(w)).toContain(id)
  w.coordinator.removeFromQueue(id)
  expect(upNextIds(w)).not.toContain(id)
}

// ===========================================================================
// W16-A: 後の開始の後に回を除去してから、古い側が決着する
// ===========================================================================
type Fate = '解決待ち' | '失敗で決着' | '成功で決着'

interface RemovalRow {
  readonly old: Start
  /** 古い側が解決する回。 */
  readonly oldId: string
  readonly origin: Origin
  readonly later: Start
  /** 後の開始が解決する回。 */
  readonly target: string
  /** 除去する回。後の skipToNext が解決する回（待機列にある）以外は、足してから除去する。 */
  readonly removed: string
  readonly fates: ReadonlyArray<Fate>
}

const removalRows = (
  old: Start,
  oldId: string,
  origins: ReadonlyArray<Origin>,
  later: Start,
  target: string,
  removed: string,
  fates: ReadonlyArray<Fate>,
): ReadonlyArray<RemovalRow> => origins.map((origin) => ({ old, oldId, origin, later, target, removed, fates }))

// current が無いキューでは、後の開始そのものが回を足す。current がある起点では、後の開始の後に playNext で足す。
const ADDED_BY_LATER = new Set<Start>(['空の addToQueue', '空の playNext'])

const UNSETTLED_OR_FAILED: ReadonlyArray<Fate> = ['解決待ち', '失敗で決着']
const ANY_FATE: ReadonlyArray<Fate> = ['解決待ち', '失敗で決着', '成功で決着']

// removed が後の開始の回と同じ組では、後の開始が成功すると除去できないので、成功の行を置かない。
const REMOVAL_ROWS: ReadonlyArray<RemovalRow> = [
  ...removalRows('skipToNext', 'v', [leftover, leftoverOne], '空の playNext', 'y', 'y', UNSETTLED_OR_FAILED),
  ...removalRows('skipToNext', 'v', [leftover, leftoverOne], '空の addToQueue', 'y', 'y', UNSETTLED_OR_FAILED),
  ...removalRows('skipToNext', 't', SESSION_ORIGINS, 'startEpisode', 'd', 'd', UNSETTLED_OR_FAILED),
  ...removalRows('skipToNext', 't', SESSION_ORIGINS, 'startEpisode', 'd', 'y', ANY_FATE),
  ...removalRows('skipToNext', 't', SESSION_ORIGINS, 'skipToNext', 't', 'y', UNSETTLED_OR_FAILED),
  ...removalRows('skipToNext', 't', ERRORED, 'retry', 'm', 'y', ANY_FATE),
  ...removalRows('retry', 'm', ERRORED, 'skipToNext', 't', 'y', UNSETTLED_OR_FAILED),
  ...removalRows('retry', 'm', ERRORED, 'startEpisode', 'd', 'y', ANY_FATE),
  ...removalRows('retry', 'm', ERRORED, 'retry', 'm', 'y', ANY_FATE),
  ...removalRows('startEpisode', 'b', [playing, erroredByAudio], 'skipToNext', 't', 'y', UNSETTLED_OR_FAILED),
  ...removalRows('startEpisode', 'b', [playing, erroredByAudio], 'startEpisode', 'd', 'y', ANY_FATE),
  ...removalRows('startEpisode', 'b', [empty, leftover, leftoverOne], '空の playNext', 'y', 'y', UNSETTLED_OR_FAILED),
  ...removalRows('空の addToQueue', 'b', [empty, leftover, leftoverOne], '空の playNext', 'y', 'y', UNSETTLED_OR_FAILED),
  ...removalRows('空の playNext', 'b', [empty, leftover, leftoverOne], '空の addToQueue', 'y', 'y', UNSETTLED_OR_FAILED),
  ...removalRows('自動送り', 't', [playing], 'skipToNext', 't', 'y', UNSETTLED_OR_FAILED),
  ...removalRows('自動送り', 't', [playing], 'startEpisode', 'd', 'y', ANY_FATE),
  // 後の開始が解決する回そのものを除去する。
  ...removalRows('retry', 'm', ERRORED, 'startEpisode', 'd', 'd', UNSETTLED_OR_FAILED),
  ...removalRows('startEpisode', 'b', [playing, erroredByAudio], 'startEpisode', 'd', 'd', UNSETTLED_OR_FAILED),
  ...removalRows('自動送り', 't', [playing], 'startEpisode', 'd', 'd', UNSETTLED_OR_FAILED),
  ...removalRows('skipToNext', 't', SESSION_ORIGINS, 'skipToNext', 't', 't', UNSETTLED_OR_FAILED),
  ...removalRows('retry', 'm', ERRORED, 'skipToNext', 't', 't', UNSETTLED_OR_FAILED),
  ...removalRows('startEpisode', 'b', [playing, erroredByAudio], 'skipToNext', 't', 't', UNSETTLED_OR_FAILED),
  ...removalRows('自動送り', 't', [playing], 'skipToNext', 't', 't', UNSETTLED_OR_FAILED),
]

/** 後の開始の後のキュー操作のうち、回を足さないもの。 */
interface QueueOperation {
  readonly name: string
  apply(w: PlaybackWorld): void
}

const REORDER_AND_BACK: QueueOperation = {
  name: '待機列を並べ替えて戻す',
  apply: (w) => {
    expect(upNextIds(w)).toEqual(['t', 'c'])
    w.coordinator.reorder(0, 2)
    expect(upNextIds(w)).toEqual(['c', 't'])
    w.coordinator.reorder(1, 0)
    expect(upNextIds(w)).toEqual(['t', 'c'])
  },
}

const REMOVE_C: QueueOperation = { name: '前からある c を除去', apply: (w) => removeExisting(w, 'c') }

const REFUSED_REMOVAL: QueueOperation = { name: 'session の回の除去（拒まれる）', apply: refuseRemoval }

interface KeptHeadRow {
  readonly old: Start
  readonly oldId: string
  readonly origin: Origin
  readonly later: Start
  readonly target: string
  readonly fates: ReadonlyArray<Fate>
}

const keptHeadRows = (
  old: Start,
  oldId: string,
  origins: ReadonlyArray<Origin>,
  later: Start,
  target: string,
  fates: ReadonlyArray<Fate>,
): ReadonlyArray<KeptHeadRow> => origins.map((origin) => ({ old, oldId, origin, later, target, fates }))

// 後の skipToNext が成功する組は置かない。待機列の先頭が変わり、並べ替えと c の除去が作れない。
const KEPT_HEAD_ROWS: ReadonlyArray<KeptHeadRow> = [
  ...keptHeadRows('skipToNext', 't', SESSION_ORIGINS, 'startEpisode', 'd', ANY_FATE),
  ...keptHeadRows('skipToNext', 't', SESSION_ORIGINS, 'skipToNext', 't', UNSETTLED_OR_FAILED),
  ...keptHeadRows('skipToNext', 't', ERRORED, 'retry', 'm', ANY_FATE),
  ...keptHeadRows('retry', 'm', ERRORED, 'skipToNext', 't', UNSETTLED_OR_FAILED),
  ...keptHeadRows('retry', 'm', ERRORED, 'startEpisode', 'd', ANY_FATE),
  ...keptHeadRows('retry', 'm', ERRORED, 'retry', 'm', ANY_FATE),
  ...keptHeadRows('startEpisode', 'b', [playing, erroredByAudio], 'skipToNext', 't', UNSETTLED_OR_FAILED),
  ...keptHeadRows('startEpisode', 'b', [playing, erroredByAudio], 'startEpisode', 'd', ANY_FATE),
  ...keptHeadRows('自動送り', 't', [playing], 'skipToNext', 't', UNSETTLED_OR_FAILED),
  ...keptHeadRows('自動送り', 't', [playing], 'startEpisode', 'd', ANY_FATE),
]

interface OperationCase {
  readonly old: Start
  readonly oldId: string
  readonly origin: Origin
  readonly later: Start
  readonly target: string
  readonly fate: Fate
  readonly operation: string
  /** 後の開始の後のキュー操作。 */
  operate(w: PlaybackWorld): Promise<void>
  /** 後の側が解決する回を除去したままなので、後の側は先頭の照合で解放される（cq-077 C5）。 */
  readonly laterAbandons: boolean
}

const removalCase = (row: RemovalRow, fate: Fate): OperationCase => ({
  ...row,
  fate,
  operation: `${row.removed} を除去`,
  operate: async (w) => {
    if (!ADDED_BY_LATER.has(row.later)) await w.coordinator.playNext(entry(row.removed))
    removeExisting(w, row.removed)
    // 古い skipToNext が解決する回を除去した組は、足し直して先頭へ戻す。
    if (row.old === 'skipToNext' && row.removed === row.oldId) await w.coordinator.playNext(entry(row.removed))
  },
  laterAbandons: row.later === 'skipToNext' && row.removed === row.target && row.old !== 'skipToNext',
})

const keptHeadCase = (row: KeptHeadRow, fate: Fate, operation: QueueOperation): OperationCase => ({
  ...row,
  fate,
  operation: operation.name,
  operate: (w) => Promise.resolve(operation.apply(w)),
  laterAbandons: false,
})

// current が無いキューで startEpisode を後の開始にする組は、足すと開始になるので、残っている f を除去する。
const REMOVE_LEFT_F: QueueOperation = { name: '残っている f を除去', apply: (w) => removeExisting(w, 'f') }

const removalConditionsOf = (old: Start): string => {
  if (old === 'skipToNext') return 'cq-077 C6・cq-071 C8 W16-A'
  if (old === 'retry') return 'cq-072 C5・cq-071 C8 W16-A'
  return `${overtakenConditionOf(old)} W16-A`
}

const OPERATION_CASES = [
  ...REMOVAL_ROWS.flatMap((row) => row.fates.map((fate) => removalCase(row, fate))),
  ...KEPT_HEAD_ROWS.flatMap((row) =>
    row.fates.flatMap((fate) => [REORDER_AND_BACK, REMOVE_C, REFUSED_REMOVAL].map((op) => keptHeadCase(row, fate, op))),
  ),
  ...keptHeadRows('skipToNext', 'v', [leftover], 'startEpisode', 'd', ANY_FATE).flatMap((row) =>
    row.fates.map((fate) => keptHeadCase(row, fate, REMOVE_LEFT_F)),
  ),
]

describe.each(
  OPERATION_CASES.map(
    (row) =>
      [
        `${removalConditionsOf(row.old)}: 古い ${row.old} × 後の ${row.later}（${row.origin.name}・後の側は${row.fate}）× ${row.operation}`,
        row,
      ] as const,
  ),
)('%s', (_title, row) => {
  const condition = removalConditionsOf(row.old)

  test.each([STORED, NETWORK, NO_STORED, FETCH_FAILURE].map((settlement) => [settlement.name, settlement] as const))(
    `${condition}: 古い側が%sしても開始せず解放し、何も変えない`,
    async (_name, settlement) => {
      const w = createPlaybackWorld()
      await row.origin.setup(w)
      const older = await startPending(w, row.old, row.oldId, settlement)
      const newer = holdStored(w, row.target)
      const newerResult = RUN[row.later](w, row.target)
      await settle()
      if (row.fate !== '解決待ち') {
        if (row.fate === '失敗で決着') newer.fail()
        else newer.succeed()
        await newerResult
        await settle()
      }
      await row.operate(w)
      // 前提: 古い skipToNext は、先頭が解決する回のままなので先頭の照合では解放されない。
      if (row.old === 'skipToNext') expect(upNextIds(w)[0]).toBe(row.oldId)
      const started = startedIds(w)

      expect.soft(await expectInert(w, older)).toEqual(overtakenValueOf(row.old))

      if (row.fate !== '解決待ち' || row.laterAbandons) return
      newer.succeed()
      await newerResult
      await settle()
      expect.soft(startedIds(w)).toEqual([...started, row.target])
      expect.soft(currentId(w)).toBe(row.target)
      expect.soft(newer.release).not.toHaveBeenCalled()
    },
  )
})

// ===========================================================================
// W16-B: 解決待ちの間の主体離脱
// ===========================================================================
const IDLE = { status: 'idle', id: null }

/** 離脱の後に決着させ、開始せず・解放し・離脱の後のままであることを見る。戻り値は呼んだ側が比べる。 */
async function expectDiscarded(w: PlaybackWorld, pending: Pending): Promise<StartResult | void> {
  const resolved = await expectInert(w, pending)
  expect.soft(stateOf(w)).toEqual(IDLE)
  return resolved
}

const conditionsOf = (old: Start): string => {
  if (old === 'retry') return 'cq-080 C3・C1・C2・cq-072 C5 W16-B'
  if (old === 'skipToNext') return 'cq-080 C3・C1・C2・cq-077 C6・cq-077 C5 W16-B'
  return 'cq-080 C3・C1・C2 W16-B'
}

/**
 * キューから回を 1 つ除去する。session に回があれば id を足してから除去する。無ければ current も無く、足すと開始に
 * なるので、残っている回（id があれば id）を除去する。
 */
async function removeOne(w: PlaybackWorld, id: string): Promise<void> {
  let removed = id
  if (stateOf(w).status !== 'idle') await w.coordinator.playNext(entry(id))
  else if (!upNextIds(w).includes(id)) removed = upNextIds(w)[0]
  removeExisting(w, removed)
}

/** 待機列を並べ替える。session に回があれば 2 件を足してから並べ替える。 */
async function reorderOnce(w: PlaybackWorld): Promise<void> {
  if (stateOf(w).status !== 'idle') {
    await w.coordinator.playNext(entry('k'))
    await w.coordinator.playNext(entry('y'))
  }
  const before = upNextIds(w)
  w.coordinator.reorder(0, 2)
  expect(upNextIds(w)).not.toEqual(before)
}

/** 古い側が解決する回をキューへ足す開始は、その回を除去する。 */
const REMOVES_OWN = new Set<Start>(['startEpisode', '空の addToQueue', '空の playNext'])

/** キューが空のまま解決を待つ起点には、除去する回が無い。 */
const hasEntryToRemove = (row: LeaveRow): boolean => !(row.old === 'startEpisode' && (row.origin === empty || row.origin === stopped))

interface LeaveRow {
  readonly old: Start
  readonly origin: Origin
  /** 古い側が解決する回。 */
  readonly oldId: string
}

const leaveRows = (old: Start, origins: ReadonlyArray<Origin>, oldId: string): ReadonlyArray<LeaveRow> =>
  origins.map((origin) => ({ old, origin, oldId }))

const LEAVE_ROWS: ReadonlyArray<LeaveRow> = [
  ...leaveRows('startEpisode', [empty, stopped, leftover, ...SESSION_ORIGINS], 'b'),
  ...leaveRows('skipToNext', SESSION_ORIGINS, 't'),
  ...leaveRows('skipToNext', [leftover], 'v'),
  ...leaveRows('retry', ERRORED, 'm'),
  ...leaveRows('空の addToQueue', [empty, stopped, leftover], 'b'),
  ...leaveRows('空の playNext', [empty, stopped, leftover], 'b'),
  ...leaveRows('自動送り', [playing], 't'),
]

describe.each(
  LEAVE_ROWS.map((row) => [`${conditionsOf(row.old)}: 古い ${row.old} の解決待ちに離脱（${row.origin.name}）`, row] as const),
)('%s', (_title, row) => {
  const condition = conditionsOf(row.old)

  test.each(
    [STORED, NETWORK, NO_STORED, FETCH_FAILURE, NOT_PLAYABLE, OFFLINE].map((s) => [s.name, s] as const),
  )(`${condition}: 離脱の後に%sしても開始せず、離脱の後のまま`, async (_name, settlement) => {
    const w = createPlaybackWorld()
    await row.origin.setup(w)
    const older = await startPending(w, row.old, row.oldId, settlement)
    w.coordinator.stopForSubjectLeave()

    await expectDiscarded(w, older)
  })

  test(`${condition}: 離脱を 2 回呼んだ後に取得の経路で成功しても開始しない`, async () => {
    const w = createPlaybackWorld()
    await row.origin.setup(w)
    const older = await startPending(w, row.old, row.oldId, NETWORK)
    w.coordinator.stopForSubjectLeave()
    w.coordinator.stopForSubjectLeave()

    await expectDiscarded(w, older)
  })
})

// ---------------------------------------------------------------------------
// キュー操作の後に離脱する
// ---------------------------------------------------------------------------
interface BeforeLeave {
  readonly name: string
  /** この操作を作れる行か。 */
  readonly fits: (row: LeaveRow) => boolean
  apply(w: PlaybackWorld, row: LeaveRow): void | Promise<void>
}

const startsFromEmpty = (row: LeaveRow): boolean => row.origin === empty || row.origin === stopped

const BEFORE_LEAVE: ReadonlyArray<BeforeLeave> = [
  {
    name: '回を除去して',
    fits: hasEntryToRemove,
    apply: (w, row) => removeOne(w, REMOVES_OWN.has(row.old) ? row.oldId : 'y'),
  },
  { name: '並べ替えて', fits: (row) => !startsFromEmpty(row), apply: reorderOnce },
  {
    name: 'session の回の除去が拒まれて',
    fits: (row) => !startsFromEmpty(row) && row.origin !== leftover,
    apply: refuseRemoval,
  },
]

describe.each(
  BEFORE_LEAVE.flatMap((operation) =>
    LEAVE_ROWS.filter(operation.fits).map(
      (row) =>
        [`${conditionsOf(row.old)}: 古い ${row.old} の解決待ちに${operation.name}離脱（${row.origin.name}）`, row, operation] as const,
    ),
  ),
)('%s', (_title, row, operation) => {
  const condition = conditionsOf(row.old)

  test.each([STORED, NETWORK, NO_STORED].map((s) => [s.name, s] as const))(
    `${condition}: ${operation.name}から離脱し、その後に%sしても開始せず、離脱の後のまま`,
    async (_name, settlement) => {
      const w = createPlaybackWorld()
      await row.origin.setup(w)
      const older = await startPending(w, row.old, row.oldId, settlement)
      await operation.apply(w, row)
      w.coordinator.stopForSubjectLeave()

      await expectDiscarded(w, older)
    },
  )
})

// ---------------------------------------------------------------------------
// 離脱の後に新しい再生を始め、待機列の先頭を古い側の回にする
// ---------------------------------------------------------------------------
describe.each(
  LEAVE_ROWS.map(
    (row) => [`${conditionsOf(row.old)}: 古い ${row.old} の離脱の後に同じ回が待機列の先頭（${row.origin.name}）`, row] as const,
  ),
)('%s', (_title, row) => {
  const condition = conditionsOf(row.old)

  test.each([STORED, NETWORK, NO_STORED].map((s) => [s.name, s] as const))(
    `${condition}: 離脱し、次の再生の待機列へ同じ回を足した後に%sしても開始せず、待機列を変えない`,
    async (_name, settlement) => {
      const w = createPlaybackWorld()
      await row.origin.setup(w)
      const older = await startPending(w, row.old, row.oldId, settlement)
      w.coordinator.stopForSubjectLeave()
      await w.coordinator.startEpisode('z')
      await w.coordinator.addToQueue(entry(row.oldId))
      expect(upNextIds(w)).toEqual([row.oldId])

      await expectInert(w, older)
    },
  )
})

// ---------------------------------------------------------------------------
// 離脱の前に別の開始を挟む
// ---------------------------------------------------------------------------
interface BetweenRow extends LeaveRow {
  readonly between: Start
  /** 挟んだ側が解決する回。 */
  readonly betweenId: string
}

const betweenRows = (
  old: Start,
  origins: ReadonlyArray<Origin>,
  oldId: string,
  between: Start,
  betweenId: string,
): ReadonlyArray<BetweenRow> => origins.map((origin) => ({ old, origin, oldId, between, betweenId }))

const BETWEEN_ROWS: ReadonlyArray<BetweenRow> = [
  ...betweenRows('retry', ERRORED, 'm', 'skipToNext', 't'),
  ...betweenRows('retry', ERRORED, 'm', 'startEpisode', 'd'),
  ...betweenRows('retry', ERRORED, 'm', 'retry', 'm'),
  ...betweenRows('skipToNext', [playing], 't', 'skipToNext', 't'),
  ...betweenRows('skipToNext', [leftover], 'v', 'skipToNext', 'v'),
  ...betweenRows('skipToNext', [playing], 't', 'startEpisode', 'd'),
  ...betweenRows('skipToNext', [leftover], 'v', 'startEpisode', 'd'),
  ...betweenRows('skipToNext', [erroredByAudio], 't', 'retry', 'm'),
  ...betweenRows('startEpisode', [playing], 'b', 'skipToNext', 't'),
  ...betweenRows('startEpisode', [playing], 'b', 'startEpisode', 'd'),
  ...betweenRows('startEpisode', [erroredByAudio], 'b', 'retry', 'm'),
  ...betweenRows('空の addToQueue', [empty], 'b', 'skipToNext', 'b'),
  ...betweenRows('空の addToQueue', [empty], 'b', 'startEpisode', 'd'),
  ...betweenRows('空の addToQueue', [empty], 'b', '空の playNext', 'd'),
  ...betweenRows('空の playNext', [empty], 'b', 'skipToNext', 'b'),
  ...betweenRows('空の playNext', [empty], 'b', 'startEpisode', 'd'),
  ...betweenRows('自動送り', [playing], 't', 'skipToNext', 't'),
  ...betweenRows('自動送り', [playing], 't', 'startEpisode', 'd'),
]

/** 古い側と挟む側を、この順に始めて両方とも解決待ちにする。挟んだ側の解決は保存済みの経路。 */
async function twoStarts(row: BetweenRow, settlement: Settlement) {
  const w = createPlaybackWorld()
  await row.origin.setup(w)
  const older = await startPending(w, row.old, row.oldId, settlement)
  const newer = holdStored(w, row.betweenId)
  const result = RUN[row.between](w, row.betweenId)
  await settle()
  const between: Pending = { held: { settleNow: newer.succeed, release: newer.release }, result }
  return { w, older, newer, between }
}

describe.each(
  BETWEEN_ROWS.map(
    (row) =>
      [
        `${overtakenConditionOf(row.old)}・${conditionsOf(row.old)}: 古い ${row.old} の解決待ちに ${row.between} を挟んで離脱（${row.origin.name}）`,
        row,
      ] as const,
  ),
)('%s', (_title, row) => {
  const condition = `${overtakenConditionOf(row.old)}・${conditionsOf(row.old)}`
  const overtaken = overtakenValueOf(row.old)
  const settlements = [STORED, NETWORK, NO_STORED].map((s) => [s.name, s] as const)

  test.each(settlements)(
    `${condition}: 両方とも解決待ちで離脱し、古い側が先に%sしても、どちらも開始しない`,
    async (_name, settlement) => {
      const { w, older, between } = await twoStarts(row, settlement)
      w.coordinator.stopForSubjectLeave()

      expect.soft(await expectDiscarded(w, older)).toEqual(overtaken)
      await expectDiscarded(w, between)
    },
  )

  test.each(settlements)(
    `${condition}: 両方とも解決待ちで離脱し、挟んだ側の後に古い側が%sしても、どちらも開始しない`,
    async (_name, settlement) => {
      const { w, older, between } = await twoStarts(row, settlement)
      w.coordinator.stopForSubjectLeave()

      await expectDiscarded(w, between)
      expect.soft(await expectDiscarded(w, older)).toEqual(overtaken)
    },
  )

  test.each(settlements)(
    `${condition}: 両方とも解決待ちで回を除去してから離脱し、古い側が%sしても、どちらも開始しない`,
    async (_name, settlement) => {
      const { w, older, between } = await twoStarts(row, settlement)
      await removeOne(w, row.between === 'startEpisode' ? row.betweenId : 'y')
      w.coordinator.stopForSubjectLeave()

      expect.soft(await expectDiscarded(w, older)).toEqual(overtaken)
      await expectDiscarded(w, between)
    },
  )

  test.each(settlements)(
    `${condition}: 挟んだ側が成功してから離脱し、古い側が%sしても開始しない`,
    async (_name, settlement) => {
      const { w, older, between } = await twoStarts(row, settlement)
      await finish(between)
      w.coordinator.stopForSubjectLeave()

      expect.soft(await expectDiscarded(w, older)).toEqual(overtaken)
    },
  )

  test.each(settlements)(
    `${condition}: 挟んだ側が失敗してから離脱し、古い側が%sしても開始しない`,
    async (_name, settlement) => {
      const { w, older, newer, between } = await twoStarts(row, settlement)
      newer.fail()
      await between.result
      await settle()
      w.coordinator.stopForSubjectLeave()

      expect.soft(await expectDiscarded(w, older)).toEqual(overtaken)
    },
  )
})

// ---------------------------------------------------------------------------
// 別の開始を挟み、前からある回を除去してから離脱する
// ---------------------------------------------------------------------------
const HAS_C = new Set<Origin>([playing, erroredByAudio, erroredByAuto])

describe.each(
  BETWEEN_ROWS.filter((row) => HAS_C.has(row.origin)).map(
    (row) =>
      [
        `${overtakenConditionOf(row.old)}・${conditionsOf(row.old)}: 古い ${row.old} に ${row.between} を挟み c を除去して離脱（${row.origin.name}）`,
        row,
      ] as const,
  ),
)('%s', (_title, row) => {
  const condition = `${overtakenConditionOf(row.old)}・${conditionsOf(row.old)}`

  test.each([STORED, NETWORK, NO_STORED].map((s) => [s.name, s] as const))(
    `${condition}: 両方とも解決待ちで c を除去してから離脱し、古い側が%sしても、どちらも開始しない`,
    async (_name, settlement) => {
      const { w, older, between } = await twoStarts(row, settlement)
      removeExisting(w, 'c')
      w.coordinator.stopForSubjectLeave()

      expect.soft(await expectDiscarded(w, older)).toEqual(overtakenValueOf(row.old))
      await expectDiscarded(w, between)
    },
  )
})
