// PlaybackCoordinator の検査で使う道具。tests/lib/playback/application/coordinator.test.ts の局所の道具を複写し、
// 解決を任意の形で失敗させる口（ApiFailure の指定・保存庫の reject の理由・has の保留）、呼出数の控え、実物の outbox を足した。
// 既存のテストファイルは変えないので複写する（web-slice-oracle-08）。
//
// 実 Session ＋ MockAudio ＋ 実 PositionReporter。外界（保存庫・取得・端末の位置・送信）は関数 double。
import { vi } from 'vitest'
import { createPlaybackCoordinator } from '@/lib/playback/application/coordinator'
import { createPositionOutbox } from '@/lib/playback/application/positionOutbox'
import type { PositionOutbox } from '@/lib/playback/application/positionOutbox'
import { createPositionReporter } from '@/lib/playback/application/positionReporter'
import type { ResumeAdvisor } from '@/lib/playback/application/resumeAdvisor'
import type {
  EpisodeSource,
  LocalPositionStore,
  OfflineLibrary,
  PositionSubject,
  PositionSync,
  RemotePosition,
  StoredPosition,
} from '@/lib/playback/application/ports'
import { createPlaybackSession } from '@/lib/playback/application/session'
import type { PlaybackSession } from '@/lib/playback/application/session'
import type { Episode, PlayableEpisode } from '@/lib/catalog/domain/episode'
import type { PlaybackSpeed } from '@/lib/playback/domain/session'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'
import { MockAudio } from './mockAudio'

export interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(reason: Error): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

export const settle = async (): Promise<void> => {
  for (let i = 0; i < 40; i += 1) await Promise.resolve()
}

export const T0 = 1_000_000
export const T1 = 2_000_000
export const USER = 'u-a'

const OK_VOID: Result<void, ApiFailure> = { ok: true, value: undefined }

export const playable = (id: string, extra: Partial<PlayableEpisode> = {}): PlayableEpisode => ({
  kind: 'playable',
  id,
  title: `display ${id}`,
  label: { title: `Title ${id}`, intro: `Intro ${id}` },
  audioUrl: `u-${id}`,
  durationSeconds: 100,
  difficulty: 'toeic_600',
  createdAt: '2026-01-01',
  serverPositionSeconds: 0,
  ...extra,
})

export const entry = (id: string) => ({ id, title: `Title ${id}`, intro: `Intro ${id}` })

function take<T>(table: Map<string, Deferred<T>[]>, id: string): Deferred<T> | undefined {
  return table.get(id)?.shift()
}

function push<T>(table: Map<string, Deferred<T>[]>, id: string): Deferred<T> {
  const d = deferred<T>()
  const list = table.get(id) ?? []
  list.push(d)
  table.set(id, list)
  return d
}

export interface PlaybackWorldOptions {
  /** 端末の記録を実際に保持し、outbox の実物で送る。送信の対象・秒数・時刻を port で観測するときだけ使う。 */
  readonly realOutbox?: boolean
}

export function createPlaybackWorld(options: PlaybackWorldOptions = {}) {
  const audio = new MockAudio()
  const real = createPlaybackSession(audio)
  const start = vi.fn((episode: PlayableEpisode, resume: number, speed: PlaybackSpeed): void => {
    real.start(episode, resume, speed)
  })
  const fail = vi.fn((ref: Parameters<PlaybackSession['fail']>[0], reason: Parameters<PlaybackSession['fail']>[1]): void => {
    real.fail(ref, reason)
  })
  const play = vi.fn((): Promise<void> => real.play())
  const seek = vi.fn((seconds: number): void => {
    real.seek(seconds)
  })
  const session: PlaybackSession = { ...real, start, fail, play, seek }

  const env = {
    online: true,
    speed: 1.0 as PlaybackSpeed,
    now: T0,
    recording: USER as string | null,
    sending: USER as string | null,
    foreground: true,
  }
  const saved = new Set<string>()
  const catalog = new Map<string, Episode>()
  const fetchFailures = new Map<string, ApiFailure>()
  const nullGets = new Set<string>()
  const rejectingHas = new Map<string, Error>()
  const rejectingGets = new Map<string, Error>()
  // 端末の記録。key は `${userId}:${episodeId}`。
  const positions = new Map<string, StoredPosition>()
  const fetchHolds = new Map<string, Deferred<Result<Episode, ApiFailure>>[]>()
  const getHolds = new Map<string, Deferred<PlayableEpisode | null>[]>()
  const hasHolds = new Map<string, Deferred<boolean>[]>()
  const releases = new Map<string, ReturnType<typeof vi.fn<() => void>>>()
  const releaseOf = (id: string): ReturnType<typeof vi.fn<() => void>> => {
    const existing = releases.get(id)
    if (existing !== undefined) return existing
    const created = vi.fn<() => void>()
    releases.set(id, created)
    return created
  }
  const cached = (id: string, extra: Partial<PlayableEpisode> = {}): PlayableEpisode =>
    playable(id, { audioHandle: { release: releaseOf(id) }, ...extra })

  const fetch = vi.fn<EpisodeSource['fetch']>((id) => {
    const held = take(fetchHolds, id)
    if (held !== undefined) return held.promise
    const failure = fetchFailures.get(id)
    if (failure !== undefined) return Promise.resolve({ ok: false, failure })
    return Promise.resolve({ ok: true, value: catalog.get(id) ?? playable(id) })
  })
  const has = vi.fn<OfflineLibrary['has']>((id) => {
    const held = take(hasHolds, id)
    if (held !== undefined) return held.promise
    const rejected = rejectingHas.get(id)
    if (rejected !== undefined) return Promise.reject(rejected)
    return Promise.resolve(saved.has(id))
  })
  const get = vi.fn<OfflineLibrary['get']>((id) => {
    const held = take(getHolds, id)
    if (held !== undefined) return held.promise
    const rejected = rejectingGets.get(id)
    if (rejected !== undefined) return Promise.reject(rejected)
    return Promise.resolve(nullGets.has(id) ? null : cached(id))
  })
  const offline: OfflineLibrary = {
    save: vi.fn<OfflineLibrary['save']>(() => Promise.resolve({ ok: true, value: undefined })),
    get,
    has,
    remove: vi.fn<OfflineLibrary['remove']>(() => Promise.resolve()),
    clear: vi.fn<OfflineLibrary['clear']>(() => Promise.resolve()),
    list: vi.fn<OfflineLibrary['list']>(() => Promise.resolve([])),
    usage: vi.fn<OfflineLibrary['usage']>(() => Promise.resolve(null)),
  }

  const updatePosition = vi.fn<PositionSync['updatePosition']>(() =>
    Promise.resolve({ ok: true, value: { positionSeconds: 0, recordedAt: null } }),
  )
  const markCompleted = vi.fn<PositionSync['markCompleted']>(() => Promise.resolve(OK_VOID))
  const read = vi.fn<LocalPositionStore['read']>((user, id) => positions.get(`${user}:${id}`) ?? null)
  const write = vi.fn<LocalPositionStore['write']>((user, id, record) => {
    if (options.realOutbox) positions.set(`${user}:${id}`, record)
    return true
  })
  const unsent = vi.fn<LocalPositionStore['unsent']>((user) =>
    [...positions]
      .filter(([key, record]) => key.startsWith(`${user}:`) && !record.synced)
      .map(([key, record]) => ({ episodeId: key.slice(user.length + 1), record })),
  )
  const markSynced = vi.fn<LocalPositionStore['markSynced']>((user, id, recordedAt) => {
    const record = positions.get(`${user}:${id}`)
    if (record?.recordedAt === recordedAt) positions.set(`${user}:${id}`, { ...record, synced: true })
  })
  const localPositions: LocalPositionStore = {
    read,
    write,
    unsent,
    markSynced,
    clearSubject: vi.fn<LocalPositionStore['clearSubject']>(),
    reclaim: vi.fn<LocalPositionStore['reclaim']>(),
    discardLegacy: vi.fn<LocalPositionStore['discardLegacy']>(),
  }
  const subject: PositionSubject = { recording: () => env.recording, sending: () => env.sending }
  const outbox = options.realOutbox
    ? createPositionOutbox({ sync: { updatePosition, markCompleted }, local: localPositions, subject })
    : null
  const flush = vi.fn<PositionOutbox['flush']>((unpersisted) =>
    outbox === null ? Promise.resolve(OK_VOID) : outbox.flush(unpersisted),
  )
  const adopt = vi.fn<PositionOutbox['adopt']>((user, id, remote) => {
    outbox?.adopt(user, id, remote)
  })
  // 控えは手書きの fake（実物は値で import しない）。Map が控え、vi.fn が呼出の観測。
  const advice = new Map<string, RemotePosition>()
  const resumeAdvisor: ResumeAdvisor = {
    note: (id, remote) => {
      advice.set(id, remote)
    },
    pending: (id) => advice.get(id) ?? null,
    clear: (id) => {
      advice.delete(id)
    },
    reset: () => {
      advice.clear()
    },
  }
  const positionReporter = createPositionReporter({
    sync: { updatePosition, markCompleted },
    outbox: { flush },
    local: localPositions,
    clock: () => env.now,
    subject,
    advisor: resumeAdvisor,
  })

  const coordinator = createPlaybackCoordinator({
    session,
    offline,
    positionReporter,
    episodes: { fetch },
    localPositions,
    subject,
    positionIntake: { adopt },
    resumeAdvisor,
    isForeground: () => env.foreground,
    isOnline: () => env.online,
    defaultSpeed: () => env.speed,
  })
  const notified = vi.fn()
  coordinator.subscribe(notified)

  /** port ごとの呼出回数。「何も呼ばない」を前後の比較で見る。 */
  const portCalls = () => ({
    has: has.mock.calls.length,
    get: get.mock.calls.length,
    fetch: fetch.mock.calls.length,
    adopt: adopt.mock.calls.length,
    read: read.mock.calls.length,
    write: write.mock.calls.length,
    flush: flush.mock.calls.length,
    updatePosition: updatePosition.mock.calls.length,
    markCompleted: markCompleted.mock.calls.length,
    start: start.mock.calls.length,
    fail: fail.mock.calls.length,
    play: play.mock.calls.length,
    seek: seek.mock.calls.length,
  })

  return {
    audio,
    session,
    coordinator,
    env,
    saved,
    catalog,
    fetchFailures,
    nullGets,
    rejectingHas,
    rejectingGets,
    advice,
    // 控えの呼出は vi.spyOn(w.resumeAdvisor, ...) で観測する（Coordinator と Reporter が同じ object を持つ）。
    resumeAdvisor,
    // 端末の記録を直接置くための口（web-slice-oracle-09）。
    positions,
    start,
    fail,
    fetch,
    has,
    get,
    updatePosition,
    markCompleted,
    // 端末の記録を読んだかと、どの主体・回で読んだかを見る口（web-slice-oracle-10）。
    read,
    write,
    flush,
    notified,
    releaseOf,
    cached,
    portCalls,
    holdFetch: (id: string) => push(fetchHolds, id),
    holdGet: (id: string) => push(getHolds, id),
    holdHas: (id: string) => push(hasHolds, id),
  }
}

export type PlaybackWorld = ReturnType<typeof createPlaybackWorld>

/** 再生への移行は Coordinator が行う（手で play() を呼ばない）。 */
export async function beginPlayback(w: PlaybackWorld, duration = 100): Promise<void> {
  w.audio.fireLoadedMetadata(duration)
  await settle()
}

export async function endPlayback(w: PlaybackWorld): Promise<void> {
  w.audio.fireEnded()
  await settle()
}

/** キュー [current, ...waiting]・current 再生中。 */
export async function playingWithQueue(w: PlaybackWorld, current: string, ...waiting: string[]): Promise<void> {
  await w.coordinator.startEpisode(current)
  await beginPlayback(w)
  for (const id of waiting) await w.coordinator.addToQueue(entry(id))
}

export const stateOf = (w: PlaybackWorld): { status: string; id: string | null } => {
  const s = w.session.state()
  return { status: s.status, id: s.status === 'idle' ? null : s.episode.id }
}
export const currentId = (w: PlaybackWorld): string | null => w.coordinator.nowPlaying()?.episodeId ?? null
export const upNextIds = (w: PlaybackWorld): string[] => w.coordinator.upNext().map((item) => item.id)
export const startedIds = (w: PlaybackWorld): string[] => w.start.mock.calls.map((call) => call[0].id)
