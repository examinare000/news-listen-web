// 「この端末の位置から」を選ぶと、その位置が選んだ時刻の記録として PATCH されること
// （cq-079 C3。web-slice-oracle-09 の R-05。端末の書込と記録時刻の形の網羅は unit の R-04 が見る）。
// 実の PlaybackProvider の操作を入口にし、Audio の stub と gateway の double で動かす。
// 選ぶ前に周期の書込を起こし、直前の記録時刻を使い回す形が落ちるようにする。
//
// 分類の理由: contexts の PlaybackProvider を AuthProvider・ApiClientProvider と結合して検証する integration。
import React, { useEffect } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, render } from '@testing-library/react'
import { ApiClientProvider } from '@/contexts/ApiClientProvider'
import { AuthProvider } from '@/contexts/AuthProvider'
import { PlaybackProvider, usePlayback } from '@/contexts/PlaybackProvider'
import { PreferencesProvider } from '@/contexts/PreferencesProvider'
import type { Podcast } from '@/lib/api/dto'
import { createGatewayDouble } from '../helpers/gatewayDouble'
import type { GatewayDouble } from '../helpers/gatewayDouble'
import { MockAudio } from '../helpers/mockAudio'

// AuthProvider が組む API クライアントの gateway も double にする（実通信を起こさない）。
const holder = vi.hoisted(() => ({ gw: undefined as GatewayDouble | undefined }))
vi.mock('@/lib/api/gateway', () => ({ createGateway: () => holder.gw }))

// 実の adapter は load(src) を `el.src = src; el.load()` の順に呼ぶ。引数なしの load() で src を消さない stub にする。
class TestAudio extends MockAudio {
  load(src?: string): void {
    if (src !== undefined) this.src = src
  }
}

const POSITION_PATH = '/api/backend/podcasts/a/position'
const STARTED_AT = Date.parse('2026-07-01T00:00:00.000Z')

function pod(over: Partial<Podcast> = {}): Podcast {
  return {
    id: 'a',
    type: 'single',
    article_ids: [],
    difficulty: 'toeic_900',
    audio_url: 'https://storage.example.com/a.mp3',
    japanese_intro_text: 'intro a',
    duration_seconds: 600,
    created_at: '2026-06-10T09:00:00Z',
    status: 'completed',
    error_message: null,
    playback_position_seconds: 0,
    ...over,
  }
}

const patchResult = (position: number, recordedAt: number) => ({
  ok: true as const,
  value: pod({ playback_position_seconds: position, playback_position_recorded_at: new Date(recordedAt).toISOString() }),
})

let playback: ReturnType<typeof usePlayback>
let audio: TestAudio
let gateway: GatewayDouble

function Capture() {
  const value = usePlayback()
  useEffect(() => {
    playback = value
  })
  return null
}

const patches = () => gateway.calls.filter((call) => call.method === 'PATCH' && call.path === POSITION_PATH)

/** 通信の決着と再描画を流し切る。 */
const settle = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

/** 同期の操作を act の中で行い、続く microtask を流す。 */
const run = async (operation: () => void): Promise<void> => {
  await act(async () => {
    operation()
    await Promise.resolve()
  })
}

beforeEach(() => {
  // Provider は組み立て時に Date.now を控えるので、描画の前に時計だけを差し替える（timer は実物のまま）。
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(STARTED_AT)
  localStorage.clear()
  vi.stubGlobal(
    'Audio',
    vi.fn(function () {
      audio = new TestAudio()
      return audio
    }),
  )
  holder.gw = createGatewayDouble()
  gateway = createGatewayDouble()
  gateway.respond('GET', '/api/backend/podcasts/a', { ok: true, value: pod() })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  localStorage.clear()
})

describe('cq-079 C3 R-05: PlaybackProvider で「この端末の位置から」を選ぶと、選んだ時刻の記録を送る', () => {
  test('R-05 周期の書込の後に一時停止して選ぶと、2 件目の位置の PATCH の記録時刻は選んだ時の時計の値', async () => {
    // 1 件目の応答は保留し、一時停止の後で他の端末の位置として返す。2 件目以降は取り込みを起こさない。
    let releaseFirst: () => void = () => {}
    let count = 0
    gateway.respondWith('PATCH', POSITION_PATH, () => {
      count += 1
      if (count > 1) return Promise.resolve(patchResult(100, STARTED_AT))
      return new Promise((resolve) => {
        releaseFirst = () => resolve(patchResult(500, STARTED_AT + 1_000))
      })
    })
    render(
      <PreferencesProvider>
        <AuthProvider
          initialSession={{
            kind: 'authenticated',
            user: { username: 'alice', role: 'user', displayName: 'Alice', userId: 'u-a' },
          }}
        >
          <ApiClientProvider gateway={gateway}>
            <PlaybackProvider>
              <Capture />
            </PlaybackProvider>
          </ApiClientProvider>
        </AuthProvider>
      </PreferencesProvider>,
    )
    await act(async () => {
      await playback.startEpisode('a')
    })
    await run(() => audio.fireLoadedMetadata(600))
    await settle()
    expect(playback.playback.status).toBe('playing')

    // 周期の書込（1 件目）。同じ位置で止めるので、一時停止では書かない。
    await run(() => audio.fireTimeUpdate(100))
    await settle()
    expect(patches()).toHaveLength(1)
    await run(() => playback.pause())
    await run(() => releaseFirst())
    await settle()
    expect(patches()).toHaveLength(1)

    let asked: unknown
    await run(() => {
      asked = playback.requestResume()
    })
    expect(asked).toEqual({ kind: 'choose', remoteSeconds: 500, localSeconds: 100 })

    const selectedAt = STARTED_AT + 60_000
    vi.setSystemTime(selectedAt)
    await run(() => playback.chooseResume('local'))
    await settle()

    expect(patches()).toHaveLength(2)
    expect(patches()[1].body).toEqual({ position_seconds: 100, recorded_at: new Date(selectedAt).toISOString() })
    expect(playback.playback.status).toBe('playing')
    expect(playback.playback.position).toBe(100)
  })
})
