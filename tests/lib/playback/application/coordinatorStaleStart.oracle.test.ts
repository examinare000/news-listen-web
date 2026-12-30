// 後から始めた開始に追い越された古い解決が「何も変えない」の残り（cq-071 C8。web-slice-oracle-14 の W14-C）。
// 状態・キュー・view・通知・開始・失敗・書込みは coordinatorOvertake.oracle.test.ts と coordinatorCommands.oracle.test.ts が見る。
// ここはそれらの比較に現れない 4 つ（再開の確認の保留・Reporter の記録・控え・session の port の呼出）を、後の公開の操作の結果で見る。
//
// 古い解決が決着する場面。
// - 後発の成功の後: 後発の回が読込中・再生中・一時停止中。下の表の 7 組の全部で作る。
// - 後発の解決中: 前の回が残る 3 組（KEEPING）だけ。再生中か errored（retry）で決着させるほか、一時停止にしても見る。
//   ほかの 4 組は idle のまま決着するので、確認・控え・記録を観測する回が無い（port の呼出は idle でも見る）。
//
// 検出しない形:
// - 後発が失敗した後に古い解決が決着する順。
// - ended で決着する形と、後発の解決中に前の回が読込中のまま決着する形。
// - 控えは idle で決着する形、Reporter の記録は errored・idle で決着する形を見ない。
// - 古い側の決着の 5 種は chooseResume('remote') の観点だけ。ほかの観点は成功（音源あり）と取得の失敗の 2 種で、
//   残り 3 種に限って控え・記録・port の呼出や 'local' の選択を崩す形は見ない。
// - 組は下の表の 7 つだけ。表に無い「古い側 × 後発」に限る崩し方と、開始が 3 つ以上重なる形は見ない。
// - 控えは session の回（requestResume）と古い側の回（控えの口の pending）だけ。ほかの回の控えだけを消す形は見ない。
// - port の呼出は古い解決を流し切った時点で数える。timer や事象を待ってから呼ぶ形は見ない。
// - 待ちの数（cq-071 C10）、取得の経路の古い成功の取り込み（adopt）、通知だけする形。
//
// 分類の理由: tests/helpers/playbackWorld を通して APP の coordinator・session・positionReporter を値で import する unit。
import { describe, expect, test, vi } from 'vitest'
import type { StartResult } from '@/lib/playback/application/ports'
import {
  createPlaybackWorld,
  endPlayback,
  entry,
  playable,
  playingWithQueue,
  settle,
  startedIds,
  stateOf,
  T1,
  USER,
  type PlaybackWorld,
} from '../../../helpers/playbackWorld'

const DURATION = 100

async function load(w: PlaybackWorld): Promise<void> {
  w.audio.fireLoadedMetadata(DURATION)
  await settle()
}

// ---------------------------------------------------------------------------
// 組
// ---------------------------------------------------------------------------
type Setup = (w: PlaybackWorld) => Promise<void>
type Start = (w: PlaybackWorld, id: string) => Promise<StartResult | void>

const playing: Setup = (w) => playingWithQueue(w, 'm', 't')
const errored: Setup = async (w) => {
  await playingWithQueue(w, 'm', 't')
  w.audio.fireError()
  await endPlayback(w)
}
const empty: Setup = () => Promise.resolve()

const startEpisode: Start = (w, id) => w.coordinator.startEpisode(id)
const skipToNext: Start = (w) => w.coordinator.skipToNext()
const retry: Start = (w) => w.coordinator.retry()
const addToQueue: Start = (w, id) => w.coordinator.addToQueue(entry(id))
const playNext: Start = (w, id) => w.coordinator.playNext(entry(id))

interface Row {
  readonly name: string
  readonly setup: Setup
  readonly old: Start
  readonly oldId: string
  readonly later: Start
  /** 後発が解決する回。 */
  readonly target: string
}

/** 後発の解決中にも、前の回が session に残る組。 */
const KEEPING: ReadonlyArray<Row> = [
  { name: 'startEpisode × 後発 startEpisode', setup: playing, old: startEpisode, oldId: 'b', later: startEpisode, target: 'd' },
  { name: 'startEpisode × 後発 skipToNext', setup: playing, old: startEpisode, oldId: 'b', later: skipToNext, target: 't' },
  { name: 'startEpisode × 後発 retry', setup: errored, old: startEpisode, oldId: 'b', later: retry, target: 'm' },
]

const ROWS: ReadonlyArray<Row> = [
  ...KEEPING,
  { name: 'startEpisode × 後発 空の addToQueue', setup: empty, old: startEpisode, oldId: 'b', later: addToQueue, target: 'd' },
  { name: 'startEpisode × 後発 空の playNext', setup: empty, old: startEpisode, oldId: 'b', later: playNext, target: 'd' },
  { name: '空の addToQueue × 後発 skipToNext', setup: empty, old: addToQueue, oldId: 'b', later: skipToNext, target: 'b' },
  { name: '空の playNext × 後発 空の addToQueue', setup: empty, old: playNext, oldId: 'b', later: addToQueue, target: 'd' },
]

/** 古い解決が決着する場面。pending は後発の解決中、ほかは後発の成功の後の session の状態。 */
const MOMENTS = {
  pending: '後発の解決中',
  pendingPaused: '後発の解決中・一時停止中',
  loading: '後発の回の読込中',
  playing: '後発の回の再生中',
  paused: '後発の回の一時停止中',
} as const

type Moment = keyof typeof MOMENTS

interface Case extends Row {
  readonly moment: Moment
}

const at = (rows: ReadonlyArray<Row>, moment: Moment): Array<[string, Case]> =>
  rows.map((row) => [`古い ${row.name}（${MOMENTS[moment]}）`, { ...row, moment }])

/** 一時停止にすれば、確認・控え・記録を観測できる回が session にある場面。 */
const WITH_EPISODE = [...at(ROWS, 'playing'), ...at(KEEPING, 'pending')]
/** 一時停止でない状態のまま決着させる場面（読込中・再生中・errored）。 */
const NOT_PAUSED = [...at(ROWS, 'loading'), ...at(ROWS, 'playing'), ...at(KEEPING, 'pending')]
const ALL = [
  ...at(ROWS, 'pending'),
  ...at(KEEPING, 'pendingPaused'),
  ...at(ROWS, 'loading'),
  ...at(ROWS, 'playing'),
  ...at(ROWS, 'paused'),
]

// ---------------------------------------------------------------------------
// 追い越し
// ---------------------------------------------------------------------------
interface Held {
  succeed(): void
}

function holdStored(w: PlaybackWorld, id: string): Held {
  w.saved.add(id)
  const held = w.holdGet(id)
  return { succeed: () => held.resolve(w.cached(id, { audioHandle: { release: vi.fn<() => void>() } })) }
}

/** 古い側の解決を保留し、決着させる口を返す。 */
type Settlement = (w: PlaybackWorld, id: string) => () => void | Promise<void>

const succeeded: Settlement = (w, id) => {
  const held = holdStored(w, id)
  return () => held.succeed()
}

const fetchFailed: Settlement = (w, id) => {
  const held = w.holdFetch(id)
  return () => held.resolve({ ok: false, failure: { kind: 'timeout' } })
}

const fetched: Settlement = (w, id) => {
  const held = w.holdFetch(id)
  return () => held.resolve({ ok: true, value: playable(id) })
}

const notPlayable: Settlement = (w, id) => {
  const held = w.holdFetch(id)
  return () =>
    held.resolve({
      ok: true,
      value: { kind: 'generating', id, title: `wip ${id}`, difficulty: 'toeic_600', createdAt: '2026-02-02' },
    })
}

const offlineUncached: Settlement = (w, id) => {
  const held = w.holdHas(id)
  return async () => {
    // 接続の有無は保存庫の応答の後に読まれるので、決着が流れ切るまで切ったままにする。
    w.env.online = false
    held.resolve(false)
    await settle()
    w.env.online = true
  }
}

const SETTLEMENTS: ReadonlyArray<readonly [string, Settlement]> = [
  ['成功', succeeded],
  ['取得の失敗', fetchFailed],
]

/** coordinatorOvertake.oracle.test.ts の古い側の決着と同じ 5 種。 */
const EVERY_SETTLEMENT: ReadonlyArray<readonly [string, Settlement]> = [
  ...SETTLEMENTS,
  ['取得の経路の成功（音源なし）', fetched],
  ['再生できない回', notPlayable],
  ['オフラインで未保存', offlineUncached],
]

/** 古い側を保留して後発を始める。戻り値は古い解決を決着させる口。 */
async function overtaken(w: PlaybackWorld, row: Case, hold: Settlement): Promise<() => Promise<void>> {
  await row.setup(w)
  const settleHeld = hold(w, row.oldId)
  const oldResult = row.old(w, row.oldId)
  await settle()
  const newer = holdStored(w, row.target)
  const laterResult = row.later(w, row.target)
  await settle()
  if (row.moment === 'pendingPaused') await paused(w)
  else if (row.moment !== 'pending') {
    newer.succeed()
    await laterResult
    expect(stateOf(w)).toEqual({ status: 'loading', id: row.target })
    if (row.moment !== 'loading') await load(w)
    if (row.moment === 'paused') await paused(w)
  }

  return async () => {
    const started = startedIds(w)
    await settleHeld()
    expect(await oldResult).toEqual({ ok: true })
    await settle()
    expect(startedIds(w)).toEqual(started)
  }
}

/** retry の解決中の errored は、play で読み直す。 */
async function reloadIfErrored(w: PlaybackWorld): Promise<void> {
  if (w.session.state().status !== 'errored') return
  await w.session.play()
  await load(w)
}

/** 一時停止にして、session の回の id と位置を返す。 */
async function paused(w: PlaybackWorld): Promise<{ id: string; position: number }> {
  await reloadIfErrored(w)
  if (w.session.state().status === 'playing') {
    w.audio.currentTime = 20
    w.session.pause()
  }
  const { status, id } = stateOf(w)
  expect(status).toBe('paused')
  return { id: id as string, position: w.coordinator.playbackView().position }
}

async function resumed(w: PlaybackWorld): Promise<string> {
  await reloadIfErrored(w)
  if (w.session.state().status === 'paused') await w.session.play()
  const { status, id } = stateOf(w)
  expect(status).toBe('playing')
  return id as string
}

/** 位置を動かさずに一時停止にする（位置の記録が出ないので、置いた控えは Reporter に外されない）。 */
async function stoppedAtStart(w: PlaybackWorld): Promise<void> {
  await reloadIfErrored(w)
  if (w.session.state().status === 'loading') await load(w)
  if (w.session.state().status === 'playing') w.session.pause()
  expect(stateOf(w).status).toBe('paused')
}

/** session の port の、状態を読む・購読する以外の呼出の数。 */
function sessionCalls(w: PlaybackWorld) {
  const methods = ['start', 'play', 'pause', 'seek', 'seekRelative', 'setSpeed', 'setVolume', 'stop', 'fail'] as const
  const spies = methods.map((method) => [method, vi.spyOn(w.session, method)] as const)
  return () => Object.fromEntries(spies.map(([method, spy]) => [method, spy.mock.calls.length]))
}

// ===========================================================================
describe.each(EVERY_SETTLEMENT)('cq-071 C8 W14-C: 古い解決（%s）は再開の確認を変えない', (_settlement, hold) => {
  test.each(WITH_EPISODE)('cq-071 C8 W14-C: 再開の確認の保留が残り chooseResume が応える: %s', async (_name, row) => {
    const w = createPlaybackWorld()
    const settleOld = await overtaken(w, row, hold)
    const { id, position } = await paused(w)
    const remote = position + 40
    w.advice.set(id, { positionSeconds: remote, recordedAt: T1 })
    expect(w.coordinator.requestResume()).toEqual({ kind: 'choose', remoteSeconds: remote, localSeconds: position })

    await settleOld()
    w.coordinator.chooseResume('remote')
    await settle()

    expect(stateOf(w)).toEqual({ status: 'playing', id })
    expect(w.coordinator.playbackView().position).toBe(remote)
  })
})

describe.each(SETTLEMENTS)('cq-071 C8 W14-C: 古い解決（%s）は何も変えない', (_settlement, hold) => {
  test.each(WITH_EPISODE)("cq-071 C8 W14-C: 確認中に決着しても、'local' の選択が確認時の位置を記録する: %s", async (_name, row) => {
    const w = createPlaybackWorld()
    const settleOld = await overtaken(w, row, hold)
    const { id, position } = await paused(w)
    w.advice.set(id, { positionSeconds: position + 40, recordedAt: T1 })
    expect(w.coordinator.requestResume().kind).toBe('choose')

    await settleOld()
    const written = w.write.mock.calls.length
    w.coordinator.chooseResume('local')
    await settle()

    expect(w.write.mock.calls.slice(written)).toEqual([[USER, id, expect.objectContaining({ positionSeconds: position })]])
  })

  test.each(WITH_EPISODE)('cq-071 C8 W14-C: 一時停止中の決着で控えが消えず、後の requestResume が尋ねる: %s', async (_name, row) => {
    const w = createPlaybackWorld()
    const settleOld = await overtaken(w, row, hold)
    const { id, position } = await paused(w)
    const remote = position + 40
    const advice = { positionSeconds: remote, recordedAt: T1 }
    w.advice.set(row.oldId, advice)
    w.advice.set(id, advice)

    await settleOld()

    expect(w.resumeAdvisor.pending(row.oldId)).toEqual(advice)
    expect(w.coordinator.requestResume()).toEqual({ kind: 'choose', remoteSeconds: remote, localSeconds: position })
  })

  test.each(NOT_PAUSED)('cq-071 C8 W14-C: 一時停止でない間の決着で控えが消えず、後の requestResume が尋ねる: %s', async (_name, row) => {
    const w = createPlaybackWorld()
    const settleOld = await overtaken(w, row, hold)
    const { status, id } = stateOf(w)
    expect(status).not.toBe('paused')
    const advice = { positionSeconds: 60, recordedAt: T1 }
    w.advice.set(row.oldId, advice)
    w.advice.set(id as string, advice)

    await settleOld()
    await stoppedAtStart(w)

    expect(w.resumeAdvisor.pending(row.oldId)).toEqual(advice)
    expect(w.coordinator.requestResume()).toEqual({ kind: 'choose', remoteSeconds: 60, localSeconds: 0 })
  })

  test.each(WITH_EPISODE)('cq-071 C8 W14-C: Reporter の記録が reset されず、後の一時停止の位置が残る: %s', async (_name, row) => {
    const w = createPlaybackWorld()
    const settleOld = await overtaken(w, row, hold)
    const id = await resumed(w)

    await settleOld()
    const written = w.write.mock.calls.length
    w.audio.fireTimeUpdate(7)
    w.session.pause()

    expect(w.write.mock.calls.slice(written)).toEqual([[USER, id, expect.objectContaining({ positionSeconds: 7 })]])
  })

  test.each(at(ROWS, 'loading'))('cq-071 C8 W14-C: 読込中の決着の後も、位置が後発の回に記録される: %s', async (_name, row) => {
    const w = createPlaybackWorld()
    const settleOld = await overtaken(w, row, hold)

    await settleOld()
    await load(w)
    expect(stateOf(w)).toEqual({ status: 'playing', id: row.target })
    const written = w.write.mock.calls.length
    w.audio.fireTimeUpdate(7)
    w.session.pause()

    expect(w.write.mock.calls.slice(written)).toEqual([[USER, row.target, expect.objectContaining({ positionSeconds: 7 })]])
  })

  test.each(ALL)('cq-071 C8 W14-C: 古い解決の時点で session の port を呼ばない: %s', async (_name, row) => {
    const w = createPlaybackWorld()
    const settleOld = await overtaken(w, row, hold)
    const calls = sessionCalls(w)
    const before = calls()

    await settleOld()

    expect(calls()).toEqual(before)
  })
})
