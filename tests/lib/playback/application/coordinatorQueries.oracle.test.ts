// Playback の query の条件を崩した実装が落ちる検査（cq-081 C1〜C4、cq-082 C1・C2、cq-083 C1・C2、
// cq-084 C1〜C4・C7・C8、cq-085 C1〜C3。web-slice-oracle-10 の Q-01〜Q-16）。
// 状態へは公開の command・session の利用者の操作（pause）・音声要素の事象で到達させる。
//
// 検出しない形（条件表・分岐表の行の本文の外）:
// - displayTitle 自体の仕様（切り詰めの単位が絵文字の途中に当たる形）。
// - 通知の有無と回数。通知の中の値は、通知が在る時点についてだけ見る。
// - playbackView の key の集合（条件は 6 つの値を定め、ほかの key の有無は定めていない）。
// - 解決の前に失敗した errored の位置を、状態から読まずに 0 と決め打つ形（状態の position が常に 0 で、同じ値になる）。
// - savedPosition の引数の長さに負の値・NaN・Infinity を渡したときの扱い。
// - retry の解決待ちの間の position・duration・speed。解決待ちの間の session を errored のまま保つと述べた定めが無い。
// - 捨てられた開始・解決しない開始が残った後の振る舞い（自動の次へ送り）。query の条件の外。
// - 戻り値の prototype（null prototype・class の instance）。条件は key と値を定める。
// - 待機列に無い回を開始する途中の通知で、開始前の回の値を丸ごと返す形（移動の時点を公開の query から決められない）。
//
// 分類の理由: tests/helpers/playbackWorld を通して APP の coordinator・session・positionReporter を値で import する unit。
import { describe, expect, test, vi } from 'vitest'
import type { PlayableEpisode } from '@/lib/catalog/domain/episode'
import type { QueueEntryInput } from '@/lib/playback/application/ports'
import type { NowPlaying, PlaybackPrimaryAction, PlaybackView, UpNextItem } from '@/lib/playback/application/readModels'
import type { PlaybackErrorReason, PlaybackSpeed, PlaybackState } from '@/lib/playback/domain/session'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import {
  beginPlayback,
  createPlaybackWorld,
  endPlayback,
  playable,
  settle,
  stateOf,
  T1,
  upNextIds,
  USER,
  type PlaybackWorld,
} from '../../../helpers/playbackWorld'

// ---------------------------------------------------------------------------
// 共通の道具: 回と Queue の要素
// ---------------------------------------------------------------------------

/** 現在の回の id。id はどれも辞書順に並べない（並べ替える実装が期待値と偶然一致しないように）。 */
const CURRENT = 'm'
const WAITING_IDS = ['x', 'c', 'q'] as const
/** 音声要素が返す長さ。回の durationSeconds と違う値にして、出どころを区別する。 */
const AUDIO_SECONDS = 312.25

// 要素の題は、回の label（`Title <id>`）と違う値にする。
const queued = (id: string, label: Partial<Omit<QueueEntryInput, 'id'>> = {}): QueueEntryInput => ({
  id,
  title: `Queued ${id}`,
  intro: `Queued intro ${id}`,
  ...label,
})
const items = (ids: ReadonlyArray<string>): UpNextItem[] => ids.map((id) => ({ id, title: `Queued ${id}` }))

async function addAll(w: PlaybackWorld, ids: ReadonlyArray<string>): Promise<void> {
  for (const id of ids) await w.coordinator.addToQueue(queued(id))
}

/** 呼んだ後に起きる通知のたびに read を評価して控える。 */
function observe<T>(w: PlaybackWorld, read: () => T): T[] {
  const seen: T[] = []
  w.coordinator.subscribe(() => {
    seen.push(read())
  })
  return seen
}

// ---------------------------------------------------------------------------
// 共通の道具: 戻り値の比較
// ---------------------------------------------------------------------------
/**
 * 列挙できる own の key を、素の object・配列へ写す。条件が述べるのは key と値で、戻りの prototype は述べないので、
 * 比べる前に落とす。key は増減させず、値が undefined の key も残す。
 */
const plain = (value: unknown): unknown => {
  if (Array.isArray(value)) return Array.from(value as unknown[], plain)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Reflect.ownKeys(value)
      .filter((key) => Object.prototype.propertyIsEnumerable.call(value, key))
      .map((key) => [key, plain((value as Record<PropertyKey, unknown>)[key])]),
  )
}

/** 戻り値が key と値で同じか。prototype は見ない。 */
const expectSame = (actual: unknown, expected: unknown): void => {
  expect(plain(actual)).toStrictEqual(plain(expected))
}

describe('比較の道具の対照: prototype の違いだけを落とし、key と値の違いは残す', () => {
  const EXPECTED = { id: 'a', seconds: null, items: [{ id: 'b' }] }
  const bare = (value: object): object => Object.assign(Object.create(null) as object, value)
  class Model {
    readonly id = 'a'
    readonly seconds = null
    readonly items = [bare({ id: 'b' })]
  }

  test.each<[string, object]>([
    ['null prototype', bare({ id: 'a', seconds: null, items: [bare({ id: 'b' })] })],
    ['class の instance', new Model()],
  ])('対照: %s は同じ値', (_name, actual) => {
    expectSame(actual, EXPECTED)
  })

  test.each<[string, object]>([
    ['余分な key', { ...EXPECTED, extra: 1 }],
    ['欠けた key', { id: 'a', items: [{ id: 'b' }] }],
    ['値が undefined の余分な key', { ...EXPECTED, extra: undefined }],
    ['null の代わりの undefined', { ...EXPECTED, seconds: undefined }],
    ['要素の値が undefined の余分な key', { ...EXPECTED, items: [{ id: 'b', extra: undefined }] }],
    ['null prototype の余分な key', bare({ ...EXPECTED, extra: 1 })],
  ])('対照: %s は違う値', (_name, actual) => {
    expect(plain(actual)).not.toStrictEqual(EXPECTED)
  })
})

// ---------------------------------------------------------------------------
// 共通の道具: 解決の失敗の形（開始前の失敗）
// ---------------------------------------------------------------------------
type ReasonKind = PlaybackErrorReason['kind']

interface Breakage {
  readonly name: string
  readonly reason: Extract<ReasonKind, 'source_unavailable' | 'fetch_failed'>
  /** 以後の id の解決が失敗する。戻り値で元に戻す。 */
  apply(w: PlaybackWorld, id: string): () => void
}

const fetchBreakage = (failure: ApiFailure): Breakage => ({
  name: `取得の失敗 ${failure.kind}`,
  reason: 'fetch_failed',
  apply: (w, id) => {
    w.fetchFailures.set(id, failure)
    return () => w.fetchFailures.delete(id)
  },
})

const offlineBreakage: Breakage = {
  name: '圏外で未保存',
  reason: 'source_unavailable',
  apply: (w) => {
    w.env.online = false
    return () => {
      w.env.online = true
    }
  },
}

const unplayableBreakage: Breakage = {
  name: '生成中の回',
  reason: 'source_unavailable',
  apply: (w, id) => {
    const before = w.catalog.get(id)
    w.catalog.set(id, { kind: 'generating', id, title: `wip ${id}`, difficulty: 'ielts_7', createdAt: '2026-02-02' })
    return () => {
      if (before === undefined) w.catalog.delete(id)
      else w.catalog.set(id, before)
    }
  },
}

const storedNullBreakage: Breakage = {
  name: '保存庫が null',
  reason: 'source_unavailable',
  apply: (w, id) => {
    w.saved.add(id)
    w.nullGets.add(id)
    return () => {
      w.saved.delete(id)
      w.nullGets.delete(id)
    }
  },
}

const rejectedHasBreakage: Breakage = {
  name: '保存庫の reject',
  reason: 'source_unavailable',
  apply: (w, id) => {
    w.rejectingHas.set(id, new TypeError('cache is not available'))
    return () => w.rejectingHas.delete(id)
  },
}

const BREAKAGES: ReadonlyArray<Breakage> = [
  offlineBreakage,
  fetchBreakage({ kind: 'network' }),
  unplayableBreakage,
  fetchBreakage({ kind: 'server', status: 503 }),
  storedNullBreakage,
  rejectedHasBreakage,
]

type AddStep = readonly ['addToQueue' | 'playNext', string]

/** 現在の回が無いまま、失敗した追加の要素を待機列に残す。要素 1 つに失敗 1 回。 */
async function leaveFailed(
  w: PlaybackWorld,
  steps: ReadonlyArray<AddStep>,
  inputOf: (id: string) => QueueEntryInput = queued,
): Promise<void> {
  for (const [index, [command, id]] of steps.entries()) {
    const restore = BREAKAGES[index % BREAKAGES.length].apply(w, id)
    await w.coordinator[command](inputOf(id))
    restore()
  }
}

// ---------------------------------------------------------------------------
// 共通の道具: 現在の回がある状態
// ---------------------------------------------------------------------------
interface Stage {
  readonly name: string
  readonly status: PlaybackState['status']
  readonly reason?: ReasonKind
  /** 空のキューから、input の回が現在の回である状態まで進める。待機列は空で返る。 */
  reach(w: PlaybackWorld, input: QueueEntryInput, audioSeconds?: number): Promise<void>
}

const reachLoading: Stage['reach'] = async (w, input) => {
  await w.coordinator.addToQueue(input)
}
const reachPlaying: Stage['reach'] = async (w, input, audioSeconds = AUDIO_SECONDS) => {
  await reachLoading(w, input)
  await beginPlayback(w, audioSeconds)
}
const reachMediaFromLoading: Stage['reach'] = async (w, input) => {
  await reachLoading(w, input)
  w.audio.fireError()
}

const LOADING: Stage = { name: 'loading', status: 'loading', reach: reachLoading }
const PLAYING: Stage = { name: 'playing', status: 'playing', reach: reachPlaying }
const PAUSED: Stage = {
  name: 'paused',
  status: 'paused',
  reach: async (w, input, audioSeconds) => {
    await reachPlaying(w, input, audioSeconds)
    w.session.pause()
  },
}
const ENDED: Stage = {
  name: 'ended（最後の回）',
  status: 'ended',
  reach: async (w, input, audioSeconds) => {
    await reachPlaying(w, input, audioSeconds)
    await endPlayback(w)
  },
}

/** errored（解決前）の作り方は 2 通り: 再試行の失敗と、自動の次への失敗。 */
const unresolvedStages = (breakage: Breakage): ReadonlyArray<Stage> => [
  {
    name: `errored（解決前）再試行で${breakage.name}`,
    status: 'errored',
    reason: breakage.reason,
    reach: async (w, input) => {
      await reachMediaFromLoading(w, input)
      const restore = breakage.apply(w, input.id)
      await w.coordinator.retry()
      restore()
    },
  },
  {
    name: `errored（解決前）自動の次へで${breakage.name}`,
    status: 'errored',
    reason: breakage.reason,
    reach: async (w, input) => {
      await reachPlaying(w, queued('p'))
      await w.coordinator.addToQueue(input)
      const restore = breakage.apply(w, input.id)
      await endPlayback(w)
      restore()
    },
  },
]

// 理由の種類を足し忘れると型検査が落ちる。
const ERRORED_STAGES: { readonly [K in ReasonKind]: ReadonlyArray<Stage> } = {
  media: [
    { name: 'errored（再生）読み込み中の media', status: 'errored', reason: 'media', reach: reachMediaFromLoading },
    {
      name: 'errored（再生）再生中の media',
      status: 'errored',
      reason: 'media',
      reach: async (w, input, audioSeconds) => {
        await reachPlaying(w, input, audioSeconds)
        w.audio.fireError()
      },
    },
  ],
  autoplay_blocked: [
    {
      name: 'errored（再生）autoplay_blocked',
      status: 'errored',
      reason: 'autoplay_blocked',
      reach: async (w, input, audioSeconds = AUDIO_SECONDS) => {
        vi.spyOn(w.audio, 'play').mockRejectedValueOnce(new DOMException('', 'NotAllowedError'))
        await reachLoading(w, input)
        await beginPlayback(w, audioSeconds)
        await settle()
      },
    },
  ],
  source_unavailable: BREAKAGES.filter((b) => b.reason === 'source_unavailable').flatMap(unresolvedStages),
  fetch_failed: BREAKAGES.filter((b) => b.reason === 'fetch_failed').flatMap(unresolvedStages),
}

/** session が回の全体を持つ状態（nowPlaying の 3 field が値を持つ）。 */
const RESOLVED_STAGES: ReadonlyArray<Stage> = [
  LOADING,
  PLAYING,
  PAUSED,
  ENDED,
  ...ERRORED_STAGES.media,
  ...ERRORED_STAGES.autoplay_blocked,
]
/** session が id だけを持つ状態（解決の前に失敗した errored）。 */
const UNRESOLVED_STAGES: ReadonlyArray<Stage> = [...ERRORED_STAGES.source_unavailable, ...ERRORED_STAGES.fetch_failed]
const CURRENT_STAGES: ReadonlyArray<Stage> = [...RESOLVED_STAGES, ...UNRESOLVED_STAGES]

async function arrive(w: PlaybackWorld, stage: Stage, input: QueueEntryInput): Promise<void> {
  await stage.reach(w, input)
  expect(stateOf(w)).toEqual({ status: stage.status, id: input.id })
  const state = w.session.state()
  expect(state.status === 'errored' ? state.reason.kind : undefined).toBe(stage.reason)
}

// ---------------------------------------------------------------------------
// 共通の道具: nowPlaying の期待値
// ---------------------------------------------------------------------------
type Meta = Pick<PlayableEpisode, 'difficulty' | 'createdAt' | 'durationSeconds'>

const META: Meta = { difficulty: 'eiken_p1', createdAt: '2025-11-08T09:30:00Z', durationSeconds: 754.5 }

const setEpisode = (w: PlaybackWorld, id: string, extra: Partial<PlayableEpisode> = META): void => {
  w.catalog.set(id, playable(id, extra))
}
const resolvedView = (id: string, title: string, meta: Meta = META): NowPlaying => ({ episodeId: id, title, ...meta })
const unresolvedView = (id: string, title: string): NowPlaying => ({
  episodeId: id,
  title,
  difficulty: null,
  createdAt: null,
  durationSeconds: null,
})
const viewAt = (stage: Stage, id: string, title: string): NowPlaying =>
  UNRESOLVED_STAGES.includes(stage) ? unresolvedView(id, title) : resolvedView(id, title)

// ---------------------------------------------------------------------------
// 共通の道具: 利用者の開始・再試行・次へ送りの解決待ち
// ---------------------------------------------------------------------------
type UserStart = 'startEpisode' | 'skipToNext' | 'retry'
const startCases = (commands: ReadonlyArray<UserStart>) =>
  CURRENT_STAGES.flatMap((stage) =>
    commands
      .filter((command) => command !== 'retry' || stage.status === 'errored')
      .map((command) => ({ name: stage.name, stage, command })),
  )
/** 現在の回がある状態ごとの、利用者の開始の入口の全部（retry は errored だけが受ける）。 */
const PENDING_STARTS = startCases(['startEpisode', 'skipToNext', 'retry'])
/** 通ると分かるまで session もキューも変えないと定まっている開始（共有仕様 §2.11・§2.12）。retry の定めは無い。 */
const PENDING_NEW_STARTS = startCases(['startEpisode', 'skipToNext'])

/** 現在の回 m と待機 x・c。位置の見本が 0 に寄らないように、回に再開位置を持たせる。 */
async function prepareStart(w: PlaybackWorld, stage: Stage): Promise<void> {
  setEpisode(w, CURRENT, { ...META, serverPositionSeconds: 30.5 })
  await arrive(w, stage, queued(CURRENT))
  await addAll(w, ['x', 'c'])
}

/** command を呼び、取得の応答待ちになったところで返る。応答は返さない。 */
async function leavePending(w: PlaybackWorld, command: UserStart): Promise<void> {
  const target = { startEpisode: 'z', skipToNext: 'x', retry: CURRENT }[command]
  w.fetch.mockClear()
  w.holdFetch(target)
  if (command === 'startEpisode') void w.coordinator.startEpisode(target)
  else void w.coordinator[command]()
  await settle()
  // 前提: 解決が取得まで進んでいる。
  expect(w.fetch).toHaveBeenCalledWith(target)
}

// ---------------------------------------------------------------------------
// 共通の道具: 題の見本
// ---------------------------------------------------------------------------
interface LabelSample {
  readonly name: string
  readonly title: string | null
  readonly intro: string
  /** nowPlaying の題（50 字）。 */
  readonly at50: string
  /** upNext の題（40 字）。 */
  readonly at40: string
}

/** 70 字。どの 2 字も違うので、切り出しの位置と長さのずれが値に出る。 */
const INTRO = Array.from({ length: 70 }, (_, i) => String.fromCharCode(0x3041 + i)).join('')
/** 前後と途中に空白・改行がある intro。詰めたり落としたりせず先頭から数える。 */
const SPACED_INTRO = ` \n${INTRO.slice(0, 20)}  \n${INTRO.slice(20)}`
/** 題は長くても切り詰めない。 */
const LONG_TITLE = Array.from({ length: 61 }, (_, i) => String.fromCharCode(0x30a1 + i)).join('')

const fromIntro = (name: string, title: string | null, intro = INTRO): LabelSample => ({
  name,
  title,
  intro,
  at50: intro.slice(0, 50),
  at40: intro.slice(0, 40),
})
const fromTitle = (name: string, title: string, shown = title): LabelSample => ({
  name,
  title,
  intro: INTRO,
  at50: shown,
  at40: shown,
})

const LABELS: ReadonlyArray<LabelSample> = [
  fromIntro('空白だけの題', '   '),
  fromTitle('題あり', '題'),
  fromIntro('null の題', null),
  fromTitle('前後に空白のある題', '  前後に空白  ', '前後に空白'),
  fromIntro('全角空白・タブ・改行だけの題', '\u3000\t\n '),
  fromTitle('61 字の題', LONG_TITLE),
  fromIntro('空文字の題', ''),
  fromIntro('空白と改行を含む intro', null, SPACED_INTRO),
  fromTitle('絵文字と結合文字を含む題', `🎧 か\u3099 ${'👨‍👩‍👧'.repeat(10)}`),
  ...[0, 1, 39, 40, 41, 49, 50, 51].map((length) => fromIntro(`intro ${length} 字`, null, INTRO.slice(0, length))),
  { name: '絵文字の intro', title: null, intro: '😀'.repeat(30), at50: '😀'.repeat(25), at40: '😀'.repeat(20) },
  {
    name: '結合文字の intro',
    title: ' ',
    intro: 'か\u3099'.repeat(30),
    at50: 'か\u3099'.repeat(25),
    at40: 'か\u3099'.repeat(20),
  },
]

const BLANK = { title: '  ', intro: INTRO }

const labeled = (sample: LabelSample, id: string): QueueEntryInput => ({ id, title: sample.title, intro: sample.intro })
const waitingId = (index: number): string => `w${LABELS.length - index}`
const WAITING_LABEL_INPUTS = LABELS.map((sample, i) => labeled(sample, waitingId(i)))
const WAITING_LABEL_ITEMS: UpNextItem[] = LABELS.map((sample, i) => ({ id: waitingId(i), title: sample.at40 }))
/** 現在の回の題の形を、状態を変えても流すための組。 */
const labelCases = (stages: ReadonlyArray<Stage>) =>
  LABELS.flatMap((sample) => stages.map((stage) => ({ name: sample.name, at: stage.name, sample, stage })))

// ===========================================================================
// Q-01 cq-081 C1
// ===========================================================================
describe('cq-081 C1 (Q-01) nowPlaying は 5 key で、値は session の回と現在の要素から', () => {
  const METAS: ReadonlyArray<{ readonly variant: string; readonly meta: Meta }> = [
    { variant: '小数の長さ', meta: META },
    { variant: '長さ 0', meta: { difficulty: 'ielts_55', createdAt: '2024-02-29', durationSeconds: 0 } },
  ]
  const CASES = RESOLVED_STAGES.flatMap((stage) =>
    METAS.flatMap(({ variant, meta }) =>
      [[], [...WAITING_IDS]].map((waiting) => ({ name: stage.name, stage, variant, meta, waiting })),
    ),
  )

  test.each(CASES)('cq-081 C1 (Q-01) $name / $variant / 待機 $waiting', async ({ stage, meta, waiting }) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT, meta)
    await arrive(w, stage, queued(CURRENT))
    await addAll(w, waiting)

    expectSame(w.coordinator.nowPlaying(), resolvedView(CURRENT, 'Queued m', meta))
  })

  interface Path {
    readonly name: string
    readonly title: string
    /** 回 m を loading にする。 */
    readonly start: (w: PlaybackWorld) => Promise<void>
  }
  const PATHS: ReadonlyArray<Path> = [
    {
      name: '空のキューへの playNext',
      title: 'Queued m',
      start: async (w) => {
        await w.coordinator.playNext(queued(CURRENT))
      },
    },
    {
      name: '端末に保存した回の開始',
      title: 'Queued m',
      start: async (w) => {
        w.saved.add(CURRENT)
        w.holdGet(CURRENT).resolve(w.cached(CURRENT, META))
        await w.coordinator.addToQueue(queued(CURRENT))
      },
    },
    {
      name: '空のキューからの startEpisode',
      title: 'Title m',
      start: async (w) => {
        await w.coordinator.startEpisode(CURRENT)
      },
    },
    {
      name: '待機の要素の startEpisode',
      title: 'Queued m',
      start: async (w) => {
        await reachPlaying(w, queued('p'))
        await addAll(w, ['x', CURRENT])
        await w.coordinator.startEpisode(CURRENT)
      },
    },
    {
      name: 'skipToNext',
      title: 'Queued m',
      start: async (w) => {
        await reachPlaying(w, queued('p'))
        await addAll(w, [CURRENT])
        await w.coordinator.skipToNext()
      },
    },
    {
      name: '自動の次へ',
      title: 'Queued m',
      start: async (w) => {
        await reachPlaying(w, queued('p'))
        await addAll(w, [CURRENT])
        await endPlayback(w)
      },
    },
  ]

  test.each(PATHS)('cq-081 C1 (Q-01) $name の loading・playing・paused', async ({ start, title }) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    const expected = resolvedView(CURRENT, title)

    await start(w)
    expect(stateOf(w)).toEqual({ status: 'loading', id: CURRENT })
    expectSame(w.coordinator.nowPlaying(), expected)
    await beginPlayback(w, AUDIO_SECONDS)
    expect(stateOf(w).status).toBe('playing')
    expectSame(w.coordinator.nowPlaying(), expected)
    w.session.pause()
    expect(stateOf(w).status).toBe('paused')
    expectSame(w.coordinator.nowPlaying(), expected)
  })

  test('cq-081 C1 (Q-01) 再試行で取り直した回の値を返し、前の回の値を残さない', async () => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await arrive(w, ERRORED_STAGES.media[0], queued(CURRENT))
    expectSame(w.coordinator.nowPlaying(), resolvedView(CURRENT, 'Queued m'))
    const renewed: Meta = { difficulty: 'toeic_900', createdAt: '2026-07-07', durationSeconds: 33 }
    setEpisode(w, CURRENT, renewed)

    await w.coordinator.retry()

    expect(stateOf(w)).toEqual({ status: 'loading', id: CURRENT })
    expectSame(w.coordinator.nowPlaying(), resolvedView(CURRENT, 'Queued m', renewed))
  })

  test.each(PENDING_STARTS)(
    'cq-081 C1 (Q-01) $command の解決待ちの間も、session の回と現在の要素の値 — $name',
    async ({ stage, command }) => {
      const w = createPlaybackWorld()
      await prepareStart(w, stage)

      await leavePending(w, command)

      // 前提: session の回と現在の要素はまだ m。
      expect(stateOf(w).id).toBe(CURRENT)
      expect(upNextIds(w)).toEqual(['x', 'c'])
      expectSame(w.coordinator.nowPlaying(), viewAt(stage, CURRENT, 'Queued m'))
    },
  )

  test.each(['startEpisode', 'skipToNext'] as const)(
    'cq-081 C1 (Q-01) 自動の待ちを捨てて %s が失敗した後の ended は、戻した現在の要素の値',
    async (command) => {
      const w = createPlaybackWorld()
      setEpisode(w, CURRENT)
      await reachPlaying(w, queued(CURRENT))
      await addAll(w, ['x', 'c'])
      w.holdFetch('x')
      await endPlayback(w)
      // 前提: 自動の待ち中は、現在の要素が次の回に移っている。
      expect(w.coordinator.nowPlaying()).toBeNull()
      // 次へ送りは戻した後の待機の先頭 x を、開始は z を解決する。どちらも失敗させる。
      const target = command === 'skipToNext' ? 'x' : 'z'
      w.fetchFailures.set(target, { kind: 'network' })

      const result = command === 'skipToNext' ? await w.coordinator.skipToNext() : await w.coordinator.startEpisode(target)

      expect(result.ok).toBe(false)
      expect(stateOf(w)).toEqual({ status: 'ended', id: CURRENT })
      expectSame(w.coordinator.nowPlaying(), resolvedView(CURRENT, 'Queued m'))
    },
  )
})

// ===========================================================================
// Q-02 cq-081 C2
// ===========================================================================
describe('cq-081 C2 (Q-02) nowPlaying の題は displayTitle(label, 50)', () => {
  test.each(LABELS)('cq-081 C2 (Q-02) 要素の題: $name', async (sample) => {
    const w = createPlaybackWorld()
    await arrive(w, PLAYING, labeled(sample, CURRENT))

    expect(w.coordinator.nowPlaying()?.title).toBe(sample.at50)
  })

  test.each(LABELS)('cq-081 C2 (Q-02) startEpisode した回の題: $name', async (sample) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT, { label: { title: sample.title, intro: sample.intro } })

    await w.coordinator.startEpisode(CURRENT)

    expect(w.coordinator.nowPlaying()?.title).toBe(sample.at50)
  })

  test.each(CURRENT_STAGES)('cq-081 C2 (Q-02) 空白だけの題は intro の先頭 50 字 — $name', async (stage) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await arrive(w, stage, queued(CURRENT, BLANK))

    expect(w.coordinator.nowPlaying()?.title).toBe(INTRO.slice(0, 50))
  })

  // playing は上で流す。題の作り方が状態の枝ごとに分かれる形のため、一時停止と解決前の errored でも流す。
  test.each(labelCases([PAUSED, UNRESOLVED_STAGES[0]]))(
    'cq-081 C2 (Q-02) 状態を変えても同じ題: $name — $at',
    async ({ sample, stage }) => {
      const w = createPlaybackWorld()
      await arrive(w, stage, labeled(sample, CURRENT))

      expect(w.coordinator.nowPlaying()?.title).toBe(sample.at50)
    },
  )

  test('cq-081 C2 (Q-02) 同じ id を別の題で入れ直すと、新しい題', async () => {
    const w = createPlaybackWorld()
    await reachPlaying(w, queued(CURRENT))
    expect(w.coordinator.nowPlaying()?.title).toBe('Queued m')
    w.coordinator.stopForSubjectLeave()

    await w.coordinator.addToQueue(queued(CURRENT, { title: 'New m' }))

    expect(w.coordinator.nowPlaying()?.title).toBe('New m')
  })
})

// ===========================================================================
// Q-03 cq-081 C3
// ===========================================================================
describe('cq-081 C3 (Q-03) 現在の要素が無い・idle・id が違うとき nowPlaying は null', () => {
  interface IdleOrigin {
    readonly name: string
    readonly waiting: ReadonlyArray<string>
    readonly arrange: (w: PlaybackWorld) => Promise<void>
  }
  const failedOrigin = (name: string, steps: ReadonlyArray<AddStep>, waiting: ReadonlyArray<string>): IdleOrigin => ({
    name,
    waiting,
    arrange: (w) => leaveFailed(w, steps),
  })
  const IDLE_FAILED: ReadonlyArray<IdleOrigin> = [
    failedOrigin('addToQueue の失敗 1 回', [['addToQueue', 'x']], ['x']),
    failedOrigin(
      'addToQueue の失敗 2 回',
      [
        ['addToQueue', 'x'],
        ['addToQueue', 'c'],
      ],
      ['x', 'c'],
    ),
    failedOrigin('playNext の失敗 1 回', [['playNext', 'q']], ['q']),
  ]

  test('cq-081 C3 (Q-03) 初期の idle（空のキュー）', () => {
    const w = createPlaybackWorld()
    expect(w.coordinator.nowPlaying()).toBeNull()
  })

  test.each(IDLE_FAILED)('cq-081 C3 (Q-03) 開始の追加失敗の後 — $name', async ({ arrange, waiting }) => {
    const w = createPlaybackWorld()
    await arrange(w)

    expect(stateOf(w).status).toBe('idle')
    expect(upNextIds(w)).toEqual(waiting)
    expect(w.coordinator.nowPlaying()).toBeNull()
  })

  test.each(BREAKAGES)('cq-081 C3 (Q-03) 追加の開始が失敗する形ごと — $name', async (breakage) => {
    const w = createPlaybackWorld()
    breakage.apply(w, CURRENT)

    expect((await w.coordinator.addToQueue(queued(CURRENT))).ok).toBe(false)

    expect(upNextIds(w)).toEqual([CURRENT])
    expect(w.coordinator.nowPlaying()).toBeNull()
  })

  test.each(CURRENT_STAGES)('cq-081 C3 (Q-03) キュー消去の通知中と後は null — $name', async (stage) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await arrive(w, stage, queued(CURRENT))
    await addAll(w, ['b', 'c'])
    expect(w.coordinator.nowPlaying()).not.toBeNull()
    const seen = observe(w, () => ({ view: w.coordinator.nowPlaying(), waiting: upNextIds(w), status: stateOf(w).status }))

    w.coordinator.stopForSubjectLeave()

    // 消去の前の通知では現在の要素が在るので、null を求めるのはキューが空か idle の時点だけ。
    const cleared = seen.filter((o) => o.waiting.length === 0 || o.status === 'idle')
    // 前提: キューが空になった時点の通知を観測している。
    expect(cleared.some((o) => o.waiting.length === 0)).toBe(true)
    expect(cleared.map((o) => o.view)).toEqual(cleared.map(() => null))
    expect(w.coordinator.nowPlaying()).toBeNull()
  })

  // 開始の対象 b は、現在の要素があるときは待機列に置いておく。待機列から b が消えた時点で現在の要素は b である。
  const watchStart = (w: PlaybackWorld) =>
    observe(w, () => ({
      session: stateOf(w),
      moved: !upNextIds(w).includes('b'),
      view: w.coordinator.nowPlaying(),
    }))

  const expectNullWhileIdleOrMismatched = (seen: ReturnType<typeof watchStart>): void => {
    // 前提: 現在の要素が b に移った後の通知を観測している。
    expect(seen.some((o) => o.moved)).toBe(true)
    for (const o of seen) {
      if (o.session.status === 'idle' || (o.moved && o.session.id !== 'b')) expect(o.view).toBeNull()
      else if (o.view !== null) expect(o.view.episodeId).toBe(o.session.id)
    }
  }

  const START_COMMANDS = ['startEpisode', 'skipToNext'] as const
  const STARTS_FROM_CURRENT = CURRENT_STAGES.flatMap((stage) =>
    START_COMMANDS.map((command) => ({ name: stage.name, stage, command })),
  )

  test.each(STARTS_FROM_CURRENT)('cq-081 C3 (Q-03) $command の開始の通知中 — $name', async ({ stage, command }) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await arrive(w, stage, queued(CURRENT))
    await addAll(w, ['b', 'c'])
    const seen = watchStart(w)

    if (command === 'startEpisode') await w.coordinator.startEpisode('b')
    else await w.coordinator.skipToNext()

    expect(stateOf(w)).toEqual({ status: 'loading', id: 'b' })
    expectNullWhileIdleOrMismatched(seen)
    // 移動の後で session がまだ前の回を指す時点の通知は、必須にしない（通知をまとめる実装も条件を満たす）。
  })

  // 待機列に無い回は、現在の要素が移った時点を公開の query から決められない。null にすべき時点は問わず、
  // 非 null の読みがどちらかの回の全項目であること（2 つの回の値が混ざらないこと）を見る。
  test.each(CURRENT_STAGES)('cq-081 C3 (Q-03) 待機列に無い回の開始の通知中に混ざった値を返さない — $name', async (stage) => {
    const w = createPlaybackWorld()
    const nextMeta: Meta = { difficulty: 'toeic_900', createdAt: '2026-07-07', durationSeconds: 33 }
    setEpisode(w, CURRENT)
    setEpisode(w, 'b', nextMeta)
    await arrive(w, stage, queued(CURRENT))
    await addAll(w, ['x', 'c'])
    const before = w.coordinator.nowPlaying()
    expectSame(before, viewAt(stage, CURRENT, 'Queued m'))
    const seen = observe(w, () => w.coordinator.nowPlaying())

    await w.coordinator.startEpisode('b')

    const after = w.coordinator.nowPlaying()
    expectSame(after, resolvedView('b', 'Title b', nextMeta))
    expect(seen.length).toBeGreaterThan(0)
    for (const view of seen) {
      if (view !== null) expectSame(view, view.episodeId === 'b' ? after : before)
    }
  })

  const IDLE_ORIGINS: ReadonlyArray<IdleOrigin> = [
    { name: '空のキュー', waiting: [], arrange: () => Promise.resolve() },
    ...IDLE_FAILED,
  ]
  const STARTS_FROM_IDLE = IDLE_ORIGINS.flatMap((origin) =>
    (['startEpisode', 'addToQueue', 'playNext'] as const).map((command) => ({ name: origin.name, origin, command })),
  )

  test.each(STARTS_FROM_IDLE)('cq-081 C3 (Q-03) $command の開始の通知中の idle — $name', async ({ origin, command }) => {
    const w = createPlaybackWorld()
    await origin.arrange(w)
    const seen = watchStart(w)

    if (command === 'startEpisode') await w.coordinator.startEpisode('b')
    else await w.coordinator[command](queued('b'))

    expect(stateOf(w)).toEqual({ status: 'loading', id: 'b' })
    expectNullWhileIdleOrMismatched(seen)
  })

  test('cq-081 C3 (Q-03) 自動の待ち中は現在の要素と session の回の id が違うので null', async () => {
    const w = createPlaybackWorld()
    await reachPlaying(w, queued(CURRENT))
    await addAll(w, ['x', 'c'])
    w.holdFetch('x')

    await endPlayback(w)

    expect(stateOf(w)).toEqual({ status: 'ended', id: CURRENT })
    expect(upNextIds(w)).toEqual(['c'])
    expect(w.coordinator.nowPlaying()).toBeNull()
  })
})

// ===========================================================================
// Q-04 cq-081 C4
// ===========================================================================
describe('cq-081 C4 (Q-04) 解決の前に失敗した errored は difficulty・createdAt・durationSeconds が null', () => {
  const CASES = UNRESOLVED_STAGES.flatMap((stage) =>
    [[], [...WAITING_IDS]].map((waiting) => ({ name: stage.name, stage, waiting })),
  )

  test.each(CASES)('cq-081 C4 (Q-04) $name / 待機 $waiting', async ({ stage, waiting }) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await arrive(w, stage, queued(CURRENT))
    await addAll(w, waiting)

    expectSame(w.coordinator.nowPlaying(), unresolvedView(CURRENT, 'Queued m'))
  })

  test.each(BREAKAGES)('cq-081 C4 (Q-04) 照会した後の再試行の失敗で、前の値を残さない — $name', async (breakage) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await reachMediaFromLoading(w, queued(CURRENT))
    expectSame(w.coordinator.nowPlaying(), resolvedView(CURRENT, 'Queued m'))
    breakage.apply(w, CURRENT)

    await w.coordinator.retry()

    const state = w.session.state()
    expect(state.status === 'errored' ? state.reason.kind : undefined).toBe(breakage.reason)
    expectSame(w.coordinator.nowPlaying(), unresolvedView(CURRENT, 'Queued m'))
  })
})

// ===========================================================================
// Q-05 cq-082 C1
// ===========================================================================
describe('cq-082 C1 (Q-05) upNext は現在の要素より後ろを順に返し、現在の要素が無ければ全部', () => {
  interface NoCurrent {
    readonly name: string
    readonly steps: ReadonlyArray<AddStep>
    readonly expected: ReadonlyArray<string>
  }
  const NO_CURRENT: ReadonlyArray<NoCurrent> = [
    {
      name: 'addToQueue の失敗 2 回',
      steps: [
        ['addToQueue', 'x'],
        ['addToQueue', 'c'],
      ],
      expected: ['x', 'c'],
    },
    {
      name: 'addToQueue の失敗 3 回',
      steps: [
        ['addToQueue', 'x'],
        ['addToQueue', 'c'],
        ['addToQueue', 'm'],
      ],
      expected: ['x', 'c', 'm'],
    },
    {
      name: 'playNext の失敗 2 回（後の要素が前）',
      steps: [
        ['playNext', 'x'],
        ['playNext', 'c'],
      ],
      expected: ['c', 'x'],
    },
    {
      name: 'addToQueue と playNext の失敗の混在',
      steps: [
        ['addToQueue', 'x'],
        ['playNext', 'c'],
        ['addToQueue', 'm'],
      ],
      expected: ['c', 'x', 'm'],
    },
  ]

  test.each(NO_CURRENT)('cq-082 C1 (Q-05) 現在の要素なし — $name', async ({ steps, expected }) => {
    const w = createPlaybackWorld()
    await leaveFailed(w, steps)

    expect(stateOf(w).status).toBe('idle')
    expect(w.coordinator.nowPlaying()).toBeNull()
    expectSame(w.coordinator.upNext(), items(expected))
  })

  test.each(CURRENT_STAGES)('cq-082 C1 (Q-05) 現在の要素あり — $name', async (stage) => {
    const w = createPlaybackWorld()
    await arrive(w, stage, queued(CURRENT))
    await addAll(w, WAITING_IDS)

    expectSame(w.coordinator.upNext(), items(WAITING_IDS))
  })

  test('cq-082 C1 (Q-05) 現在の要素より前の要素は返さない', async () => {
    const w = createPlaybackWorld()
    await reachPlaying(w, queued(CURRENT))
    await addAll(w, ['x', 'c', 'q'])

    await w.coordinator.skipToNext()

    expect(w.coordinator.nowPlaying()?.episodeId).toBe('x')
    expectSame(w.coordinator.upNext(), items(['c', 'q']))
  })

  test('cq-082 C1 (Q-05) playNext と reorder の後の順を返す', async () => {
    const w = createPlaybackWorld()
    await reachPlaying(w, queued(CURRENT))
    await addAll(w, ['x', 'c'])

    await w.coordinator.playNext(queued('q'))
    expectSame(w.coordinator.upNext(), items(['q', 'x', 'c']))
    w.coordinator.reorder(0, 3)
    expectSame(w.coordinator.upNext(), items(['x', 'c', 'q']))
  })
})

// ===========================================================================
// Q-06 cq-082 C2
// ===========================================================================
describe('cq-082 C2 (Q-06) upNext の題は displayTitle(label, 40)', () => {
  test('cq-082 C2 (Q-06) 現在の要素あり: 題の形と字数の境', async () => {
    const w = createPlaybackWorld()
    await reachPlaying(w, queued(CURRENT))
    for (const input of WAITING_LABEL_INPUTS) await w.coordinator.addToQueue(input)

    expectSame(w.coordinator.upNext(), WAITING_LABEL_ITEMS)
  })

  test('cq-082 C2 (Q-06) 現在の要素なし: 題の形と字数の境', async () => {
    const w = createPlaybackWorld()
    const inputs = new Map(WAITING_LABEL_INPUTS.map((input) => [input.id, input]))
    await leaveFailed(
      w,
      WAITING_LABEL_INPUTS.map((input): AddStep => ['addToQueue', input.id]),
      (id) => inputs.get(id)!,
    )

    expect(w.coordinator.nowPlaying()).toBeNull()
    expectSame(w.coordinator.upNext(), WAITING_LABEL_ITEMS)
  })

  test.each(CURRENT_STAGES)('cq-082 C2 (Q-06) 空白だけの題は intro の先頭 40 字 — $name', async (stage) => {
    const w = createPlaybackWorld()
    await arrive(w, stage, queued(CURRENT))
    await w.coordinator.addToQueue(queued('b', BLANK))

    expectSame(w.coordinator.upNext(), [{ id: 'b', title: INTRO.slice(0, 40) }])
  })

  test.each(CURRENT_STAGES)('cq-082 C2 (Q-06) 題の形と字数の境は状態によらない — $name', async (stage) => {
    const w = createPlaybackWorld()
    await arrive(w, stage, queued(CURRENT))
    for (const input of WAITING_LABEL_INPUTS) await w.coordinator.addToQueue(input)

    expectSame(w.coordinator.upNext(), WAITING_LABEL_ITEMS)
  })

  test('cq-082 C2 (Q-06) 同じ id を別の題で入れ直すと、新しい題', async () => {
    const w = createPlaybackWorld()
    await reachPlaying(w, queued(CURRENT))
    await addAll(w, ['x'])
    expectSame(w.coordinator.upNext(), items(['x']))
    w.coordinator.removeFromQueue('x')

    await w.coordinator.addToQueue(queued('x', { title: 'New x' }))

    expectSame(w.coordinator.upNext(), [{ id: 'x', title: 'New x' }])
  })
})

// ===========================================================================
// Q-07 cq-083 C1
// ===========================================================================
describe('cq-083 C1 (Q-07) queueView の nowPlaying・upNext は単独の query と同値', () => {
  const expectQueueView = (w: PlaybackWorld, nowPlaying: NowPlaying | null, upNext: ReadonlyArray<UpNextItem>): void => {
    const view = w.coordinator.queueView()
    expectSame(view.upNext, upNext)
    expectSame(w.coordinator.upNext(), upNext)
    expectSame(view.nowPlaying, nowPlaying)
    expectSame(w.coordinator.nowPlaying(), nowPlaying)
  }

  test.each(CURRENT_STAGES)('cq-083 C1 (Q-07) 現在の要素あり — $name', async (stage) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await arrive(w, stage, queued(CURRENT))
    await addAll(w, WAITING_IDS)

    expectQueueView(w, viewAt(stage, CURRENT, 'Queued m'), items(WAITING_IDS))
  })

  test('cq-083 C1 (Q-07) 空のキュー', () => {
    expectQueueView(createPlaybackWorld(), null, [])
  })

  test('cq-083 C1 (Q-07) 現在の要素なしで失敗した要素が残る', async () => {
    const w = createPlaybackWorld()
    await leaveFailed(w, [
      ['addToQueue', 'x'],
      ['addToQueue', 'c'],
      ['addToQueue', 'q'],
    ])

    expectQueueView(w, null, items(['x', 'c', 'q']))
  })

  test('cq-083 C1 (Q-07) 題の形と字数の境は queueView でも 50 字と 40 字', async () => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await reachPlaying(w, queued(CURRENT, BLANK))
    for (const input of WAITING_LABEL_INPUTS) await w.coordinator.addToQueue(input)

    expectQueueView(w, resolvedView(CURRENT, INTRO.slice(0, 50)), WAITING_LABEL_ITEMS)
  })

  const UNTITLED_CASES = CURRENT_STAGES.flatMap((stage) =>
    [
      { form: 'null', title: null },
      { form: '空白だけ', title: '\u3000\t\n ' },
    ].map((untitled) => ({ name: stage.name, stage, ...untitled })),
  )

  test.each(UNTITLED_CASES)('cq-083 C1 (Q-07) 現在の回の題が $form でも intro の先頭 50 字 — $name', async ({ stage, title }) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await arrive(w, stage, queued(CURRENT, { title, intro: INTRO }))

    expectQueueView(w, viewAt(stage, CURRENT, INTRO.slice(0, 50)), [])
  })

  test('cq-083 C1 (Q-07) 現在の要素なしでも、題の形と字数の境は queueView で 40 字', async () => {
    const w = createPlaybackWorld()
    const inputs = new Map(WAITING_LABEL_INPUTS.map((input) => [input.id, input]))
    await leaveFailed(
      w,
      WAITING_LABEL_INPUTS.map((input): AddStep => ['addToQueue', input.id]),
      (id) => inputs.get(id)!,
    )

    expectQueueView(w, null, WAITING_LABEL_ITEMS)
  })

  test.each(labelCases([PLAYING, PAUSED, UNRESOLVED_STAGES[0]]))(
    'cq-083 C1 (Q-07) 現在の回の題の形ごとに同値: $name — $at',
    async ({ sample, stage }) => {
      const w = createPlaybackWorld()
      setEpisode(w, CURRENT)
      await arrive(w, stage, labeled(sample, CURRENT))

      expectQueueView(w, viewAt(stage, CURRENT, sample.at50), [])
    },
  )

  test.each(CURRENT_STAGES)('cq-083 C1 (Q-07) 待機の題の形は状態によらず 40 字 — $name', async (stage) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await arrive(w, stage, queued(CURRENT))
    for (const input of WAITING_LABEL_INPUTS) await w.coordinator.addToQueue(input)

    expectQueueView(w, viewAt(stage, CURRENT, 'Queued m'), WAITING_LABEL_ITEMS)
  })

  test.each(RESOLVED_STAGES)('cq-083 C1 (Q-07) 長さ 0 の回も同値 — $name', async (stage) => {
    const w = createPlaybackWorld()
    const meta: Meta = { ...META, durationSeconds: 0 }
    setEpisode(w, CURRENT, meta)
    await arrive(w, stage, queued(CURRENT))

    expectQueueView(w, resolvedView(CURRENT, 'Queued m', meta), [])
  })

  test('cq-083 C1 (Q-07) 再試行の失敗と成功をまたいで照会しても、前の値を返さない', async () => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await reachMediaFromLoading(w, queued(CURRENT))
    expectQueueView(w, resolvedView(CURRENT, 'Queued m'), [])
    const restore = offlineBreakage.apply(w, CURRENT)
    await w.coordinator.retry()
    expectQueueView(w, unresolvedView(CURRENT, 'Queued m'), [])
    restore()
    const renewed: Meta = { difficulty: 'toeic_900', createdAt: '2026-07-07', durationSeconds: 33 }
    setEpisode(w, CURRENT, renewed)

    await w.coordinator.retry()

    expectQueueView(w, resolvedView(CURRENT, 'Queued m', renewed), [])
  })

  test('cq-083 C1 (Q-07) 操作の途中のどの通知の時点でも同値', async () => {
    const w = createPlaybackWorld()
    const seen = observe(w, () => ({
      view: w.coordinator.queueView(),
      nowPlaying: w.coordinator.nowPlaying(),
      upNext: w.coordinator.upNext(),
    }))

    await reachPlaying(w, queued(CURRENT))
    await addAll(w, ['x', 'c'])
    await w.coordinator.playNext(queued('q'))
    w.coordinator.reorder(2, 0)
    w.coordinator.removeFromQueue('x')
    await w.coordinator.skipToNext()
    await beginPlayback(w)
    await endPlayback(w)
    await beginPlayback(w)
    w.coordinator.stopForSubjectLeave()

    // 前提: 現在の要素の有無と、待機の件数がいくつもの時点を観測している。
    expect(new Set(seen.map((o) => o.upNext.length)).size).toBeGreaterThan(2)
    expect(new Set(seen.map((o) => o.nowPlaying?.episodeId ?? null)).size).toBeGreaterThan(2)
    for (const o of seen) {
      expectSame(o.view.nowPlaying, o.nowPlaying)
      expectSame(o.view.upNext, o.upNext)
      expect(o.view.canSkipNext).toBe(o.upNext.length > 0)
    }
  })

  test.each(PENDING_STARTS)(
    'cq-083 C1 (Q-07) $command の解決待ちの間も同値 — $name',
    async ({ stage, command }) => {
      const w = createPlaybackWorld()
      await prepareStart(w, stage)

      await leavePending(w, command)

      expectQueueView(w, viewAt(stage, CURRENT, 'Queued m'), items(['x', 'c']))
    },
  )
})

// ===========================================================================
// Q-08 cq-083 C2
// ===========================================================================
describe('cq-083 C2 (Q-08) canSkipNext は待機が 1 件以上のときだけ true', () => {
  const canSkip = (w: PlaybackWorld): boolean => w.coordinator.queueView().canSkipNext

  test('cq-083 C2 (Q-08) 空のキューは false', () => {
    expect(canSkip(createPlaybackWorld())).toBe(false)
  })

  test.each(CURRENT_STAGES)('cq-083 C2 (Q-08) 現在の回だけは false で、次を足すと true — $name', async (stage) => {
    const w = createPlaybackWorld()
    await arrive(w, stage, queued(CURRENT))

    expect(canSkip(w)).toBe(false)
    await addAll(w, ['x'])
    expect(canSkip(w)).toBe(true)
    await addAll(w, ['c'])
    expect(canSkip(w)).toBe(true)
  })

  test.each(PENDING_STARTS)('cq-083 C2 (Q-08) $command の解決待ちの間も、待機が残れば true — $name', async ({ stage, command }) => {
    const w = createPlaybackWorld()
    await prepareStart(w, stage)

    await leavePending(w, command)

    expect(upNextIds(w)).toEqual(['x', 'c'])
    expect(canSkip(w)).toBe(true)
  })

  test('cq-083 C2 (Q-08) 現在の要素なしでも、失敗した要素が 1 件残れば true', async () => {
    const w = createPlaybackWorld()
    await leaveFailed(w, [['addToQueue', 'x']])
    expect(canSkip(w)).toBe(true)
  })

  test('cq-083 C2 (Q-08) 待機の要素を削除すると false', async () => {
    const w = createPlaybackWorld()
    await reachPlaying(w, queued(CURRENT))
    await addAll(w, ['x'])

    w.coordinator.removeFromQueue('x')

    expect(canSkip(w)).toBe(false)
  })

  test('cq-083 C2 (Q-08) 最後の回へ送ると、前の回が残っていても false', async () => {
    const w = createPlaybackWorld()
    await reachPlaying(w, queued(CURRENT))
    await addAll(w, ['x'])

    await w.coordinator.skipToNext()

    expect(w.coordinator.nowPlaying()?.episodeId).toBe('x')
    expect(canSkip(w)).toBe(false)
  })

  test('cq-083 C2 (Q-08) 主体の離脱の後は false', async () => {
    const w = createPlaybackWorld()
    await reachPlaying(w, queued(CURRENT))
    await addAll(w, ['x'])

    w.coordinator.stopForSubjectLeave()

    expect(canSkip(w)).toBe(false)
  })

  test.each([
    { waiting: ['x', 'c'], left: ['c'], expected: true },
    { waiting: ['x'], left: [], expected: false },
  ])('cq-083 C2 (Q-08) 自動の解決待ちの間も、残る待機 $left で決まる', async ({ waiting, left, expected }) => {
    const w = createPlaybackWorld()
    await reachPlaying(w, queued(CURRENT))
    await addAll(w, waiting)
    w.holdFetch('x')

    await endPlayback(w)

    expect(stateOf(w)).toEqual({ status: 'ended', id: CURRENT })
    expect(upNextIds(w)).toEqual(left)
    expect(canSkip(w)).toBe(expected)
  })
})

// ===========================================================================
// 共通の道具: playbackView・savedPosition を見る状態（Q-09〜Q-16）
// ===========================================================================
// 秒数は互いに違う値にして、どれを読んだかが値に出るようにする。回の長さは META.durationSeconds（754.5）。
const RESUME_SECONDS = 30.5
const HEARD_SECONDS = 41.25
const SOUGHT_SECONDS = 12.75
const DEVICE_SECONDS = 77.5
/** 状態の速度を開始の後で変えるときの値。開始の速度・照会のときの既定速度のどれとも違う。 */
const CHANGED_SPEED: PlaybackSpeed = 1.25

interface ViewValues {
  /** 音声要素が返す長さ（状態の duration。0 は不明）。 */
  readonly audio: number
  /** 回の durationSeconds（0 は不明）。 */
  readonly length: number
  /** 開始の時点の既定速度（開始した回の状態の速度になる）。 */
  readonly speed: PlaybackSpeed
}
const VALUES: ViewValues = { audio: AUDIO_SECONDS, length: META.durationSeconds, speed: 1.75 }
/** 照会の時点の既定速度。状態の速度のどれとも違う。 */
const QUERY_DEFAULT: PlaybackSpeed = 0.75

interface Scene {
  readonly name: string
  readonly status: PlaybackState['status']
  readonly reason?: ReasonKind
  readonly position: number
  /**
   * 総時間の出どころ。state は状態の正の値を回の長さより先に使う。stateOnly は現在の要素が別の回に移り
   * nowPlaying が無い ended。length は回の長さだけ。none はどちらも無い。
   */
  readonly duration: 'state' | 'stateOnly' | 'length' | 'none'
  /**
   * 速度の出どころ。carried は速度を持たない状態からの失敗で、何を持つかは domain が決めるので状態から読む。
   * default は状態が速度を持たず既定速度を返す。
   */
  readonly speed: 'start' | 'changed' | 'carried' | 'default'
  readonly arrange: (w: PlaybackWorld, v: ViewValues) => Promise<void>
}

const setViewEpisode = (w: PlaybackWorld, length: number, serverPositionSeconds = RESUME_SECONDS): void => {
  setEpisode(w, CURRENT, { ...META, durationSeconds: length, serverPositionSeconds })
}

const savePosition = (w: PlaybackWorld, user: string, id: string, positionSeconds: number): void => {
  w.positions.set(`${user}:${id}`, { positionSeconds, recordedAt: T1, synced: false })
}

const listen = async (w: PlaybackWorld, v: ViewValues): Promise<void> => {
  await reachPlaying(w, queued(CURRENT), v.audio)
  w.audio.fireTimeUpdate(HEARD_SECONDS)
}

const idle = (name: string, arrange: Scene['arrange']): Scene => ({
  name,
  status: 'idle',
  position: 0,
  duration: 'none',
  speed: 'default',
  arrange,
})
const loading = (name: string, arrange: Scene['arrange'], extra: Partial<Scene> = {}): Scene => ({
  name,
  status: 'loading',
  position: RESUME_SECONDS,
  duration: 'length',
  speed: 'start',
  arrange,
  ...extra,
})
const active = (status: 'playing' | 'paused', name: string, position: number, arrange: Scene['arrange']): Scene => ({
  name,
  status,
  position,
  duration: 'state',
  speed: 'start',
  arrange,
})
const ended = (name: string, duration: Scene['duration'], arrange: Scene['arrange']): Scene => ({
  name,
  status: 'ended',
  position: 0,
  duration,
  speed: 'default',
  arrange,
})
const failed = (name: string, reason: ReasonKind, position: number, arrange: Scene['arrange']): Scene => ({
  name,
  status: 'errored',
  reason,
  position,
  duration: 'length',
  speed: 'start',
  arrange,
})

/** 解決の前に失敗した errored。再試行は直前の状態の速度を引き継ぎ、自動の次へは ended（速度なし）から失敗する。 */
const UNRESOLVED_SCENES: ReadonlyArray<Scene> = BREAKAGES.flatMap((breakage) => {
  const [viaRetry, viaAuto] = unresolvedStages(breakage)
  const scene = (stage: Stage, speed: Scene['speed']): Scene => ({
    name: stage.name,
    status: 'errored',
    reason: breakage.reason,
    position: 0,
    duration: 'none',
    speed,
    arrange: (w) => stage.reach(w, queued(CURRENT)),
  })
  return [scene(viaRetry, 'start'), scene(viaAuto, 'carried')]
})

const SCENES: ReadonlyArray<Scene> = [
  idle('idle（初期）', () => Promise.resolve()),
  idle('idle（失敗した要素が残る）', (w) =>
    leaveFailed(w, [
      ['addToQueue', CURRENT],
      ['playNext', 'c'],
    ]),
  ),
  idle('idle（再生中の回から主体の離脱）', async (w, v) => {
    await listen(w, v)
    w.coordinator.stopForSubjectLeave()
  }),
  idle('idle（errored から主体の離脱）', async (w, v) => {
    await listen(w, v)
    w.audio.fireError()
    w.coordinator.stopForSubjectLeave()
  }),
  loading('loading（addToQueue の開始）', (w) => reachLoading(w, queued(CURRENT))),
  loading('loading（startEpisode）', async (w) => {
    await w.coordinator.startEpisode(CURRENT)
  }),
  loading('loading（次へ送り）', async (w, v) => {
    await reachPlaying(w, queued('p'), v.audio)
    await addAll(w, [CURRENT])
    await w.coordinator.skipToNext()
  }),
  loading('loading（自動の次へ）', async (w, v) => {
    await reachPlaying(w, queued('p'), v.audio)
    await addAll(w, [CURRENT])
    await endPlayback(w)
  }),
  loading('loading（media の失敗から再試行）', async (w, v) => {
    await listen(w, v)
    w.audio.fireError()
    await w.coordinator.retry()
  }),
  loading('loading（解決前の失敗から再試行）', async (w) => {
    await reachMediaFromLoading(w, queued(CURRENT))
    const restore = offlineBreakage.apply(w, CURRENT)
    await w.coordinator.retry()
    restore()
    await w.coordinator.retry()
  }),
  loading(
    'loading（先頭から）',
    async (w, v) => {
      setViewEpisode(w, v.length, 0)
      await reachLoading(w, queued(CURRENT))
    },
    { position: 0 },
  ),
  loading(
    'loading（端末の記録から再開）',
    async (w) => {
      savePosition(w, USER, CURRENT, DEVICE_SECONDS)
      await reachLoading(w, queued(CURRENT))
    },
    { position: DEVICE_SECONDS },
  ),
  loading(
    'loading（読み込み中に速度を変更）',
    async (w) => {
      await reachLoading(w, queued(CURRENT))
      w.session.setSpeed(CHANGED_SPEED)
    },
    { speed: 'changed' },
  ),
  active('playing', 'playing（addToQueue の開始）', HEARD_SECONDS, listen),
  active('playing', 'playing（次へ送りの後）', HEARD_SECONDS, async (w, v) => {
    await reachPlaying(w, queued('p'))
    await addAll(w, [CURRENT])
    await w.coordinator.skipToNext()
    await beginPlayback(w, v.audio)
    w.audio.fireTimeUpdate(HEARD_SECONDS)
  }),
  {
    ...active('playing', 'playing（再生中に速度を変更）', HEARD_SECONDS, async (w, v) => {
      await listen(w, v)
      w.session.setSpeed(CHANGED_SPEED)
    }),
    speed: 'changed',
  },
  active('paused', 'paused（再生中に一時停止）', HEARD_SECONDS, async (w, v) => {
    await listen(w, v)
    w.session.pause()
  }),
  active('paused', 'paused（始まった直後に一時停止）', RESUME_SECONDS, async (w, v) => {
    await reachPlaying(w, queued(CURRENT), v.audio)
    w.session.pause()
  }),
  active('paused', 'paused（一時停止中に移動）', SOUGHT_SECONDS, async (w, v) => {
    await listen(w, v)
    w.session.pause()
    w.session.seek(SOUGHT_SECONDS)
  }),
  active('paused', 'paused（先頭に移動）', 0, async (w, v) => {
    await listen(w, v)
    w.session.pause()
    w.session.seek(0)
  }),
  active('playing', 'playing（先頭に移動）', 0, async (w, v) => {
    await listen(w, v)
    w.audio.fireTimeUpdate(0)
  }),
  {
    ...active('paused', 'paused（一時停止中に速度を変更）', HEARD_SECONDS, async (w, v) => {
      await listen(w, v)
      w.session.pause()
      w.session.setSpeed(CHANGED_SPEED)
    }),
    speed: 'changed',
  },
  active('paused', 'paused（再開の確認中）', HEARD_SECONDS, async (w, v) => {
    await listen(w, v)
    w.session.pause()
    w.advice.set(CURRENT, { positionSeconds: 200, recordedAt: T1 })
    expect(w.coordinator.requestResume().kind).toBe('choose')
  }),
  ended('ended（最後の回）', 'state', async (w, v) => {
    await listen(w, v)
    await endPlayback(w)
  }),
  ended('ended（次あり: 自動の待ち中）', 'stateOnly', async (w, v) => {
    await listen(w, v)
    await addAll(w, ['x'])
    w.holdFetch('x')
    await endPlayback(w)
  }),
  ended('ended（次あり: 終わった後に追加）', 'state', async (w, v) => {
    await listen(w, v)
    await endPlayback(w)
    await addAll(w, ['x'])
  }),
  failed('errored（再生）読み込み中の media', 'media', RESUME_SECONDS, (w) => reachMediaFromLoading(w, queued(CURRENT))),
  failed('errored（再生）再生中の media', 'media', HEARD_SECONDS, async (w, v) => {
    await listen(w, v)
    w.audio.fireError()
  }),
  {
    ...failed('errored（再生）速度を変えた後の media', 'media', HEARD_SECONDS, async (w, v) => {
      await listen(w, v)
      w.session.setSpeed(CHANGED_SPEED)
      w.audio.fireError()
    }),
    speed: 'changed',
  },
  failed('errored（再生）autoplay_blocked', 'autoplay_blocked', RESUME_SECONDS, (w, v) =>
    ERRORED_STAGES.autoplay_blocked[0].reach(w, queued(CURRENT), v.audio),
  ),
  failed('errored（再生）media の後に圏外', 'media', HEARD_SECONDS, async (w, v) => {
    await listen(w, v)
    w.audio.fireError()
    w.env.online = false
  }),
  failed('errored（再生）autoplay_blocked（端末の記録から）', 'autoplay_blocked', DEVICE_SECONDS, async (w, v) => {
    savePosition(w, USER, CURRENT, DEVICE_SECONDS)
    await ERRORED_STAGES.autoplay_blocked[0].reach(w, queued(CURRENT), v.audio)
  }),
  ...UNRESOLVED_SCENES,
]

/** 現在の回がある状態には、待機の回を足した形も作る（idle で足すと開始になるので除く）。 */
const SCENES_WITH_WAITING: ReadonlyArray<Scene> = [
  ...SCENES,
  ...SCENES.filter((scene) => scene.status !== 'idle').map(
    (scene): Scene => ({
      ...scene,
      name: `${scene.name} + 待機`,
      arrange: async (w, v) => {
        await scene.arrange(w, v)
        await addAll(w, ['b', 'e'])
      },
    }),
  ),
]

/** 状態を作り、意図した状態と理由に着いたことを確かめてから、既定速度を照会のときの値に変える。 */
async function enter(scene: Scene, v: ViewValues = VALUES, queryDefault = QUERY_DEFAULT): Promise<PlaybackWorld> {
  const w = createPlaybackWorld()
  setViewEpisode(w, v.length)
  w.env.speed = v.speed
  // 画面と同じく通知のたびに照会し、前に返した値を使い回す形が後の照会に現れるようにする。
  w.coordinator.subscribe(() => {
    w.coordinator.playbackView()
  })
  await scene.arrange(w, v)
  const state = w.session.state()
  expect(state.status).toBe(scene.status)
  expect(state.status === 'errored' ? state.reason.kind : undefined).toBe(scene.reason)
  w.env.speed = queryDefault
  return w
}

// ===========================================================================
// Q-09 cq-084 C1
// ===========================================================================
describe('cq-084 C1 (Q-09) playbackView の status は状態、primaryAction は状態ごとの表', () => {
  const ACTION_OF: { readonly [K in PlaybackState['status']]: PlaybackPrimaryAction } = {
    idle: 'none',
    loading: 'none',
    playing: 'pause',
    paused: 'play',
    errored: 'retry',
    ended: 'replay',
  }

  test.each(SCENES_WITH_WAITING)('cq-084 C1 (Q-09) $name', async (scene) => {
    const w = await enter(scene)

    const { status, primaryAction } = w.coordinator.playbackView()

    expect({ status, primaryAction }).toStrictEqual({ status: scene.status, primaryAction: ACTION_OF[scene.status] })
  })

  // session の状態がどう変わるかは command の条件なので固定せず、照会の時点の状態に表を当てる。
  test.each(PENDING_STARTS)(
    'cq-084 C1 (Q-09) $command の解決待ちの間も、照会の時点の状態の表 — $name',
    async ({ stage, command }) => {
      const w = createPlaybackWorld()
      await prepareStart(w, stage)

      await leavePending(w, command)

      const { status } = w.session.state()
      const view = w.coordinator.playbackView()
      expect({ status: view.status, primaryAction: view.primaryAction }).toStrictEqual({
        status,
        primaryAction: ACTION_OF[status],
      })
    },
  )
})

// ===========================================================================
// Q-10 cq-084 C2
// ===========================================================================
describe('cq-084 C2 (Q-10) position は loading が再開位置、playing・paused・errored が状態の位置、idle・ended が 0', () => {
  test.each(SCENES_WITH_WAITING)('cq-084 C2 (Q-10) $name → $position', async (scene) => {
    const w = await enter(scene)

    expect(w.coordinator.playbackView().position).toBe(scene.position)
  })

  test.each(PENDING_NEW_STARTS)(
    'cq-084 C2 (Q-10) $command の解決待ちの間は、呼ぶ前の位置 — $name',
    async ({ stage, command }) => {
      const w = createPlaybackWorld()
      await prepareStart(w, stage)
      const state = w.session.state()
      const { position } = w.coordinator.playbackView()

      await leavePending(w, command)

      // 前提: 通ると分かるまで session は変わらない。
      expect(w.session.state()).toStrictEqual(state)
      expect(w.coordinator.playbackView().position).toBe(position)
    },
  )

  test('cq-084 C2 (Q-10) 状態の位置が回の長さより後ろでも、状態の位置', async () => {
    const w = createPlaybackWorld()
    setViewEpisode(w, META.durationSeconds)
    await reachPlaying(w, queued(CURRENT), 900.5)
    w.audio.fireTimeUpdate(800.25)
    expect(w.coordinator.playbackView().position).toBe(800.25)
    w.session.pause()
    expect(w.coordinator.playbackView().position).toBe(800.25)
    await w.session.play()
    w.audio.fireError()
    expect(stateOf(w).status).toBe('errored')
    expect(w.coordinator.playbackView().position).toBe(800.25)
  })
})

// ===========================================================================
// Q-11 cq-084 C3
// ===========================================================================
describe('cq-084 C3 (Q-11) duration は playing・paused・ended の状態の正の値、無ければ nowPlaying の長さ、それも無ければ 0', () => {
  interface Lengths {
    readonly label: string
    readonly audio: number
    readonly length: number
    readonly expected: { readonly [K in Scene['duration']]: number }
  }
  const LENGTHS: ReadonlyArray<Lengths> = [
    {
      label: '状態 312.25 < 回 754.5',
      audio: 312.25,
      length: 754.5,
      expected: { state: 312.25, stateOnly: 312.25, length: 754.5, none: 0 },
    },
    {
      label: '状態 900.5 > 回 754.5',
      audio: 900.5,
      length: 754.5,
      expected: { state: 900.5, stateOnly: 900.5, length: 754.5, none: 0 },
    },
    {
      label: '状態 0.5・回 754.5',
      audio: 0.5,
      length: 754.5,
      expected: { state: 0.5, stateOnly: 0.5, length: 754.5, none: 0 },
    },
    { label: '状態 0・回 754.5', audio: 0, length: 754.5, expected: { state: 754.5, stateOnly: 0, length: 754.5, none: 0 } },
    { label: '状態 0・回 0', audio: 0, length: 0, expected: { state: 0, stateOnly: 0, length: 0, none: 0 } },
    {
      label: '状態 312.25・回 0',
      audio: 312.25,
      length: 0,
      expected: { state: 312.25, stateOnly: 312.25, length: 0, none: 0 },
    },
  ]
  const CASES = SCENES.flatMap((scene) => LENGTHS.map((lengths) => ({ name: scene.name, scene, ...lengths })))

  test.each(CASES)('cq-084 C3 (Q-11) $name / $label', async ({ scene, audio, length, expected }) => {
    const w = await enter(scene, { ...VALUES, audio, length })

    expect(w.coordinator.playbackView().duration).toBe(expected[scene.duration])
  })

  test.each(PENDING_NEW_STARTS)(
    'cq-084 C3 (Q-11) $command の解決待ちの間は、呼ぶ前の総時間 — $name',
    async ({ stage, command }) => {
      const w = createPlaybackWorld()
      await prepareStart(w, stage)
      const state = w.session.state()
      const { duration } = w.coordinator.playbackView()

      await leavePending(w, command)

      // 前提: 通ると分かるまで session は変わらない。
      expect(w.session.state()).toStrictEqual(state)
      expect(w.coordinator.playbackView().duration).toBe(duration)
    },
  )

  test.each(SCENES_WITH_WAITING.slice(SCENES.length))('cq-084 C3 (Q-11) 待機があっても同じ順で決まる — $name', async (scene) => {
    const w = await enter(scene)
    const expected: { readonly [K in Scene['duration']]: number } = {
      state: VALUES.audio,
      stateOnly: VALUES.audio,
      length: VALUES.length,
      none: 0,
    }

    expect(w.coordinator.playbackView().duration).toBe(expected[scene.duration])
  })
})

// ===========================================================================
// Q-12 cq-084 C4
// ===========================================================================
describe('cq-084 C4 (Q-12) duration の代替は同じ時点の nowPlaying の長さ', () => {
  // 状態の長さが不明の playing・paused・ended と、回を持つ errored。
  const FALLBACK = SCENES.filter((s) => s.duration === 'state' || (s.status === 'errored' && s.duration === 'length'))
  const CASES = FALLBACK.flatMap((scene) => [754.5, 33.25].map((length) => ({ name: scene.name, scene, length })))

  test.each(CASES)('cq-084 C4 (Q-12) $name / 状態 0・回 $length', async ({ scene, length }) => {
    const w = await enter(scene, { ...VALUES, audio: 0, length })

    expect(w.coordinator.nowPlaying()?.durationSeconds).toBe(length)
    expect(w.coordinator.playbackView().duration).toBe(length)
  })

  const setLength = (w: PlaybackWorld, id: string, durationSeconds: number): void => {
    setEpisode(w, id, { ...META, durationSeconds })
  }

  test('cq-084 C4 (Q-12) 回を替えるたびに、その時点の回の長さを返し、前の回の値を残さない', async () => {
    const w = createPlaybackWorld()
    setLength(w, 'p', 100.5)
    setLength(w, CURRENT, 754.5)
    setLength(w, 'x', 33.25)
    setLength(w, 'c', 0)
    const expectLength = (status: PlaybackState['status'], id: string, seconds: number): void => {
      expect(stateOf(w)).toEqual({ status, id })
      expect(w.coordinator.nowPlaying()?.durationSeconds).toBe(seconds)
      expect(w.coordinator.playbackView().duration).toBe(seconds)
    }

    await w.coordinator.startEpisode('p')
    expectLength('loading', 'p', 100.5)
    await beginPlayback(w, 0)
    expectLength('playing', 'p', 100.5)
    await w.coordinator.startEpisode(CURRENT)
    expectLength('loading', CURRENT, 754.5)
    await beginPlayback(w, 0)
    expectLength('playing', CURRENT, 754.5)
    await addAll(w, ['x', 'c'])
    await w.coordinator.skipToNext()
    expectLength('loading', 'x', 33.25)
    await beginPlayback(w, 0)
    w.session.pause()
    expectLength('paused', 'x', 33.25)
    await w.session.play()
    await endPlayback(w)
    expectLength('loading', 'c', 0)
    await beginPlayback(w, 0)
    expectLength('playing', 'c', 0)
  })

  test('cq-084 C4 (Q-12) 再試行で取り直した回の長さを返す', async () => {
    const w = createPlaybackWorld()
    setLength(w, CURRENT, 754.5)
    await reachMediaFromLoading(w, queued(CURRENT))
    expect(w.coordinator.playbackView().duration).toBe(754.5)
    setLength(w, CURRENT, 33.25)

    await w.coordinator.retry()

    expect(stateOf(w)).toEqual({ status: 'loading', id: CURRENT })
    expect(w.coordinator.playbackView().duration).toBe(33.25)
  })

  test('cq-084 C4 (Q-12) 自動の待ち中は nowPlaying が無いので、終わった回の長さを使わず 0', async () => {
    const w = createPlaybackWorld()
    setLength(w, CURRENT, 754.5)
    await reachPlaying(w, queued(CURRENT), 0)
    await addAll(w, ['x'])
    w.holdFetch('x')
    expect(w.coordinator.playbackView().duration).toBe(754.5)

    await endPlayback(w)

    expect(stateOf(w)).toEqual({ status: 'ended', id: CURRENT })
    expect(w.coordinator.nowPlaying()).toBeNull()
    expect(w.coordinator.playbackView().duration).toBe(0)
  })

  test('cq-084 C4 (Q-12) 自動の待ちを捨てた後の ended は、戻した現在の回の長さ', async () => {
    const w = createPlaybackWorld()
    setLength(w, CURRENT, 754.5)
    await reachPlaying(w, queued(CURRENT), 0)
    await addAll(w, ['x'])
    w.holdFetch('x')
    await endPlayback(w)
    expect(w.coordinator.playbackView().duration).toBe(0)
    w.fetchFailures.set('z', { kind: 'network' })

    await w.coordinator.startEpisode('z')

    expect(stateOf(w)).toEqual({ status: 'ended', id: CURRENT })
    expect(w.coordinator.playbackView().duration).toBe(754.5)
  })

  test('cq-084 C4 (Q-12) 操作の途中のどの通知の時点でも、その時点の nowPlaying の長さ', async () => {
    const w = createPlaybackWorld()
    setLength(w, CURRENT, 754.5)
    setLength(w, 'x', 33.25)
    setLength(w, 'c', 100.5)
    // 音声要素の長さは常に 0（不明）にするので、総時間は代替の値だけになる。
    const seen = observe(w, () => ({
      duration: w.coordinator.playbackView().duration,
      nowPlayingSeconds: w.coordinator.nowPlaying()?.durationSeconds ?? 0,
    }))

    await reachPlaying(w, queued(CURRENT), 0)
    await addAll(w, ['x', 'c'])
    await w.coordinator.skipToNext()
    await beginPlayback(w, 0)
    await endPlayback(w)
    await beginPlayback(w, 0)
    await w.coordinator.startEpisode(CURRENT)
    await beginPlayback(w, 0)
    w.coordinator.stopForSubjectLeave()

    // 前提: 長さの違う回と、nowPlaying が無い時点を観測している。
    expect(new Set(seen.map((o) => o.nowPlayingSeconds))).toEqual(new Set([0, 754.5, 33.25, 100.5]))
    expect(seen.map((o) => o.duration)).toEqual(seen.map((o) => o.nowPlayingSeconds))
  })
})

// ===========================================================================
// Q-13 cq-084 C7
// ===========================================================================
describe('cq-084 C7 (Q-13) speed は idle・ended が既定速度、ほかは状態の速度', () => {
  interface Speeds {
    readonly start: PlaybackSpeed
    readonly queryDefault: PlaybackSpeed
    /** 照会の後で既定速度を変えた値。 */
    readonly later: PlaybackSpeed
  }
  const SPEEDS: ReadonlyArray<Speeds> = [
    { start: 1.75, queryDefault: 0.75, later: 1.5 },
    { start: 0.5, queryDefault: 2.5, later: 2 },
    // 状態の速度が 1（多くの既定値と同じ値）でも、既定速度に置き換えない。
    { start: 1, queryDefault: 0.75, later: 1.5 },
  ]
  const CASES = SCENES.flatMap((scene) => SPEEDS.map((speeds) => ({ name: scene.name, scene, ...speeds })))

  test.each(CASES)('cq-084 C7 (Q-13) $name / 開始 $start / 既定 $queryDefault', async ({ scene, start, queryDefault, later }) => {
    const w = await enter(scene, { ...VALUES, speed: start }, queryDefault)
    const state = w.session.state()
    const carried = state.status === 'idle' || state.status === 'ended' ? undefined : state.speed
    // 前提: 状態の速度は既定速度と違う値で、どちらを返したかが値に出る。
    expect(carried).not.toBe(queryDefault)
    expect(carried).not.toBe(later)
    const expectedWith = (current: PlaybackSpeed): PlaybackSpeed =>
      ({ start, changed: CHANGED_SPEED, carried: carried!, default: current })[scene.speed]

    expect(w.coordinator.playbackView().speed).toBe(expectedWith(queryDefault))
    w.env.speed = later
    expect(w.coordinator.playbackView().speed).toBe(expectedWith(later))
  })

  test.each(PENDING_NEW_STARTS)(
    'cq-084 C7 (Q-13) $command の解決待ちの間は、呼ぶ前の速度 — $name',
    async ({ stage, command }) => {
      const w = createPlaybackWorld()
      await prepareStart(w, stage)
      // 状態の速度（1）と違う既定速度にして、どちらを返したかが値に出るようにする。
      w.env.speed = QUERY_DEFAULT
      const state = w.session.state()
      const { speed } = w.coordinator.playbackView()

      await leavePending(w, command)

      // 前提: 通ると分かるまで session は変わらない。
      expect(w.session.state()).toStrictEqual(state)
      expect(w.coordinator.playbackView().speed).toBe(speed)
    },
  )
})

// ===========================================================================
// Q-14 cq-084 C8
// ===========================================================================
describe('cq-084 C8 (Q-14) failure は errored の理由から決まり、ほかの状態は null', () => {
  // 理由・取得の失敗の種類を足し忘れると型検査が落ちる。
  const FAILURE_OF: { readonly [K in ReasonKind]: PlaybackView['failure'] } = {
    media: 'media',
    autoplay_blocked: 'media',
    source_unavailable: 'unavailable',
    fetch_failed: 'unavailable',
  }
  const FETCH_FAILURES: { readonly [K in ApiFailure['kind']]: Extract<ApiFailure, { readonly kind: K }> } = {
    network: { kind: 'network' },
    timeout: { kind: 'timeout' },
    unauthorized: { kind: 'unauthorized' },
    forbidden: { kind: 'forbidden' },
    not_found: { kind: 'not_found' },
    conflict: { kind: 'conflict' },
    rate_limited: { kind: 'rate_limited', retryAfterSeconds: 30, scope: 'daily', detail: 'limit' },
    validation: { kind: 'validation', detail: 'invalid' },
    server: { kind: 'server', status: 503 },
    unknown: { kind: 'unknown', status: 418 },
  }

  test.each(SCENES_WITH_WAITING)('cq-084 C8 (Q-14) $name', async (scene) => {
    const w = await enter(scene)

    expect(w.coordinator.playbackView().failure).toBe(scene.reason === undefined ? null : FAILURE_OF[scene.reason])
  })

  // ERRORED_STAGES は理由の型で網羅されているので、理由を足すと FAILURE_OF か見本のどちらかで型検査が落ちる。
  const BY_REASON = Object.values(ERRORED_STAGES)
    .flat()
    .map((stage) => ({ name: stage.name, stage }))

  test.each(BY_REASON)('cq-084 C8 (Q-14) 理由ごと — $name', async ({ stage }) => {
    const w = createPlaybackWorld()
    setEpisode(w, CURRENT)
    await arrive(w, stage, queued(CURRENT))

    expect(w.coordinator.playbackView().failure).toBe(FAILURE_OF[stage.reason!])
  })

  test.each(Object.values(FETCH_FAILURES))('cq-084 C8 (Q-14) 取得の失敗 $kind は unavailable', async (failure) => {
    const w = createPlaybackWorld()
    await reachMediaFromLoading(w, queued(CURRENT))
    expect(w.coordinator.playbackView().failure).toBe('media')
    w.fetchFailures.set(CURRENT, failure)

    await w.coordinator.retry()

    const state = w.session.state()
    expect(state.status === 'errored' ? state.reason.kind : undefined).toBe('fetch_failed')
    expect(w.coordinator.playbackView().failure).toBe('unavailable')
  })

  test.each(PENDING_STARTS)(
    'cq-084 C8 (Q-14) $command の解決待ちの間も、照会の時点の状態の理由から — $name',
    async ({ stage, command }) => {
      const w = createPlaybackWorld()
      await prepareStart(w, stage)

      await leavePending(w, command)

      const state = w.session.state()
      expect(w.coordinator.playbackView().failure).toBe(state.status === 'errored' ? FAILURE_OF[state.reason.kind] : null)
    },
  )
})

// ===========================================================================
// Q-15 cq-085 C1
// ===========================================================================
describe('cq-085 C1 (Q-15) 記録の主体が無ければ savedPosition は端末の記録を読まず null', () => {
  const SAVED_ID = 'k'

  interface SavedCase {
    readonly name: string
    readonly record: number | null
    readonly durationSeconds: number | undefined
    /** 記録の主体があるときの値（対照）。 */
    readonly expected: number | null
  }
  const CASES: ReadonlyArray<SavedCase> = [
    { name: '記録なし', record: null, durationSeconds: 600, expected: null },
    { name: '窓の外の正の値', record: 120.5, durationSeconds: 600, expected: 120.5 },
    { name: '末尾 2 秒ちょうど', record: 598, durationSeconds: 600, expected: null },
    { name: '記録が 0', record: 0, durationSeconds: 600, expected: null },
    { name: '長さなし', record: 598, durationSeconds: undefined, expected: 598 },
  ]

  test.each(CASES)('cq-085 C1 (Q-15) $name', ({ record, durationSeconds, expected }) => {
    const w = createPlaybackWorld()
    if (record !== null) savePosition(w, USER, SAVED_ID, record)
    w.env.recording = null
    expect(w.env.sending).toBe(USER)

    expect(w.coordinator.savedPosition(SAVED_ID, durationSeconds)).toBeNull()
    expect(w.read).not.toHaveBeenCalled()

    w.env.recording = USER
    expect(w.coordinator.savedPosition(SAVED_ID, durationSeconds)).toBe(expected)
    expect(w.read).toHaveBeenCalledWith(USER, SAVED_ID)
  })

  test.each(SCENES_WITH_WAITING)('cq-085 C1 (Q-15) 再生の状態によらない — $name', async (scene) => {
    const w = await enter(scene)
    savePosition(w, USER, CURRENT, 120.5)
    savePosition(w, USER, SAVED_ID, 64.25)
    w.env.recording = null
    w.read.mockClear()

    expect(w.coordinator.savedPosition(CURRENT, 600)).toBeNull()
    expect(w.coordinator.savedPosition(CURRENT)).toBeNull()
    expect(w.coordinator.savedPosition(SAVED_ID, 600)).toBeNull()
    expect(w.read).not.toHaveBeenCalled()

    w.env.recording = USER
    expect(w.coordinator.savedPosition(CURRENT, 600)).toBe(120.5)
    expect(w.coordinator.savedPosition(SAVED_ID, 600)).toBe(64.25)
    expect(w.read).toHaveBeenCalledWith(USER, CURRENT)
    expect(w.read).toHaveBeenCalledWith(USER, SAVED_ID)
  })
})

// ===========================================================================
// Q-16 cq-085 C3
// ===========================================================================
describe('cq-085 C3 (Q-16) savedPosition は末尾 2 秒窓を通し、長さが無ければ窓を当てない', () => {
  // [記録, 渡す長さ, 期待]。長さ − 2 と等しい値は窓の内（shared-resume-03）。
  const CASES: ReadonlyArray<readonly [number, number | undefined, number | null]> = [
    [598, 600, null],
    [597.99, 600, 597.99],
    [598.01, 600, null],
    [597.5, 600, 597.5],
    [600, 600, null],
    [601.5, 600, null],
    [120, 600, 120],
    [0.25, 600, 0.25],
    [752.5, 754.5, null],
    [752.49, 754.5, 752.49],
    [752.51, 754.5, null],
    [310.25, 312.25, null],
    [310.24, 312.25, 310.24],
    [0.25, 2.5, 0.25],
    [0.5, 2.5, null],
    [0.25, 2, null],
    [0.25, 1.5, null],
    [598, undefined, 598],
    [600, undefined, 600],
    [0.25, undefined, 0.25],
    [86401.5, undefined, 86401.5],
    [598, 0, 598],
    [1.5, 0, 1.5],
  ]

  test.each(CASES)('cq-085 C3 (Q-16) 記録 %s / 長さ %s（undefined は省略） → %s', (record, durationSeconds, expected) => {
    const w = createPlaybackWorld()
    // 別の回と別の主体の記録を置き、読み違いが値に出るようにする。
    savePosition(w, USER, 'z', 222.25)
    savePosition(w, 'u-b', 'k', 333.75)
    savePosition(w, USER, 'k', record)

    expect(w.coordinator.savedPosition('k', durationSeconds)).toBe(expected)
  })

  test.each<[number, number | null]>([
    [120.5, 120.5],
    [598, null],
  ])('cq-085 C3 (Q-16) 送信済みの記録 %s も同じ扱い（長さ 600）→ %s', (record, expected) => {
    const w = createPlaybackWorld()
    w.positions.set(`${USER}:k`, { positionSeconds: record, recordedAt: T1, synced: true })

    expect(w.coordinator.savedPosition('k', 600)).toBe(expected)
  })

  // 窓は渡された長さに当てる。再生中の回の長さ（754.5）ではない。
  test.each(SCENES_WITH_WAITING)('cq-085 C3 (Q-16) 再生の状態によらず、渡された長さで窓を当てる — $name', async (scene) => {
    const w = await enter(scene)
    savePosition(w, USER, CURRENT, 598)
    expect(w.coordinator.savedPosition(CURRENT, 600)).toBeNull()
    expect(w.coordinator.savedPosition(CURRENT, 754.5)).toBe(598)

    // 再生中の回では窓の内の値。長さを省くか、より長い回として渡せば窓の外。
    savePosition(w, USER, CURRENT, 753)
    expect(w.coordinator.savedPosition(CURRENT)).toBe(753)
    expect(w.coordinator.savedPosition(CURRENT, 900.5)).toBe(753)
    expect(w.coordinator.savedPosition(CURRENT, 754.5)).toBeNull()
  })
})

// ===========================================================================
// cq-085 C2（主体の条件。Q-15 に続けて置く）
// ===========================================================================
describe('cq-085 C2 (Q-15) savedPosition は記録の主体の端末の記録を返し、その主体の記録が無ければ null', () => {
  test('cq-085 C2 (Q-15) 送信の主体が違っても、記録の主体の記録', () => {
    const w = createPlaybackWorld()
    savePosition(w, USER, 'k', 120.5)
    savePosition(w, 'u-b', 'k', 64.25)
    w.env.sending = 'u-b'

    expect(w.coordinator.savedPosition('k', 600)).toBe(120.5)
  })

  test('cq-085 C2 (Q-15) 記録の主体が交代したら、新しい主体の記録', () => {
    const w = createPlaybackWorld()
    savePosition(w, USER, 'k', 120.5)
    savePosition(w, 'u-b', 'k', 64.25)
    expect(w.coordinator.savedPosition('k', 600)).toBe(120.5)

    w.env.recording = 'u-b'

    expect(w.coordinator.savedPosition('k', 600)).toBe(64.25)
  })

  test.each(['u-b', null])('cq-085 C2 (Q-15) ほかの主体にだけ記録があれば null（送信の主体 %s）', (sending) => {
    const w = createPlaybackWorld()
    savePosition(w, 'u-b', 'k', 64.25)
    w.env.sending = sending

    expect(w.coordinator.savedPosition('k', 600)).toBeNull()
  })
})
