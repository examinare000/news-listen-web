// 指標の画面の失敗の出し分け（cq-035 C3。web-slice-oracle-04 の分岐表 D）。
// not_found は未生成の表示だけ、ほかの失敗と reject は取得エラーの表示だけを出す。
import { describe, test, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import React from 'react'
import AdminMetricsPage from '@/app/(app)/admin/metrics/page'
import { ApiClientProvider } from '@/contexts/ApiClientProvider'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import { createGatewayDouble } from '../../../helpers/gatewayDouble'
import type { GatewayDouble } from '../../../helpers/gatewayDouble'

const holder = vi.hoisted(() => ({ gw: undefined as GatewayDouble | undefined }))
vi.mock('@/lib/api/gateway', () => ({ createGateway: () => holder.gw }))

vi.mock('@/contexts/AuthProvider', () => {
  const user = { username: 'admin', role: 'admin', displayName: 'Admin' }
  return { useAuth: () => ({ status: 'authenticated', user, session: { kind: 'authenticated', user } }) }
})

const METRICS_PATH = '/api/backend/admin/metrics'
const NOT_GENERATED = '集計データがまだありません'
const LOAD_FAILED = '計測データの取得に失敗しました'

const SNAPSHOT = {
  date: '2026-07-14',
  d7: { eligible: 20, retained: 8, rate: 0.4 },
  d30: { eligible: 10, retained: 3, rate: 0.3 },
  completion: { rate_started: 0.56, rate_delivered: 0.47 },
  weekly_star: { avg_per_active_user: 5.3 },
}

// ApiFailure の not_found 以外の全 kind。
const OTHER_FAILURES: ReadonlyArray<ApiFailure> = [
  { kind: 'network' },
  { kind: 'timeout' },
  { kind: 'unauthorized' },
  { kind: 'forbidden' },
  { kind: 'conflict' },
  { kind: 'rate_limited', retryAfterSeconds: undefined, scope: 'unknown', detail: '' },
  { kind: 'validation', detail: '' },
  { kind: 'server', status: 500 },
  { kind: 'unknown', status: 418 },
]

let gw: GatewayDouble

async function renderSettled() {
  render(
    <ApiClientProvider>
      <AdminMetricsPage />
    </ApiClientProvider>,
  )
  await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
}

beforeEach(() => {
  gw = createGatewayDouble()
  holder.gw = gw
})

describe('cq-035 C3 指標の画面の表示の出し分け', () => {
  test('cq-035 C3: 成功はデータを出し、未生成と取得エラーの文言を出さない（表示の対照）', async () => {
    gw.respond('GET', METRICS_PATH, { ok: true, value: SNAPSHOT })

    await renderSettled()

    expect(screen.queryByText('2026-07-14')).toBeInTheDocument()
    expect(screen.queryByText(NOT_GENERATED)).not.toBeInTheDocument()
    expect(screen.queryByText(LOAD_FAILED)).not.toBeInTheDocument()
  })

  test('cq-035 C3: not_found は未生成の表示だけを出す', async () => {
    gw.respond('GET', METRICS_PATH, { ok: false, failure: { kind: 'not_found' } })

    await renderSettled()

    expect(screen.queryByText(NOT_GENERATED)).toBeInTheDocument()
    expect(screen.queryByText(LOAD_FAILED)).not.toBeInTheDocument()
  })

  test.each(OTHER_FAILURES)('cq-035 C3: 失敗 Result $kind は取得エラーの表示だけを出す', async (failure) => {
    gw.respond('GET', METRICS_PATH, { ok: false, failure })

    await renderSettled()

    expect(screen.queryByText(LOAD_FAILED)).toBeInTheDocument()
    expect(screen.queryByText(NOT_GENERATED)).not.toBeInTheDocument()
  })

  test('cq-035 C3: reject は取得エラーの表示だけを出す', async () => {
    gw.respondWith('GET', METRICS_PATH, () => Promise.reject(new Error('boom')))

    await renderSettled()

    expect(screen.queryByText(LOAD_FAILED)).toBeInTheDocument()
    expect(screen.queryByText(NOT_GENERATED)).not.toBeInTheDocument()
  })
})
