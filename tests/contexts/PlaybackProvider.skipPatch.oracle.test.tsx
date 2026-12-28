// 次へ送りの間に、前の回の停止時点の位置が PATCH で前の回へ 1 回だけ送られ、完聴は送られないこと
// （cq-077 C1。web-slice-oracle-08 の C-17 のうち、配線を通した分。端末の書込と記録時刻は unit の C-17 が見る）。
// 実の PlaybackProvider の操作を入口にし、Audio の stub と gateway の double で動かす。
// 見るのは次へ送りを呼んでから後の位置の PATCH と完聴の送信だけで、次の回の開始との前後は見ない。
//
// 検出しない形:
// - 次の回へ送る位置の PATCH が、次の回を再生して位置が進んでから崩れる形。
// - 次へ送りが失敗する場合の送信（cq-077 C2 は unit が見る）。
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

const audioUrl = (id: string) => `https://storage.example.com/${id}.mp3`
const positionPath = (id: string) => `/api/backend/podcasts/${id}/position`

function pod(id: string): Podcast {
  return {
    id,
    type: 'single',
    article_ids: [],
    difficulty: 'toeic_900',
    audio_url: audioUrl(id),
    japanese_intro_text: `intro ${id}`,
    duration_seconds: 60,
    created_at: '2026-06-10T09:00:00Z',
    status: 'completed',
    error_message: null,
    playback_position_seconds: 0,
  }
}

let playback: ReturnType<typeof usePlayback>

function Capture() {
  const value = usePlayback()
  useEffect(() => {
    playback = value
  })
  return null
}

let gateway: GatewayDouble
let audio: TestAudio

/** 応答と再描画を流し切る。送信を 1 拍遅らせる実装も含めて、待ちの上限には頼らない。 */
async function drain(operation: () => unknown = () => undefined): Promise<void> {
  await act(async () => {
    await operation()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

beforeEach(() => {
  localStorage.clear()
  audio = new TestAudio()
  // new で呼ばれるので通常の関数にする（アロー関数だと constructor にならない）。
  vi.stubGlobal(
    'Audio',
    vi.fn(function () {
      return audio
    }),
  )
  holder.gw = createGatewayDouble()
  gateway = createGatewayDouble()
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

/** previous を再生し、next を待機列に置く。 */
async function playingWithNext(previous: string, next: string): Promise<void> {
  for (const id of [previous, next]) {
    gateway.respond('GET', `/api/backend/podcasts/${id}`, { ok: true, value: pod(id) })
    // 応答は Podcast の形（形が違うと送信は失敗扱いになり、未送信が残る）。時刻なしは取り込みが起きない。
    gateway.respond('PATCH', positionPath(id), { ok: true, value: { ...pod(id), playback_position_recorded_at: null } })
  }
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
  await drain(() => playback.startEpisode(previous))
  await drain(() => audio.fireLoadedMetadata(60))
  await drain(() => playback.addToQueue({ id: next, title: `Title ${next}`, intro: `intro ${next}` }))
  expect(playback.playback.status).toBe('playing')
}

describe('cq-077 C1 C-17: 次へ送りは前の回の停止時点の位置を前の回へ 1 回だけ PATCH し、完聴を送らない', () => {
  test.each<[string, string, string, () => Array<() => void>, number]>([
    [
      '再生中（直前の通知 7 秒・停止時点 9 秒）',
      'm',
      'c',
      () => [
        () => {
          audio.fireTimeUpdate(7)
          audio.currentTime = 9
        },
      ],
      9,
    ],
    [
      '周期の送信の後の再生中',
      't',
      'f',
      () => [
        () => audio.fireTimeUpdate(20),
        () => {
          audio.currentTime = 23.75
        },
      ],
      23.75,
    ],
    [
      '一時停止中に seek した後',
      'c',
      't',
      () => [
        () => {
          audio.currentTime = 12
          playback.pause()
        },
        () => playback.seek(33),
      ],
      33,
    ],
  ])('%s', async (_name, previous, next, moves, position) => {
    await playingWithNext(previous, next)
    for (const move of moves()) await drain(move)
    gateway.calls.length = 0

    await drain(() => playback.skipToNext())
    await drain(() => audio.fireLoadedMetadata(60))

    const patches = gateway.calls
      .filter((call) => call.method === 'PATCH')
      .map((call) => [call.path, (call.body as { position_seconds: number }).position_seconds])
    expect(patches).toEqual([[positionPath(previous), position]])
    expect(gateway.calls.filter((call) => call.path.endsWith('/completed'))).toEqual([])
    // 対照: 次へ送りは次の回に移っている。
    expect(audio.src).toBe(audioUrl(next))
  })
})
