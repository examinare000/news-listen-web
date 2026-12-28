// Playback の 4 query（nowPlaying・upNext・queueView・playbackView）の戻りの不変性
// （web-slice-oracle-10 の Q-17。playback:ctr-02-nowPlaying・upNext・queueView・playbackView。finding-39）。
// 到達できる各状態 × 現在値の有無 × 待機の空・非空（1 件と複数）で 4 query を 2 回ずつ呼び（同じ時点で 2 巡し、
// 2 つの控えを交互に返す形も落とす。落ち着いた状態では 2 巡の間に microtask を流す）、深い凍結・同値・別参照（入れ子の object も）を比べる。
// 状態へは公開の command と音声要素の事象で到達させる。
// 値に依って凍結や作り直しを省く形を落とすため、2 通りの値の見本（題が null・空白、待機、既定でない速度、0 より大きい再開位置と位置、
// 長さ 0、保存済みの回と取得した回）を loading・playing・paused・errored（再生）にも流し、題・待機・速度は errored（解決前）にも流す。
//
// 現在値の有無は nowPlaying() の非 null・null。表の外の組と、通知中にしか現れない組:
// - idle × 現在値あり は無い（idle の nowPlaying() は常に null）。
// - 「ended 以外の idle でない状態 × 現在値なし」は、command の途中の通知の中でだけ現れる
//   （別の回の開始の通知・次へ送りの通知・キュー消去の通知）。2〜3 の入口の通知の中で観測し、観測できた全部の時点を検査する。
//   通知の回数・順・時点は assert せず、1 回以上届くことだけを前提にする。
//
// 検出しない形（条件の本文の外か、この検査では観測できないもの）:
// - 状態が変わった後に、前に返した値が変わらないこと（getter で現在の状態を読む凍結 object など）。
//   ctr-02 の本文は「呼ぶたびに新しい object を作り、深く凍結して返す」で、古い戻りの値は述べていない。
// - 同じ時点の 5 回目以降の呼出にだけ前の参照を返す形（1 つの時点で読むのは 4 回）。
// - prototype に足した property・getter（own property だけを見る）。
// - savedPosition（戻りが number | null の値なので、凍結と別の object が当てはまらない）。
// - 通知の時点が変わると（まとめる・移した直後に出さないなど）ended 以外の idle でない状態 × 現在値なしの組は観測されなくなるが、落ちない。
// - 値の見本を流さない状態（idle・ended）でだけ効く値の分岐と、見本に無い値にだけ効く分岐。
//
// 分類の理由: tests/helpers/playbackWorld を通して APP の coordinator・session を値で import する unit。
import { describe, expect, test } from 'vitest'
import type { Episode, PlayableEpisode } from '@/lib/catalog/domain/episode'
import type { QueueEntryInput } from '@/lib/playback/application/ports'
import type { PlaybackErrorReason, PlaybackSpeed, PlaybackState } from '@/lib/playback/domain/session'
import {
  beginPlayback,
  createPlaybackWorld,
  endPlayback,
  entry,
  playable,
  playingWithQueue,
  settle,
  USER,
  type PlaybackWorld,
} from '../helpers/playbackWorld'

// ---------------------------------------------------------------------------
// 判定
// ---------------------------------------------------------------------------

/** 凍結されていない object の path と、含まれる関数の path（query の戻りは関数を含まない）。 */
function unfrozenPaths(value: unknown, path = '$'): string[] {
  if (typeof value === 'function') return [`${path} (関数)`]
  if (value === null || typeof value !== 'object') return []
  const own = Object.isFrozen(value) ? [] : [path]
  return own.concat(
    Reflect.ownKeys(value).flatMap((key) => unfrozenPaths(Reflect.get(value, key), `${path}.${String(key)}`)),
  )
}

function objectNodes(value: unknown, path = '$', found = new Map<object, string>()): Map<object, string> {
  if (value === null || typeof value !== 'object' || found.has(value)) return found
  found.set(value, path)
  for (const key of Reflect.ownKeys(value)) objectNodes(Reflect.get(value, key), `${path}.${String(key)}`, found)
  return found
}

/** left の object のうち、right のどこかにも同じ参照があるものの path。 */
function sharedPaths(left: unknown, right: unknown): string[] {
  const others = objectNodes(right)
  return [...objectNodes(left)].filter(([node]) => others.has(node)).map(([, path]) => path)
}

/** 全部の深さで書込（既存の値・新しい key・配列の push）を試し、例外にならなかった path を返す。 */
function writablePaths(value: unknown, path = '$'): string[] {
  if (value === null || typeof value !== 'object') return []
  const written: string[] = []
  const attempt = (label: string, write: () => void): void => {
    try {
      write()
      written.push(label)
    } catch {
      // strict mode の凍結した object への書込は throw する。
    }
  }
  const target = value as Record<string, unknown>
  for (const key of Object.keys(target)) {
    written.push(...writablePaths(target[key], `${path}.${key}`))
    attempt(`${path}.${key}`, () => {
      target[key] = 'written'
    })
  }
  attempt(`${path}.(追加)`, () => {
    if (Array.isArray(value)) value.push('written')
    else target.added = 'written'
  })
  return written
}

interface Reads {
  /** session の状態。query の戻りがこの object を含まないことを見る。 */
  readonly state: unknown
  readonly reads: Readonly<Record<string, readonly [unknown, unknown]>>
}

/** 全部の観測の戻りが、深く凍結され、2 回が同値で、互いにも session の状態とも object を共有しない。 */
function expectImmutable(observations: ReadonlyArray<Reads>): void {
  // 返した object を全部覚え、query・回・観測が違う戻りに同じ object が現れないことを見る。
  const returned = new Map<object, string>()
  observations.forEach((observation, index) => {
    for (const [query, pair] of Object.entries(observation.reads)) {
      expect(pair[1], `観測 ${index + 1} の ${query} の 2 回の値`).toStrictEqual(pair[0])
      pair.forEach((read, call) => {
        const where = `観測 ${index + 1} の ${query} ${call + 1} 回目`
        expect(unfrozenPaths(read), `${where} の凍結`).toStrictEqual([])
        expect(sharedPaths(read, observation.state), `${where} が session の状態と共有`).toStrictEqual([])
        const nodes = [...objectNodes(read)]
        const reused = nodes.filter(([node]) => returned.has(node)).map(([node, path]) => `${path} = ${returned.get(node)}`)
        expect(reused, `${where} が前の戻りと同じ object`).toStrictEqual([])
        for (const [node, path] of nodes) returned.set(node, `${where} ${path}`)
      })
    }
  })
}

describe('playback:ctr-02 Q-17 判定の対照', () => {
  test('凍結の判定は、未凍結の外側・浅い凍結の入れ子・関数を拾う', () => {
    expect(unfrozenPaths({})).toStrictEqual(['$'])
    expect(unfrozenPaths(Object.freeze({ upNext: [Object.freeze({})] }))).toStrictEqual(['$.upNext'])
    expect(unfrozenPaths(Object.freeze([{ id: 'a' }]))).toStrictEqual(['$.0'])
    expect(unfrozenPaths(Object.freeze({ run: Object.freeze(() => 1) }))).toStrictEqual(['$.run (関数)'])
    expect(unfrozenPaths(Object.freeze({ a: Object.freeze([Object.freeze({})]), b: null }))).toStrictEqual([])
  })

  test('共有の判定は、同じ参照を外側でも入れ子でも拾い、同値の別参照は拾わない', () => {
    const child = Object.freeze({ id: 'a' })
    expect(sharedPaths(child, child)).toStrictEqual(['$'])
    expect(sharedPaths(Object.freeze([child]), Object.freeze([child]))).toStrictEqual(['$.0'])
    expect(sharedPaths({ id: 'a' }, { id: 'a' })).toStrictEqual([])
  })

  test('書き換えの判定は、例外にならない書込（値・追加・配列の要素）を拾う', () => {
    expect(writablePaths({ a: 1 })).toStrictEqual(['$.a', '$.(追加)'])
    let held = 1
    const setter = Object.freeze({
      get a() {
        return held
      },
      set a(next: number) {
        held = next
      },
    })
    expect(writablePaths(setter)).toStrictEqual(['$.a'])
    expect(writablePaths(Object.freeze([Object.freeze({ a: 1 })]))).toStrictEqual([])
  })

  test('まとめた判定は、未凍結・値の違い・2 回の同じ参照・別の query との共有・状態との共有・観測をまたぐ使い回しを落とす', () => {
    const item = () => Object.freeze({ id: 'a' })
    const list = () => Object.freeze([item()])
    const observation = (first: unknown, second: unknown, other: unknown = list(), state: unknown = {}): Reads => ({
      state,
      reads: { upNext: [first, second], queueView: [other, list()] },
    })
    const shared = item()
    expect(() => expectImmutable([observation(list(), list())])).not.toThrow()
    expect(() => expectImmutable([observation([item()], list())])).toThrow(/凍結/)
    expect(() => expectImmutable([observation(list(), Object.freeze([]))])).toThrow(/2 回の値/)
    expect(() => expectImmutable([observation(Object.freeze([shared]), Object.freeze([shared]))])).toThrow(/同じ object/)
    expect(() => expectImmutable([observation(Object.freeze([shared]), list(), Object.freeze([shared]))])).toThrow(/同じ object/)
    expect(() => expectImmutable([observation(Object.freeze([shared]), list(), list(), { episode: shared })])).toThrow(/session/)
    const kept = list()
    expect(() => expectImmutable([observation(kept, list()), observation(kept, list())])).toThrow(/同じ object/)
  })
})

// ---------------------------------------------------------------------------
// 観測
// ---------------------------------------------------------------------------
type StateLabel = 'idle' | 'loading' | 'playing' | 'paused' | 'errored(解決前)' | 'errored(再生)' | 'ended'
type Queries = PlaybackWorld['coordinator']
type Twice<K extends 'nowPlaying' | 'upNext' | 'queueView' | 'playbackView'> = readonly [ReturnType<Queries[K]>, ReturnType<Queries[K]>]

interface Observation {
  readonly state: PlaybackState
  readonly reads: {
    readonly nowPlaying: Twice<'nowPlaying'>
    readonly upNext: Twice<'upNext'>
    readonly queueView: Twice<'queueView'>
    readonly playbackView: Twice<'playbackView'>
  }
}

interface Cell {
  readonly state: StateLabel
  readonly current: 'あり' | 'なし'
  readonly waiting: ReadonlyArray<string>
}

function observe(w: PlaybackWorld): Observation {
  const q = w.coordinator
  return {
    state: w.session.state(),
    reads: {
      nowPlaying: [q.nowPlaying(), q.nowPlaying()],
      upNext: [q.upNext(), q.upNext()],
      queueView: [q.queueView(), q.queueView()],
      playbackView: [q.playbackView(), q.playbackView()],
    },
  }
}

function labelOf(state: PlaybackState): StateLabel {
  if (state.status !== 'errored') return state.status
  return 'audioUrl' in state.episode ? 'errored(再生)' : 'errored(解決前)'
}

const cellOf = ({ state, reads }: Observation): Cell => ({
  state: labelOf(state),
  current: reads.nowPlaying[0] === null ? 'なし' : 'あり',
  waiting: reads.upNext[0].map((item) => item.id),
})

/** 戻りの書き換えは例外になり、次の query の結果は変わらない（web-check-06 の観点 2）。 */
function expectUnwritable(w: PlaybackWorld, observation: Observation): void {
  const valuesOf = ({ reads }: Observation) => Object.values(reads).map(([first]) => first)
  const before = structuredClone(valuesOf(observation))
  for (const pair of Object.values(observation.reads)) {
    for (const read of pair) expect(writablePaths(read)).toStrictEqual([])
  }
  expect(structuredClone(valuesOf(observe(w)))).toStrictEqual(before)
}

// ---------------------------------------------------------------------------
// 状態の作り方
// ---------------------------------------------------------------------------
async function addAll(w: PlaybackWorld, ids: ReadonlyArray<string>): Promise<void> {
  for (const id of ids) await w.coordinator.addToQueue(entry(id))
}

/** errored（再生）の 'a' から、解決に失敗する再試行で errored（解決前）にする。 */
async function retryFailing(w: PlaybackWorld, waiting: ReadonlyArray<string>): Promise<void> {
  await playingWithQueue(w, 'a', ...waiting)
  w.audio.fireError()
  w.fetchFailures.set('a', { kind: 'network' })
  await w.coordinator.retry()
}

/** 'z' の再生を終え、自動の次へで 'a' を解決させる。arrange は 'a' の解決の結果を決める。 */
async function autoAdvanceTo(
  w: PlaybackWorld,
  waiting: ReadonlyArray<string>,
  arrange: (w: PlaybackWorld) => void,
): Promise<void> {
  await playingWithQueue(w, 'z', 'a', ...waiting)
  arrange(w)
  await endPlayback(w)
}

const failFetch = (w: PlaybackWorld): void => {
  w.fetchFailures.set('a', { kind: 'network' })
}

type ActiveState = Exclude<StateLabel, 'idle'>

/** 現在の回が 'a'、待機が waiting の、idle でない各状態を作る。 */
const REACH: Readonly<Record<ActiveState, (w: PlaybackWorld, waiting: ReadonlyArray<string>) => Promise<void>>> = {
  loading: async (w, waiting) => {
    await w.coordinator.startEpisode('a')
    await addAll(w, waiting)
  },
  playing: (w, waiting) => playingWithQueue(w, 'a', ...waiting),
  paused: async (w, waiting) => {
    await playingWithQueue(w, 'a', ...waiting)
    w.session.pause()
  },
  'errored(解決前)': (w, waiting) => autoAdvanceTo(w, waiting, failFetch),
  'errored(再生)': async (w, waiting) => {
    await playingWithQueue(w, 'a', ...waiting)
    w.audio.fireError()
  },
  ended: async (w, waiting) => {
    await playingWithQueue(w, 'a')
    await endPlayback(w)
    await addAll(w, waiting)
  },
}

const ACTIVE_STATES = Object.keys(REACH) as ActiveState[]
/** 待機の空・1 件・複数。 */
const WAITING: ReadonlyArray<ReadonlyArray<string>> = [[], ['c'], ['c', 'd']]

// ---------------------------------------------------------------------------
// 落ち着いた状態で観測できる組
// ---------------------------------------------------------------------------
interface SettledCase {
  readonly label: string
  readonly drive: (w: PlaybackWorld) => Promise<unknown>
  readonly cell: Cell
  /** errored の入口が意図した理由になったことの前提。 */
  readonly reason?: PlaybackErrorReason['kind']
  /** 値の見本が意図した値で状態に届いたことの前提。 */
  readonly holds?: object
  /** 現在値の題。解決前の失敗は状態が題を持たないので、見本の題が現在値に届いたことをここで見る。 */
  readonly shownTitle?: string
}

const REASON_OF: Partial<Record<ActiveState, PlaybackErrorReason['kind']>> = {
  'errored(解決前)': 'fetch_failed',
  'errored(再生)': 'media',
}

const PRESENT: ReadonlyArray<SettledCase> = ACTIVE_STATES.flatMap((state) =>
  WAITING.map(
    (waiting): SettledCase => ({
      label: '基本の作り方',
      drive: (w) => REACH[state](w, waiting),
      cell: { state, current: 'あり', waiting },
      reason: REASON_OF[state],
    }),
  ),
)

const generating: Episode = {
  kind: 'generating',
  id: 'a',
  title: 'display a',
  difficulty: 'toeic_600',
  createdAt: '2026-01-01',
}

const OTHER_ROUTES: ReadonlyArray<SettledCase> = [
  {
    label: '自動の次への解決がオフラインで失敗',
    drive: (w) => autoAdvanceTo(w, ['c'], () => (w.env.online = false)),
    cell: { state: 'errored(解決前)', current: 'あり', waiting: ['c'] },
    reason: 'source_unavailable',
  },
  {
    label: '自動の次への解決で保存の読み出しが null',
    drive: (w) =>
      autoAdvanceTo(w, [], () => {
        w.saved.add('a')
        w.nullGets.add('a')
      }),
    cell: { state: 'errored(解決前)', current: 'あり', waiting: [] },
    reason: 'source_unavailable',
  },
  {
    label: '自動の次への解決が再生できない回',
    drive: (w) => autoAdvanceTo(w, [], () => w.catalog.set('a', generating)),
    cell: { state: 'errored(解決前)', current: 'あり', waiting: [] },
    reason: 'source_unavailable',
  },
  {
    label: '再生の失敗からの再試行が取得に失敗',
    drive: (w) => retryFailing(w, ['c', 'd']),
    cell: { state: 'errored(解決前)', current: 'あり', waiting: ['c', 'd'] },
    reason: 'fetch_failed',
  },
  {
    label: '読み込み中の音声の失敗',
    drive: async (w) => {
      await REACH.loading(w, ['c'])
      w.audio.fireError()
    },
    cell: { state: 'errored(再生)', current: 'あり', waiting: ['c'] },
    reason: 'media',
  },
  {
    label: '自動再生の拒否',
    drive: async (w) => {
      w.audio.play = () => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }))
      await playingWithQueue(w, 'a', 'c')
    },
    cell: { state: 'errored(再生)', current: 'あり', waiting: ['c'] },
    reason: 'autoplay_blocked',
  },
  {
    label: '再試行の解決が成功',
    drive: async (w) => {
      await REACH['errored(再生)'](w, ['c'])
      await w.coordinator.retry()
    },
    cell: { state: 'loading', current: 'あり', waiting: ['c'] },
  },
  {
    label: '再生の失敗からの再読込',
    drive: async (w) => {
      await REACH['errored(再生)'](w, [])
      void w.session.play()
    },
    cell: { state: 'loading', current: 'あり', waiting: [] },
  },
  {
    label: '自動の次への読み込み',
    drive: (w) => autoAdvanceTo(w, ['c'], () => undefined),
    cell: { state: 'loading', current: 'あり', waiting: ['c'] },
  },
  {
    label: '次へ送りの後の再生',
    drive: async (w) => {
      await playingWithQueue(w, 'z', 'a', 'c')
      await w.coordinator.skipToNext()
      await beginPlayback(w)
    },
    cell: { state: 'playing', current: 'あり', waiting: ['c'] },
  },
  {
    label: '次へ送りの解決中に再生が終わる',
    drive: async (w) => {
      await playingWithQueue(w, 'a', 'c')
      w.holdFetch('c')
      void w.coordinator.skipToNext()
      await endPlayback(w)
    },
    cell: { state: 'ended', current: 'あり', waiting: ['c'] },
  },
  { label: '何もしていない', drive: () => settle(), cell: { state: 'idle', current: 'なし', waiting: [] } },
  {
    label: '主体の離脱の後',
    drive: async (w) => {
      await playingWithQueue(w, 'a', 'c')
      w.coordinator.stopForSubjectLeave()
    },
    cell: { state: 'idle', current: 'なし', waiting: [] },
  },
  {
    label: '開始に失敗した要素を消した後',
    drive: async (w) => {
      failFetch(w)
      await addAll(w, ['a'])
      w.coordinator.removeFromQueue('a')
    },
    cell: { state: 'idle', current: 'なし', waiting: [] },
  },
  {
    label: '開始に失敗した要素が 1 件残る',
    drive: async (w) => {
      failFetch(w)
      await addAll(w, ['a'])
    },
    cell: { state: 'idle', current: 'なし', waiting: ['a'] },
  },
  {
    label: '開始に失敗した要素が複数残る',
    drive: async (w) => {
      w.env.online = false
      await addAll(w, ['a', 'c'])
    },
    cell: { state: 'idle', current: 'なし', waiting: ['a', 'c'] },
  },
  {
    label: '最初の開始の解決中',
    drive: async (w) => {
      w.holdFetch('a')
      void w.coordinator.addToQueue(entry('a'))
      await settle()
    },
    cell: { state: 'idle', current: 'なし', waiting: ['a'] },
  },
  ...WAITING.map(
    (waiting): SettledCase => ({
      label: '自動の次への解決待ち',
      drive: async (w) => {
        await playingWithQueue(w, 'a', 'b', ...waiting)
        w.holdFetch('b')
        await endPlayback(w)
      },
      cell: { state: 'ended', current: 'なし', waiting },
    }),
  ),
]

// ---------------------------------------------------------------------------
// 値の見本。上の場面の回はどれも位置 0・長さ 100・速度 1.0・題ありなので、値の違う回を別に流す。
// ---------------------------------------------------------------------------
interface ValueSample {
  readonly name: string
  /** 現在の回 'a' の上書き。 */
  readonly current: Partial<PlayableEpisode> & Pick<PlayableEpisode, 'label' | 'durationSeconds'>
  readonly saved: boolean
  readonly waiting: ReadonlyArray<QueueEntryInput>
  readonly speed: PlaybackSpeed
  /** 端末の記録（再開位置になる）。 */
  readonly recordedSeconds: number
  /** 再生が進んだ先の位置。 */
  readonly playedSeconds: number
}

const SAMPLES: ReadonlyArray<ValueSample> = [
  {
    name: '題が null の保存済みの回',
    current: { label: { title: null, intro: 'Intro only a' }, durationSeconds: 100, difficulty: 'ielts_7' },
    saved: true,
    waiting: [{ id: 'c', title: null, intro: 'Intro c' }, { id: 'd', title: '   ', intro: 'Intro d' }, entry('e')],
    speed: 1.5,
    recordedSeconds: 30,
    playedSeconds: 42,
  },
  {
    name: '題が空白の取得した回',
    current: { label: { title: ' ', intro: 'Intro only b' }, durationSeconds: 1234.5, difficulty: 'eiken_p1' },
    saved: false,
    waiting: [
      { id: 'f', title: '', intro: 'Intro f' },
      { id: 'g', title: null, intro: 'Intro g' },
    ],
    speed: 0.75,
    recordedSeconds: 12.5,
    playedSeconds: 7.25,
  },
]

async function startSample(w: PlaybackWorld, sample: ValueSample): Promise<void> {
  w.env.speed = sample.speed
  w.positions.set(`${USER}:a`, { positionSeconds: sample.recordedSeconds, recordedAt: 1, synced: true })
  if (sample.saved) {
    w.saved.add('a')
    w.get.mockResolvedValue(w.cached('a', sample.current))
  } else {
    w.catalog.set('a', playable('a', sample.current))
  }
  await w.coordinator.startEpisode('a')
  for (const input of sample.waiting) await w.coordinator.addToQueue(input)
}

async function playSample(w: PlaybackWorld, sample: ValueSample): Promise<void> {
  await startSample(w, sample)
  await beginPlayback(w, sample.current.durationSeconds)
  w.audio.fireTimeUpdate(sample.playedSeconds)
}

/**
 * 見本の回の再生の失敗から、再試行の解決を失敗させて解決前にする。速度は直前の状態から残り、題はキューのものになる。
 * 自動の次への失敗は使わない（ended は速度を持たないので、見本の速度が届かない）。
 */
async function failToResolveSample(w: PlaybackWorld, sample: ValueSample): Promise<void> {
  await playSample(w, sample)
  w.audio.fireError()
  w.saved.delete('a')
  w.fetchFailures.set('a', { kind: 'network' })
  await w.coordinator.retry()
}

const VALUE_ROUTES: ReadonlyArray<SettledCase> = SAMPLES.flatMap((sample): SettledCase[] => {
  const waiting = sample.waiting.map((input) => input.id)
  const { speed, recordedSeconds, playedSeconds } = sample
  const holding = (values: object): object => ({
    speed,
    episode: { label: sample.current.label, ...(sample.saved ? { audioHandle: expect.anything() as unknown } : {}) },
    ...values,
  })
  return [
    {
      label: `${sample.name}・再開位置のある読み込み`,
      drive: (w) => startSample(w, sample),
      cell: { state: 'loading', current: 'あり', waiting },
      holds: holding({ resumePosition: recordedSeconds }),
    },
    {
      label: `${sample.name}・長さ 0 の再生`,
      drive: async (w) => {
        await startSample(w, sample)
        await beginPlayback(w, 0)
      },
      cell: { state: 'playing', current: 'あり', waiting },
      holds: holding({ duration: 0 }),
    },
    {
      label: `${sample.name}・途中の位置の再生`,
      drive: (w) => playSample(w, sample),
      cell: { state: 'playing', current: 'あり', waiting },
      holds: holding({ position: playedSeconds }),
    },
    {
      label: `${sample.name}・途中の位置の一時停止`,
      drive: async (w) => {
        await playSample(w, sample)
        w.session.pause()
      },
      cell: { state: 'paused', current: 'あり', waiting },
      holds: holding({ position: playedSeconds }),
    },
    {
      label: `${sample.name}・途中の位置の音声の失敗`,
      drive: async (w) => {
        await playSample(w, sample)
        w.audio.fireError()
      },
      cell: { state: 'errored(再生)', current: 'あり', waiting },
      reason: 'media',
      holds: holding({ position: playedSeconds }),
    },
    {
      label: `題 ${JSON.stringify(sample.current.label.title)} の回・再試行の解決に失敗`,
      drive: (w) => failToResolveSample(w, sample),
      cell: { state: 'errored(解決前)', current: 'あり', waiting },
      reason: 'fetch_failed',
      holds: { speed },
      shownTitle: sample.current.label.intro,
    },
  ]
})

describe('playback:ctr-02-nowPlaying・upNext・queueView・playbackView Q-17 落ち着いた状態の 4 query', () => {
  test.each([...PRESENT, ...OTHER_ROUTES, ...VALUE_ROUTES])(
    'finding-39 Q-17 [$cell.state / 現在値 $cell.current / 待機 $cell.waiting] $label : 2 回の戻りは凍結され、同値で別の object',
    async ({ drive, cell, reason, holds, shownTitle }) => {
      const w = createPlaybackWorld()
      await drive(w)
      await settle()

      const observation = observe(w)

      expect(cellOf(observation)).toStrictEqual(cell)
      if (observation.state.status === 'errored') expect(observation.state.reason.kind).toBe(reason)
      if (holds !== undefined) expect(observation.state).toMatchObject(holds)
      if (shownTitle !== undefined) expect(observation.reads.nowPlaying[0]?.title).toBe(shownTitle)
      await settle()
      expectImmutable([observation, observe(w)])
      expectUnwritable(w, observation)
    },
  )
})

// ---------------------------------------------------------------------------
// command の途中の通知の中の観測。現在値が無い組のうち ended 以外は、ここでだけ観測できる。
// ---------------------------------------------------------------------------
interface Route {
  readonly base: ReadonlyArray<string>
  readonly run: (w: PlaybackWorld) => unknown
}

/** 待機が waiting へ移る入口。1 つの入口の通知の仕方が変わっても組が残るように、複数を流す。 */
const routesTo = (waiting: ReadonlyArray<string>): ReadonlyArray<Route> => [
  { base: waiting, run: (w) => w.coordinator.startEpisode('x') },
  { base: ['b', ...waiting], run: (w) => w.coordinator.skipToNext() },
  ...(waiting.length === 0 ? [{ base: [], run: (w: PlaybackWorld) => w.coordinator.stopForSubjectLeave() }] : []),
]

async function observeNotifications(state: ActiveState, route: Route): Promise<Observation[]> {
  const w = createPlaybackWorld()
  await REACH[state](w, route.base)
  await settle()
  const observed: Observation[] = []
  w.coordinator.subscribe(() => observed.push(observe(w), observe(w)))
  await route.run(w)
  await settle()
  return observed
}

describe('playback:ctr-02-nowPlaying・upNext・queueView・playbackView Q-17 command の途中の通知の中', () => {
  const cases = ACTIVE_STATES.filter((state) => state !== 'ended').flatMap((state) =>
    WAITING.map((waiting) => ({ state, waiting })),
  )

  test.each([...cases, ...WAITING.map((waiting) => ({ state: 'ended' as const, waiting }))])(
    'finding-39 Q-17 [$state から / 待機 $waiting へ移る] 通知の中で観測できる全部の時点の 2 回の戻りは凍結され、同値で別の object',
    async ({ state, waiting }) => {
      const observed: Observation[] = []
      for (const route of routesTo(waiting)) observed.push(...(await observeNotifications(state, route)))

      expect(observed.length).toBeGreaterThan(0)
      expectImmutable(observed)
      for (const { reads } of observed) {
        for (const pair of Object.values(reads)) {
          for (const read of pair) expect(writablePaths(read)).toStrictEqual([])
        }
      }
    },
  )
})
