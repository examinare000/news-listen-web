// @vitest-environment node
// Playback の 5 query は、失敗を含むどの状態でも書かない（web-slice-oracle-10 の Q-18。playback:ctr-03-queries・web-check-07）。
// deps の全部の method を 1 本の記録に残し、5 query の直前で区切って、読み以外の呼出が 0 件であることを見る。
// 「読みでないものは全部書込み」と数えるので、port に method が増えても既定で書込みになる。
// 端末の記録と控えが無い回と、有る回の両方で呼ぶ（「有るときだけ書く」「無いときだけ書く」の両方を落とす）。
// 状態とキューの不変は、公開の query の値（足す前の 1 回、呼んだ順を逆にした 2 回、手書きの期待値）で比べる。
// queue・世代・再開の確認の保留は port に現れないので、呼んだ後に全部の経路で同じ操作を続け、
// query を呼ばなかった同じ経路の続きと一致することで見る（続きの中身の規則は固定しない）。
// 状態へは公開の command と音声要素の事象で到達させる。通知の途中（現在値の無い時点を含む）も到達状態に数え、
// 購読の中から呼ぶ。
//
// 検出しない形（条件の本文の外か、観測できないもの）:
// - query が Coordinator の listener を呼ぶ形（ctr-03 の本文は状態と書く port を挙げ、通知を挙げない）。
// - query が購読者の集合を変えても、先に足した購読者へ通知が 1 回以上届く形（届いたかだけを見て、回数と順は固定しない）。
// - query が session.subscribe を呼ぶ形（購読の登録は状態も書く port も変えない読みの側に数えた）。
// - 読みの呼出（offline.get・has・list・usage、episodes.fetch、各 read・pending）の回数と順。
// - 同じ query を何度も呼んで初めて書く形（区切った中で呼ぶのは 1 経路につき 3 回まで）と、ここに無い引数の savedPosition でだけ書く形。
// - 通知の中の query が、後の事象まで遅らせて書く形（呼んでいる間の書込みと、続きの一致だけを見る）。
// - deps を通らない副作用（module の変数・localStorage の直接の参照）。
// - タイマーでも microtask でもない事象（実時間の I/O）を待ってから書く形。
// - ここに無い経路（例: 接続が無いままの再生中、複数の状態・待ちの組み合わせ）でだけ書く形。
//
// 分類の理由: APP の coordinator・session・resumeAdvisor と tests/helpers の道具だけを値で import する unit。
// tests/helpers/playbackWorld の世界は Reporter を外へ出さず、reset の呼出を記録できないので、deps はここで組む。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Episode, PlayableEpisode } from '@/lib/catalog/domain/episode'
import { createPlaybackCoordinator } from '@/lib/playback/application/coordinator'
import type {
  PlaybackCoordinator,
  PlaybackCoordinatorDeps,
  PlaybackQueries,
} from '@/lib/playback/application/coordinator'
import type {
  EpisodeSource,
  LocalPositionStore,
  OfflineLibrary,
  StoredPosition,
} from '@/lib/playback/application/ports'
import type { PositionReporter } from '@/lib/playback/application/positionReporter'
import type { NowPlaying } from '@/lib/playback/application/readModels'
import { createResumeAdvisor } from '@/lib/playback/application/resumeAdvisor'
import { createPlaybackSession } from '@/lib/playback/application/session'
import type { PlaybackErrorReason, PlaybackSpeed } from '@/lib/playback/domain/session'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'
import { MockAudio } from '../helpers/mockAudio'
import { entry, playable, settle, T0, T1, USER } from '../helpers/playbackWorld'

const DURATION = 600
/**
 * 端末の記録と控えを回ごとに置く。控えの位置は記録より先・後・同じ、時刻は新しい・古い・無しを混ぜる
 * （片方の向きのときだけ書く形を残さない）。
 */
const SEEDS = [
  { id: 'a', record: { positionSeconds: 100.5, recordedAt: T0, synced: false }, advice: { positionSeconds: 400, recordedAt: T1 } },
  { id: 'b', record: { positionSeconds: 400.5, recordedAt: T1, synced: true }, advice: { positionSeconds: 20, recordedAt: T0 } },
  { id: 'c', record: { positionSeconds: 30, recordedAt: T0, synced: true }, advice: { positionSeconds: 30, recordedAt: null } },
  { id: 'd', record: { positionSeconds: 250, recordedAt: T1, synced: false }, advice: { positionSeconds: 251, recordedAt: T1 } },
  { id: 'z', record: { positionSeconds: 0.5, recordedAt: T0, synced: false }, advice: { positionSeconds: 599.5, recordedAt: T0 } },
] as const

// ---------------------------------------------------------------------------
// 記録器
// ---------------------------------------------------------------------------
type Deps = PlaybackCoordinatorDeps
/** 値を返すだけで、呼んでも何も書けない依存。 */
type ValueDeps = 'subject' | 'isOnline' | 'defaultSpeed' | 'isForeground'
type RecordedDep = Exclude<keyof Deps, ValueDeps>

interface ReadMethods {
  readonly session: 'state' | 'subscribe'
  readonly offline: 'get' | 'has' | 'list' | 'usage'
  readonly positionReporter: 'lastSyncFailure'
  readonly episodes: 'fetch'
  readonly localPositions: 'read' | 'unsent'
  readonly positionIntake: never
  readonly resumeAdvisor: 'pending'
}

const READS: { readonly [K in RecordedDep]: ReadonlyArray<ReadMethods[K]> } = {
  session: ['state', 'subscribe'],
  offline: ['get', 'has', 'list', 'usage'],
  positionReporter: ['lastSyncFailure'],
  episodes: ['fetch'],
  localPositions: ['read', 'unsent'],
  positionIntake: [],
  resumeAdvisor: ['pending'],
}

const READ_CALLS: ReadonlySet<string> = new Set(
  Object.entries(READS).flatMap(([dep, names]) => names.map((name) => `${dep}.${name}`)),
)

/** own と prototype の method 名。依存を class の instance で作る実装でも、全部の口を包む。 */
function methodNames(target: object): string[] {
  const names = new Set<string>()
  for (let o: object | null = target; o !== null && o !== Object.prototype; o = Object.getPrototypeOf(o) as object | null) {
    for (const name of Object.getOwnPropertyNames(o)) {
      if (name !== 'constructor' && typeof Reflect.get(target, name) === 'function') names.add(name)
    }
  }
  return [...names]
}

function harness() {
  const log: string[] = []
  const recorded = <T extends object>(dep: RecordedDep, target: T): T =>
    Object.fromEntries(
      methodNames(target).map((name) => {
        const method = Reflect.get(target, name) as (...args: unknown[]) => unknown
        return [
          name,
          (...args: unknown[]) => {
            log.push(`${dep}.${name}`)
            return Reflect.apply(method, target, args)
          },
        ]
      }),
    ) as T

  const env = {
    online: true,
    foreground: true,
    speed: 1.25 as PlaybackSpeed,
    recording: USER as string | null,
    sending: USER as string | null,
  }
  const holds = new Map<string, Promise<Result<Episode, ApiFailure>>>()
  const fetchFailures = new Map<string, ApiFailure>()
  const positions = new Map<string, StoredPosition>()

  // 音源の解放口も書込みの 1 つとして同じ記録に残す。
  const episode = (id: string): PlayableEpisode =>
    playable(id, { durationSeconds: DURATION, audioHandle: { release: () => void log.push('audioHandle.release') } })

  const offline: OfflineLibrary = {
    save: () => Promise.resolve({ ok: true, value: undefined }),
    get: () => Promise.resolve(null),
    has: () => Promise.resolve(false),
    remove: () => Promise.resolve(),
    clear: () => Promise.resolve(),
    list: () => Promise.resolve([]),
    usage: () => Promise.resolve(null),
  }
  const episodes: EpisodeSource = {
    fetch: (id) => {
      const held = holds.get(id)
      if (held !== undefined) {
        holds.delete(id)
        return held
      }
      const failure = fetchFailures.get(id)
      return Promise.resolve(failure === undefined ? { ok: true, value: episode(id) } : { ok: false, failure })
    },
  }
  const localPositions: LocalPositionStore = {
    read: (user, id) => positions.get(`${user}:${id}`) ?? null,
    write: (user, id, record) => {
      positions.set(`${user}:${id}`, record)
      return true
    },
    unsent: () => [],
    markSynced: () => undefined,
    clearSubject: () => undefined,
    reclaim: () => undefined,
    discardLegacy: () => undefined,
  }
  const positionReporter: PositionReporter = {
    attach: () => undefined,
    detach: () => undefined,
    reset: () => undefined,
    recordCurrent: () => undefined,
    lastSyncFailure: () => null,
  }
  const advisor = createResumeAdvisor()
  const audio = new MockAudio()
  const deps: Deps = {
    session: recorded('session', createPlaybackSession(audio)),
    offline: recorded('offline', offline),
    positionReporter: recorded('positionReporter', positionReporter),
    episodes: recorded('episodes', episodes),
    localPositions: recorded('localPositions', localPositions),
    positionIntake: recorded('positionIntake', { adopt: () => undefined }),
    resumeAdvisor: recorded('resumeAdvisor', advisor),
    subject: { recording: () => env.recording, sending: () => env.sending },
    isOnline: () => env.online,
    defaultSpeed: () => env.speed,
    isForeground: () => env.foreground,
  }

  const coordinator = createPlaybackCoordinator(deps)
  // 経路を通る前から購読する。query が購読者を外すと、後の通知がここへ届かなくなる。
  let notifications = 0
  coordinator.subscribe(() => void (notifications += 1))

  return {
    deps,
    coordinator,
    notifications: (): number => notifications,
    audio,
    env,
    fetchFailures,
    positions,
    /** 記録を通さずに控えを置くための実物。 */
    advisor,
    /** 次の 1 回の取得を止める。返す関数で成功の応答を返す。 */
    hold(id: string): () => Promise<void> {
      let resolve!: (result: Result<Episode, ApiFailure>) => void
      holds.set(
        id,
        new Promise((res) => {
          resolve = res
        }),
      )
      return async () => {
        resolve({ ok: true, value: episode(id) })
        await drain()
      }
    },
    mark: (): number => log.length,
    writesSince: (mark: number): string[] => log.slice(mark).filter((call) => !READ_CALLS.has(call)),
  }
}

type Harness = ReturnType<typeof harness>

/** 決着を流し切る。timer に遅らせた書込みも記録に入るように、1 日ぶん進める。 */
async function drain(): Promise<void> {
  await settle()
  await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

// ---------------------------------------------------------------------------
// 5 query
// ---------------------------------------------------------------------------
const SAVED_ARGS: ReadonlyArray<readonly [string, number?]> = [
  ['a'],
  ['a', DURATION],
  ['b', DURATION],
  ['c', DURATION],
  ['tail', DURATION],
  ['tail'],
  ['zero', DURATION],
  ['none', DURATION],
]

const QUERIES: Record<keyof PlaybackQueries, (c: PlaybackCoordinator) => unknown> = {
  nowPlaying: (c) => c.nowPlaying(),
  upNext: (c) => c.upNext(),
  queueView: (c) => c.queueView(),
  playbackView: (c) => c.playbackView(),
  savedPosition: (c) => SAVED_ARGS.map(([id, duration]) => c.savedPosition(id, duration)),
}

const QUERY_NAMES = Object.keys(QUERIES) as Array<keyof PlaybackQueries>

/** seed が変えない、キューの側の query の値。 */
const queueSide = ({ nowPlaying, upNext, queueView }: Partial<Record<keyof PlaybackQueries, unknown>>) => ({
  nowPlaying,
  upNext,
  queueView,
})

/** 順に呼んで値を返し、呼んでいる間とその後に起きた書込みを、どの query の分かと共に返す。 */
async function callQueries(h: Harness, names: ReadonlyArray<keyof PlaybackQueries>) {
  const values: Partial<Record<keyof PlaybackQueries, unknown>> = {}
  const writes: string[] = []
  for (const name of names) {
    const mark = h.mark()
    values[name] = QUERIES[name](h.coordinator)
    writes.push(...h.writesSince(mark).map((call) => `${name}: ${call}`))
  }
  const mark = h.mark()
  await drain()
  writes.push(...h.writesSince(mark).map((call) => `呼んだ後: ${call}`))
  return { values, writes }
}

/** 記録と控えを足し、既定の速度と前面の状態も経路の途中と変える（'tail' は末尾 2 秒の内、'zero' は 0）。 */
function seed(h: Harness): void {
  const put = (id: string, record: StoredPosition): void => {
    h.positions.set(`${USER}:${id}`, record)
  }
  for (const { id, record, advice } of SEEDS) {
    put(id, record)
    h.advisor.note(id, advice)
  }
  put('tail', { positionSeconds: DURATION - 1, recordedAt: T0, synced: false })
  put('zero', { positionSeconds: 0, recordedAt: T1, synced: true })
  h.env.speed = 1.75
  h.env.foreground = false
}

/** 端末の記録と控えを足す前（経路が置いたものだけがある）に 1 回、足した後に呼ぶ順を逆にして 2 回呼ぶ。 */
async function observe(h: Harness) {
  const first = await callQueries(h, QUERY_NAMES)
  seed(h)
  const forward = await callQueries(h, QUERY_NAMES)
  const backward = await callQueries(h, [...QUERY_NAMES].reverse())
  return { first, forward, backward }
}

/** 経路を通る。queried でない側は query を 1 回も呼ばず、ほかは同じにする。 */
async function arrive(reach: Route['reach'], queried: boolean, h: Harness = harness()) {
  const proceed = await reach(h)
  await drain()
  if (queried) await observe(h)
  else seed(h)
  return { h, proceed }
}

/** 通知が来るたびに 5 query を呼ぶ購読を足し、呼んでいる間の書込みと、読んだ通知の数を残す。 */
function readOnNotification(h: Harness) {
  const seen = { reads: 0, writes: [] as string[] }
  h.coordinator.subscribe(() => {
    const mark = h.mark()
    for (const name of QUERY_NAMES) QUERIES[name](h.coordinator)
    seen.writes.push(...h.writesSince(mark))
    seen.reads += 1
  })
  return seen
}

// ---------------------------------------------------------------------------
// 状態への経路
// ---------------------------------------------------------------------------
/**
 * 待機列へ足す要素。'b' は題が無く長い紹介文を持つ（題の代替の分岐を通し、query が題を書き込むと現在のバーの題が変わる）。
 */
const queued = (id: string) => (id === 'b' ? { id, title: null, intro: 'あ'.repeat(60) } : entry(id))

async function load(h: Harness): Promise<void> {
  h.audio.fireLoadedMetadata(DURATION)
  await drain()
}

async function play(h: Harness, id: string, ...waiting: string[]): Promise<void> {
  await h.coordinator.startEpisode(id)
  await load(h)
  for (const next of waiting) await h.coordinator.addToQueue(queued(next))
}

async function finish(h: Harness): Promise<void> {
  h.audio.fireEnded()
  await drain()
}

async function mediaError(h: Harness): Promise<void> {
  h.audio.fireError()
  await drain()
}

/**
 * 2 つの harness の値を比べるための写し。参照や作り（音源の解放口の関数、戻りの class）の違いは比べず、中身だけを残す。
 */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

/**
 * query の後に、全部の経路で同じ操作を続ける（経路の proceed が在れば先に行う）。届かない状態の操作は no-op。
 * 段ごとに session の状態と書込みだけを残し、途中では query を読まない（読むと、呼ばなかった側にも同じ書き換えが起き、
 * 両方が同じ誤りを含んで一致する）。query は最後に 1 回だけ読む。
 * 最後に開く回は LAST_OPENED の 2 通り。'a' は先頭を開き直して、query に出ない再生済みの要素を待機列として出す。
 * 'b' は題の無い要素を現在にする（nowPlaying を最初に読むので、先に書き換えられた題との差が出る）。
 */
async function followUp(h: Harness, proceed: Proceed | void, last: LastOpened) {
  const steps: Array<{ readonly state: unknown; readonly writes: string[] }> = []
  const step = async (run: () => unknown): Promise<void> => {
    const mark = h.mark()
    await run()
    await drain()
    steps.push({ state: plain(h.deps.session.state()), writes: h.writesSince(mark) })
  }
  const notifiedBefore = h.notifications()
  h.env.online = true
  h.fetchFailures.clear()
  if (proceed) await step(proceed)
  await step(() => h.coordinator.chooseResume('remote'))
  await step(() => h.coordinator.retry())
  await step(() => h.coordinator.startEpisode('q'))
  await step(() => load(h))
  await step(() => h.coordinator.addToQueue(queued('r')))
  await step(() => finish(h))
  await step(() => h.coordinator.startEpisode(last))
  // 通知は届いたかだけを見る（回数と順は固定しない）。
  const notified = h.notifications() > notifiedBefore
  return { steps, notified, values: plain((await callQueries(h, QUERY_NAMES)).values) }
}

const LAST_OPENED = ['a', 'b'] as const
type LastOpened = (typeof LAST_OPENED)[number]

type Column = 'idle' | 'loading' | 'playing' | 'paused' | 'errored（解決前）' | 'errored（再生）' | 'ended'

interface Route {
  readonly column: Column
  readonly route: string
  /** errored の列だけが持つ。 */
  readonly reason?: PlaybackErrorReason['kind']
  readonly now: string | null
  readonly upNext: string[]
  /** 状態へ到達させる。到達した状態に固有の続き（止めた解決の再開など）があれば返す。 */
  readonly reach: (h: Harness) => Promise<void | Proceed>
}

type Proceed = () => Promise<void>

const ROUTES: ReadonlyArray<Route> = [
  { column: 'idle', route: '何もしていない', now: null, upNext: [], reach: async () => {} },
  {
    column: 'idle',
    route: '主体離脱の後',
    now: null,
    upNext: [],
    reach: async (h) => {
      await play(h, 'a', 'b')
      h.coordinator.stopForSubjectLeave()
    },
  },
  {
    column: 'idle',
    route: '追加の解決に失敗した要素が 1 件残る',
    now: null,
    upNext: ['a'],
    reach: async (h) => {
      h.env.online = false
      expect(await h.coordinator.addToQueue(queued('a'))).toEqual({ ok: false, notice: 'offline_uncached' })
    },
  },
  {
    column: 'idle',
    route: '追加の解決に失敗した要素が複数残る',
    now: null,
    upNext: ['a', 'b'],
    reach: async (h) => {
      h.fetchFailures.set('a', { kind: 'network' })
      h.fetchFailures.set('b', { kind: 'server', status: 503 })
      await h.coordinator.addToQueue(queued('a'))
      await h.coordinator.addToQueue(queued('b'))
    },
  },
  {
    column: 'idle',
    route: '開始の解決待ち',
    now: null,
    upNext: [],
    reach: async (h) => {
      const release = h.hold('a')
      void h.coordinator.startEpisode('a')
      await drain()
      return release
    },
  },
  {
    column: 'idle',
    route: '空のキューへの追加の解決待ち',
    now: null,
    upNext: ['a'],
    reach: async (h) => {
      const release = h.hold('a')
      void h.coordinator.addToQueue(queued('a'))
      await drain()
      return release
    },
  },
  {
    column: 'loading',
    route: '開始の直後で待機なし',
    now: 'a',
    upNext: [],
    reach: async (h) => {
      await h.coordinator.startEpisode('a')
      return () => load(h)
    },
  },
  {
    column: 'loading',
    route: '開始の直後で待機が複数',
    now: 'a',
    upNext: ['b', 'c'],
    reach: async (h) => {
      await h.coordinator.startEpisode('a')
      await h.coordinator.addToQueue(queued('b'))
      await h.coordinator.addToQueue(queued('c'))
      return () => load(h)
    },
  },
  {
    column: 'loading',
    route: '自動で次へ進んだ後で再生済みあり',
    now: 'b',
    upNext: ['c'],
    reach: async (h) => {
      await play(h, 'a', 'b', 'c')
      await finish(h)
      return () => load(h)
    },
  },
  {
    column: 'loading',
    route: '再生の失敗の後の再試行',
    now: 'a',
    upNext: ['b'],
    reach: async (h) => {
      await play(h, 'a', 'b')
      await mediaError(h)
      await h.coordinator.retry()
      return () => load(h)
    },
  },
  {
    column: 'loading',
    route: '端末の記録の位置から再開する',
    now: 'a',
    upNext: [],
    reach: async (h) => {
      h.positions.set(`${USER}:a`, { positionSeconds: 30, recordedAt: T0, synced: true })
      await h.coordinator.startEpisode('a')
      expect(h.deps.session.state()).toMatchObject({ resumePosition: 30 })
      return () => load(h)
    },
  },
  {
    column: 'playing',
    route: '再生位置が 0 より後',
    now: 'a',
    upNext: ['b'],
    reach: async (h) => {
      await play(h, 'a', 'b')
      h.audio.fireTimeUpdate(42)
      expect(h.deps.session.state()).toMatchObject({ position: 42 })
    },
  },
  {
    column: 'playing',
    route: '長さが分からない（0）',
    now: 'a',
    upNext: [],
    reach: async (h) => {
      await h.coordinator.startEpisode('a')
      h.audio.fireLoadedMetadata(0)
      await drain()
      expect(h.deps.session.state()).toMatchObject({ duration: 0 })
    },
  },
  {
    column: 'playing',
    route: '待機なし',
    now: 'a',
    upNext: [],
    reach: (h) => play(h, 'a'),
  },
  {
    column: 'playing',
    route: '待機が 1 件',
    now: 'a',
    upNext: ['b'],
    reach: async (h) => {
      await play(h, 'a', 'b')
      return () => finish(h)
    },
  },
  {
    column: 'playing',
    route: '待機が複数で再生済みあり',
    now: 'b',
    upNext: ['c', 'd'],
    reach: async (h) => {
      await play(h, 'a', 'b', 'c', 'd')
      await h.coordinator.skipToNext()
      await load(h)
    },
  },
  {
    column: 'playing',
    route: '別の回の開始の解決待ち',
    now: 'a',
    upNext: ['b'],
    reach: async (h) => {
      await play(h, 'a', 'b')
      const release = h.hold('z')
      void h.coordinator.startEpisode('z')
      await drain()
      return release
    },
  },
  {
    column: 'playing',
    route: '次へ送りの解決待ち',
    now: 'a',
    upNext: ['b', 'c'],
    reach: async (h) => {
      await play(h, 'a', 'b', 'c')
      const release = h.hold('b')
      void h.coordinator.skipToNext()
      await drain()
      return release
    },
  },
  {
    column: 'paused',
    route: '待機あり',
    now: 'a',
    upNext: ['b'],
    reach: async (h) => {
      await play(h, 'a', 'b')
      h.deps.session.pause()
    },
  },
  {
    column: 'paused',
    route: '再開の確認を出したまま',
    now: 'a',
    upNext: [],
    reach: async (h) => {
      await play(h, 'a')
      h.audio.currentTime = 100
      h.deps.session.pause()
      h.advisor.note('a', { positionSeconds: 500, recordedAt: T1 })
      expect(h.coordinator.requestResume()).toEqual({ kind: 'choose', remoteSeconds: 500, localSeconds: 100 })
      return async () => {
        h.coordinator.chooseResume('remote')
        await drain()
      }
    },
  },
  {
    column: 'paused',
    route: '記録と送信の主体が無い',
    now: 'a',
    upNext: [],
    reach: async (h) => {
      await play(h, 'a')
      h.deps.session.pause()
      h.env.recording = null
      h.env.sending = null
    },
  },
  {
    column: 'paused',
    route: '記録の主体だけが無く送信の主体は在る',
    now: 'a',
    upNext: [],
    reach: async (h) => {
      await play(h, 'a')
      h.deps.session.pause()
      h.env.recording = null
    },
  },
  {
    column: 'errored（解決前）',
    route: '自動の次の解決で保存も接続も無い',
    reason: 'source_unavailable',
    now: 'b',
    upNext: ['c'],
    reach: async (h) => {
      await play(h, 'a', 'b', 'c')
      h.env.online = false
      await finish(h)
    },
  },
  {
    column: 'errored（解決前）',
    route: '自動の次の解決で取得に失敗',
    reason: 'fetch_failed',
    now: 'b',
    upNext: ['c'],
    reach: async (h) => {
      await play(h, 'a', 'b', 'c')
      h.fetchFailures.set('b', { kind: 'network' })
      await finish(h)
    },
  },
  {
    column: 'errored（解決前）',
    route: '再試行の解決で保存も接続も無い',
    reason: 'source_unavailable',
    now: 'a',
    upNext: ['b'],
    reach: async (h) => {
      await play(h, 'a', 'b')
      await mediaError(h)
      h.env.online = false
      await h.coordinator.retry()
    },
  },
  {
    column: 'errored（解決前）',
    route: '再試行の解決で取得に失敗',
    reason: 'fetch_failed',
    now: 'a',
    upNext: [],
    reach: async (h) => {
      await play(h, 'a')
      await mediaError(h)
      h.fetchFailures.set('a', { kind: 'timeout' })
      await h.coordinator.retry()
    },
  },
  {
    column: 'errored（解決前）',
    route: '失敗の後の再試行の解決待ち',
    reason: 'fetch_failed',
    now: 'b',
    upNext: [],
    reach: async (h) => {
      await play(h, 'a', 'b')
      h.fetchFailures.set('b', { kind: 'network' })
      await finish(h)
      const release = h.hold('b')
      void h.coordinator.retry()
      await drain()
      return release
    },
  },
  {
    column: 'errored（再生）',
    route: '再生中の音声の失敗',
    reason: 'media',
    now: 'a',
    upNext: [],
    reach: async (h) => {
      await play(h, 'a')
      await mediaError(h)
    },
  },
  {
    column: 'errored（再生）',
    route: '位置が 0 より後の音声の失敗',
    reason: 'media',
    now: 'a',
    upNext: ['b'],
    reach: async (h) => {
      await play(h, 'a', 'b')
      h.audio.fireTimeUpdate(42)
      await mediaError(h)
      expect(h.deps.session.state()).toMatchObject({ position: 42 })
    },
  },
  {
    column: 'errored（再生）',
    route: '読み込み中の音声の失敗で待機が複数',
    reason: 'media',
    now: 'a',
    upNext: ['b', 'c'],
    reach: async (h) => {
      await h.coordinator.startEpisode('a')
      await h.coordinator.addToQueue(queued('b'))
      await h.coordinator.addToQueue(queued('c'))
      await mediaError(h)
    },
  },
  {
    column: 'errored（再生）',
    route: '自動再生の拒否',
    reason: 'autoplay_blocked',
    now: 'a',
    upNext: ['b'],
    reach: async (h) => {
      vi.spyOn(h.audio, 'play').mockRejectedValueOnce(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }))
      await h.coordinator.startEpisode('a')
      await h.coordinator.addToQueue(queued('b'))
      await load(h)
    },
  },
  {
    column: 'errored（再生）',
    route: '失敗の後の再試行の解決待ち',
    reason: 'media',
    now: 'a',
    upNext: [],
    reach: async (h) => {
      await play(h, 'a')
      await mediaError(h)
      const release = h.hold('a')
      void h.coordinator.retry()
      await drain()
      return release
    },
  },
  {
    column: 'ended',
    route: '最後の回',
    now: 'a',
    upNext: [],
    reach: async (h) => {
      await play(h, 'a')
      await finish(h)
    },
  },
  {
    column: 'ended',
    route: '最後の回で再生済みあり',
    now: 'b',
    upNext: [],
    reach: async (h) => {
      await play(h, 'a', 'b')
      await finish(h)
      await load(h)
      await finish(h)
    },
  },
  {
    column: 'ended',
    route: '終わった後に追加して次あり',
    now: 'a',
    upNext: ['b', 'c'],
    reach: async (h) => {
      await play(h, 'a')
      await finish(h)
      await h.coordinator.addToQueue(queued('b'))
      await h.coordinator.addToQueue(queued('c'))
    },
  },
  {
    column: 'ended',
    route: '自動の次の解決待ち',
    now: null,
    upNext: ['c'],
    reach: async (h) => {
      await play(h, 'a', 'b', 'c')
      const release = h.hold('b')
      await finish(h)
      return release
    },
  },
  {
    column: 'ended',
    route: '自動の次の解決待ちを利用者の開始で捨てる',
    now: null,
    upNext: ['c'],
    reach: async (h) => {
      await play(h, 'a', 'b', 'c')
      const release = h.hold('b')
      await finish(h)
      return async () => {
        await h.coordinator.startEpisode('z')
        await release()
      }
    },
  },
  {
    column: 'ended',
    route: '次ありで利用者の開始の解決待ち',
    now: 'a',
    upNext: ['b'],
    reach: async (h) => {
      await play(h, 'a', 'b')
      const release = h.hold('z')
      void h.coordinator.startEpisode('z')
      await finish(h)
      return release
    },
  },
]

// ---------------------------------------------------------------------------
// 対照: 記録器が全部の書込みを記録する
// ---------------------------------------------------------------------------
type WriteCalls = { readonly [K in RecordedDep]: Record<Exclude<keyof Deps[K], ReadMethods[K]>, () => unknown> }

/** 書込みを 1 回ずつ呼ぶ表。port に method が増えると、読みか書込みかを決めるまで型検査が落ちる。 */
function writeCalls(deps: Deps): WriteCalls {
  const ref = { id: 'a' }
  return {
    session: {
      start: () => deps.session.start(playable('a'), 0, 1),
      play: () => deps.session.play(),
      pause: () => deps.session.pause(),
      seek: () => deps.session.seek(1),
      seekRelative: () => deps.session.seekRelative(1),
      setSpeed: () => deps.session.setSpeed(1.5),
      setVolume: () => deps.session.setVolume(0.5),
      stop: () => deps.session.stop(),
      fail: () => deps.session.fail(ref, { kind: 'source_unavailable' }),
    },
    offline: {
      save: () => deps.offline.save('a'),
      remove: () => deps.offline.remove('a'),
      clear: () => deps.offline.clear(),
    },
    positionReporter: {
      attach: () => deps.positionReporter.attach(deps.session),
      detach: () => deps.positionReporter.detach(),
      reset: () => deps.positionReporter.reset(),
      recordCurrent: () => deps.positionReporter.recordCurrent(),
    },
    episodes: {},
    localPositions: {
      write: () => deps.localPositions.write(USER, 'a', { positionSeconds: 1, recordedAt: T0, synced: false }),
      markSynced: () => deps.localPositions.markSynced(USER, 'a', T0),
      clearSubject: () => deps.localPositions.clearSubject(USER),
      reclaim: () => deps.localPositions.reclaim(null),
      discardLegacy: () => deps.localPositions.discardLegacy(),
    },
    positionIntake: {
      adopt: () => deps.positionIntake.adopt(USER, 'a', { positionSeconds: 1, recordedAt: T1 }),
    },
    resumeAdvisor: {
      note: () => deps.resumeAdvisor.note('a', { positionSeconds: 1, recordedAt: T1 }),
      clear: () => deps.resumeAdvisor.clear('a'),
      reset: () => deps.resumeAdvisor.reset(),
    },
  }
}

describe('Q-18 playback:ctr-03-queries 対照: 記録器と経路の網羅', () => {
  test('Q-18 playback:ctr-03-queries 対照: deps の書込みの method と音源の解放口を 1 回ずつ呼ぶと、全部が記録に残る', async () => {
    const h = harness()
    const calls = writeCalls(h.deps)
    const missed: string[] = []

    for (const [dep, table] of Object.entries(calls) as Array<[RecordedDep, Record<string, () => unknown>]>) {
      expect(Object.keys(h.deps[dep]).sort(), dep).toStrictEqual([...Object.keys(table), ...READS[dep]].sort())
      for (const [name, call] of Object.entries(table)) {
        const mark = h.mark()
        call()
        await drain()
        if (!h.writesSince(mark).includes(`${dep}.${name}`)) missed.push(`${dep}.${name}`)
      }
    }
    expect(missed).toStrictEqual([])

    await play(h, 'b')
    const mark = h.mark()
    h.deps.session.stop()
    expect(h.writesSince(mark)).toContain('audioHandle.release')
  })

  test('Q-18 playback:ctr-03-queries 対照: 経路は分岐表の 7 状態と errored の 4 理由を全部含む', () => {
    const columns: Record<Column, true> = {
      idle: true,
      loading: true,
      playing: true,
      paused: true,
      'errored（解決前）': true,
      'errored（再生）': true,
      ended: true,
    }
    const reasons: Record<PlaybackErrorReason['kind'], true> = {
      media: true,
      autoplay_blocked: true,
      source_unavailable: true,
      fetch_failed: true,
    }

    expect(new Set(ROUTES.map((route) => route.column))).toStrictEqual(new Set(Object.keys(columns)))
    expect(new Set(ROUTES.flatMap((route) => route.reason ?? []))).toStrictEqual(new Set(Object.keys(reasons)))
  })
})

describe('Q-18 playback:ctr-03-queries 5 query は状態・キューを変えず、書込みは 0 件', () => {
  test.each(ROUTES)(
    'Q-18 playback:ctr-03-queries [$column] $route',
    async ({ column, reason, now, upNext, reach }) => {
      const h = harness()
      await reach(h)
      await drain()

      // 前提: 意図した状態に居る（query を呼ぶと区切りより前の書込みになるので、session から読む）。
      const state = h.deps.session.state()
      const errored = column === 'errored（解決前）' || column === 'errored（再生）'
      expect(state.status).toBe(errored ? 'errored' : column)
      if (state.status === 'errored') {
        expect([state.reason.kind, 'audioUrl' in state.episode]).toStrictEqual([reason, column === 'errored（再生）'])
      }

      const { first, forward, backward } = await observe(h)
      expect([...first.writes, ...forward.writes, ...backward.writes]).toStrictEqual([])

      expect(queueSide(forward.values)).toStrictEqual(queueSide(first.values))
      expect(backward.values).toStrictEqual(forward.values)
      expect(forward.values).toMatchObject({
        upNext: upNext.map((id) => ({ id })),
        queueView: { upNext: upNext.map((id) => ({ id })) },
        playbackView: { status: state.status },
      })
      expect((forward.values.nowPlaying as NowPlaying | null)?.episodeId ?? null).toBe(now)
      // 前提: 記録の在る分岐を通っている（SAVED_ARGS の先頭は記録を置いた 'a'）。
      expect((forward.values.savedPosition as unknown[])[0]).toBe(h.env.recording === null ? null : 100.5)

      // port に現れない状態（queue・世代・保留）は、query を呼ばなかった同じ経路と続きを比べて見る。
      for (const last of LAST_OPENED) {
        const queried = await arrive(reach, true)
        const untouched = await arrive(reach, false)
        expect(await followUp(queried.h, queried.proceed, last), `最後に開く回 ${last}`).toStrictEqual(
          await followUp(untouched.h, untouched.proceed, last),
        )
      }

      // 対照: 同じ記録器に、主体離脱の停止の reset が残る。
      const mark = h.mark()
      h.coordinator.stopForSubjectLeave()
      expect(h.writesSince(mark)).toEqual(expect.arrayContaining(['positionReporter.reset', 'resumeAdvisor.reset']))
    },
  )
})

// 通知の中では、キューだけが先に移った（現在値の無い）時点なども読める。通知の回数・順・時点は固定せず、
// 来た通知のたびに読む。
describe('Q-18 playback:ctr-03-queries 通知の途中で 5 query を呼んでも、状態・キューは変えず書込みは 0 件', () => {
  test.each(ROUTES)('Q-18 playback:ctr-03-queries 通知の途中 [$column] $route', async ({ reach }) => {
    const h = harness()
    const seen = readOnNotification(h)
    const listened = await arrive(reach, false, h)
    const untouched = await arrive(reach, false)

    const after = await followUp(listened.h, listened.proceed, 'a')
    // 主体離脱の停止は、session より先にキューを空にして通知する。
    h.coordinator.stopForSubjectLeave()

    // 通知が 1 回も無ければ 1 回も読まず、下の 0 件が何も見ていないことになる。
    expect(seen.reads).toBeGreaterThan(0)
    expect(seen.writes).toStrictEqual([])
    expect(after).toStrictEqual(await followUp(untouched.h, untouched.proceed, 'a'))
  })
})
