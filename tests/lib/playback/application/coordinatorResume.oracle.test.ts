// Playback の再開の確認と主体の離脱、再生ボタン以外の入口の開始位置の条件を崩した実装が落ちる検査
// （cq-078 C1〜C3、cq-079 C3〜C5、cq-080 C1〜C3、playback:ctr-12-a。web-slice-oracle-09 の R-01〜R-04・R-06〜R-11）。
// 状態へは公開の command と音声要素の事象で到達させる。控え（ResumeAdvisor）は fake に直接置く
// （実物の控えができる経路は tests/contexts の Provider のテストが見る）。
//
// 検出しない形（条件表・分岐表の行の本文の外か、観測できないもの）:
// （選んだ記録を Provider の配線が PATCH する分は tests/contexts/PlaybackProvider.resumeOracle.test.tsx が見る）
// - requestResume が resumed を返すときの保留の明示の消去を外す形と、状態の通知が別の回だけでは保留を閉じない形
//   （実物の Session では play が同期に paused を外し、別の回へは必ず loading を通るので、結果が変わらない）。
// - 尋ねずに再生するとき・選択したときに、別の回の控えまで消す形。
// - 選択の時点で控えを読むだけで使わない形。
// - 通知の回数と、キューが空の idle で離脱したときの通知の有無。
// - 離脱の後に届いた古い解決の、取り込み（adopt）・端末の記録の読み・command の戻り値。
// - 状態を変えた待ちの失敗は 3 種類だけを流すので、ほかの形が特定の状態の離脱の後にだけ崩れる形。
// - addToQueue・playNext で空のキューから始める入口の開始位置（ctr-12-a が挙げる入口の外）。
// - local の選択で play と記録の順を入れ替える形（tests/lib/playback/application/coordinator.test.ts が順を見る）。
//
// 分類の理由: tests/helpers/playbackWorld を通して APP の coordinator・session・positionReporter・positionOutbox を値で import する unit。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Episode } from '@/lib/catalog/domain/episode'
import type { ResumeChoice, ResumeRequest } from '@/lib/playback/application/ports'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import {
  createPlaybackWorld,
  currentId,
  entry,
  playable,
  settle,
  startedIds,
  stateOf,
  T0,
  T1,
  upNextIds,
  USER,
  type PlaybackWorld,
} from '../../../helpers/playbackWorld'

const DURATION = 600
const CHOICES: ReadonlyArray<ResumeChoice> = ['remote', 'local']

/** 決着を流し切る。timer に遅らせた実装の送信・解放・通知も観測できるように、timer も 1 回またぐ。 */
async function drain(): Promise<void> {
  await settle()
  await vi.advanceTimersByTimeAsync(1)
  await settle()
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(() => {
  vi.useRealTimers()
})

// ---------------------------------------------------------------------------
// 操作の道具
// ---------------------------------------------------------------------------

/** 読込の完了を知らせる（再生への移行は Coordinator が行う）。 */
async function load(w: PlaybackWorld): Promise<void> {
  w.audio.fireLoadedMetadata(DURATION)
  await drain()
}

async function play(w: PlaybackWorld, id: string, ...waiting: string[]): Promise<void> {
  await w.coordinator.startEpisode(id)
  await load(w)
  for (const next of waiting) await w.coordinator.addToQueue(entry(next))
}

async function finish(w: PlaybackWorld): Promise<void> {
  w.audio.fireEnded()
  await drain()
}

function pauseAt(w: PlaybackWorld, seconds: number): void {
  w.audio.currentTime = seconds
  w.session.pause()
}

/** 控えを置く。一時停止の記録は控えを外すので、止めた後に置く。 */
function advise(w: PlaybackWorld, id: string, seconds: number): void {
  w.advice.set(id, { positionSeconds: seconds, recordedAt: T1 })
}

/** a を position で一時停止し、控え remote を置いて確認を出した状態。 */
async function asked(w: PlaybackWorld, position = 100, remote = 500): Promise<void> {
  await play(w, 'a')
  pauseAt(w, position)
  advise(w, 'a', remote)
  expect(w.coordinator.requestResume()).toEqual({ kind: 'choose', remoteSeconds: remote, localSeconds: position })
}

const positionOf = (w: PlaybackWorld): number => w.coordinator.playbackView().position

function rejectAutoplayOnce(w: PlaybackWorld): void {
  vi.spyOn(w.audio, 'play').mockRejectedValueOnce(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }))
}

/** 結果を外から変える呼出の数。端末の記録の読み（read）は結果を変えないので含めない。 */
function effects(w: PlaybackWorld) {
  const { has, get, fetch, adopt, write, flush, updatePosition, markCompleted, start, fail, play: plays, seek } = w.portCalls()
  return { has, get, fetch, adopt, write, flush, updatePosition, markCompleted, start, fail, play: plays, seek }
}

const NO_EFFECT_KEYS = Object.keys(effects(createPlaybackWorld())) as Array<keyof ReturnType<typeof effects>>

const delta = (after: ReturnType<typeof effects>, before: ReturnType<typeof effects>) =>
  Object.fromEntries(NO_EFFECT_KEYS.map((key) => [key, after[key] - before[key]]))

const NONE = Object.fromEntries(NO_EFFECT_KEYS.map((key) => [key, 0]))

function spyAdvisor(w: PlaybackWorld) {
  return {
    note: vi.spyOn(w.resumeAdvisor, 'note'),
    pending: vi.spyOn(w.resumeAdvisor, 'pending'),
    clear: vi.spyOn(w.resumeAdvisor, 'clear'),
    reset: vi.spyOn(w.resumeAdvisor, 'reset'),
  }
}

// ---------------------------------------------------------------------------
// 状態の作り方（公開の command と音声要素の事象だけ）
// ---------------------------------------------------------------------------

type Status = 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'errored'

/** 起点が残した解決の待ち。finish は成功で決着させ、id はその結果として始まる回。 */
interface Left {
  readonly id: string
  finish(): Promise<void>
}

/** 状態を作る。解決の待ちを残す起点は Left を返す。 */
type Arrange = (w: PlaybackWorld) => Promise<void | Left>

interface Origin {
  readonly name: string
  readonly status: Status
  readonly arrange: Arrange
}

const OFFLINE_FAILURE: ApiFailure = { kind: 'network' }

/** id の解決（保存済み）を保留する。 */
function holdSaved(w: PlaybackWorld, id: string): Left {
  w.saved.add(id)
  const held = w.holdGet(id)
  return {
    id,
    finish: async () => {
      held.resolve(w.cached(id))
      await drain()
    },
  }
}

const origin = (status: Status, name: string, arrange: Arrange): Origin => ({ name: `${status} ${name}`, status, arrange })

const ORIGINS: ReadonlyArray<Origin> = [
  origin('idle', '初期', () => Promise.resolve()),
  origin('idle', '開始の失敗で要素だけ残る', async (w) => {
    for (const id of ['b', 'c']) {
      w.fetchFailures.set(id, OFFLINE_FAILURE)
      await w.coordinator.addToQueue(entry(id))
    }
  }),
  origin('idle', '離脱の後', async (w) => {
    await play(w, 'a', 'b')
    w.coordinator.stopForSubjectLeave()
  }),
  origin('idle', '最初の開始を解決中', (w) => {
    const left = holdSaved(w, 'b')
    void w.coordinator.startEpisode('b')
    return Promise.resolve(left)
  }),
  origin('loading', 'エラーから play で再読込', async (w) => {
    await play(w, 'a', 'b')
    w.audio.fireError()
    await w.session.play()
  }),
  origin('loading', '最初の開始', async (w) => {
    await w.coordinator.startEpisode('a')
  }),
  origin('loading', '一時停止で位置を動かした後の別の回', async (w) => {
    await play(w, 'a', 'b')
    pauseAt(w, 40)
    w.session.seek(70)
    await w.coordinator.startEpisode('c')
  }),
  origin('loading', '自動送りの先', async (w) => {
    await play(w, 'a', 'b', 'c')
    await finish(w)
  }),
  origin('loading', '再試行の後', async (w) => {
    await play(w, 'a', 'b')
    w.audio.fireError()
    await w.coordinator.retry()
  }),
  origin('playing', '待機なし・未記録の進みあり', async (w) => {
    await play(w, 'a')
    w.audio.fireTimeUpdate(7)
  }),
  origin('playing', '待機あり・未記録の進みあり', async (w) => {
    await play(w, 'a', 'b', 'c')
    w.audio.fireTimeUpdate(7)
  }),
  origin('paused', '待機なし', async (w) => {
    await play(w, 'a')
    pauseAt(w, 100)
  }),
  origin('paused', '待機あり・一時停止中に seek 済み', async (w) => {
    await play(w, 'a', 'b', 'c')
    pauseAt(w, 100)
    w.session.seek(130)
  }),
  origin('playing', '別の回の開始を解決中', async (w) => {
    await play(w, 'a', 'c')
    w.audio.fireTimeUpdate(7)
    const left = holdSaved(w, 'b')
    void w.coordinator.startEpisode('b')
    return left
  }),
  origin('paused', '別の回の開始を解決中', async (w) => {
    await play(w, 'a', 'c')
    pauseAt(w, 100)
    const left = holdSaved(w, 'b')
    void w.coordinator.startEpisode('b')
    return left
  }),
  origin('paused', 'エラーから play で再読込した直後（自動では再生しない）', async (w) => {
    await play(w, 'a', 'c')
    w.audio.fireTimeUpdate(100)
    w.audio.fireError()
    await w.session.play()
    await load(w)
  }),
  origin('ended', '次なし', async (w) => {
    await play(w, 'a')
    await finish(w)
  }),
  origin('ended', '自動の次を解決中', async (w) => {
    await play(w, 'a', 'b', 'c')
    const left = holdSaved(w, 'b')
    await finish(w)
    return left
  }),
  origin('ended', '利用者の開始が失敗して次が残る', async (w) => {
    await play(w, 'a', 'b', 'c')
    const held = w.holdFetch('x')
    const pending = w.coordinator.startEpisode('x')
    await finish(w)
    held.resolve({ ok: false, failure: OFFLINE_FAILURE })
    await pending
  }),
  origin('errored', '再生中の media エラー', async (w) => {
    await play(w, 'a', 'b', 'c')
    w.audio.fireTimeUpdate(7)
    w.audio.fireError()
  }),
  origin('errored', '読込中の media エラー・待機なし', async (w) => {
    await w.coordinator.startEpisode('a')
    w.audio.fireError()
  }),
  origin('errored', '自動再生の拒否', async (w) => {
    rejectAutoplayOnce(w)
    await play(w, 'a', 'b')
  }),
  origin('errored', '自動送りの取得失敗', async (w) => {
    await play(w, 'a', 'b', 'c')
    w.fetchFailures.set('b', OFFLINE_FAILURE)
    await finish(w)
  }),
  origin('errored', '自動送りの先が未保存でオフライン（その後に接続が戻る）', async (w) => {
    await play(w, 'a', 'b', 'c')
    w.env.online = false
    await finish(w)
    w.env.online = true
    expect(w.session.state()).toMatchObject({ reason: { kind: 'source_unavailable' } })
  }),
  origin('errored', '再試行を解決中', async (w) => {
    await play(w, 'a', 'c')
    w.audio.fireError()
    const left = holdSaved(w, 'a')
    void w.coordinator.retry()
    return left
  }),
  origin('errored', '再試行の再失敗', async (w) => {
    await play(w, 'a', 'b')
    w.audio.fireError()
    w.fetchFailures.set('a', OFFLINE_FAILURE)
    await w.coordinator.retry()
  }),
]

const rows = <T extends { readonly name: string }>(list: ReadonlyArray<T>): Array<[string, T]> => list.map((row) => [row.name, row])

const NOT_PAUSED = ORIGINS.filter((o) => o.status !== 'paused')
const PAUSED_ORIGINS = ORIGINS.filter((o) => o.status === 'paused')

/** 起点を作り、狙った状態に居ることを確かめる。 */
async function reach(w: PlaybackWorld, from: Origin): Promise<void | Left> {
  const left = await from.arrange(w)
  await drain()
  expect(stateOf(w).status).toBe(from.status)
  return left
}

// ---------------------------------------------------------------------------
// paused で尋ねる条件が欠ける形
// ---------------------------------------------------------------------------

interface Lack {
  readonly name: string
  readonly arrange: (w: PlaybackWorld) => Promise<void>
}

const pausedWith = (name: string, position: number, remote: number | null, extra: (w: PlaybackWorld) => void = () => {}): Lack => ({
  name,
  arrange: async (w) => {
    await play(w, 'a', 'b')
    pauseAt(w, position)
    if (remote !== null) advise(w, 'a', remote)
    extra(w)
  },
})

const LACKS: ReadonlyArray<Lack> = [
  pausedWith('前面でない（控えは先）', 100, 500, (w) => {
    w.env.foreground = false
  }),
  pausedWith('前面でない（控えは後ろ）', 300.5, 20, (w) => {
    w.env.foreground = false
  }),
  pausedWith('控えなし', 100, null),
  pausedWith('控えは別の回だけ', 100, null, (w) => advise(w, 'b', 500)),
  pausedWith('控えが先に 14.99', 100, 114.99),
  pausedWith('控えが後ろに 14.99', 100, 85.01),
  pausedWith('控えが同じ位置', 100, 100),
]

// ---------------------------------------------------------------------------
// R-01（cq-078 C1）
// ---------------------------------------------------------------------------

describe('cq-078 C1 R-01: paused・前面・控えあり・差 15 以上のときだけ choose を返し、再生しない（差は前後どちらでも）', () => {
  test.each<[string, number, number]>([
    ['後ろに 15 ちょうど', 100, 85],
    ['後ろに 15 ちょうど（小数）', 320.5, 305.5],
    ['後ろに大きく', 500, 10],
    ['控えが先頭', 40.5, 0],
    ['今の位置が先頭（控えは先に 15 ちょうど）', 0, 15],
    ['対照: 先に 15 ちょうど', 100, 115],
    ['対照: 先に大きく（小数）', 12.25, 580.75],
  ])('R-01 %s は choose', async (_name, position, remote) => {
    const w = createPlaybackWorld()
    await play(w, 'a')
    pauseAt(w, position)
    advise(w, 'a', remote)
    // 一時停止の記録の送信が決着してから数える。
    await drain()
    const before = effects(w)

    const result = w.coordinator.requestResume()
    await drain()

    expect(result).toEqual({ kind: 'choose', remoteSeconds: remote, localSeconds: position })
    expect(delta(effects(w), before)).toEqual(NONE)
    expect(stateOf(w)).toEqual({ status: 'paused', id: 'a' })

    // 確認の保留が控えられている。
    w.coordinator.chooseResume('remote')
    await drain()
    expect(positionOf(w)).toBe(remote)
    expect(stateOf(w)).toEqual({ status: 'playing', id: 'a' })
  })

  test.each(
    PAUSED_ORIGINS.flatMap((o) => [15, -15].map((offset): [string, number, Origin] => [o.name, offset, o])),
  )('R-01 paused の起点によらず、差 15 以上なら choose: %s（控えとの差 %s）', async (_name, offset, from) => {
    const w = createPlaybackWorld()
    await reach(w, from)
    const position = positionOf(w)
    advise(w, 'a', position + offset)
    const before = effects(w)

    const result = w.coordinator.requestResume()
    await drain()

    expect(result).toEqual({ kind: 'choose', remoteSeconds: position + offset, localSeconds: position })
    expect(delta(effects(w), before)).toEqual(NONE)
  })

  test('R-01 一時停止中に seek した後は、止めた位置ではなく今の位置との差で決める', async () => {
    for (const [remote, expected] of [
      [100, 'choose'],
      [290, 'resumed'],
    ] as const) {
      const w = createPlaybackWorld()
      await play(w, 'a')
      pauseAt(w, 100)
      w.session.seek(300)
      advise(w, 'a', remote)

      expect(w.coordinator.requestResume().kind).toBe(expected)
    }
  })

  test.each(rows(LACKS))('R-01 条件が欠ければ resumed で再生し、控えを消す: %s', async (_name, lack) => {
    const w = createPlaybackWorld()
    await lack.arrange(w)
    await drain()
    const before = effects(w)

    const result = w.coordinator.requestResume()
    await drain()

    expect(result).toEqual({ kind: 'resumed' })
    expect(delta(effects(w), before)).toEqual({ ...NONE, play: 1 })
    expect(stateOf(w)).toEqual({ status: 'playing', id: 'a' })
    expect(w.advice.has('a')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// R-02（cq-078 C2）
// ---------------------------------------------------------------------------

describe('cq-078 C2 R-02: paused でなければ resumed を返し、再生も控えの操作もしない', () => {
  test.each(rows(NOT_PAUSED))('R-02 %s', async (_name, from) => {
    const w = createPlaybackWorld()
    await reach(w, from)
    // この回と a の両方に、尋ねる条件を満たす控えを置く。
    advise(w, stateOf(w).id ?? 'a', 500)
    advise(w, 'a', 500)
    const advisor = spyAdvisor(w)
    const plays = w.portCalls().play

    const result = w.coordinator.requestResume()
    await drain()

    expect(result).toEqual({ kind: 'resumed' })
    expect(w.portCalls().play - plays).toBe(0)
    expect(advisor.pending).not.toHaveBeenCalled()
    expect(advisor.clear).not.toHaveBeenCalled()
    expect(advisor.note).not.toHaveBeenCalled()
    expect(advisor.reset).not.toHaveBeenCalled()
    expect(stateOf(w).status).toBe(from.status)
  })

  test.each(rows(PAUSED_ORIGINS))('R-02 paused の起点によらず、条件が欠ければ再生して控えを消す: %s', async (_name, from) => {
    const w = createPlaybackWorld()
    await reach(w, from)
    advise(w, 'a', positionOf(w) + 14.99)
    const plays = w.portCalls().play

    expect(w.coordinator.requestResume()).toEqual({ kind: 'resumed' })
    await drain()

    expect(w.portCalls().play - plays).toBe(1)
    expect(stateOf(w)).toEqual({ status: 'playing', id: 'a' })
    expect(w.advice.has('a')).toBe(false)
  })

  test('R-02 対照: paused では play を 1 回呼び、控えを読む', async () => {
    const w = createPlaybackWorld()
    await play(w, 'a')
    pauseAt(w, 100)
    advise(w, 'a', 105)
    const advisor = spyAdvisor(w)
    const plays = w.portCalls().play

    expect(w.coordinator.requestResume()).toEqual({ kind: 'resumed' })

    expect(w.portCalls().play - plays).toBe(1)
    expect(advisor.pending).toHaveBeenCalledWith('a')
    expect(advisor.clear).toHaveBeenCalledWith('a')
  })
})

// ---------------------------------------------------------------------------
// R-03（cq-078 C3）
// ---------------------------------------------------------------------------

describe('cq-078 C3 R-03: requestResume の戻り値は凍結済みで、choose は呼ぶたびに作る', () => {
  test.each(rows(NOT_PAUSED))('R-03 resumed は凍結済み: %s', async (_name, from) => {
    const w = createPlaybackWorld()
    await reach(w, from)

    const result = w.coordinator.requestResume()

    expect(result.kind).toBe('resumed')
    expect(Object.isFrozen(result)).toBe(true)
  })

  test.each(rows(LACKS))('R-03 resumed は凍結済み: paused で %s', async (_name, lack) => {
    const w = createPlaybackWorld()
    await lack.arrange(w)

    const result = w.coordinator.requestResume()

    expect(result.kind).toBe('resumed')
    expect(Object.isFrozen(result)).toBe(true)
  })

  test.each(rows(PAUSED_ORIGINS))('R-03 choose も resumed も凍結済み: paused の起点 %s', async (_name, from) => {
    const w = createPlaybackWorld()
    await reach(w, from)
    const position = positionOf(w)

    advise(w, 'a', position + 15)
    const choose = w.coordinator.requestResume()
    advise(w, 'a', position)
    const resumed = w.coordinator.requestResume()

    expect([choose.kind, resumed.kind]).toEqual(['choose', 'resumed'])
    expect(Object.isFrozen(choose)).toBe(true)
    expect(Object.isFrozen(resumed)).toBe(true)
  })

  test.each<[string, number, number, number]>([
    ['控えが先', 100, 500, 420.5],
    ['控えが後ろ', 300, 20, 45],
  ])('R-03 choose は凍結済みで、呼ぶたびにその時の控えから作る: %s', async (_name, position, first, second) => {
    const w = createPlaybackWorld()
    await play(w, 'a')
    pauseAt(w, position)
    advise(w, 'a', first)

    const one = w.coordinator.requestResume()
    const again = w.coordinator.requestResume()
    advise(w, 'a', second)
    const replaced = w.coordinator.requestResume()

    const expected = (remote: number): ResumeRequest => ({ kind: 'choose', remoteSeconds: remote, localSeconds: position })
    expect([one, again, replaced]).toEqual([expected(first), expected(first), expected(second)])
    for (const result of [one, again, replaced]) expect(Object.isFrozen(result)).toBe(true)
    expect(again).not.toBe(one)
  })
})

// ---------------------------------------------------------------------------
// R-04（cq-079 C3）
// ---------------------------------------------------------------------------

interface LocalChoice {
  readonly name: string
  /** 控えの位置。省くと 580（どの行の位置よりも先）。 */
  readonly remote?: number
  /** 確認を出す直前の paused を作り、その時の位置を返す。時計は呼ぶ側が進める。 */
  readonly arrange: (w: PlaybackWorld) => Promise<number>
}

async function periodicThenPause(w: PlaybackWorld, pauseSeconds: number, ...periodic: number[]): Promise<number> {
  await play(w, 'a')
  for (const [index, seconds] of periodic.entries()) {
    w.env.now = T0 + index * 10
    w.audio.fireTimeUpdate(seconds)
  }
  w.env.now = T0 + 500
  pauseAt(w, pauseSeconds)
  return pauseSeconds
}

const LOCAL_CHOICES: ReadonlyArray<LocalChoice> = [
  { name: '周期の書込の位置で止めた（停止では書かない）', arrange: (w) => periodicThenPause(w, 100, 100) },
  { name: '周期の書込の後、先の位置で止めた', arrange: (w) => periodicThenPause(w, 112.5, 100) },
  { name: '周期の書込を 2 回した後、後ろの位置で止めた', arrange: (w) => periodicThenPause(w, 33, 20.5, 45) },
  {
    name: '一時停止中の seek の後（まだ書いていない位置）',
    arrange: async (w) => {
      await periodicThenPause(w, 100, 100)
      w.session.seek(260.5)
      return 260.5
    },
  },
  {
    name: '待機がある',
    arrange: async (w) => {
      await periodicThenPause(w, 100, 100)
      for (const id of ['b', 'c']) await w.coordinator.addToQueue(entry(id))
      return 100
    },
  },
  {
    name: 'エラーから play で再読込した直後（一度も再生に移っていない paused）',
    arrange: async (w) => {
      await play(w, 'a')
      w.env.now = T0
      w.audio.fireTimeUpdate(70)
      w.audio.fireError()
      await w.session.play()
      await load(w)
      return 70
    },
  },
  {
    name: '別の回の開始を解決中',
    arrange: async (w) => {
      await periodicThenPause(w, 100, 100)
      holdSaved(w, 'b')
      void w.coordinator.startEpisode('b')
      await drain()
      return 100
    },
  },
  {
    name: '総時間が不明（0）の回',
    arrange: async (w) => {
      await w.coordinator.startEpisode('a')
      w.audio.fireLoadedMetadata(0)
      await drain()
      w.env.now = T0
      w.audio.fireTimeUpdate(100)
      pauseAt(w, 100)
      return 100
    },
  },
  {
    name: '一度も書いていない（開始位置のまま止めた）',
    arrange: async (w) => {
      w.catalog.set('a', playable('a', { durationSeconds: DURATION, serverPositionSeconds: 40, serverPositionRecordedAt: T1 }))
      await play(w, 'a')
      pauseAt(w, 40)
      return 40
    },
  },
  { name: '控えが後ろに 15 ちょうど', remote: 232.5, arrange: (w) => periodicThenPause(w, 247.5, 200) },
  { name: '控えが大きく後ろ', remote: 6.25, arrange: (w) => periodicThenPause(w, 431, 180.5) },
  {
    name: '読込の直後に止めた（位置 0）',
    remote: 73.25,
    arrange: async (w) => {
      await play(w, 'a')
      w.env.now = T0 + 500
      pauseAt(w, 0)
      return 0
    },
  },
]

describe('cq-079 C3 R-04: local は seek せずに再生し、今の位置を選んだ時刻で記録して送り、控えを消す', () => {
  test.each(rows(LOCAL_CHOICES))('R-04 %s', async (_name, row) => {
    const w = createPlaybackWorld({ realOutbox: true })
    const position = await row.arrange(w)
    const remote = row.remote ?? 580
    advise(w, 'a', remote)
    expect(w.coordinator.requestResume()).toEqual({ kind: 'choose', remoteSeconds: remote, localSeconds: position })
    await drain()
    const before = effects(w)
    const selectedAt = T0 + 90_000
    w.env.now = selectedAt

    w.coordinator.chooseResume('local')
    await drain()

    expect(w.write.mock.calls.at(-1)).toEqual([USER, 'a', { positionSeconds: position, recordedAt: selectedAt, synced: false }])
    expect(w.updatePosition.mock.calls.at(-1)).toEqual(['a', position, selectedAt])
    expect(w.write.mock.calls.length).toBeGreaterThan(before.write)
    expect(w.updatePosition.mock.calls.length).toBeGreaterThan(before.updatePosition)
    expect(w.portCalls().seek - before.seek).toBe(0)
    expect(w.portCalls().play - before.play).toBe(1)
    expect(positionOf(w)).toBe(position)
    expect(stateOf(w)).toEqual({ status: 'playing', id: 'a' })
    expect(w.advice.has('a')).toBe(false)
  })

  // 記録の主体が無いと Reporter は何もしないので、控えは選択の側で消える必要がある。
  test.each<[string, number, number]>([
    ['控えが先', 100, 500],
    ['控えが後ろ', 372.5, 41],
  ])('R-04 記録の主体が無いときも、seek せずに再生して控えを消す: %s', async (_name, position, remote) => {
    const w = createPlaybackWorld()
    await asked(w, position, remote)
    w.env.recording = null
    const before = effects(w)

    w.coordinator.chooseResume('local')
    await drain()

    expect(w.portCalls().seek - before.seek).toBe(0)
    expect(w.portCalls().play - before.play).toBe(1)
    expect(w.advice.has('a')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// R-06（cq-079 C4）
// ---------------------------------------------------------------------------

/** 選んでも何も起こらない: 呼出・状態・キュー・控えのどれも変わらない。 */
async function expectNoEffect(w: PlaybackWorld, choice: ResumeChoice): Promise<void> {
  const advisor = spyAdvisor(w)
  const before = effects(w)
  const state = w.session.state()
  const queue = [currentId(w), upNextIds(w)]

  w.coordinator.chooseResume(choice)
  await drain()

  expect(delta(effects(w), before)).toEqual(NONE)
  expect(w.session.state()).toBe(state)
  expect([currentId(w), upNextIds(w)]).toEqual(queue)
  expect(advisor.clear).not.toHaveBeenCalled()
  expect(advisor.note).not.toHaveBeenCalled()
  expect(advisor.reset).not.toHaveBeenCalled()
}

interface Invalidation {
  readonly name: string
  readonly status: Status
  readonly id: string | null
  /** 確認を出し、無効にする。 */
  readonly arrange: (w: PlaybackWorld) => Promise<void>
}

const invalidation = (name: string, status: Status, id: string | null, arrange: Invalidation['arrange']): Invalidation => ({
  name,
  status,
  id,
  arrange,
})

const afterAsked =
  (invalidate: (w: PlaybackWorld) => Promise<void>): Invalidation['arrange'] =>
  async (w) => {
    await asked(w)
    await invalidate(w)
    await drain()
  }

/** 確認が出たまま条件が欠け、paused を外れずに requestResume が resumed を返す。 */
const resumedBy = (lack: (w: PlaybackWorld) => void, restore: (w: PlaybackWorld) => void = () => {}): ((w: PlaybackWorld) => Promise<void>) => (w) => {
  lack(w)
  expect(stateOf(w).status).toBe('paused')
  expect(w.coordinator.requestResume()).toEqual({ kind: 'resumed' })
  restore(w)
  return Promise.resolve()
}

const RESUMED_PATHS: ReadonlyArray<readonly [string, (w: PlaybackWorld) => Promise<void>]> = [
  [
    '前面でなくなって',
    resumedBy(
      (w) => {
        w.env.foreground = false
      },
      (w) => {
        w.env.foreground = true
      },
    ),
  ],
  ['控えが無くなって', resumedBy((w) => void w.advice.delete('a'))],
  ['控えが近い値に置き換わって', resumedBy((w) => advise(w, 'a', 108))],
  ['seek で差が縮んで', resumedBy((w) => w.session.seek(490))],
]

const INVALIDATIONS: ReadonlyArray<Invalidation> = [
  invalidation(
    'paused でなくなった: play で再生中',
    'playing',
    'a',
    afterAsked(async (w) => void (await w.session.play())),
  ),
  invalidation(
    'paused でなくなった: 同じ回を開き直して読込中',
    'loading',
    'a',
    afterAsked(async (w) => void (await w.coordinator.startEpisode('a'))),
  ),
  invalidation(
    'paused でなくなった: play が拒否されて errored',
    'errored',
    'a',
    afterAsked(async (w) => {
      rejectAutoplayOnce(w)
      await w.session.play()
    }),
  ),
  invalidation(
    'paused でなくなった: 再生し終えて ended',
    'ended',
    'a',
    afterAsked(async (w) => {
      await w.session.play()
      await finish(w)
    }),
  ),
  invalidation(
    '戻った後: play して pause',
    'paused',
    'a',
    afterAsked(async (w) => {
      await w.session.play()
      w.session.pause()
    }),
  ),
  invalidation(
    '戻った後: 同じ回を開き直して pause',
    'paused',
    'a',
    afterAsked(async (w) => {
      await w.coordinator.startEpisode('a')
      await load(w)
      w.session.pause()
    }),
  ),
  invalidation(
    '戻った後: エラーから再試行して pause',
    'paused',
    'a',
    afterAsked(async (w) => {
      await w.session.play()
      w.audio.fireError()
      await w.coordinator.retry()
      await load(w)
      w.session.pause()
    }),
  ),
  invalidation(
    '戻った後: 再生し終えて開き直して pause',
    'paused',
    'a',
    afterAsked(async (w) => {
      await w.session.play()
      await finish(w)
      await w.coordinator.startEpisode('a')
      await load(w)
      w.session.pause()
    }),
  ),
  invalidation(
    '別の回になった: 別の回の読込中',
    'loading',
    'b',
    afterAsked(async (w) => void (await w.coordinator.startEpisode('b'))),
  ),
  invalidation(
    '別の回になった: 別の回を開始して pause',
    'paused',
    'b',
    afterAsked(async (w) => {
      await w.coordinator.startEpisode('b')
      await load(w)
      w.session.pause()
      advise(w, 'b', 450)
    }),
  ),
  invalidation(
    '別の回になった: 次へ送って pause',
    'paused',
    'b',
    afterAsked(async (w) => {
      await w.coordinator.addToQueue(entry('b'))
      await w.coordinator.skipToNext()
      await load(w)
      w.session.pause()
    }),
  ),
  invalidation(
    '別の回になった: 自動送りの先で pause',
    'paused',
    'b',
    afterAsked(async (w) => {
      await w.coordinator.addToQueue(entry('b'))
      await w.session.play()
      await finish(w)
      await load(w)
      w.session.pause()
    }),
  ),
  invalidation(
    '停止した: 主体の離脱',
    'idle',
    null,
    afterAsked((w) => Promise.resolve(w.coordinator.stopForSubjectLeave())),
  ),
  invalidation(
    '停止した: 離脱の後に同じ回を開き直して pause',
    'paused',
    'a',
    afterAsked(async (w) => {
      w.coordinator.stopForSubjectLeave()
      await w.coordinator.startEpisode('a')
      await load(w)
      w.session.pause()
    }),
  ),
  ...RESUMED_PATHS.flatMap(([name, resume]) => [
    invalidation(`resumed を返した: ${name}（再生中）`, 'playing', 'a', afterAsked(resume)),
    invalidation(
      `resumed を返した: ${name}（その後 pause）`,
      'paused',
      'a',
      afterAsked(async (w) => {
        await resume(w)
        await drain()
        w.session.pause()
      }),
    ),
  ]),
  ...CHOICES.flatMap((first) => [
    invalidation(`選択済み: ${first} を選んだ後（再生中）`, 'playing', 'a', afterAsked((w) => Promise.resolve(w.coordinator.chooseResume(first)))),
    invalidation(
      `選択済み: ${first} を選んだ後に pause`,
      'paused',
      'a',
      afterAsked(async (w) => {
        w.coordinator.chooseResume(first)
        await drain()
        w.session.pause()
      }),
    ),
  ]),
]

describe('cq-079 C4 R-06: 有効な確認の保留が無ければ、どちらの選択も何もしない', () => {
  // 選択ごとに作り直す。同じ世界で続けて選ぶと、先の呼出が保留を消して後の呼出を覆う。
  const pairs = <T extends { readonly name: string }>(list: ReadonlyArray<T>): Array<[ResumeChoice, string, T]> =>
    CHOICES.flatMap((choice) => list.map((row): [ResumeChoice, string, T] => [choice, row.name, row]))

  test.each(pairs(ORIGINS))('R-06 確認を出していない %s: %s', async (choice, _name, from) => {
    const w = createPlaybackWorld()
    const left = await reach(w, from)
    // 選択の時点で控えを読み直す実装が動けるように、尋ねる条件を満たす控えを置く。
    advise(w, stateOf(w).id ?? 'a', 500)

    await expectNoEffect(w, choice)

    // 待ち中の解決は捨てない。
    if (left) {
      const starts = w.portCalls().start
      await left.finish()
      expect(w.portCalls().start - starts).toBe(1)
      expect(startedIds(w).at(-1)).toBe(left.id)
    }
  })

  test.each(pairs(INVALIDATIONS))('R-06 %s: %s', async (choice, _name, row) => {
    const w = createPlaybackWorld()
    await row.arrange(w)
    expect(stateOf(w)).toEqual({ status: row.status, id: row.id })

    await expectNoEffect(w, choice)
  })

  test.each(
    CHOICES.flatMap((first) => CHOICES.map((second): [ResumeChoice, ResumeChoice] => [first, second])),
  )('R-06 選択済み: %s を選んでいる最中の通知の中で %s を呼んでも何もしない', async (first, second) => {
    const w = createPlaybackWorld()
    await asked(w)
    const before = effects(w)
    let reentered = 0
    w.coordinator.subscribe(() => {
      if (reentered > 0) return
      reentered += 1
      w.coordinator.chooseResume(second)
    })

    w.coordinator.chooseResume(first)
    await drain()

    expect(reentered).toBe(1)
    expect(w.portCalls().seek - before.seek).toBe(first === 'remote' ? 1 : 0)
    expect(w.portCalls().play - before.play).toBe(1)
    expect(w.portCalls().write - before.write).toBe(first === 'local' ? 1 : 0)
  })
})

// ---------------------------------------------------------------------------
// R-07（cq-079 C5）
// ---------------------------------------------------------------------------

const CONFIRMED = 500.5

const REPLACEMENTS: ReadonlyArray<readonly [string, (w: PlaybackWorld) => void]> = [
  ['さらに先', (w) => advise(w, 'a', 560)],
  ['尋ねない近さ', (w) => advise(w, 'a', 105)],
  ['後ろ', (w) => advise(w, 'a', 20.5)],
  ['今の位置と同じ', (w) => advise(w, 'a', 100)],
  ['控えが無くなった', (w) => void w.advice.delete('a')],
]

describe('cq-079 C5 R-07: 選択は確認を出した時点の位置を使う（控えを読み直さない。再生位置を動かさない場合）', () => {
  test.each(REPLACEMENTS)('R-07 local: 確認の後に控えが置き換わる（%s）→ seek せず今の位置を送る', async (_name, replace) => {
    const w = createPlaybackWorld({ realOutbox: true })
    await asked(w, 100, CONFIRMED)
    replace(w)
    const before = effects(w)

    w.coordinator.chooseResume('local')
    await drain()

    expect(w.portCalls().seek - before.seek).toBe(0)
    expect(w.portCalls().play - before.play).toBe(1)
    expect(w.write.mock.calls.at(-1)?.[2].positionSeconds).toBe(100)
    expect(w.updatePosition.mock.calls.at(-1)?.slice(0, 2)).toEqual(['a', 100])
    expect(positionOf(w)).toBe(100)
    expect(stateOf(w)).toEqual({ status: 'playing', id: 'a' })
  })

  test.each(REPLACEMENTS)('R-07 remote: 確認の後に控えが置き換わる（%s）→ 確認の時の位置へ', async (_name, replace) => {
    const w = createPlaybackWorld()
    await asked(w, 100, CONFIRMED)
    replace(w)

    w.coordinator.chooseResume('remote')
    await drain()

    expect(positionOf(w)).toBe(CONFIRMED)
    expect(w.audio.currentTime).toBe(CONFIRMED)
    expect(stateOf(w)).toEqual({ status: 'playing', id: 'a' })
  })

  test.each(
    CHOICES.flatMap((choice) => PAUSED_ORIGINS.map((o): [ResumeChoice, string, Origin] => [choice, o.name, o])),
  )('R-07 %s: paused の起点によらず、確認の時の位置を使う: %s', async (choice, _name, from) => {
    const w = createPlaybackWorld()
    await reach(w, from)
    const position = positionOf(w)
    advise(w, 'a', CONFIRMED)
    expect(w.coordinator.requestResume().kind).toBe('choose')
    advise(w, 'a', position + 30)

    w.coordinator.chooseResume(choice)
    await drain()

    expect(positionOf(w)).toBe(choice === 'remote' ? CONFIRMED : position)
    expect(stateOf(w)).toEqual({ status: 'playing', id: 'a' })
  })

  test.each<[ResumeChoice, number]>([
    ['remote', 300],
    ['local', 100],
  ])('R-07 確認を出し直したら、後の確認の位置を使う: %s', async (choice, expected) => {
    const w = createPlaybackWorld()
    await asked(w, 100, CONFIRMED)
    advise(w, 'a', 300)
    expect(w.coordinator.requestResume()).toEqual({ kind: 'choose', remoteSeconds: 300, localSeconds: 100 })

    w.coordinator.chooseResume(choice)
    await drain()

    expect(positionOf(w)).toBe(expected)
  })
})

// 確認中に再生位置を動かした場合（shared-dec-60）: local は動かした後の位置、remote は確認時に取り込んだ位置。
// 一時停止のまま位置だけが動けば保留は残る（web-dec-183）。その公開の経路は seek と seekRelative の 2 つ。
interface MovedWhileAsked {
  readonly name: string
  /** 確認を出した時点の位置。 */
  readonly local: number
  readonly remote: number
  readonly move: (w: PlaybackWorld) => void
  readonly moved: number
  /** 確認の後に控えを置き換える位置。 */
  readonly replaced: number
}

const MOVES: ReadonlyArray<MovedWhileAsked> = [
  { name: 'seek で先へ', local: 100, remote: 500.5, move: (w) => w.session.seek(260.5), moved: 260.5, replaced: 560 },
  { name: 'seekRelative で後ろへ', local: 372.5, remote: 41, move: (w) => w.session.seekRelative(-15), moved: 357.5, replaced: 215.5 },
  { name: 'seek で別の端末の位置の近くへ', local: 100, remote: 500.5, move: (w) => w.session.seek(495.25), moved: 495.25, replaced: 560 },
]

async function askedThenMoved(w: PlaybackWorld, row: MovedWhileAsked): Promise<void> {
  await asked(w, row.local, row.remote)
  // 置き換えは移動より先に行う。移動の通知で控えを取り直す実装を落とすため。
  advise(w, 'a', row.replaced)
  row.move(w)
  await drain()
  expect(stateOf(w)).toEqual({ status: 'paused', id: 'a' })
  expect(positionOf(w)).toBe(row.moved)
}

describe('cq-079 C5 R-07: 確認中に再生位置を動かした後の選択', () => {
  test.each(rows(MOVES))('R-07 local: %s → 動かした後の位置から再生し、その位置を記録して送る', async (_name, row) => {
    const w = createPlaybackWorld({ realOutbox: true })
    await askedThenMoved(w, row)
    const before = effects(w)

    w.coordinator.chooseResume('local')
    await drain()

    expect(w.portCalls().seek - before.seek).toBe(0)
    expect(positionOf(w)).toBe(row.moved)
    expect(w.audio.currentTime).toBe(row.moved)
    expect(w.write.mock.calls.at(-1)?.[2].positionSeconds).toBe(row.moved)
    expect(w.updatePosition.mock.calls.at(-1)?.slice(0, 2)).toEqual(['a', row.moved])
    expect(stateOf(w)).toEqual({ status: 'playing', id: 'a' })
  })

  test.each(rows(MOVES))('R-07 remote: %s → 確認の時に取り込んだ位置から再生する', async (_name, row) => {
    const w = createPlaybackWorld()
    await askedThenMoved(w, row)

    w.coordinator.chooseResume('remote')
    await drain()

    expect(positionOf(w)).toBe(row.remote)
    expect(w.audio.currentTime).toBe(row.remote)
    expect(stateOf(w)).toEqual({ status: 'playing', id: 'a' })
  })
})

// ---------------------------------------------------------------------------
// R-08・R-09（cq-080 C1・C2）
// ---------------------------------------------------------------------------

const snapshot = (w: PlaybackWorld) => ({
  status: stateOf(w).status,
  nowPlaying: w.coordinator.nowPlaying(),
  upNext: upNextIds(w),
})

const EMPTY = { status: 'idle', nowPlaying: null, upNext: [] }

describe('cq-080 C1 R-08: 離脱で idle・キュー空・nowPlaying は null になり、購読者へ通知する', () => {
  test.each(rows(ORIGINS))('R-08 %s', async (_name, from) => {
    const w = createPlaybackWorld()
    await reach(w, from)
    const changes = from.status !== 'idle' || upNextIds(w).length > 0
    const seen: Array<ReturnType<typeof snapshot>> = []
    w.coordinator.subscribe(() => seen.push(snapshot(w)))

    w.coordinator.stopForSubjectLeave()
    await drain()

    expect(snapshot(w)).toEqual(EMPTY)
    // 変わるものがある起点では、購読者が空になった後の形を受け取る。
    if (changes) expect(seen.at(-1)).toEqual(EMPTY)

    // キューが空なので、次の追加は直ちに開始し、待機は残らない。
    expect(await w.coordinator.addToQueue(entry('z'))).toEqual({ ok: true })
    expect(startedIds(w).at(-1)).toBe('z')
    expect(currentId(w)).toBe('z')
    expect(upNextIds(w)).toEqual([])
  })

  test.each(rows(ORIGINS))('R-08 %s: 離脱の後の選択は無作用で、同じ回を開き直しても尋ねない', async (_name, from) => {
    for (const choice of CHOICES) {
      const w = createPlaybackWorld()
      await reach(w, from)
      const id = stateOf(w).id ?? 'a'
      advise(w, id, 500)
      // paused の起点では確認を出したまま離脱する。
      if (from.status === 'paused') expect(w.coordinator.requestResume().kind).toBe('choose')

      w.coordinator.stopForSubjectLeave()
      await drain()
      await expectNoEffect(w, choice)

      w.fetchFailures.delete(id)
      await w.coordinator.startEpisode(id)
      await load(w)
      w.session.pause()
      expect(stateOf(w)).toEqual({ status: 'paused', id })
      expect(w.coordinator.requestResume()).toEqual({ kind: 'resumed' })
    }
  })
})

describe('cq-080 C2 R-09: 離脱は位置も完聴も送らない', () => {
  test.each(rows(ORIGINS))('R-09 %s', async (_name, from) => {
    const w = createPlaybackWorld()
    const left = await reach(w, from)
    const sends = () => {
      const { write, flush, updatePosition, markCompleted } = w.portCalls()
      return { write, flush, updatePosition, markCompleted }
    }
    const before = sends()

    w.coordinator.stopForSubjectLeave()
    await drain()
    expect(sends()).toEqual(before)

    // 待ちが決着し、外した音声要素の事象が遅れて届いても送らない。
    await left?.finish()
    w.audio.fireTimeUpdate(400)
    w.audio.fireEnded()
    await drain()
    expect(sends()).toEqual(before)
  })
})

// ---------------------------------------------------------------------------
// R-10（cq-080 C3）
// ---------------------------------------------------------------------------

type Broken = {
  readonly name: string
  /** 次の id の解決を保留する。戻り値を呼ぶとこの形で失敗する。 */
  hold(w: PlaybackWorld, id: string): () => void
}

// 種類を足し忘れると型検査が落ちる。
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

const fetchSettles = (name: string, result: (id: string) => Awaited<ReturnType<PlaybackWorld['fetch']>>): Broken => ({
  name,
  hold: (w, id) => {
    const held = w.holdFetch(id)
    return () => held.resolve(result(id))
  },
})

const unplayable = (name: string, episode: (id: string) => Episode): Broken =>
  fetchSettles(`not_playable ${name}`, (id) => ({ ok: true, value: episode(id) }))

const BROKEN: ReadonlyArray<Broken> = [
  ...Object.values(API_FAILURES).map((failure) => fetchSettles(`fetch ${failure.kind}`, () => ({ ok: false, failure }))),
  unplayable('generating', (id) => ({ kind: 'generating', id, title: `wip ${id}`, difficulty: 'toeic_600', createdAt: '2026-02-02' })),
  unplayable('failed', (id) => ({ kind: 'failed', id, title: `ng ${id}`, reason: 'generation_failed' })),
  {
    name: 'offline_uncached',
    hold: (w, id) => {
      w.env.online = false
      const held = w.holdHas(id)
      return () => held.resolve(false)
    },
  },
  {
    name: 'has の reject',
    hold: (w, id) => {
      const held = w.holdHas(id)
      return () => held.reject(new TypeError('cache is not available'))
    },
  },
  {
    name: 'get が null',
    hold: (w, id) => {
      w.saved.add(id)
      const held = w.holdGet(id)
      return () => held.resolve(null)
    },
  },
  {
    name: 'get の reject',
    hold: (w, id) => {
      w.saved.add(id)
      const held = w.holdGet(id)
      return () => held.reject(new DOMException('quota', 'QuotaExceededError'))
    },
  },
]

/** 解決の待ち。prepare で離脱の時点の状態の手前を作り、begin で待ちを作る command を呼ぶ。 */
interface Waiting {
  readonly name: string
  readonly target: string
  /** 離脱の時点の session の状態。 */
  readonly status: Status
  readonly prepare: (w: PlaybackWorld) => Promise<void>
  readonly begin: (w: PlaybackWorld) => Promise<void>
  /** 待ちを作った後に、待ったまま状態を変える。 */
  readonly then?: (w: PlaybackWorld) => Promise<void>
}

const startB = (w: PlaybackWorld): Promise<void> => {
  void w.coordinator.startEpisode('b')
  return Promise.resolve()
}
const skip = (w: PlaybackWorld): Promise<void> => {
  void w.coordinator.skipToNext()
  return Promise.resolve()
}
const retry = (w: PlaybackWorld): Promise<void> => {
  void w.coordinator.retry()
  return Promise.resolve()
}
const userStart = (status: Status, prepare: Waiting['prepare']): Waiting => ({
  name: `利用者の開始（${status}）`,
  target: 'b',
  status,
  prepare,
  begin: startB,
})
const skipWait = (status: Status, prepare: Waiting['prepare']): Waiting => ({
  name: `skipToNext（${status}）`,
  target: 'b',
  status,
  prepare,
  begin: skip,
})
const retryWait = (status: Status, then?: Waiting['then']): Waiting => ({
  name: `retry（${status}）`,
  target: 'a',
  status,
  prepare: async (w) => {
    await play(w, 'a', 'c')
    w.audio.fireError()
  },
  begin: retry,
  then,
})

/** 待ちの 4 種類を 1 つずつ。失敗の全部の形と掛ける。 */
const BASE_WAITINGS: ReadonlyArray<Waiting> = [
  userStart('playing', (w) => play(w, 'a', 'c')),
  {
    name: '自動の開始（ended）',
    target: 'b',
    status: 'ended',
    prepare: (w) => play(w, 'a', 'b', 'c'),
    begin: (w) => finish(w),
  },
  skipWait('playing', (w) => play(w, 'a', 'b', 'c')),
  retryWait('errored'),
]

/** 離脱の時点の状態を変えた待ち（自動の開始は ended でしか待てない）。 */
const STATE_WAITINGS: ReadonlyArray<Waiting> = [
  userStart('idle', () => Promise.resolve()),
  userStart('loading', async (w) => {
    await w.coordinator.startEpisode('a')
  }),
  userStart('paused', async (w) => {
    await play(w, 'a', 'c')
    pauseAt(w, 100)
  }),
  userStart('ended', async (w) => {
    await play(w, 'a')
    await finish(w)
  }),
  userStart('errored', async (w) => {
    await play(w, 'a', 'c')
    w.audio.fireError()
  }),
  skipWait('idle', async (w) => {
    for (const id of ['b', 'c']) {
      w.fetchFailures.set(id, OFFLINE_FAILURE)
      await w.coordinator.addToQueue(entry(id))
      w.fetchFailures.delete(id)
    }
  }),
  skipWait('loading', async (w) => {
    await w.coordinator.startEpisode('a')
    await w.coordinator.addToQueue(entry('b'))
  }),
  skipWait('paused', async (w) => {
    await play(w, 'a', 'b', 'c')
    pauseAt(w, 100)
  }),
  skipWait('ended', async (w) => {
    await play(w, 'a', 'b', 'c')
    const held = w.holdFetch('x')
    const pending = w.coordinator.startEpisode('x')
    await finish(w)
    held.resolve({ ok: false, failure: OFFLINE_FAILURE })
    await pending
  }),
  skipWait('errored', async (w) => {
    await play(w, 'a', 'b', 'c')
    w.audio.fireError()
  }),
  retryWait('loading', (w) => w.session.play()),
  retryWait('playing', async (w) => {
    await w.session.play()
    await load(w)
    await w.session.play()
  }),
  retryWait('paused', async (w) => {
    await w.session.play()
    await load(w)
  }),
]

/** 古い解決が届く時点: 離脱の直後か、離脱の後に別の回を開始した後か。 */
const TIMINGS = ['離脱の直後に解決', '離脱の後に別の回を開始してから解決'] as const

/** 待ちを作り、狙った状態に居ることを確かめる。 */
async function startWaiting(w: PlaybackWorld, waiting: Waiting): Promise<void> {
  await waiting.begin(w)
  await drain()
  // 対象の回の解決が始まって、保留されている。
  expect(w.has.mock.calls.at(-1)).toEqual([waiting.target])
  await waiting.then?.(w)
  await drain()
  expect(stateOf(w).status).toBe(waiting.status)
}

async function leaveWhileWaiting(
  w: PlaybackWorld,
  timing: (typeof TIMINGS)[number],
  settleOld: () => void,
): Promise<void> {
  w.coordinator.stopForSubjectLeave()
  if (timing === TIMINGS[1]) {
    // 保存済みの回は、接続の有無に関わらず開始できる。
    w.saved.add('n')
    expect(await w.coordinator.startEpisode('n')).toEqual({ ok: true })
    await load(w)
  }
  const before = effects(w)
  const state = w.session.state()
  const queue = [currentId(w), upNextIds(w)]

  settleOld()
  await drain()

  expect(w.portCalls().start - before.start).toBe(0)
  expect(w.portCalls().fail - before.fail).toBe(0)
  expect(w.portCalls().write - before.write).toBe(0)
  expect(w.portCalls().markCompleted - before.markCompleted).toBe(0)
  expect(w.session.state()).toBe(state)
  expect([currentId(w), upNextIds(w)]).toEqual(queue)
  expect(upNextIds(w)).toEqual([])
  expect(currentId(w)).toBe(timing === TIMINGS[1] ? 'n' : null)
}

/** 捨てた後も、開始と自動送りが効く。 */
async function expectStillWorks(w: PlaybackWorld): Promise<void> {
  w.env.online = true
  await play(w, 'x', 'y')
  expect(stateOf(w)).toEqual({ status: 'playing', id: 'x' })
  await finish(w)
  expect(startedIds(w).at(-1)).toBe('y')
}

const waitRows = (list: ReadonlyArray<Waiting>) =>
  TIMINGS.flatMap((timing) =>
    list.map((waiting): [string, (typeof TIMINGS)[number], Waiting] => [waiting.name, timing, waiting]),
  )

async function successAfterLeave(timing: (typeof TIMINGS)[number], waiting: Waiting): Promise<void> {
  const w = createPlaybackWorld()
  await waiting.prepare(w)
  w.saved.add(waiting.target)
  const release = vi.fn<() => void>()
  const held = w.holdGet(waiting.target)
  await startWaiting(w, waiting)

  await leaveWhileWaiting(w, timing, () => held.resolve(w.cached(waiting.target, { audioHandle: { release } })))

  expect(release).toHaveBeenCalledTimes(1)
  await expectStillWorks(w)
  expect(release).toHaveBeenCalledTimes(1)
}

async function failureAfterLeave(timing: (typeof TIMINGS)[number], waiting: Waiting, broken: Broken): Promise<void> {
  const w = createPlaybackWorld()
  await waiting.prepare(w)
  const settleOld = broken.hold(w, waiting.target)
  await startWaiting(w, waiting)

  await leaveWhileWaiting(w, timing, settleOld)

  await expectStillWorks(w)
}

/** 状態を変えた待ちと掛ける失敗の形（開始前の失敗の 3 種類を 1 つずつ）。 */
const ONE_PER_KIND = BROKEN.filter((b) => ['fetch timeout', 'not_playable generating', 'offline_uncached'].includes(b.name))

describe('cq-080 C3 R-10: 離脱の前から待っている解決は開始せず、1 回だけ解放する', () => {
  test.each(waitRows([...BASE_WAITINGS, ...STATE_WAITINGS]))('R-10 成功で解決: %s（%s）', async (_name, timing, waiting) => {
    await successAfterLeave(timing, waiting)
  })

  describe.each(rows(BROKEN))('R-10 失敗で解決（%s）', (_brokenName, broken) => {
    test.each(waitRows(BASE_WAITINGS))('%s（%s）', async (_name, timing, waiting) => {
      await failureAfterLeave(timing, waiting, broken)
    })
  })

  describe.each(rows(ONE_PER_KIND))('R-10 状態を変えた待ちが失敗で解決（%s）', (_brokenName, broken) => {
    test.each(waitRows(STATE_WAITINGS))('%s（%s）', async (_name, timing, waiting) => {
      await failureAfterLeave(timing, waiting, broken)
    })
  })

  test.each([
    ['待ちを作った順に解決', [0, 1]],
    ['逆の順に解決', [1, 0]],
  ] as const)('R-10 利用者の開始と skipToNext の 2 つを待って離脱: %s → それぞれ 1 回だけ解放', async (_name, order) => {
    const w = createPlaybackWorld()
    await play(w, 'a', 'b', 'c')
    const waits = ['d', 'b'].map((id) => {
      w.saved.add(id)
      return { id, held: w.holdGet(id), release: vi.fn<() => void>() }
    })
    const skip = w.coordinator.skipToNext()
    const start = w.coordinator.startEpisode('d')
    await drain()
    const starts = w.portCalls().start

    w.coordinator.stopForSubjectLeave()
    for (const index of order) {
      const { id, held, release } = waits[index]
      held.resolve(w.cached(id, { audioHandle: { release } }))
      await drain()
    }
    await Promise.all([skip, start])

    expect(w.portCalls().start).toBe(starts)
    for (const { release } of waits) expect(release).toHaveBeenCalledTimes(1)
    expect(snapshot(w)).toEqual(EMPTY)
  })
})

// ---------------------------------------------------------------------------
// R-11（playback:ctr-12-a）
// ---------------------------------------------------------------------------

interface Entry {
  readonly name: string
  readonly target: string
  readonly prepare: (w: PlaybackWorld) => Promise<void>
  readonly enter: (w: PlaybackWorld) => Promise<unknown>
}

const direct = (from: string, prepare: Entry['prepare']): Entry => ({
  name: `直接の開始（${from}）`,
  target: 'b',
  prepare,
  enter: (w) => w.coordinator.startEpisode('b'),
})

const skipEntry = (from: string, prepare: Entry['prepare']): Entry => ({
  name: `skipToNext（${from}）`,
  target: 'b',
  prepare,
  enter: (w) => w.coordinator.skipToNext(),
})

/** a を止めて確認を出したまま、待機に b を置く。 */
async function askedWithNext(w: PlaybackWorld): Promise<void> {
  await asked(w)
  await w.coordinator.addToQueue(entry('b'))
}

/** 別の回の開始を解決中にする（決着させない）。 */
async function pendingStart(w: PlaybackWorld): Promise<void> {
  w.holdFetch('h')
  void w.coordinator.startEpisode('h')
  await drain()
}

/** a が終わり、自動の次の b を解決中にする。 */
async function pendingAuto(w: PlaybackWorld): Promise<void> {
  await play(w, 'a', 'b', 'c')
  w.holdFetch('b')
  await finish(w)
}

const whilePending = (from: string, prepare: Entry['prepare']): ReadonlyArray<Entry> => {
  const withPending: Entry['prepare'] = async (w) => {
    await prepare(w)
    await pendingStart(w)
  }
  return [direct(`${from}・別の回を解決中`, withPending), skipEntry(`${from}・別の回を解決中`, withPending)]
}

const ENTRIES: ReadonlyArray<Entry> = [
  ...whilePending('idle', async (w) => {
    w.fetchFailures.set('b', OFFLINE_FAILURE)
    await w.coordinator.addToQueue(entry('b'))
    w.fetchFailures.delete('b')
  }),
  ...whilePending('playing', (w) => play(w, 'a', 'b')),
  ...whilePending('paused', askedWithNext),
  direct('ended・自動の次を解決中', pendingAuto),
  skipEntry('ended・自動の次を解決中', pendingAuto),
  {
    name: 'retry（別の回を解決中）',
    target: 'a',
    prepare: async (w) => {
      await play(w, 'a', 'b')
      w.audio.fireError()
      await pendingStart(w)
    },
    enter: (w) => w.coordinator.retry(),
  },
  direct('errored・別の回を解決中', async (w) => {
    await play(w, 'a')
    w.audio.fireError()
    await pendingStart(w)
  }),
  direct('idle', () => Promise.resolve()),
  direct('loading', async (w) => {
    await w.coordinator.startEpisode('a')
  }),
  direct('playing', (w) => play(w, 'a')),
  direct('確認を出した paused', async (w) => {
    await asked(w)
  }),
  direct('ended', async (w) => {
    await play(w, 'a')
    await finish(w)
  }),
  direct('errored', async (w) => {
    await play(w, 'a')
    w.audio.fireError()
  }),
  skipEntry('idle', async (w) => {
    w.fetchFailures.set('b', OFFLINE_FAILURE)
    await w.coordinator.addToQueue(entry('b'))
    w.fetchFailures.delete('b')
  }),
  skipEntry('loading', async (w) => {
    await w.coordinator.startEpisode('a')
    await w.coordinator.addToQueue(entry('b'))
  }),
  skipEntry('playing', (w) => play(w, 'a', 'b')),
  skipEntry('確認を出した paused', askedWithNext),
  skipEntry('ended', async (w) => {
    await play(w, 'a', 'b')
    const held = w.holdFetch('x')
    const pending = w.coordinator.startEpisode('x')
    await finish(w)
    held.resolve({ ok: false, failure: OFFLINE_FAILURE })
    await pending
  }),
  skipEntry('errored', async (w) => {
    await play(w, 'a', 'b')
    w.audio.fireError()
  }),
  {
    name: 'retry（再生中の media エラー）',
    target: 'a',
    prepare: async (w) => {
      await play(w, 'a')
      w.audio.fireError()
    },
    enter: (w) => w.coordinator.retry(),
  },
  {
    name: 'retry（読込中の media エラー）',
    target: 'a',
    prepare: async (w) => {
      await w.coordinator.startEpisode('a')
      w.audio.fireError()
    },
    enter: (w) => w.coordinator.retry(),
  },
  {
    name: 'retry（自動再生の拒否）',
    target: 'a',
    prepare: async (w) => {
      rejectAutoplayOnce(w)
      await play(w, 'a')
    },
    enter: (w) => w.coordinator.retry(),
  },
  {
    name: 'retry（自動送りの取得失敗）',
    target: 'b',
    prepare: async (w) => {
      await play(w, 'a', 'b')
      w.fetchFailures.set('b', OFFLINE_FAILURE)
      await finish(w)
      w.fetchFailures.delete('b')
    },
    enter: (w) => w.coordinator.retry(),
  },
  {
    name: '自動送り',
    target: 'b',
    prepare: (w) => play(w, 'a', 'b'),
    enter: (w) => finish(w),
  },
  {
    name: '自動送り（一時停止を挟んで再生し終える）',
    target: 'b',
    prepare: async (w) => {
      await askedWithNext(w)
      await w.session.play()
    },
    enter: (w) => finish(w),
  },
]

const SERVER_SECONDS = 120

/** 端末の記録の時刻と、勝つ側。サーバーの時刻は T1。 */
const RELATIONS = [
  ['端末が新しい', T1 + 1, 'device'],
  ['同時刻', T1, 'device'],
  ['サーバーが新しい', T1 - 1, 'server'],
] as const

function place(w: PlaybackWorld, id: string, device: number, recordedAt: number): void {
  w.catalog.set(
    id,
    playable(id, { durationSeconds: DURATION, serverPositionSeconds: SERVER_SECONDS, serverPositionRecordedAt: T1 }),
  )
  w.positions.set(`${USER}:${id}`, { positionSeconds: device, recordedAt, synced: true })
}

describe('playback:ctr-12-a R-11: 再生ボタン以外の入口は控えを読まず、新しい方の位置から開始する', () => {
  const cases = ENTRIES.flatMap((e) =>
    RELATIONS.flatMap(([relation, recordedAt, winner]) =>
      [50, 200.5].map(
        (device): [string, string, number, Entry, number, number] => [
          e.name,
          relation,
          device,
          e,
          recordedAt,
          winner === 'device' ? device : SERVER_SECONDS,
        ],
      ),
    ),
  )

  test.each(cases)('R-11 %s: %s（端末 %s）', async (_name, _relation, device, e, recordedAt, expected) => {
    const w = createPlaybackWorld()
    await e.prepare(w)
    place(w, e.target, device, recordedAt)
    advise(w, e.target, 500)
    advise(w, 'a', 500)
    const advisor = spyAdvisor(w)
    const starts = w.start.mock.calls.length

    await e.enter(w)
    await drain()

    expect(w.start.mock.calls.length - starts).toBe(1)
    const [episode, resume] = w.start.mock.calls[starts]
    expect([episode.id, resume]).toEqual([e.target, expected])
    expect(advisor.pending).not.toHaveBeenCalled()

    // 尋ねずに、その位置から再生へ進む。
    await load(w)
    expect(stateOf(w)).toEqual({ status: 'playing', id: e.target })
    expect(positionOf(w)).toBe(expected)
    expect(advisor.pending).not.toHaveBeenCalled()
  })

  /** 回の供給元と記録の時刻の有無を変える。serverAt が無いのは時刻の読めない値、device が無いのは端末の記録なし。 */
  interface Sources {
    readonly name: string
    readonly serverAt?: number
    /** サーバーの位置。省くと SERVER_SECONDS。 */
    readonly server?: number
    readonly device?: { readonly positionSeconds: number; readonly recordedAt: number }
    readonly cached: boolean
    readonly expected: number
  }

  const device = (positionSeconds: number, recordedAt: number) => ({ positionSeconds, recordedAt })

  const SOURCES: ReadonlyArray<Sources> = [
    { name: '保存した回・端末が新しい', serverAt: T1, device: device(50, T1 + 1), cached: true, expected: 50 },
    { name: '保存した回・同時刻', serverAt: T1, device: device(200.5, T1), cached: true, expected: 200.5 },
    { name: '保存した回・サーバーが新しい', serverAt: T1, device: device(50, T1 - 1), cached: true, expected: 120 },
    { name: 'サーバーに時刻が無い', device: device(50, 1), cached: false, expected: 50 },
    { name: '端末の記録が無い', serverAt: T1, cached: false, expected: 120 },
    { name: '端末の新しい記録が 0 秒', serverAt: T1, device: device(0, T1 + 1), cached: false, expected: 0 },
    { name: '保存した回・サーバーの新しい値が 0 秒', serverAt: T1, server: 0, device: device(318.75, T1 - 1), cached: true, expected: 0 },
  ]

  const bySource = ['直接の開始（playing）', 'retry（再生中の media エラー）', 'skipToNext（playing）', '自動送り'].flatMap((name) => {
    const found = ENTRIES.find((e) => e.name === name)
    if (!found) throw new Error(`入口 ${name} が無い`)
    return SOURCES.map((source): [string, string, Entry, Sources] => [name, source.name, found, source])
  })

  test.each(bySource)('R-11 %s: %s', async (_name, _source, e, source) => {
    const w = createPlaybackWorld()
    await e.prepare(w)
    const episode = {
      durationSeconds: DURATION,
      serverPositionSeconds: source.server ?? SERVER_SECONDS,
      serverPositionRecordedAt: source.serverAt,
    }
    if (source.cached) {
      w.saved.add(e.target)
      w.get.mockImplementationOnce(() => Promise.resolve(w.cached(e.target, episode)))
    } else {
      w.catalog.set(e.target, playable(e.target, episode))
    }
    if (source.device) w.positions.set(`${USER}:${e.target}`, { ...source.device, synced: true })
    advise(w, e.target, 500)
    const advisor = spyAdvisor(w)
    const starts = w.start.mock.calls.length

    await e.enter(w)
    await drain()

    expect(w.start.mock.calls.length - starts).toBe(1)
    const [started, resume] = w.start.mock.calls[starts]
    expect([started.id, resume]).toEqual([e.target, source.expected])
    expect(advisor.pending).not.toHaveBeenCalled()
  })

  test('R-11 対照: 同じ構成で requestResume は控えを読んで尋ねる', async () => {
    const w = createPlaybackWorld()
    place(w, 'a', 50, T1 + 1)
    await play(w, 'a')
    pauseAt(w, 50)
    advise(w, 'a', 500)
    const advisor = spyAdvisor(w)

    expect(w.coordinator.requestResume()).toEqual({ kind: 'choose', remoteSeconds: 500, localSeconds: 50 })
    expect(advisor.pending).toHaveBeenCalledWith('a')
  })
})
