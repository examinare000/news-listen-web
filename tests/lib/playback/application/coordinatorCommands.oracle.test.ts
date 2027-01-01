// Playback の command（startEpisode・retry・addToQueue・playNext・removeFromQueue・reorder・skipToNext と戻り値）の条件を
// 崩した実装が落ちる検査（cq-071 C5・C8、cq-072 C1・C3・C5、cq-073 C1〜C3、cq-074 C1〜C3、cq-075 C1〜C3、cq-076 C1・C2、
// cq-077 C1〜C3・C6、playback:ctr-01-b・c・e。web-slice-oracle-08 の C-01〜C-23）。
// 状態へは公開の command と音声要素の事象で到達させる。session.fail・session.stop は Coordinator の依存の口で、
// 公開の command だけでは作れない組（current の無い errored・current のある idle）にだけ使う。
//
// 検出しない形（条件表・分岐表の行の本文の外）:
// （contexts の配線が次へ送りの PATCH を崩す形は tests/contexts/PlaybackProvider.skipPatch.oracle.test.tsx が見る）
// - retry の再失敗で session.fail に渡す reason の中身（条件は errored に戻ることまで）。
// - 既定の速度を command の入口と開始の直前のどちらで読むか（解決の待ち中に既定が変わる形は流さない）。
// - current が無いときの playNext の挿入位置。
// - 通知の有無と回数（通知を定める条件は cq-074 C3 だけなので、session の回の playNext のほかは見ない）。
// - 古い解決の端末の記録の読みと、取り込み（adopt）の有無。
// - 古い skipToNext の戻り値（成功・失敗とも）。
// - 古い解決の後の port の呼出のうち、待ち中の開始が 3 つ以上重なったときにだけ崩れる形。
// - 保存庫が Error でない値（文字列など）で reject する形と、episodes.fetch が reject する形。
// - 一時停止して位置を動かさずに次へ送ったときの記録の回数（一時停止の時点の記録と重ねて書くか）。
// - 待機列が 0 件・1 件のときだけ崩れる reorder、session の状態と組にした特定の引数だけで崩れる reorder。
// - 開始の待ち中の addToQueue・removeFromQueue・reorder が、その開始を捨てる形。
// - 開始の失敗・retry の再失敗・禁止された削除・受け付けない reorder の後に、待ちの数が戻らず以後の自動送りが止まる形
//   （cq-071 C10 の領域で、これらの行の本文の外）。
//
// 分類の理由: tests/helpers/playbackWorld を通して APP の coordinator・session・positionReporter・positionOutbox を値で import する unit。
import { describe, expect, test, vi } from 'vitest'
import type { Episode } from '@/lib/catalog/domain/episode'
import type { StartResult } from '@/lib/playback/application/ports'
import type { PlaybackSpeed } from '@/lib/playback/domain/session'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import {
  beginPlayback,
  createPlaybackWorld,
  currentId,
  endPlayback,
  entry,
  playable,
  playingWithQueue,
  settle,
  startedIds,
  stateOf,
  T1,
  upNextIds,
  USER,
  type PlaybackWorld,
} from '../../../helpers/playbackWorld'

// ---------------------------------------------------------------------------
// 解決の失敗の形（開始前の失敗の全部）
// ---------------------------------------------------------------------------
type Notice = Extract<StartResult, { readonly ok: false }>['notice']

interface Broken {
  readonly name: string
  readonly notice: Notice
  /** 以後の id の解決がこの形で失敗する。 */
  arrange(w: PlaybackWorld, id: string): void
  /** 次の id の解決を保留する。戻り値を呼ぶとこの形で決着する。 */
  hold(w: PlaybackWorld, id: string): () => void
}

// 種類を足し忘れると型検査が落ちる。並びは成否の扱いが固まらないように不規則にする。
const API_FAILURES = {
  server: { kind: 'server', status: 503 },
  network: { kind: 'network' },
  rate_limited: { kind: 'rate_limited', retryAfterSeconds: 42, scope: 'daily', detail: 'daily limit reached' },
  unauthorized: { kind: 'unauthorized' },
  conflict: { kind: 'conflict' },
  validation: { kind: 'validation', detail: 'bad request', reason: 'rule' },
  timeout: { kind: 'timeout' },
  not_found: { kind: 'not_found', subject: 'episode' },
  unknown: { kind: 'unknown', status: 418 },
  forbidden: { kind: 'forbidden' },
} satisfies { readonly [K in ApiFailure['kind']]: Extract<ApiFailure, { readonly kind: K }> }

const offlineUncached: Broken = {
  name: 'offline_uncached',
  notice: 'offline_uncached',
  arrange: (w) => {
    w.env.online = false
  },
  hold: (w, id) => {
    w.env.online = false
    const held = w.holdHas(id)
    return () => held.resolve(false)
  },
}

const unplayable = (name: string, episode: (id: string) => Episode): Broken => ({
  name: `not_playable ${name}`,
  notice: 'not_playable',
  arrange: (w, id) => {
    w.catalog.set(id, episode(id))
  },
  hold: (w, id) => {
    const held = w.holdFetch(id)
    return () => held.resolve({ ok: true, value: episode(id) })
  },
})

const generating = unplayable('generating', (id) => ({
  kind: 'generating',
  id,
  title: `wip ${id}`,
  difficulty: 'toeic_600',
  createdAt: '2026-02-02',
}))

const fetchRejected = (failure: ApiFailure): Broken => ({
  name: `fetch_failed ${failure.kind}`,
  notice: 'fetch_failed',
  arrange: (w, id) => {
    w.fetchFailures.set(id, failure)
  },
  hold: (w, id) => {
    const held = w.holdFetch(id)
    return () => held.resolve({ ok: false, failure })
  },
})

const storedNull: Broken = {
  name: 'fetch_failed get-null',
  notice: 'fetch_failed',
  arrange: (w, id) => {
    w.saved.add(id)
    w.nullGets.add(id)
  },
  hold: (w, id) => {
    w.saved.add(id)
    const held = w.holdGet(id)
    return () => held.resolve(null)
  },
}

const REJECT_REASONS: ReadonlyArray<readonly [string, Error]> = [
  ['TypeError', new TypeError('cache is not available')],
  ['DOMException', new DOMException('quota', 'QuotaExceededError')],
  ['Error', new Error('cache open failed')],
]

const hasRejected: ReadonlyArray<Broken> = REJECT_REASONS.map(([name, reason]) => ({
  name: `fetch_failed has-reject ${name}`,
  notice: 'fetch_failed',
  arrange: (w, id) => {
    w.rejectingHas.set(id, reason)
  },
  hold: (w, id) => {
    const held = w.holdHas(id)
    return () => held.reject(reason)
  },
}))

const getRejected: ReadonlyArray<Broken> = REJECT_REASONS.map(([name, reason]) => ({
  name: `fetch_failed get-reject ${name}`,
  notice: 'fetch_failed',
  arrange: (w, id) => {
    w.saved.add(id)
    w.rejectingGets.set(id, reason)
  },
  hold: (w, id) => {
    w.saved.add(id)
    const held = w.holdGet(id)
    return () => held.reject(reason)
  },
}))

const BROKEN: ReadonlyArray<Broken> = [
  ...Object.values(API_FAILURES).slice(0, 4).map(fetchRejected),
  offlineUncached,
  hasRejected[0],
  generating,
  ...Object.values(API_FAILURES).slice(4, 8).map(fetchRejected),
  storedNull,
  unplayable('failed quota_exhausted', (id) => ({ kind: 'failed', id, title: `ng ${id}`, reason: 'quota_exhausted' })),
  getRejected[1],
  ...Object.values(API_FAILURES).slice(8).map(fetchRejected),
  hasRejected[1],
  unplayable('failed generation_failed', (id) => ({ kind: 'failed', id, title: `ng ${id}`, reason: 'generation_failed' })),
  getRejected[0],
  hasRejected[2],
  getRejected[2],
]

/** notice の 3 値を 1 つずつ。起点や状態との掛け合わせに使う（全形は起点 1 つと掛ける）。 */
const ONE_PER_NOTICE: ReadonlyArray<Broken> = [offlineUncached, generating, fetchRejected(API_FAILURES.timeout)]

const named = <T extends { readonly name: string }>(rows: ReadonlyArray<T>): Array<[string, T]> =>
  rows.map((row) => [row.name, row])

/** 解決の失敗が無いこと（成功）を保留する。戻り値の release はこの解決で得た音源の解放口。 */
function holdCached(w: PlaybackWorld, id: string) {
  w.saved.add(id)
  const release = vi.fn<() => void>()
  const held = w.holdGet(id)
  return { release, succeed: () => held.resolve(w.cached(id, { audioHandle: { release } })) }
}

/**
 * 古い側が決着した後も、後の開始は待ち中のままである。その間の ended は自動を始めず、後の開始が反映され、
 * その回が終われば次へ進む（古い決着が待ちの数を崩すと、どれかが外れる）。
 */
async function expectNewerStillPending(w: PlaybackWorld, settleOld: () => void, old: Promise<unknown>): Promise<void> {
  const held = w.holdFetch('d')
  const newer = w.coordinator.startEpisode('d')
  await settle()

  settleOld()
  await old
  const calls = w.portCalls()
  await endPlayback(w)
  expect(w.portCalls().has).toBe(calls.has)
  expect(w.portCalls().start).toBe(calls.start)

  held.resolve({ ok: true, value: playable('d') })
  expect(await newer).toEqual({ ok: true })
  expect(startedIds(w).at(-1)).toBe('d')
  await beginPlayback(w)
  await endPlayback(w)
  expect(startedIds(w).at(-1)).toBe('t')
}

/** 後の開始が再生まで進んだ状態。古い決着が位置を記録したり再生を操作したりすれば、呼出数に現れる。 */
const laterPlaying = {
  name: '後の開始が再生に進んだ後',
  run: async (w: PlaybackWorld): Promise<void> => {
    w.saved.add('d')
    expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
    await beginPlayback(w)
    w.audio.fireTimeUpdate(5)
  },
}

/** 取得の呼出。「取得せず」の条件は、ほかの port の呼び方を限らない。 */
function fetchCalls(w: PlaybackWorld) {
  const { has, get, fetch } = w.portCalls()
  return { has, get, fetch }
}

// ---------------------------------------------------------------------------
// 状態の作り方
// ---------------------------------------------------------------------------

/** 前の試行の失敗で current が無いまま要素が残る。 */
async function failedAdd(w: PlaybackWorld, ...ids: string[]): Promise<void> {
  for (const id of ids) {
    w.fetchFailures.set(id, API_FAILURES.network)
    expect(await w.coordinator.addToQueue(entry(id))).toEqual({ ok: false, notice: 'fetch_failed' })
  }
}

/** 利用者の開始の待ち中に終わり、その開始が失敗した ended。自動の待ちは無く、待機列は残る。 */
async function endedWhileUserFailed(w: PlaybackWorld, current: string, ...waiting: string[]): Promise<void> {
  await playingWithQueue(w, current, ...waiting)
  const held = w.holdFetch('x')
  const pending = w.coordinator.startEpisode('x')
  await endPlayback(w)
  held.resolve({ ok: false, failure: API_FAILURES.server })
  await pending
}

interface SessionOrigin extends Origin {
  readonly status: string
  /** setup の後の待機列。 */
  readonly waiting: ReadonlyArray<string>
}

interface Origin {
  readonly name: string
  readonly setup: (w: PlaybackWorld) => Promise<void>
}

/** session が idle でなく、current が session の回である状態。待機列は t, c。 */
const WITH_SESSION_EPISODE: ReadonlyArray<SessionOrigin> = [
  { name: 'playing', status: 'playing', waiting: ['t', 'c'], setup: (w) => playingWithQueue(w, 'm', 't', 'c') },
  {
    name: 'paused',
    status: 'paused',
    waiting: ['t', 'c'],
    setup: async (w) => {
      await playingWithQueue(w, 'm', 't', 'c')
      w.session.pause()
    },
  },
  {
    name: 'loading',
    status: 'loading',
    waiting: ['t', 'c'],
    setup: async (w) => {
      await w.coordinator.startEpisode('m')
      await w.coordinator.addToQueue(entry('t'))
      await w.coordinator.addToQueue(entry('c'))
    },
  },
  {
    name: 'errored（自動の次の取得の失敗）',
    status: 'errored',
    waiting: ['t', 'c'],
    setup: async (w) => {
      await playingWithQueue(w, 'a', 'm', 't', 'c')
      w.fetchFailures.set('m', API_FAILURES.network)
      await endPlayback(w)
      w.fetchFailures.delete('m')
    },
  },
  {
    name: 'errored（音声の error）',
    status: 'errored',
    waiting: ['t', 'c'],
    setup: async (w) => {
      await playingWithQueue(w, 'm', 't', 'c')
      w.audio.fireError()
      await settle()
    },
  },
  { name: 'ended（利用者の開始が失敗・待ち無し）', status: 'ended', waiting: ['t', 'c'], setup: (w) => endedWhileUserFailed(w, 'm', 't', 'c') },
]

/** ended で次が無い。待機列は空。 */
const endedLast: SessionOrigin = {
  name: 'ended（次が無い）',
  status: 'ended',
  waiting: [],
  setup: async (w) => {
    await playingWithQueue(w, 'm')
    await endPlayback(w)
  },
}

/**
 * WITH_SESSION_EPISODE と同じ経路で、待機列を空にした状態。current は m。
 * 「current があれば」「session が idle でなければ」を言う条件は、待機列の有無で分かれてはならない。
 */
const LAST_ITEM: ReadonlyArray<SessionOrigin> = [
  { name: 'playing（待機列が空）', status: 'playing', waiting: [], setup: (w) => playingWithQueue(w, 'm') },
  {
    name: 'paused（待機列が空）',
    status: 'paused',
    waiting: [],
    setup: async (w) => {
      await playingWithQueue(w, 'm')
      w.session.pause()
    },
  },
  {
    name: 'loading（待機列が空）',
    status: 'loading',
    waiting: [],
    setup: async (w) => {
      await w.coordinator.startEpisode('m')
    },
  },
  {
    name: 'errored（自動の次が最後の回で失敗）',
    status: 'errored',
    waiting: [],
    setup: async (w) => {
      await playingWithQueue(w, 'a', 'm')
      w.fetchFailures.set('m', API_FAILURES.network)
      await endPlayback(w)
      w.fetchFailures.delete('m')
    },
  },
  {
    name: 'errored（音声の error・待機列が空）',
    status: 'errored',
    waiting: [],
    setup: async (w) => {
      await playingWithQueue(w, 'm')
      w.audio.fireError()
      await settle()
    },
  },
  { name: 'ended（利用者の開始が失敗・待機列が空）', status: 'ended', waiting: [], setup: (w) => endedWhileUserFailed(w, 'm') },
  endedLast,
]

/** ended で、次の回を自動で解決中。session の回は m、current は t。 */
const ENDED_PENDING: SessionOrigin = {
  name: 'ended（自動の待ち中）',
  status: 'ended',
  waiting: ['c'],
  setup: async (w) => {
    await playingWithQueue(w, 'm', 't', 'c')
    w.holdFetch('t')
    await endPlayback(w)
  },
}

/** ended で、最後の回を自動で解決中。session の回は m、current は t で、待機列は空。 */
const ENDED_PENDING_LAST: SessionOrigin = {
  name: 'ended（最後の回を自動の待ち中）',
  status: 'ended',
  waiting: [],
  setup: async (w) => {
    await playingWithQueue(w, 'm', 't')
    w.holdFetch('t')
    await endPlayback(w)
  },
}

/** current がある状態の全部。 */
const WITH_CURRENT: ReadonlyArray<SessionOrigin> = [...WITH_SESSION_EPISODE, ...LAST_ITEM, ENDED_PENDING, ENDED_PENDING_LAST]

/** current が無い状態。 */
const WITHOUT_CURRENT: ReadonlyArray<SessionOrigin> = [
  { name: '空のキュー', status: 'idle', waiting: [], setup: () => Promise.resolve() },
  { name: '失敗した追加が残るキュー', status: 'idle', waiting: ['v', 'f'], setup: (w) => failedAdd(w, 'v', 'f') },
  {
    name: '主体離脱の停止の後',
    status: 'idle',
    waiting: [],
    setup: async (w) => {
      await playingWithQueue(w, 'a', 'g')
      w.coordinator.stopForSubjectLeave()
    },
  },
]

/**
 * 公開の command で作れる状態の全部。条件の本文が状態を限らない検査は、ここから引く。
 * idle で current がある状態と、current の無い errored は公開の command では作れないので入れない。
 */
const ALL_STATES: ReadonlyArray<SessionOrigin> = [...WITHOUT_CURRENT, ...WITH_CURRENT]
const isAutoPending = (origin: SessionOrigin): boolean => origin === ENDED_PENDING || origin === ENDED_PENDING_LAST
/** 次へ送りが回を開始できる状態。自動の待ち中は、捨てて戻すと解決中の t が待機列に入る。 */
const SKIPPABLE: ReadonlyArray<SessionOrigin> = ALL_STATES.filter((o) => o.waiting.length > 0 || isAutoPending(o))
/** 次へ送りが解決する回と、その後ろの待機列。 */
function skipTarget(origin: SessionOrigin): { readonly head: string; readonly rest: ReadonlyArray<string> } {
  const [head, ...rest] = isAutoPending(origin) ? ['t', ...origin.waiting] : origin.waiting
  return { head, rest }
}

/** retry が何もしない状態の全部（errored 以外、または current が無い）。 */
const RETRY_REFUSED: ReadonlyArray<Origin> = [
  ...WITHOUT_CURRENT.map((o) => ({ name: `idle（${o.name}）`, setup: o.setup })),
  ...WITH_SESSION_EPISODE.filter((o) => o.status !== 'errored'),
  ...LAST_ITEM.filter((o) => o.status !== 'errored'),
  ENDED_PENDING,
  ENDED_PENDING_LAST,
  {
    name: 'errored（current 無し・空のキュー）',
    setup: (w) => {
      w.session.fail({ id: 'q' }, { kind: 'source_unavailable' })
      return Promise.resolve()
    },
  },
  {
    name: 'errored（current 無し・要素あり）',
    setup: async (w) => {
      await failedAdd(w, 'f')
      w.session.fail({ id: 'f' }, { kind: 'source_unavailable' })
    },
  },
]

/** errored で current がある状態を作る経路。current は m、待機列は t。 */
const ERRORED_ORIGINS: ReadonlyArray<Origin> = [
  {
    name: '自動の次の取得の失敗',
    setup: async (w) => {
      await playingWithQueue(w, 'a', 'm', 't')
      w.fetchFailures.set('m', API_FAILURES.network)
      await endPlayback(w)
      w.fetchFailures.delete('m')
    },
  },
  {
    name: '自動の次がオフラインで未保存',
    setup: async (w) => {
      await playingWithQueue(w, 'a', 'm', 't')
      w.env.online = false
      await endPlayback(w)
      w.env.online = true
    },
  },
  {
    name: '再生中の音声の error',
    setup: async (w) => {
      await playingWithQueue(w, 'm', 't')
      w.audio.fireError()
      await settle()
    },
  },
  {
    name: '読み込み中の音声の error',
    setup: async (w) => {
      await w.coordinator.startEpisode('m')
      await w.coordinator.addToQueue(entry('t'))
      w.audio.fireError()
      await settle()
    },
  },
  {
    name: '自動再生の拒否',
    setup: async (w) => {
      vi.spyOn(w.audio, 'play').mockRejectedValueOnce(new DOMException('', 'NotAllowedError'))
      await playingWithQueue(w, 'm', 't')
    },
  },
  {
    name: '再試行の再失敗',
    setup: async (w) => {
      await playingWithQueue(w, 'm', 't')
      w.audio.fireError()
      w.fetchFailures.set('m', API_FAILURES.forbidden)
      await w.coordinator.retry()
      w.fetchFailures.delete('m')
    },
  },
]

/** 解決の後で変わってよいのは取り込みだけ。session・view と、それ以外の port の呼出を控える。通知はどの条件も定めないので比べない。 */
function observe(w: PlaybackWorld) {
  const calls = { ...w.portCalls(), adopt: 0, read: 0 }
  return { state: w.session.state(), queue: w.coordinator.queueView(), calls }
}

function expectUnchanged(w: PlaybackWorld, before: ReturnType<typeof observe>): void {
  const after = observe(w)
  expect(after.state).toBe(before.state)
  expect(after.queue).toEqual(before.queue)
  expect(after.calls).toEqual(before.calls)
}

/** 解決の失敗の形を取り除く。 */
function heal(w: PlaybackWorld): void {
  w.env.online = true
  w.saved.clear()
  w.catalog.clear()
  w.fetchFailures.clear()
  w.nullGets.clear()
  w.rejectingHas.clear()
  w.rejectingGets.clear()
}

/** 失敗の後も、current の回が終われば待機列の先頭へ自動で進む。 */
async function expectAutoContinues(w: PlaybackWorld, current: string, next: string): Promise<void> {
  const { status } = w.session.state()
  if (status === 'errored') await w.coordinator.retry()
  if (status === 'ended') await w.coordinator.startEpisode(current)
  if (status === 'paused') await w.session.play()
  if (w.session.state().status === 'loading') await beginPlayback(w)
  expect(stateOf(w)).toEqual({ status: 'playing', id: current })
  await endPlayback(w)
  expect(startedIds(w).at(-1)).toBe(next)
}

/** 何もしない command の後も、新しく始めた回が終われば、待機列の先頭へ自動で進む。 */
async function expectNextStartAdvances(w: PlaybackWorld): Promise<void> {
  await w.coordinator.startEpisode('k')
  await beginPlayback(w)
  await w.coordinator.playNext(entry('j'))
  await endPlayback(w)
  expect(startedIds(w).slice(-2)).toEqual(['k', 'j'])
}

// ===========================================================================
// startEpisode・開始の速度・後から始めた開始の優先
// ===========================================================================
describe('cq-071 C5 C-01: 開始の速度は常に defaultSpeed()', () => {
  interface Route {
    readonly name: string
    readonly prepare: (w: PlaybackWorld) => Promise<void>
    readonly trigger: (w: PlaybackWorld) => Promise<unknown>
  }
  /** 前の回の速度を 2.0 に変える。 */
  const playingAtDouble = async (w: PlaybackWorld, ...waiting: string[]): Promise<void> => {
    await playingWithQueue(w, 'm', ...waiting)
    w.session.setSpeed(2.0)
  }
  const stoppedAtDouble = async (w: PlaybackWorld): Promise<void> => {
    await playingAtDouble(w)
    w.coordinator.stopForSubjectLeave()
  }
  const routes: ReadonlyArray<Route> = [
    { name: 'startEpisode', prepare: (w) => playingAtDouble(w), trigger: (w) => w.coordinator.startEpisode('t') },
    {
      name: 'retry',
      prepare: async (w) => {
        await playingAtDouble(w)
        w.audio.fireError()
      },
      trigger: (w) => w.coordinator.retry(),
    },
    { name: '空の addToQueue', prepare: () => Promise.resolve(), trigger: (w) => w.coordinator.addToQueue(entry('t')) },
    { name: '空の addToQueue（停止の後）', prepare: stoppedAtDouble, trigger: (w) => w.coordinator.addToQueue(entry('t')) },
    { name: '空の playNext', prepare: () => Promise.resolve(), trigger: (w) => w.coordinator.playNext(entry('t')) },
    { name: '空の playNext（停止の後）', prepare: stoppedAtDouble, trigger: (w) => w.coordinator.playNext(entry('t')) },
    {
      name: '保存済みの回の startEpisode',
      prepare: async (w) => {
        await playingAtDouble(w)
        w.saved.add('t')
      },
      trigger: (w) => w.coordinator.startEpisode('t'),
    },
    { name: 'skipToNext', prepare: (w) => playingAtDouble(w, 't'), trigger: (w) => w.coordinator.skipToNext() },
    {
      name: '一時停止中の startEpisode',
      prepare: async (w) => {
        await playingAtDouble(w)
        w.session.pause()
      },
      trigger: (w) => w.coordinator.startEpisode('t'),
    },
    {
      name: '一時停止中の skipToNext',
      prepare: async (w) => {
        await playingAtDouble(w, 't')
        w.session.pause()
      },
      trigger: (w) => w.coordinator.skipToNext(),
    },
    {
      name: '読み込み中の startEpisode',
      prepare: async (w) => {
        await w.coordinator.startEpisode('m')
        w.session.setSpeed(2.0)
      },
      trigger: (w) => w.coordinator.startEpisode('t'),
    },
    {
      name: 'errored の startEpisode',
      prepare: async (w) => {
        await playingAtDouble(w)
        w.audio.fireError()
      },
      trigger: (w) => w.coordinator.startEpisode('t'),
    },
    { name: '自動送り', prepare: (w) => playingAtDouble(w, 't'), trigger: endPlayback },
  ]
  const speeds: ReadonlyArray<PlaybackSpeed> = [1.5, 0.75, 2.5]

  describe.each(speeds)('既定の速度 %s', (speed) => {
    test.each(named(routes))('cq-071 C5 C-01: %s は session.start を 1 回、既定の速度で呼ぶ', async (_name, route) => {
      const w = createPlaybackWorld()
      await route.prepare(w)
      // 組み立てや前の開始の後で既定を変える（覚えた値の使い回しを区別する）。
      w.env.speed = speed
      w.start.mockClear()

      await route.trigger(w)
      await settle()

      expect(w.start.mock.calls.map((call) => [call[0].id, call[2]])).toEqual([[expect.any(String), speed]])
      // 渡した後で前の回の速度へ戻していないことを、開始の直後と再生に移った後の view で見る。
      expect(w.coordinator.playbackView().speed).toBe(speed)
      await beginPlayback(w)
      expect(w.coordinator.playbackView()).toMatchObject({ status: 'playing', speed })
    })
  })
})

describe('cq-071 C8 C-02: 古い解決は何も変えず { ok: true }', () => {
  const STARTS: ReadonlyArray<{
    readonly name: string
    prepare(w: PlaybackWorld): Promise<void>
    begin(w: PlaybackWorld, id: string): Promise<StartResult>
  }> = [
    { name: 'startEpisode', prepare: (w) => playingWithQueue(w, 'm', 't'), begin: (w, id) => w.coordinator.startEpisode(id) },
    { name: 'startEpisode（空のキュー）', prepare: () => Promise.resolve(), begin: (w, id) => w.coordinator.startEpisode(id) },
    { name: '空の addToQueue', prepare: () => Promise.resolve(), begin: (w, id) => w.coordinator.addToQueue(entry(id)) },
    { name: '空の playNext', prepare: () => Promise.resolve(), begin: (w, id) => w.coordinator.playNext(entry(id)) },
  ]
  const LATER: ReadonlyArray<{ readonly name: string; run(w: PlaybackWorld): Promise<void> }> = [
    {
      name: '後の開始が成功',
      run: async (w) => {
        w.saved.add('d')
        expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
      },
    },
    {
      name: '後の開始が失敗',
      run: async (w) => {
        w.saved.add('d')
        w.nullGets.add('d')
        expect(await w.coordinator.startEpisode('d')).toEqual({ ok: false, notice: 'fetch_failed' })
      },
    },
    {
      name: '後の開始が保留中',
      run: (w) => {
        w.holdFetch('d')
        void w.coordinator.startEpisode('d')
        return Promise.resolve()
      },
    },
    {
      name: '後の停止',
      run: (w) => Promise.resolve(w.coordinator.stopForSubjectLeave()),
    },
    laterPlaying,
  ]

  describe.each(named(STARTS))('cq-071 C8 C-02: %s の解決が古くなった', (_start, route) => {
    describe.each(named(LATER))('%s', (_later, later) => {
      test.each(named(BROKEN))('失敗（%s）で決着しても { ok: true } で、何も変えない', async (_name, broken) => {
        const w = createPlaybackWorld()
        await route.prepare(w)
        const settleOld = broken.hold(w, 'b')
        const old = route.begin(w, 'b')
        await settle()
        await later.run(w)
        await settle()
        const before = observe(w)

        settleOld()
        expect(await old).toEqual({ ok: true })
        await settle()

        expectUnchanged(w, before)
      })

      test('成功で決着しても { ok: true } で、音源を 1 回解放するだけ', async () => {
        const w = createPlaybackWorld()
        await route.prepare(w)
        const held = holdCached(w, 'b')
        const old = route.begin(w, 'b')
        await settle()
        await later.run(w)
        await settle()
        const before = observe(w)

        held.succeed()
        expect(await old).toEqual({ ok: true })
        await settle()

        expect(held.release).toHaveBeenCalledTimes(1)
        expectUnchanged(w, before)
      })
    })

    test.each(named(BROKEN))(
      'cq-071 C8 C-02: 対照 — 現行の世代の失敗（%s）は通知を返す',
      async (_name, broken) => {
        const w = createPlaybackWorld()
        await route.prepare(w)
        const settleNow = broken.hold(w, 'b')
        const now = route.begin(w, 'b')
        await settle()

        settleNow()

        expect(await now).toEqual({ ok: false, notice: broken.notice })
      },
    )
  })

  describe.each(named(ALL_STATES))('cq-071 C8 C-02: %s から始めた開始が古くなった', (_name, origin) => {
    async function supersede(w: PlaybackWorld, begin: () => void): Promise<{ old: Promise<StartResult>; before: ReturnType<typeof observe> }> {
      await origin.setup(w)
      begin()
      const old = w.coordinator.startEpisode('b')
      await settle()
      w.saved.add('d')
      expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
      return { old, before: observe(w) }
    }

    test.each(named(ONE_PER_NOTICE))('失敗（%s）で決着しても { ok: true } で、何も変えない', async (_broken, broken) => {
      const w = createPlaybackWorld()
      let settleOld: () => void = () => {}
      const { old, before } = await supersede(w, () => {
        settleOld = broken.hold(w, 'b')
      })

      settleOld()

      expect(await old).toEqual({ ok: true })
      await settle()
      expectUnchanged(w, before)
    })

    test('成功で決着しても { ok: true } で、音源を 1 回解放するだけ', async () => {
      const w = createPlaybackWorld()
      let held: ReturnType<typeof holdCached> | undefined
      const { old, before } = await supersede(w, () => {
        held = holdCached(w, 'b')
      })

      held?.succeed()

      expect(await old).toEqual({ ok: true })
      await settle()
      expect(held?.release).toHaveBeenCalledTimes(1)
      expectUnchanged(w, before)
    })
  })

  test('cq-071 C8 C-02: 3 つの開始が重なり、古い 2 つが後から別々の形で決着しても何も変えない', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 't')
    const failOld = fetchRejected(API_FAILURES.conflict).hold(w, 'b')
    const heldE = holdCached(w, 'e')
    const first = w.coordinator.startEpisode('b')
    const second = w.coordinator.startEpisode('e')
    await settle()
    expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
    const before = observe(w)

    heldE.succeed()
    failOld()

    expect(await Promise.all([first, second])).toEqual([{ ok: true }, { ok: true }])
    await settle()
    expect(heldE.release).toHaveBeenCalledTimes(1)
    expectUnchanged(w, before)
  })

  test.each(named([offlineUncached, generating, fetchRejected(API_FAILURES.validation), hasRejected[0]]))(
    'cq-071 C8 C-02: 後の開始の待ち中に古い失敗（%s）が決着しても、後の開始と自動送りは妨げられない',
    async (_name, broken) => {
      const w = createPlaybackWorld()
      await playingWithQueue(w, 'm', 't')
      const settleOld = broken.hold(w, 'b')
      const old = w.coordinator.startEpisode('b')
      await settle()
      w.env.online = true

      await expectNewerStillPending(w, settleOld, old)
    },
  )

  test('cq-071 C8 C-02: 後の開始の待ち中に古い成功が決着しても、後の開始と自動送りは妨げられない', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 't')
    const held = holdCached(w, 'b')
    const old = w.coordinator.startEpisode('b')
    await settle()

    await expectNewerStillPending(w, held.succeed, old)
    expect(held.release).toHaveBeenCalledTimes(1)
  })

  test('cq-071 C8 C-02: 同じ id を 2 回開始すると、古い側は解放だけして、後の側が開始する', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 't')
    const older = holdCached(w, 'b')
    const newer = holdCached(w, 'b')
    const first = w.coordinator.startEpisode('b')
    const second = w.coordinator.startEpisode('b')
    await settle()
    const before = observe(w)

    older.succeed()
    expect(await first).toEqual({ ok: true })
    expect(older.release).toHaveBeenCalledTimes(1)
    expectUnchanged(w, before)

    newer.succeed()
    expect(await second).toEqual({ ok: true })
    expect(startedIds(w)).toEqual(['m', 'b'])
    expect(newer.release).not.toHaveBeenCalled()
  })

  describe('cq-071 C8 C-02: 自動送りの解決', () => {
    const AUTO_LATER: ReadonlyArray<{ readonly name: string; run(w: PlaybackWorld): Promise<void> }> = [
      ...LATER,
      {
        name: '後の次へ送り',
        run: async (w) => {
          w.saved.add('b')
          expect(await w.coordinator.skipToNext()).toEqual({ ok: true })
        },
      },
    ]

    test.each(named(BROKEN))(
      'cq-071 C8 C-02: 対照 — 現行の世代の失敗（%s）は errored にする',
      async (_name, broken) => {
        const w = createPlaybackWorld()
        await playingWithQueue(w, 'm', 'b', 't')
        const settleNow = broken.hold(w, 'b')
        await endPlayback(w)

        settleNow()
        await settle()

        expect(w.fail).toHaveBeenCalledTimes(1)
        expect(stateOf(w)).toEqual({ status: 'errored', id: 'b' })
        expect(currentId(w)).toBe('b')
        expect(upNextIds(w)).toEqual(['t'])
      },
    )

    describe.each(named(AUTO_LATER))('%s', (_later, later) => {
      test.each(named(BROKEN))('古い自動の失敗（%s）は何も変えない', async (_name, broken) => {
        const w = createPlaybackWorld()
        await playingWithQueue(w, 'm', 'b', 't')
        const settleOld = broken.hold(w, 'b')
        await endPlayback(w)
        await later.run(w)
        await settle()
        const before = observe(w)

        settleOld()
        await settle()

        expectUnchanged(w, before)
      })

      test('古い自動の成功は音源を 1 回解放するだけ', async () => {
        const w = createPlaybackWorld()
        await playingWithQueue(w, 'm', 'b', 't')
        const held = holdCached(w, 'b')
        await endPlayback(w)
        await later.run(w)
        await settle()
        const before = observe(w)

        held.succeed()
        await settle()

        expect(held.release).toHaveBeenCalledTimes(1)
        expectUnchanged(w, before)
      })
    })

    test('cq-071 C8 C-02: 古い自動の失敗は、新しい自動の待ちの戻し先を失わせない', async () => {
      const w = createPlaybackWorld()
      await playingWithQueue(w, 'm', 't')
      const failOld = fetchRejected(API_FAILURES.not_found).hold(w, 't')
      await endPlayback(w)
      w.saved.add('b')
      expect(await w.coordinator.startEpisode('b')).toEqual({ ok: true })
      await beginPlayback(w)
      w.holdFetch('t')
      await endPlayback(w)

      failOld()
      await settle()
      w.env.online = false
      expect(await w.coordinator.startEpisode('d')).toEqual({ ok: false, notice: 'offline_uncached' })

      expect(currentId(w)).toBe('b')
      expect(upNextIds(w)).toEqual(['t'])
    })
  })
})

// ===========================================================================
// retry
// ===========================================================================
describe('cq-072 C1 C-03: errored 以外・current 無しの retry は port を呼ばない', () => {
  test.each(named(RETRY_REFUSED))('cq-072 C1 C-03: %s', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)
    const before = { calls: w.portCalls(), state: w.session.state(), queue: w.coordinator.queueView() }

    await w.coordinator.retry()
    await settle()

    expect(w.portCalls()).toEqual(before.calls)
    expect(w.session.state()).toBe(before.state)
    expect(w.coordinator.queueView()).toEqual(before.queue)
    await expectNextStartAdvances(w)
  })

  test.each(named(WITH_SESSION_EPISODE.filter((o) => o.status === 'playing' || o.status === 'paused')))(
    'cq-072 C1 C-03: %s で開始が待ち中の retry は、その開始を捨てない',
    async (_name, origin) => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      const held = w.holdFetch('d')
      const pending = w.coordinator.startEpisode('d')
      await settle()

      await w.coordinator.retry()
      held.resolve({ ok: true, value: playable('d') })
      await pending

      expect(startedIds(w).at(-1)).toBe('d')
    },
  )

  test('cq-072 C1 C-03: 対照 — errored で current があれば解決を 1 回始める', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 't')
    w.audio.fireError()
    const before = w.portCalls()

    await w.coordinator.retry()

    expect(w.portCalls().has - before.has).toBe(1)
    expect(w.portCalls().fetch - before.fetch).toBe(1)
    expect(w.portCalls().start - before.start).toBe(1)
  })
})

describe('cq-072 C3 C-04: 再び失敗すれば session.fail で errored に戻る', () => {
  async function refail(origin: Origin, broken: Broken, waiting: ReadonlyArray<string> = ['t']): Promise<void> {
    const w = createPlaybackWorld()
    await origin.setup(w)
    expect(stateOf(w)).toEqual({ status: 'errored', id: 'm' })
    broken.arrange(w, 'm')
    const fails = w.fail.mock.calls.length
    const starts = w.start.mock.calls.length

    await w.coordinator.retry()

    expect(w.fail.mock.calls.length - fails).toBe(1)
    expect(w.fail.mock.calls.at(-1)?.[0]).toEqual({ id: 'm' })
    expect(w.start.mock.calls.length).toBe(starts)
    expect(stateOf(w)).toEqual({ status: 'errored', id: 'm' })
    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual(waiting)
  }

  describe.each(named(LAST_ITEM.filter((o) => o.status === 'errored')))('cq-072 C3 C-04: %s', (_name, origin) => {
    test.each(named(ONE_PER_NOTICE))('再失敗が %s', async (_broken, broken) => {
      await refail(origin, broken, [])
    })
  })

  test.each(named(BROKEN))('cq-072 C3 C-04: 再失敗が %s', async (_name, broken) => {
    await refail(ERRORED_ORIGINS[0], broken)
  })

  describe.each(named(ERRORED_ORIGINS))('cq-072 C3 C-04: %s の後', (_name, origin) => {
    test.each(named(ONE_PER_NOTICE))('再失敗が %s', async (_broken, broken) => {
      await refail(origin, broken)
    })
  })
})

describe('cq-072 C5 C-05: retry の待ち中の後発の開始・停止が勝つ', () => {
  const LATER: ReadonlyArray<{ readonly name: string; run(w: PlaybackWorld): Promise<void> }> = [
    {
      name: '別の回の startEpisode',
      run: async (w) => {
        w.saved.add('d')
        expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
      },
    },
    {
      name: '同じ回の startEpisode',
      run: async (w) => {
        w.saved.add('m')
        expect(await w.coordinator.startEpisode('m')).toEqual({ ok: true })
      },
    },
    {
      name: '失敗する startEpisode',
      run: async (w) => {
        w.saved.add('d')
        w.nullGets.add('d')
        expect(await w.coordinator.startEpisode('d')).toEqual({ ok: false, notice: 'fetch_failed' })
      },
    },
    {
      name: 'skipToNext',
      run: async (w) => {
        w.saved.add('t')
        expect(await w.coordinator.skipToNext()).toEqual({ ok: true })
      },
    },
    {
      name: '失敗する skipToNext',
      run: async (w) => {
        w.saved.add('t')
        w.nullGets.add('t')
        expect(await w.coordinator.skipToNext()).toEqual({ ok: false, notice: 'fetch_failed' })
      },
    },
    {
      name: '2 回目の retry',
      run: async (w) => {
        w.saved.add('m')
        await w.coordinator.retry()
      },
    },
    {
      name: '保留中の startEpisode',
      run: (w) => {
        w.holdFetch('d')
        void w.coordinator.startEpisode('d')
        return Promise.resolve()
      },
    },
    {
      name: 'stopForSubjectLeave',
      run: (w) => Promise.resolve(w.coordinator.stopForSubjectLeave()),
    },
    laterPlaying,
  ]

  describe.each(named(LATER))('cq-072 C5 C-05: %s', (_later, later) => {
    test('古い解決が成功しても開始せず、音源を 1 回解放する', async () => {
      const w = createPlaybackWorld()
      await ERRORED_ORIGINS[2].setup(w)
      const held = holdCached(w, 'm')
      const old = w.coordinator.retry()
      await settle()
      await later.run(w)
      await settle()
      const before = observe(w)

      held.succeed()
      await old
      await settle()

      expect(held.release).toHaveBeenCalledTimes(1)
      expectUnchanged(w, before)
    })

    test.each(named(BROKEN))('古い解決の失敗（%s）は何も変えない', async (_name, broken) => {
      const w = createPlaybackWorld()
      await ERRORED_ORIGINS[2].setup(w)
      const settleOld = broken.hold(w, 'm')
      const old = w.coordinator.retry()
      await settle()
      await later.run(w)
      await settle()
      const before = observe(w)

      settleOld()
      await old
      await settle()

      expectUnchanged(w, before)
    })
  })

  describe.each(named([...ERRORED_ORIGINS, ...LAST_ITEM.filter((o) => o.status === 'errored')]))('cq-072 C5 C-05: %s の後の retry', (_name, origin) => {
    test('待ち中の startEpisode の後の古い失敗は何も変えない', async () => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      const settleOld = fetchRejected(API_FAILURES.unknown).hold(w, 'm')
      const old = w.coordinator.retry()
      await settle()
      w.saved.add('d')
      await w.coordinator.startEpisode('d')
      const before = observe(w)

      settleOld()
      await old
      await settle()

      expectUnchanged(w, before)
    })

    test('待ち中の startEpisode が勝つ', async () => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      const held = holdCached(w, 'm')
      const old = w.coordinator.retry()
      await settle()
      w.saved.add('d')
      await w.coordinator.startEpisode('d')
      const before = observe(w)

      held.succeed()
      await old

      expect(held.release).toHaveBeenCalledTimes(1)
      expectUnchanged(w, before)
    })
  })

  test.each(named([generating, fetchRejected(API_FAILURES.timeout), hasRejected[1]]))(
    'cq-072 C5 C-05: 古い retry の失敗（%s）の後も、後の開始は反映され、その回が終われば次へ進む',
    async (_name, broken) => {
      const w = createPlaybackWorld()
      await ERRORED_ORIGINS[2].setup(w)
      const settleOld = broken.hold(w, 'm')
      const old = w.coordinator.retry()
      await settle()
      const held = w.holdFetch('d')
      const newer = w.coordinator.startEpisode('d')
      await settle()

      settleOld()
      await old
      held.resolve({ ok: true, value: playable('d') })
      expect(await newer).toEqual({ ok: true })
      await beginPlayback(w)

      // さらに次の開始を待っている間の ended は自動を始めない。
      const next = w.holdFetch('e')
      const pending = w.coordinator.startEpisode('e')
      await settle()
      const starts = w.start.mock.calls.length
      await endPlayback(w)
      expect(w.start.mock.calls.length).toBe(starts)
      next.resolve({ ok: true, value: playable('e') })
      expect(await pending).toEqual({ ok: true })
      await beginPlayback(w)
      await endPlayback(w)

      expect(startedIds(w).slice(-3)).toEqual(['d', 'e', 't'])
    },
  )

  test('cq-072 C5 C-05: 2 つの retry が両方保留なら、先に決着した古い側は開始せず、後の側だけが開始する', async () => {
    const w = createPlaybackWorld()
    await ERRORED_ORIGINS[2].setup(w)
    const older = holdCached(w, 'm')
    const newer = holdCached(w, 'm')
    const first = w.coordinator.retry()
    const second = w.coordinator.retry()
    await settle()
    const starts = w.start.mock.calls.length

    older.succeed()
    await first
    expect(w.start.mock.calls.length).toBe(starts)
    expect(older.release).toHaveBeenCalledTimes(1)

    newer.succeed()
    await second
    expect(w.start.mock.calls.length).toBe(starts + 1)
    expect(newer.release).not.toHaveBeenCalled()
  })
})

// ===========================================================================
// addToQueue
// ===========================================================================
describe('cq-073 C1 C-06: 末尾に追加し、既にある id は無視する', () => {
  test.each(named(WITH_CURRENT))('cq-073 C1 C-06: %s で同じ id を 2 回追加しても並びは 1 回分', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)
    const calls = fetchCalls(w)

    expect(await w.coordinator.addToQueue(entry('h'))).toEqual({ ok: true })
    expect(await w.coordinator.addToQueue(entry('e'))).toEqual({ ok: true })
    expect(await w.coordinator.addToQueue(entry('h'))).toEqual({ ok: true })

    expect(upNextIds(w)).toEqual([...origin.waiting, 'h', 'e'])
    expect(fetchCalls(w)).toEqual(calls)
  })

  test('cq-073 C1 C-06: current・再生済み・待機の先頭と中ほどの id は、別の題で追加しても並びと題が変わらない', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'p', 'm', 't', 'c', 'h')
    await w.coordinator.skipToNext()
    const before = w.coordinator.queueView()
    const calls = fetchCalls(w)

    for (const id of ['m', 'p', 't', 'c']) {
      expect(await w.coordinator.addToQueue({ id, title: `again ${id}`, intro: 'again' })).toEqual({ ok: true })
    }

    expect(w.coordinator.queueView()).toEqual(before)
    expect(fetchCalls(w)).toEqual(calls)
  })
})

describe('cq-073 C2 C-07 / cq-073 C3 C-08: current が無い addToQueue は開始の結果を返し、失敗しても要素は残る', () => {
  describe.each(named(WITHOUT_CURRENT))('%s', (_name, origin) => {
    test.each(named(BROKEN))('cq-073 C2 C-07: %s の失敗は notice を返す', async (_broken, broken) => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      broken.arrange(w, 't')

      expect(await w.coordinator.addToQueue(entry('t'))).toEqual({ ok: false, notice: broken.notice })
    })

    test.each(named(BROKEN))('cq-073 C3 C-08: %s の失敗の後も追加した要素が残る', async (_broken, broken) => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      const waiting = upNextIds(w)
      broken.arrange(w, 't')

      await w.coordinator.addToQueue(entry('t'))

      expect(w.coordinator.upNext().slice(waiting.length)).toEqual([{ id: 't', title: 'Title t' }])
      expect(upNextIds(w)).toEqual([...waiting, 't'])
    })

    test('cq-073 C2 C-07: 失敗して残った id を追加し直しても開始し、その結果を返す', async () => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      generating.arrange(w, 't')
      expect(await w.coordinator.addToQueue(entry('t'))).toEqual({ ok: false, notice: 'not_playable' })
      expect(await w.coordinator.addToQueue(entry('t'))).toEqual({ ok: false, notice: 'not_playable' })

      w.catalog.clear()
      expect(await w.coordinator.addToQueue(entry('t'))).toEqual({ ok: true })

      expect(currentId(w)).toBe('t')
    })

    test('cq-073 C2 C-07: 対照 — 成功すればその回を開始して { ok: true }', async () => {
      const w = createPlaybackWorld()
      await origin.setup(w)

      expect(await w.coordinator.addToQueue(entry('t'))).toEqual({ ok: true })

      expect(startedIds(w).at(-1)).toBe('t')
      expect(currentId(w)).toBe('t')
    })
  })
})

// ===========================================================================
// playNext
// ===========================================================================
describe('cq-074 C1 C-09: current の直後に挿入する（同じ id は除いてから）', () => {
  describe.each(named(WITH_SESSION_EPISODE))('cq-074 C1 C-09: %s', (_name, origin) => {
    test.each<[string, string, string[]]>([
      ['待機の末尾の id', 'c', ['c', 't']],
      ['待機の先頭の id', 't', ['t', 'c']],
      ['新規の id', 'h', ['h', 't', 'c']],
    ])('%s', async (_case, id, expected) => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      const calls = fetchCalls(w)

      expect(await w.coordinator.playNext(entry(id))).toEqual({ ok: true })

      expect(upNextIds(w)).toEqual(expected)
      expect(fetchCalls(w)).toEqual(calls)
    })
  })

  test.each(named(WITH_CURRENT))('cq-074 C1 C-09: %s で新規の id を続けて挿入すると、current の直後に入る', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)
    const calls = fetchCalls(w)

    expect(await w.coordinator.playNext(entry('h'))).toEqual({ ok: true })
    expect(upNextIds(w)).toEqual(['h', ...origin.waiting])
    expect(await w.coordinator.playNext(entry('e'))).toEqual({ ok: true })

    expect(upNextIds(w)).toEqual(['e', 'h', ...origin.waiting])
    expect(fetchCalls(w)).toEqual(calls)
  })

  test('cq-074 C1 C-09: 待機の中ほどと末尾を順に直後へ移すと、ほかの並びは保たれる', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 't', 'c', 'p', 'e')

    await w.coordinator.playNext(entry('c'))
    expect(upNextIds(w)).toEqual(['c', 't', 'p', 'e'])
    await w.coordinator.playNext(entry('e'))
    expect(upNextIds(w)).toEqual(['e', 'c', 't', 'p'])
    await w.coordinator.playNext(entry('p'))
    expect(upNextIds(w)).toEqual(['p', 'e', 'c', 't'])
    expect(currentId(w)).toBe('m')
  })

  test('cq-074 C1 C-09: 再生済みの id は current の直後へ移る', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'p', 'm', 't', 'c')
    await w.coordinator.skipToNext()

    expect(await w.coordinator.playNext(entry('p'))).toEqual({ ok: true })

    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual(['p', 't', 'c'])
  })
})

describe('cq-074 C2 C-10: current が無い playNext は開始し結果を返す（要素は残る）', () => {
  describe.each(named(WITHOUT_CURRENT))('%s', (_name, origin) => {
    test.each(named(BROKEN))('cq-074 C2 C-10: %s の失敗は notice を返し、追加した要素が残る', async (_broken, broken) => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      const waiting = upNextIds(w)
      broken.arrange(w, 't')

      expect(await w.coordinator.playNext(entry('t'))).toEqual({ ok: false, notice: broken.notice })

      // current が無いときの挿入位置は条件に無いので、並びは比べない。
      expect([...upNextIds(w)].sort()).toEqual([...waiting, 't'].sort())
    })

    test('cq-074 C2 C-10: 失敗して残った id を指定し直しても開始し、その結果を返す', async () => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      generating.arrange(w, 't')
      expect(await w.coordinator.playNext(entry('t'))).toEqual({ ok: false, notice: 'not_playable' })
      expect(await w.coordinator.playNext(entry('t'))).toEqual({ ok: false, notice: 'not_playable' })

      w.catalog.clear()
      expect(await w.coordinator.playNext(entry('t'))).toEqual({ ok: true })

      expect(currentId(w)).toBe('t')
    })

    test('cq-074 C2 C-10: 対照 — 成功すればその回を開始して { ok: true }', async () => {
      const w = createPlaybackWorld()
      await origin.setup(w)

      expect(await w.coordinator.playNext(entry('t'))).toEqual({ ok: true })

      expect(startedIds(w).at(-1)).toBe('t')
      expect(currentId(w)).toBe('t')
    })
  })
})

describe('cq-074 C3 C-11: session の回の id の playNext は何もしない', () => {
  test.each(named([...WITH_SESSION_EPISODE, ...LAST_ITEM]))('cq-074 C3 C-11: %s', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)
    const sessionId = stateOf(w).id ?? ''
    expect(currentId(w)).toBe(sessionId)
    const before = observe(w)
    const calls = w.portCalls()
    const notified = w.notified.mock.calls.length

    expect(await w.coordinator.playNext({ id: sessionId, title: 'again', intro: 'again' })).toEqual({ ok: true })
    await settle()

    expectUnchanged(w, before)
    expect(w.portCalls()).toEqual(calls)
    expect(w.notified.mock.calls.length).toBe(notified)

    // 対照: 別の id は待機列を変えて通知する。
    await w.coordinator.playNext(entry('z'))
    expect(upNextIds(w)[0]).toBe('z')
    expect(w.notified.mock.calls.length).toBeGreaterThan(notified)
    await expectNextStartAdvances(w)
  })
})

describe('cq-074 C3 C-11: 開始の待ち中の session の回の playNext は、その開始を捨てない', () => {
  test.each(named(WITH_SESSION_EPISODE.filter((o) => o.status === 'playing' || o.status === 'paused')))(
    'cq-074 C3 C-11: %s',
    async (_name, origin) => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      const held = w.holdFetch('d')
      const pending = w.coordinator.startEpisode('d')
      await settle()

      expect(await w.coordinator.playNext(entry('m'))).toEqual({ ok: true })
      held.resolve({ ok: true, value: playable('d') })
      await pending

      expect(startedIds(w).at(-1)).toBe('d')
    },
  )
})

describe('cq-074 C3 C-11: 自動で解決中の、ended の回の playNext は何もしない', () => {
  test.each(named([ENDED_PENDING, ENDED_PENDING_LAST]))('cq-074 C3 C-11: %s', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)
    const before = observe(w)
    const notified = w.notified.mock.calls.length

    expect(await w.coordinator.playNext({ id: 'm', title: 'again', intro: 'again' })).toEqual({ ok: true })

    expectUnchanged(w, before)
    expect(w.notified.mock.calls.length).toBe(notified)
    expect(upNextIds(w)).toEqual(origin.waiting)
  })
})

// ===========================================================================
// removeFromQueue
// ===========================================================================

/** current 無しの m, c, t, f。 */
const fourWithoutCurrent = (w: PlaybackWorld): Promise<void> => failedAdd(w, 'm', 'c', 't', 'f')

describe('cq-075 C1 C-12: 指定の id を除き、残りの順と current を保つ', () => {
  test.each<[string, string[]]>([
    ['m', ['c', 't', 'f']],
    ['c', ['m', 't', 'f']],
    ['t', ['m', 'c', 'f']],
    ['f', ['m', 'c', 't']],
  ])('cq-075 C1 C-12: current 無しの m,c,t,f から %s を除く', async (id, expected) => {
    const w = createPlaybackWorld()
    await fourWithoutCurrent(w)

    w.coordinator.removeFromQueue(id)

    expect(upNextIds(w)).toEqual(expected)
    expect(w.coordinator.upNext().map((item) => item.title)).toEqual(expected.map((v) => `Title ${v}`))
    expect(w.coordinator.nowPlaying()).toBeNull()
  })

  test.each<[string, string[]]>([
    ['c', ['t', 'f', 'h']],
    ['f', ['c', 't', 'h']],
  ])('cq-075 C1 C-12: current ありの待機から %s を除く', async (id, expected) => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 'c', 't', 'f', 'h')

    w.coordinator.removeFromQueue(id)

    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual(expected)
  })

  test.each<[string, string[]]>([
    ['p', ['q', 'm', 'c', 't']],
    ['q', ['m', 'c', 't']],
  ])('cq-075 C1 C-12: 再生済みの %s を除いても current と残りの順は変わらない', async (id, rest) => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'p', 'q', 'm', 'c', 't')
    await w.coordinator.skipToNext()
    await w.coordinator.skipToNext()

    w.coordinator.removeFromQueue(id)
    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual(['c', 't'])

    // 残った先頭へ戻ると、再生済みを含めた並びが待機列に現れる。
    const first = id === 'p' ? 'q' : 'p'
    await w.coordinator.startEpisode(first)
    expect(upNextIds(w)).toEqual(id === 'p' ? ['m', 'c', 't'] : rest)
  })
})

describe('cq-075 C1 C-12: 待機列が空でも再生済みの回を除ける', () => {
  test('cq-075 C1 C-12: p, q を再生済みにして p を除く', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'p', 'q', 'm')
    await w.coordinator.skipToNext()
    await w.coordinator.skipToNext()

    w.coordinator.removeFromQueue('p')

    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual([])
    // 戻ると p は無く、追加し直すと末尾に現れる。
    await w.coordinator.startEpisode('q')
    await w.coordinator.addToQueue(entry('p'))
    expect(upNextIds(w)).toEqual(['m', 'p'])
  })
})

describe('cq-075 C2 C-13: session が idle でない間、current と session の回は消さない', () => {
  test.each(named([...WITH_SESSION_EPISODE, ...LAST_ITEM]))('cq-075 C2 C-13: %s', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)
    const sessionId = stateOf(w).id ?? ''
    const before = observe(w)

    w.coordinator.removeFromQueue(sessionId)

    expectUnchanged(w, before)
    expect(currentId(w)).toBe(sessionId)

    // 対照: ほかの id は消える。
    await w.coordinator.addToQueue(entry('z'))
    const waiting = upNextIds(w)
    w.coordinator.removeFromQueue('z')
    expect(upNextIds(w)).toEqual(waiting.filter((v) => v !== 'z'))
  })

  test.each<[string, string]>([
    ['ended の回', 'm'],
    ['解決中の current', 't'],
  ])('cq-075 C2 C-13: ended（自動の待ち中）は %s を消さない', async (_name, id) => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 't', 'c', 'h')
    w.holdFetch('t')
    await endPlayback(w)

    w.coordinator.removeFromQueue(id)
    w.coordinator.removeFromQueue('c')
    // 自動を捨てて戻すと、戻し先（ended の回）と解決中だった回の両方が並びに残っているかを読める。
    w.env.online = false
    await w.coordinator.startEpisode('d')

    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual(['t', 'h'])
  })

  test('cq-075 C2 C-13・cq-075 C3 C-14・cq-076 C2 C-16: 最後の回を自動で解決中は、ended の回も解決中の current も消さない', async () => {
    const w = createPlaybackWorld()
    await ENDED_PENDING_LAST.setup(w)

    w.coordinator.removeFromQueue('m')
    w.coordinator.removeFromQueue('t')
    w.coordinator.removeFromQueue('zz')
    w.coordinator.reorder(0, 0)
    // 自動を捨てて戻すと、両方が並びに残っているかを読める。
    w.env.online = false
    await w.coordinator.startEpisode('d')

    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual(['t'])
  })

  test('cq-075 C2 C-13: idle の current は消える', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 't', 'c')
    w.session.stop()

    w.coordinator.removeFromQueue('m')

    // idle の nowPlaying は null なので、current を末尾の c へ移してから m を開始する。m が残っていれば先頭へ戻って
    // t・c が後ろに並び、消えていれば c の次に入る。idle で current がある状態の追加の扱いはどの条件も定めないので、
    // addToQueue は使わない。
    await w.coordinator.startEpisode('c')
    await w.coordinator.startEpisode('m')
    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual([])
  })
})

describe('cq-075 C3 C-14: キューに無い id（2 回目の削除を含む）はキューを変えない', () => {
  test('cq-075 C3 C-14: current ありで、無い id と 2 回目の削除', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'p', 'm', 't', 'c', 'f')
    await w.coordinator.skipToNext()

    w.coordinator.removeFromQueue('zz')
    expect(upNextIds(w)).toEqual(['t', 'c', 'f'])
    w.coordinator.removeFromQueue('c')
    w.coordinator.removeFromQueue('c')

    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual(['t', 'f'])
    await w.coordinator.startEpisode('p')
    expect(upNextIds(w)).toEqual(['m', 't', 'f'])
  })

  test.each<[string, (w: PlaybackWorld) => Promise<void>]>([
    ['current 無し', fourWithoutCurrent],
    [
      'idle で current あり',
      async (w) => {
        await playingWithQueue(w, 'm', 'c', 't', 'f')
        w.session.stop()
      },
    ],
  ])('cq-075 C3 C-14: %s で、無い id と 2 回目の削除', async (_name, setup) => {
    const w = createPlaybackWorld()
    await setup(w)
    w.coordinator.removeFromQueue('t')
    const before = w.coordinator.upNext()

    w.coordinator.removeFromQueue('t')
    w.coordinator.removeFromQueue('zz')

    expect(w.coordinator.upNext()).toEqual(before)
  })
})

describe('cq-075 C3 C-14・cq-076 C2 C-16: current ありで待機列が空', () => {
  test.each(named([...LAST_ITEM]))('cq-075 C3 C-14・cq-076 C2 C-16: %s', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)

    w.coordinator.removeFromQueue('zz')
    w.coordinator.reorder(0, 0)
    w.coordinator.reorder(-1, 0)
    w.coordinator.reorder(0, 1)
    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual([])

    await w.coordinator.addToQueue(entry('h'))
    w.coordinator.removeFromQueue('h')
    w.coordinator.removeFromQueue('h')
    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual([])
  })
})

// ===========================================================================
// reorder
// ===========================================================================
describe('cq-076 C1 C-15: 待機列の中だけを並べ替える', () => {
  test('cq-076 C1 C-15: current 無しの m,c,t,f を並べ替える', async () => {
    const w = createPlaybackWorld()
    await fourWithoutCurrent(w)

    w.coordinator.reorder(0, 2)
    expect(upNextIds(w)).toEqual(['c', 'm', 't', 'f'])
    w.coordinator.reorder(3, 0)
    expect(upNextIds(w)).toEqual(['f', 'c', 'm', 't'])
    w.coordinator.reorder(1, 4)
    expect(upNextIds(w)).toEqual(['f', 'm', 't', 'c'])
    expect(w.coordinator.nowPlaying()).toBeNull()
  })

  test('cq-076 C1 C-15: current ありでは current と再生済みは動かない', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'p', 'q', 'm', 'c', 't', 'f')
    await w.coordinator.skipToNext()
    await w.coordinator.skipToNext()

    w.coordinator.reorder(0, 2)
    expect(upNextIds(w)).toEqual(['t', 'c', 'f'])
    w.coordinator.reorder(2, 0)
    expect(upNextIds(w)).toEqual(['f', 't', 'c'])
    expect(currentId(w)).toBe('m')

    await w.coordinator.startEpisode('p')
    expect(upNextIds(w)).toEqual(['q', 'm', 'f', 't', 'c'])
  })
})

const WAITING = 4
const INVALID_REORDER: ReadonlyArray<readonly [number, number]> = [
  [-1, 0],
  [WAITING, 0],
  [WAITING + 2, 1],
  [0.5, 3],
  [2.5, 0],
  [Number.NaN, 2],
  [Number.POSITIVE_INFINITY, 0],
  [Number.NEGATIVE_INFINITY, 4],
  [0, -1],
  [2, -2],
  [0, WAITING + 1],
  [1, WAITING + 3],
  [0, 2.5],
  [3, 0.5],
  [1, Number.NaN],
  [0, Number.POSITIVE_INFINITY],
  [2, Number.NEGATIVE_INFINITY],
]

const REORDER_BASES: ReadonlyArray<Origin> = [
  {
    name: 'current あり',
    setup: async (w) => {
      await playingWithQueue(w, 'p', 'h', 'm', 'c', 't', 'f')
      await w.coordinator.skipToNext()
    },
  },
  { name: 'current 無し', setup: fourWithoutCurrent },
]

describe('cq-076 C2 C-16: 範囲外・非整数・NaN の引数はキューを変えない', () => {
  describe.each(named(REORDER_BASES))('cq-076 C2 C-16: %s', (_name, base) => {
    test.each(INVALID_REORDER)('reorder(%s, %s)', async (from, toOffset) => {
      const w = createPlaybackWorld()
      await base.setup(w)
      const current = currentId(w)

      w.coordinator.reorder(from, toOffset)

      expect(upNextIds(w)).toEqual(['m', 'c', 't', 'f'])
      expect(currentId(w)).toBe(current)
      if (current === null) return
      // 再生済みの並びは、そこへ戻ると待機列に現れる。
      await w.coordinator.startEpisode('p')
      expect(upNextIds(w)).toEqual(['h', 'm', 'c', 't', 'f'])
    })
  })
})

describe('session の状態を問わないキュー操作', () => {
  const STATES: ReadonlyArray<Origin> = [
    ...WITH_SESSION_EPISODE,
    {
      name: 'ended（自動の待ち中）',
      setup: async (w) => {
        await playingWithQueue(w, 'g', 'm', 't', 'c')
        w.holdFetch('m')
        await endPlayback(w)
      },
    },
  ]

  test.each(named(STATES))(
    'cq-075 C1 C-12・cq-075 C3 C-14・cq-076 C1 C-15・cq-076 C2 C-16: %s',
    async (_name, origin) => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      await w.coordinator.addToQueue(entry('h'))
      expect(upNextIds(w)).toEqual(['t', 'c', 'h'])

      w.coordinator.removeFromQueue('zz')
      w.coordinator.reorder(-1, 0)
      w.coordinator.reorder(0, 4)
      w.coordinator.reorder(Number.NaN, 1)
      expect(upNextIds(w)).toEqual(['t', 'c', 'h'])

      w.coordinator.reorder(2, 0)
      expect(upNextIds(w)).toEqual(['h', 't', 'c'])
      w.coordinator.removeFromQueue('t')
      w.coordinator.removeFromQueue('t')
      expect(upNextIds(w)).toEqual(['h', 'c'])
    },
  )
})

// ===========================================================================
// skipToNext
// ===========================================================================
describe('cq-077 C1 C-17: 止める時点の位置を 1 回記録して送り、完聴は送らずに先頭を開始する', () => {
  const STOPPED_AT = 7_654_321

  test.each<[string, (w: PlaybackWorld) => void, number]>([
    [
      '再生中（直前の通知 7 秒・停止時点 9 秒）',
      (w) => {
        w.audio.fireTimeUpdate(7)
        w.audio.currentTime = 9
      },
      9,
    ],
    [
      '周期の記録の後の再生中',
      (w) => {
        w.audio.fireTimeUpdate(20)
        w.audio.currentTime = 23
      },
      23,
    ],
    [
      '周期の記録より巻き戻った再生中',
      (w) => {
        w.audio.fireTimeUpdate(30)
        w.audio.currentTime = 4
      },
      4,
    ],
    [
      '小数の位置の再生中',
      (w) => {
        w.audio.currentTime = 9.25
      },
      9.25,
    ],
    [
      '末尾の間際の再生中',
      (w) => {
        w.audio.currentTime = 99
      },
      99,
    ],
    [
      '一時停止中に seek した後',
      (w) => {
        w.audio.currentTime = 12
        w.session.pause()
        w.session.seek(33)
      },
      33,
    ],
  ])('cq-077 C1 C-17: %s', async (_name, move, position) => {
    const w = createPlaybackWorld({ realOutbox: true })
    await playingWithQueue(w, 'm', 't', 'c')
    move(w)
    await new Promise((resolve) => setTimeout(resolve, 0))
    w.env.now = STOPPED_AT
    w.write.mockClear()
    w.flush.mockClear()
    w.updatePosition.mockClear()

    expect(await w.coordinator.skipToNext()).toEqual({ ok: true })
    await new Promise((resolve) => setTimeout(resolve, 0)) // 送信を timer に遅らせる実装も流し切る

    expect(w.write.mock.calls).toEqual([[USER, 'm', { positionSeconds: position, recordedAt: STOPPED_AT, synced: false }]])
    expect(w.flush).toHaveBeenCalledTimes(1)
    expect(w.updatePosition.mock.calls).toEqual([['m', position, STOPPED_AT]])
    expect(w.markCompleted).not.toHaveBeenCalled()
    expect(startedIds(w)).toEqual(['m', 't'])
    expect(currentId(w)).toBe('t')
    expect(upNextIds(w)).toEqual(['c'])
  })
})

describe('cq-077 C2 C-18: 先頭が開始前に再生できなければ notice を返し、キューも今の再生も変えない', () => {
  async function refused(setup: (w: PlaybackWorld) => Promise<void>, broken: Broken): Promise<void> {
    const w = createPlaybackWorld()
    await setup(w)
    expect(upNextIds(w)).toEqual(['t', 'c'])
    broken.arrange(w, 't')
    const state = w.session.state()
    const calls = w.portCalls()

    expect(await w.coordinator.skipToNext()).toEqual({ ok: false, notice: broken.notice })
    await settle()

    expect(w.session.state()).toBe(state)
    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual(['t', 'c'])
    const { start, fail, write, flush, markCompleted } = w.portCalls()
    expect({ start, fail, write, flush, markCompleted }).toEqual({
      start: calls.start,
      fail: calls.fail,
      write: calls.write,
      flush: calls.flush,
      markCompleted: calls.markCompleted,
    })

    heal(w)
    await expectAutoContinues(w, 'm', 't')
  }

  test.each(named(BROKEN))('cq-077 C2 C-18: 再生中の次へ送りが %s', async (_name, broken) => {
    await refused(WITH_SESSION_EPISODE[0].setup, broken)
  })

  describe.each(named(WITH_SESSION_EPISODE.slice(1)))('cq-077 C2 C-18: %s', (_name, origin) => {
    test.each(named(ONE_PER_NOTICE))('次へ送りが %s', async (_broken, broken) => {
      await refused(origin.setup, broken)
    })
  })

  test('cq-077 C2 C-18: 続けて失敗すると毎回その回の notice を返し、直った後は開始する。再生済みの並びも変えない', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'p', 'm', 't', 'c')
    await w.coordinator.skipToNext()

    w.env.online = false
    expect(await w.coordinator.skipToNext()).toEqual({ ok: false, notice: 'offline_uncached' })
    w.env.online = true
    generating.arrange(w, 't')
    expect(await w.coordinator.skipToNext()).toEqual({ ok: false, notice: 'not_playable' })
    w.fetchFailures.set('t', API_FAILURES.unknown)
    expect(await w.coordinator.skipToNext()).toEqual({ ok: false, notice: 'fetch_failed' })
    await w.coordinator.startEpisode('p')
    expect(upNextIds(w)).toEqual(['m', 't', 'c'])

    w.fetchFailures.clear()
    w.catalog.clear()
    expect(await w.coordinator.skipToNext()).toEqual({ ok: true })
    expect(startedIds(w).at(-1)).toBe('m')
  })

  // 自動の待ち中は、戻した後の今の再生（ended の回）と待機列を見る。
  test.each(named(ONE_PER_NOTICE))('cq-077 C2 C-18: ended（自動の待ち中）の次へ送りが %s', async (_name, broken) => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 't', 'c')
    w.holdFetch('t')
    await endPlayback(w)
    const state = w.session.state()
    broken.arrange(w, 't')

    expect(await w.coordinator.skipToNext()).toEqual({ ok: false, notice: broken.notice })

    expect(w.session.state()).toBe(state)
    expect(currentId(w)).toBe('m')
    expect(upNextIds(w)).toEqual(['t', 'c'])
    expect(w.fail).not.toHaveBeenCalled()

    heal(w)
    await expectAutoContinues(w, 'm', 't')
  })
})

describe('cq-077 C3 C-19: 待機列が空なら { ok: true } で何もしない', () => {
  const EMPTY_WAITING: ReadonlyArray<Origin> = [
    { name: '空のキュー', setup: () => Promise.resolve() },
    {
      name: '主体離脱の停止の後',
      setup: async (w) => {
        await playingWithQueue(w, 'a', 'g')
        w.coordinator.stopForSubjectLeave()
      },
    },
    { name: '最後の回を再生中', setup: (w) => playingWithQueue(w, 'm') },
    {
      name: '最後の回を一時停止中',
      setup: async (w) => {
        await playingWithQueue(w, 'm')
        w.audio.fireTimeUpdate(6)
        w.session.pause()
        w.session.seek(8)
      },
    },
    {
      name: '最後の回を読み込み中',
      setup: async (w) => {
        await w.coordinator.startEpisode('m')
      },
    },
    {
      name: '最後の回が errored',
      setup: async (w) => {
        await playingWithQueue(w, 'm')
        w.audio.fireError()
      },
    },
    { name: '最後の回が ended', setup: endedLast.setup },
    {
      name: '再生済みの後の最後の回を再生中',
      setup: async (w) => {
        await playingWithQueue(w, 'p', 'm')
        await w.coordinator.skipToNext()
        await beginPlayback(w)
      },
    },
  ]

  test.each(named(EMPTY_WAITING))('cq-077 C3 C-19: %s', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)
    expect(upNextIds(w)).toEqual([])
    const before = { state: w.session.state(), queue: w.coordinator.queueView(), calls: w.portCalls() }

    expect(await w.coordinator.skipToNext()).toEqual({ ok: true })
    await settle()

    expect(w.session.state()).toBe(before.state)
    expect(w.coordinator.queueView()).toEqual(before.queue)
    expect(w.portCalls()).toEqual(before.calls)
    await expectNextStartAdvances(w)
  })
})

describe('cq-077 C3 C-19: 待機列が空の次へ送りは、待ち中の開始を捨てない', () => {
  test.each<[string, (w: PlaybackWorld) => Promise<() => Promise<unknown>>, string]>([
    [
      '空のキューの startEpisode',
      async (w) => {
        const held = w.holdFetch('d')
        const pending = w.coordinator.startEpisode('d')
        await settle()
        return () => {
          held.resolve({ ok: true, value: playable('d') })
          return pending
        }
      },
      'd',
    ],
    [
      '最後の回の retry',
      async (w) => {
        await playingWithQueue(w, 'm')
        w.audio.fireError()
        const held = w.holdFetch('m')
        const pending = w.coordinator.retry()
        await settle()
        return () => {
          held.resolve({ ok: true, value: playable('m', { audioUrl: 'u-retried' }) })
          return pending
        }
      },
      'm',
    ],
  ])('cq-077 C3 C-19: %s', async (_name, begin, expected) => {
    const w = createPlaybackWorld()
    const finish = await begin(w)
    const starts = w.start.mock.calls.length

    expect(await w.coordinator.skipToNext()).toEqual({ ok: true })
    await finish()

    expect(w.start.mock.calls.length).toBe(starts + 1)
    expect(startedIds(w).at(-1)).toBe(expected)
  })
})

describe('cq-077 C6 C-20: 次へ送りの待ち中の後発の開始・停止が勝つ', () => {
  const BASES: ReadonlyArray<Origin> = WITH_SESSION_EPISODE
  const LATER: ReadonlyArray<{ readonly name: string; run(w: PlaybackWorld): Promise<void> }> = [
    {
      name: 'startEpisode',
      run: async (w) => {
        w.saved.add('d')
        expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
      },
    },
    {
      name: '失敗する startEpisode',
      run: async (w) => {
        w.saved.add('d')
        w.nullGets.add('d')
        expect(await w.coordinator.startEpisode('d')).toEqual({ ok: false, notice: 'fetch_failed' })
      },
    },
    {
      name: '保留中の startEpisode',
      run: (w) => {
        w.holdFetch('d')
        void w.coordinator.startEpisode('d')
        return Promise.resolve()
      },
    },
    {
      name: '2 回目の skipToNext',
      run: (w) => {
        w.holdFetch('t')
        void w.coordinator.skipToNext()
        return Promise.resolve()
      },
    },
    {
      name: 'stopForSubjectLeave',
      run: (w) => Promise.resolve(w.coordinator.stopForSubjectLeave()),
    },
    laterPlaying,
  ]

  describe.each(named(BASES))('cq-077 C6 C-20: %s', (_base, base) => {
    describe.each(named(LATER))('%s', (_later, later) => {
      test('古い解決は開始せず、音源を 1 回解放する', async () => {
        const w = createPlaybackWorld()
        await base.setup(w)
        const held = holdCached(w, 't')
        const old = w.coordinator.skipToNext()
        await settle()
        await later.run(w)
        await settle()
        const before = observe(w)

        held.succeed()
        await old
        await settle()

        expect(held.release).toHaveBeenCalledTimes(1)
        expectUnchanged(w, before)
      })

      test.each(named(ONE_PER_NOTICE.concat(hasRejected[0])))('古い解決の失敗（%s）は何も変えない', async (_name, broken) => {
        const w = createPlaybackWorld()
        await base.setup(w)
        const settleOld = broken.hold(w, 't')
        const old = w.coordinator.skipToNext()
        await settle()
        await later.run(w)
        await settle()
        const before = observe(w)

        settleOld()
        await old
        await settle()

        expectUnchanged(w, before)
      })
    })
  })

  test.each(named([generating, fetchRejected(API_FAILURES.forbidden), hasRejected[2]]))(
    'cq-077 C6 C-20: 後の開始の待ち中に古い失敗（%s）が決着しても、後の開始と自動送りは妨げられない',
    async (_name, broken) => {
      const w = createPlaybackWorld()
      await playingWithQueue(w, 'm', 't')
      const settleOld = broken.hold(w, 't')
      const old = w.coordinator.skipToNext()
      await settle()

      await expectNewerStillPending(w, settleOld, old)
    },
  )

  test('cq-077 C6 C-20: 後の開始の待ち中に古い成功が決着しても、後の開始と自動送りは妨げられない', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 't')
    const held = holdCached(w, 't')
    const old = w.coordinator.skipToNext()
    await settle()

    await expectNewerStillPending(w, held.succeed, old)
    expect(held.release).toHaveBeenCalledTimes(1)
  })

  test('cq-077 C6 C-20: errored の次へ送りの待ち中の retry が勝つ', async () => {
    const w = createPlaybackWorld()
    await WITH_SESSION_EPISODE[4].setup(w)
    const held = holdCached(w, 't')
    const old = w.coordinator.skipToNext()
    await settle()
    w.saved.add('m')
    await w.coordinator.retry()
    const before = observe(w)

    held.succeed()
    await old

    expect(held.release).toHaveBeenCalledTimes(1)
    expectUnchanged(w, before)
  })
})

// ===========================================================================
// command の戻り値
// ===========================================================================
describe('playback:ctr-01-b C-21: retry の解決値は undefined', () => {
  test.each(named(RETRY_REFUSED))('playback:ctr-01-b C-21: 受け付けない %s', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)

    expect(await w.coordinator.retry()).toBeUndefined()
  })

  test('playback:ctr-01-b C-21: 再試行の成功', async () => {
    const w = createPlaybackWorld()
    await ERRORED_ORIGINS[2].setup(w)

    expect(await w.coordinator.retry()).toBeUndefined()

    expect(stateOf(w)).toEqual({ status: 'loading', id: 'm' })
  })

  test.each(named(BROKEN))('playback:ctr-01-b C-21: 再失敗 %s', async (_name, broken) => {
    const w = createPlaybackWorld()
    await ERRORED_ORIGINS[2].setup(w)
    broken.arrange(w, 'm')

    expect(await w.coordinator.retry()).toBeUndefined()
  })

  test.each(named(ONE_PER_NOTICE))('playback:ctr-01-b C-21: 世代が変わった後の失敗 %s', async (_name, broken) => {
    const w = createPlaybackWorld()
    await ERRORED_ORIGINS[2].setup(w)
    const settleOld = broken.hold(w, 'm')
    const old = w.coordinator.retry()
    await settle()
    w.coordinator.stopForSubjectLeave()

    settleOld()

    expect(await old).toBeUndefined()
  })

  test.each(named(LAST_ITEM.filter((o) => o.status === 'errored')))('playback:ctr-01-b C-21: %s の再失敗と再成功', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)
    w.fetchFailures.set('m', API_FAILURES.conflict)
    expect(await w.coordinator.retry()).toBeUndefined()
    w.fetchFailures.delete('m')

    expect(await w.coordinator.retry()).toBeUndefined()

    expect(stateOf(w)).toEqual({ status: 'loading', id: 'm' })
  })

  test('playback:ctr-01-b C-21: 世代が変わった後の成功', async () => {
    const w = createPlaybackWorld()
    await ERRORED_ORIGINS[2].setup(w)
    const held = holdCached(w, 'm')
    const old = w.coordinator.retry()
    await settle()
    w.coordinator.stopForSubjectLeave()

    held.succeed()

    expect(await old).toBeUndefined()
  })
})

describe('playback:ctr-01-c C-22: removeFromQueue・reorder・stopForSubjectLeave の戻り値は undefined', () => {
  const STATES: ReadonlyArray<Origin> = WITH_CURRENT

  test.each(named(STATES))('playback:ctr-01-c C-22: 禁止された削除（%s の session の回と current）', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)
    const sessionId = stateOf(w).id ?? ''
    // 自動の待ち中だけ current（解決中の t）が session の回と違う。
    const current = currentId(w) ?? 't'

    expect(w.coordinator.removeFromQueue(sessionId)).toBeUndefined()
    expect(w.coordinator.removeFromQueue(current)).toBeUndefined()
  })

  test.each(named(REORDER_BASES))('playback:ctr-01-c C-22: 成功と無い id の削除・有効な並べ替え（%s）', async (_name, base) => {
    const w = createPlaybackWorld()
    await base.setup(w)

    expect(w.coordinator.reorder(0, 2)).toBeUndefined()
    expect(w.coordinator.reorder(1, 1)).toBeUndefined()
    expect(w.coordinator.removeFromQueue('c')).toBeUndefined()
    expect(w.coordinator.removeFromQueue('c')).toBeUndefined()
    expect(w.coordinator.removeFromQueue('zz')).toBeUndefined()
    expect(upNextIds(w)).toEqual(['m', 't', 'f'])
  })

  describe.each(named(REORDER_BASES))('playback:ctr-01-c C-22: 無効な並べ替え（%s）', (_name, base) => {
    test.each(INVALID_REORDER)('reorder(%s, %s)', async (from, toOffset) => {
      const w = createPlaybackWorld()
      await base.setup(w)

      expect(w.coordinator.reorder(from, toOffset)).toBeUndefined()
    })
  })

  test.each(named([...STATES, ...WITHOUT_CURRENT]))('playback:ctr-01-c C-22: 停止（%s）', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)

    expect(w.coordinator.stopForSubjectLeave()).toBeUndefined()
    expect(w.coordinator.stopForSubjectLeave()).toBeUndefined()
  })
})

describe('playback:ctr-01-e C-23: chooseResume の戻り値は undefined', () => {
  /** 位置 100 で一時停止し、別の端末の位置 500 を控える。 */
  async function pausedWithRemote(w: PlaybackWorld): Promise<void> {
    await w.coordinator.startEpisode('m')
    await beginPlayback(w, 600)
    w.audio.fireTimeUpdate(100)
    w.session.pause()
    w.advice.set('m', { positionSeconds: 500, recordedAt: T1 })
  }

  test.each(['remote', 'local'] as const)('playback:ctr-01-e C-23: choose の後の %s と、2 回目の呼出', async (choice) => {
    const w = createPlaybackWorld()
    await pausedWithRemote(w)
    expect(w.coordinator.requestResume().kind).toBe('choose')

    expect(w.coordinator.chooseResume(choice)).toBeUndefined()

    // 対照: 選択は有効で、再生に移っている。
    expect(stateOf(w)).toEqual({ status: 'playing', id: 'm' })
    expect(w.coordinator.chooseResume(choice)).toBeUndefined()
  })

  test.each<[string, (w: PlaybackWorld) => Promise<void>]>([
    ['何も開始していない', () => Promise.resolve()],
    ['尋ねていない paused', pausedWithRemote],
    [
      '確認が閉じた後',
      async (w) => {
        await pausedWithRemote(w)
        w.coordinator.requestResume()
        await w.session.play()
      },
    ],
  ])('playback:ctr-01-e C-23: 保留が無い（%s）', async (_name, setup) => {
    const w = createPlaybackWorld()
    await setup(w)

    expect(w.coordinator.chooseResume('remote')).toBeUndefined()
    expect(w.coordinator.chooseResume('local')).toBeUndefined()
  })
})

// ===========================================================================
// 状態の全部で流す（条件の本文が状態を限らない行）
// ===========================================================================
describe('cq-071 C5 C-01: どの状態から開始しても、速度は defaultSpeed()', () => {
  /** 前の回の速度を変えられる状態では 2.0 にし、既定を 1.5 にしてから command を起こす。 */
  async function startsAtDefault(origin: SessionOrigin, command: (w: PlaybackWorld) => Promise<unknown>): Promise<void> {
    const w = createPlaybackWorld()
    await origin.setup(w)
    w.session.setSpeed(2.0)
    heal(w)
    w.env.speed = 1.5
    w.start.mockClear()

    await command(w)
    await settle()

    expect(w.start.mock.calls.map((call) => call[2])).toEqual([1.5])
    expect(w.coordinator.playbackView().speed).toBe(1.5)
    await beginPlayback(w)
    expect(w.coordinator.playbackView()).toMatchObject({ status: 'playing', speed: 1.5 })
  }

  test.each(named(ALL_STATES))('cq-071 C5 C-01: %s の startEpisode', async (_name, origin) => {
    await startsAtDefault(origin, (w) => w.coordinator.startEpisode('z'))
  })

  test.each(named(WITH_CURRENT.filter((o) => o.status === 'errored')))('cq-071 C5 C-01: %s の retry', async (_name, origin) => {
    await startsAtDefault(origin, (w) => w.coordinator.retry())
  })

  test.each(named(WITHOUT_CURRENT))('cq-071 C5 C-01: %s の addToQueue', async (_name, origin) => {
    await startsAtDefault(origin, (w) => w.coordinator.addToQueue(entry('z')))
  })

  test.each(named(WITHOUT_CURRENT))('cq-071 C5 C-01: %s の playNext', async (_name, origin) => {
    await startsAtDefault(origin, (w) => w.coordinator.playNext(entry('z')))
  })

  test.each(named(SKIPPABLE))('cq-071 C5 C-01: %s の skipToNext', async (_name, origin) => {
    await startsAtDefault(origin, (w) => w.coordinator.skipToNext())
  })
})

describe('cq-071 C8 C-02: 空きから始めた addToQueue・playNext と、最後の回の自動送りが古くなった', () => {
  const COMMANDS: ReadonlyArray<{ readonly name: string; readonly run: (w: PlaybackWorld, id: string) => Promise<StartResult> }> = [
    { name: 'addToQueue', run: (w, id) => w.coordinator.addToQueue(entry(id)) },
    { name: 'playNext', run: (w, id) => w.coordinator.playNext(entry(id)) },
  ]

  describe.each(named(WITHOUT_CURRENT))('cq-071 C8 C-02: %s', (_name, origin) => {
    describe.each(named(COMMANDS))('%s', (_command, command) => {
      test.each(named(ONE_PER_NOTICE))('古い失敗（%s）は { ok: true } で何も変えない', async (_broken, broken) => {
        const w = createPlaybackWorld()
        await origin.setup(w)
        heal(w)
        const settleOld = broken.hold(w, 'b')
        const old = command.run(w, 'b')
        await settle()
        w.saved.add('d')
        expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
        const before = observe(w)

        settleOld()

        expect(await old).toEqual({ ok: true })
        await settle()
        expectUnchanged(w, before)
      })

      test('古い成功は { ok: true } で、音源を 1 回解放するだけ', async () => {
        const w = createPlaybackWorld()
        await origin.setup(w)
        heal(w)
        const held = holdCached(w, 'b')
        const old = command.run(w, 'b')
        await settle()
        w.saved.add('d')
        expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
        const before = observe(w)

        held.succeed()

        expect(await old).toEqual({ ok: true })
        await settle()
        expect(held.release).toHaveBeenCalledTimes(1)
        expectUnchanged(w, before)
      })
    })
  })

  test.each(named(ONE_PER_NOTICE.concat(hasRejected[0])))('cq-071 C8 C-02: 最後の回の古い自動の失敗（%s）は何も変えない', async (_name, broken) => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 'b')
    const settleOld = broken.hold(w, 'b')
    await endPlayback(w)
    w.saved.add('d')
    expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
    const before = observe(w)

    settleOld()
    await settle()

    expectUnchanged(w, before)
  })

  test('cq-071 C8 C-02: 最後の回の古い自動の成功は音源を 1 回解放するだけ', async () => {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'm', 'b')
    const held = holdCached(w, 'b')
    await endPlayback(w)
    w.saved.add('d')
    expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
    const before = observe(w)

    held.succeed()
    await settle()

    expect(held.release).toHaveBeenCalledTimes(1)
    expectUnchanged(w, before)
  })
})

describe('cq-075 C1 C-12・cq-076 C1 C-15・cq-076 C2 C-16: どの状態でも、再生済みの回は除けて、並べ替えでは動かない', () => {
  /** p を再生済みにしてから状態を作る。 */
  async function withPlayed(origin: SessionOrigin): Promise<PlaybackWorld> {
    const w = createPlaybackWorld()
    await playingWithQueue(w, 'p')
    await origin.setup(w)
    return w
  }

  test.each(named(WITH_CURRENT))('cq-075 C1 C-12: %s で再生済みの p を除いても、current と待機列は変わらない', async (_name, origin) => {
    const w = await withPlayed(origin)
    const current = currentId(w)

    w.coordinator.removeFromQueue('p')

    expect(currentId(w)).toBe(current)
    expect(upNextIds(w)).toEqual(origin.waiting)
    // 除いた回は、追加し直すと末尾に現れる。
    await w.coordinator.addToQueue(entry('p'))
    expect(upNextIds(w)).toEqual([...origin.waiting, 'p'])
  })

  test.each(named(WITH_CURRENT))('cq-076 C1 C-15・cq-076 C2 C-16: %s の並べ替えは、再生済みの p を動かさない', async (_name, origin) => {
    const w = await withPlayed(origin)
    // 待機列が空の状態で呼ぶ無効な並べ替え。再生済みを落とせば、最後の追加で p が末尾に現れる。
    w.coordinator.reorder(-1, 0)
    await w.coordinator.addToQueue(entry('h'))
    await w.coordinator.addToQueue(entry('e'))
    const waiting = upNextIds(w)
    const current = currentId(w)

    w.coordinator.reorder(waiting.length - 1, 0)
    const moved = ['e', ...waiting.slice(0, -1)]
    expect(upNextIds(w)).toEqual(moved)
    w.coordinator.reorder(-1, 0)

    expect(upNextIds(w)).toEqual(moved)
    expect(currentId(w)).toBe(current)
    // p が残っていれば追加は無視される。
    await w.coordinator.addToQueue(entry('p'))
    expect(upNextIds(w)).toEqual(moved)
  })
})

describe('cq-077 C1 C-17: どの状態からでも、次へ送りは待機列の先頭を開始し、完聴を送らない', () => {
  test.each(named(SKIPPABLE))('cq-077 C1 C-17: %s', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)
    heal(w)
    const { head, rest } = skipTarget(origin)
    const completed = w.markCompleted.mock.calls.length

    expect(await w.coordinator.skipToNext()).toEqual({ ok: true })
    await settle()

    expect(startedIds(w).at(-1)).toBe(head)
    expect(currentId(w)).toBe(head)
    expect(upNextIds(w)).toEqual(rest)
    expect(w.markCompleted.mock.calls.length).toBe(completed)
  })
})

describe('cq-077 C2 C-18: どの状態からでも、次へ送りの失敗は notice を返し、今の再生と待機列を変えない', () => {
  describe.each(named(SKIPPABLE))('cq-077 C2 C-18: %s', (_name, origin) => {
    test.each(named(ONE_PER_NOTICE))('次へ送りが %s', async (_broken, broken) => {
      const w = createPlaybackWorld()
      await origin.setup(w)
      heal(w)
      const { head, rest } = skipTarget(origin)
      const current = isAutoPending(origin) ? 'm' : currentId(w)
      const state = w.session.state()
      broken.arrange(w, head)

      expect(await w.coordinator.skipToNext()).toEqual({ ok: false, notice: broken.notice })
      await settle()

      expect(w.session.state()).toBe(state)
      expect(currentId(w)).toBe(current)
      expect(upNextIds(w)).toEqual([head, ...rest])
    })
  })
})

describe('cq-077 C6 C-20: 空きと自動の待ち中から始めた次へ送りも、後発の開始・停止が勝つ', () => {
  const LATER: ReadonlyArray<{ readonly name: string; readonly run: (w: PlaybackWorld) => Promise<void> }> = [
    {
      name: 'startEpisode',
      run: async (w) => {
        w.saved.add('d')
        expect(await w.coordinator.startEpisode('d')).toEqual({ ok: true })
      },
    },
    { name: 'stopForSubjectLeave', run: (w) => Promise.resolve(w.coordinator.stopForSubjectLeave()) },
  ]

  describe.each(named(SKIPPABLE.filter((o) => o.status === 'idle' || isAutoPending(o))))('cq-077 C6 C-20: %s', (_name, origin) => {
    describe.each(named(LATER))('%s', (_later, later) => {
      test('古い解決は開始せず、音源を 1 回解放する', async () => {
        const w = createPlaybackWorld()
        await origin.setup(w)
        heal(w)
        const held = holdCached(w, skipTarget(origin).head)
        const old = w.coordinator.skipToNext()
        await settle()
        await later.run(w)
        await settle()
        const before = observe(w)

        held.succeed()
        await old
        await settle()

        expect(held.release).toHaveBeenCalledTimes(1)
        expectUnchanged(w, before)
      })

      test.each(named(ONE_PER_NOTICE))('古い解決の失敗（%s）は何も変えない', async (_broken, broken) => {
        const w = createPlaybackWorld()
        await origin.setup(w)
        heal(w)
        const settleOld = broken.hold(w, skipTarget(origin).head)
        const old = w.coordinator.skipToNext()
        await settle()
        await later.run(w)
        await settle()
        const before = observe(w)

        settleOld()
        await old
        await settle()

        expectUnchanged(w, before)
      })
    })
  })
})

describe('playback:ctr-01-b C-21: 世代が変わった retry の解決値も undefined', () => {
  test.each(named(WITH_CURRENT.filter((o) => o.status === 'errored')))('playback:ctr-01-b C-21: %s の古い失敗と古い成功', async (_name, origin) => {
    for (const outcome of ['失敗', '成功'] as const) {
      const w = createPlaybackWorld()
      await origin.setup(w)
      heal(w)
      const held = outcome === '成功' ? holdCached(w, 'm') : undefined
      const settleOld = held?.succeed ?? fetchRejected(API_FAILURES.timeout).hold(w, 'm')
      const old = w.coordinator.retry()
      await settle()
      w.coordinator.stopForSubjectLeave()

      settleOld()

      expect(await old).toBeUndefined()
    }
  })
})

describe('playback:ctr-01-c C-22・playback:ctr-01-e C-23: どの状態でも、void の command の戻り値は undefined', () => {
  test.each(named(ALL_STATES))('playback:ctr-01-c C-22: %s の削除と並べ替え', async (_name, origin) => {
    const w = createPlaybackWorld()
    await origin.setup(w)

    expect(w.coordinator.removeFromQueue('zz')).toBeUndefined()
    expect(w.coordinator.reorder(-1, 0)).toBeUndefined()
    expect(w.coordinator.reorder(0, 0)).toBeUndefined()
    await w.coordinator.addToQueue(entry('h'))
    await w.coordinator.addToQueue(entry('e'))
    expect(w.coordinator.reorder(upNextIds(w).length - 1, 0)).toBeUndefined()
    expect(w.coordinator.removeFromQueue('e')).toBeUndefined()
  })

  // 待機列が空の状態で呼んだ並べ替えと削除は、上の追加の後ではなく追加の前で見る。
  test.each(named(ALL_STATES))('playback:ctr-01-c C-22: %s の最初の呼出が並べ替え・削除のとき', async (_name, origin) => {
    for (const call of [(w: PlaybackWorld) => w.coordinator.reorder(0, 0), (w: PlaybackWorld) => w.coordinator.removeFromQueue('zz')]) {
      const w = createPlaybackWorld()
      await origin.setup(w)

      expect(call(w)).toBeUndefined()
    }
  })

  test.each(named(ALL_STATES))('playback:ctr-01-e C-23: %s の chooseResume', async (_name, origin) => {
    for (const choice of ['remote', 'local'] as const) {
      const w = createPlaybackWorld()
      await origin.setup(w)

      expect(w.coordinator.chooseResume(choice)).toBeUndefined()
    }
  })
})
