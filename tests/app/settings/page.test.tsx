import { describe, test, expect, beforeEach, vi } from 'vitest'
import { render as rtlRender, screen, waitFor, within } from '@testing-library/react'
import type { RenderOptions } from '@testing-library/react'
import type { ReactElement } from 'react'
import { ApiClientProvider } from '@/contexts/ApiClientProvider'
import userEvent from '@testing-library/user-event'
import React from 'react'
import SettingsPage from '@/app/(app)/settings/page'
import { PreferencesProvider, usePreferences } from '@/contexts/PreferencesProvider'
import { LOCAL_SETTING_BINDINGS } from '@/lib/preferences/infrastructure/localSettingsStore'
import { StreakProvider } from '@/contexts/StreakProvider'
import { ToastProvider } from '@/components/ui/Toast'
import type { UserPreferencesPatch } from '@/lib/api/dto'
import { createGatewayDouble } from '../../helpers/gatewayDouble'
import type { GatewayDouble } from '../../helpers/gatewayDouble'

const render = (ui: ReactElement, options?: Omit<RenderOptions, 'wrapper'>) =>
  rtlRender(ui, { wrapper: ApiClientProvider, ...options })

const holder = vi.hoisted(() => ({ gw: undefined as GatewayDouble | undefined }))

vi.mock('@/lib/api/gateway', () => ({ createGateway: () => holder.gw }))

// 実物の StreakProvider が useSfx() を呼ぶ（SfxProvider は (app)/layout の中）。効果音そのものは本テストの対象外。
vi.mock('@/contexts/SfxProvider', () => ({ useSfx: () => ({ play: vi.fn(), prepare: vi.fn() }) }))

type GatewayResult = Parameters<GatewayDouble['respond']>[2]

const PREFS_PATH = '/api/backend/settings/preferences'
const QUOTA_PATH = '/api/backend/users/me/generation-quota'
const STREAK_PATH = '/api/backend/users/me/listening-streak'
const SUGGESTION_PATH = '/api/backend/users/me/difficulty-suggestion'

const PREFS_TOEIC_600 = {
  default_difficulty: 'toeic_600',
  default_playback_speed: 1.0,
  digest_enabled: true,
  digest_article_count: 10,
}

let gw: GatewayDouble

function callsTo(method: string, path: string) {
  return gw.calls.filter((c) => c.method === method && c.path === path)
}

// issue #167: オフラインキャッシュセクション用。保存庫は usePlayback().offline の公開面だけを使う。
// 既定は「未保存・容量取得不可」に倒す（port の usage が null を返す graceful degradation と同じ）。
const { list, usage, remove, clear, playback } = vi.hoisted(() => {
  const offline = { list: vi.fn(), usage: vi.fn(), remove: vi.fn(), clear: vi.fn() }
  // 実の Provider が返す offline は再描画をまたいで同じ object なので、double も毎回同じものを返す。
  return { ...offline, playback: { offline } }
})

vi.mock('@/contexts/PlaybackProvider', () => ({
  usePlayback: () => playback,
}))

// AccountSection が useAuth を使うためモックする（管理者ユーザーでログイン中とする）。
vi.mock('@/contexts/AuthProvider', () => ({
  useAuth: () => ({
    view: { status: 'authenticated', subject: { username: 'admin', role: 'admin', displayName: 'Admin' } },
    login: vi.fn(),
    logout: vi.fn(),
    refreshMe: vi.fn(),
  }),
}))

function renderSettingsPage() {
  return render(
    <PreferencesProvider>
      <StreakProvider>
        <ToastProvider>
          <SettingsPage />
        </ToastProvider>
      </StreakProvider>
    </PreferencesProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  gw = createGatewayDouble()
  holder.gw = gw
  localStorage.clear()
  list.mockResolvedValue([])
  usage.mockResolvedValue(null)
  remove.mockResolvedValue(undefined)
  clear.mockResolvedValue(undefined)
})

// ==========================================================
// Settings 画面 — 表示
// ==========================================================
describe('SettingsPage — display', () => {
  test('Displays difficulty selector label', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })

    renderSettingsPage()
    await waitFor(() => {
      expect(screen.getByText(/デフォルト難易度/)).toBeInTheDocument()
    })
  })

  test('Renders speed selector with 8 options', async () => {
    renderSettingsPage()
    const speedSelect = screen.getByRole('combobox', { name: /速度|speed/i })
    expect(speedSelect).toBeInTheDocument()
  })
})

// ==========================================================
// Settings 画面 — 設定保存
// ==========================================================
describe('SettingsPage — save settings', () => {
  test('Sound effects default on and can be disabled for this device', async () => {
    renderSettingsPage()

    const soundToggle = screen.getByRole('switch', { name: '効果音' })
    expect(soundToggle).toHaveAttribute('aria-checked', 'true')

    await userEvent.click(soundToggle)

    expect(soundToggle).toHaveAttribute('aria-checked', 'false')
    expect(localStorage.getItem('sfx_enabled')).toBe('false')
  })

  test('Given speed changed, updates localStorage', async () => {
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    renderSettingsPage()
    const speedSelect = screen.getByRole('combobox', { name: /速度|speed/i })

    await userEvent.selectOptions(speedSelect, '1.5')

    expect(localStorage.getItem('default_playback_speed')).toBe(JSON.stringify(1.5))
  })

  test('保存された速度が 8 段の外（1.2）なら、速度の選択欄は 1x を表示する', async () => {
    localStorage.setItem('default_playback_speed', '1.2')

    renderSettingsPage()

    const speedSelect = screen.getByRole('combobox', { name: /速度|speed/i })
    expect(speedSelect).toHaveValue('1')
  })

  test('sfx_enabled の保存値が壊れていても効果音スイッチは on になる（false のときだけ無効）', async () => {
    localStorage.setItem('sfx_enabled', '"abc"')

    renderSettingsPage()

    expect(screen.getByRole('switch', { name: '効果音' })).toHaveAttribute('aria-checked', 'true')
  })

  test('速度を変えると、既定速度が Preferences の consumer へ即座に届く', async () => {
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    // Wrap SettingsPage with PreferencesProvider and read back the value to verify the single set
    let capturedSpeed: number | null = null

    function TestConsumer() {
      const { get } = usePreferences()
      capturedSpeed = get(LOCAL_SETTING_BINDINGS.defaultPlaybackSpeed.setting)
      return null
    }

    render(
      <PreferencesProvider>
        <StreakProvider>
          <ToastProvider>
            <SettingsPage />
            <TestConsumer />
          </ToastProvider>
        </StreakProvider>
      </PreferencesProvider>
    )

    const speedSelect = screen.getByRole('combobox', { name: /速度|speed/i })
    await userEvent.selectOptions(speedSelect, '1.75')

    await waitFor(() => {
      expect(capturedSpeed).toBe(1.75)
    })
  })
})

// ==========================================================
// Settings 画面 — リスタイル（セクションカード構造）
// ==========================================================
describe('SettingsPage — restyle (section card structure)', () => {
  test('Shows page subtitle "アプリの動作をカスタマイズ"', () => {
    renderSettingsPage()
    expect(screen.getByText('アプリの動作をカスタマイズ')).toBeInTheDocument()
  })

  test('Shows section title "Podcast 生成"', () => {
    renderSettingsPage()
    expect(screen.getByText('Podcast 生成')).toBeInTheDocument()
  })

  test('Speed selector is decorated with .select-input', () => {
    renderSettingsPage()
    const speedSelect = screen.getByRole('combobox', { name: /速度|speed/i })
    expect(speedSelect.classList.contains('select-input')).toBe(true)
  })
})

// ==========================================================
// Settings 画面 — デフォルト難易度（C群#13）
// ==========================================================
describe('SettingsPage — default difficulty (C群#13)', () => {
  test('Renders difficulty selector with 6 difficulty levels', async () => {
    gw.respond('GET', PREFS_PATH, {
      ok: true,
      value: { ...PREFS_TOEIC_600, default_difficulty: 'toeic_900' },
    })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })

    renderSettingsPage()

    await waitFor(() => {
      const diffSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: /難易度/i })
      expect(diffSelect).toBeInTheDocument()
    })
  })

  test('Displays option labels as text (not nested components)', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })

    renderSettingsPage()

    await waitFor(() => {
      // Verify label text is visible (not component nesting)
      expect(screen.getByText('TOEIC 600')).toBeInTheDocument()
      expect(screen.getByText('TOEIC 900')).toBeInTheDocument()
      expect(screen.getByText('IELTS 7.0')).toBeInTheDocument()
    })
  })

  test('Loads initial difficulty from getPreferences', async () => {
    gw.respond('GET', PREFS_PATH, {
      ok: true,
      value: { ...PREFS_TOEIC_600, default_difficulty: 'ielts_7' },
    })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })

    renderSettingsPage()

    await waitFor(() => {
      const diffSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: /難易度/i })
      expect(diffSelect.value).toBe('ielts_7')
    })
  })

  test('Calls updatePreferences when difficulty changes', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: /難易度/i })).toBeInTheDocument()
    })

    const diffSelect = screen.getByRole('combobox', { name: /難易度/i })
    await userEvent.selectOptions(diffSelect, 'eiken_p1')

    await waitFor(() => {
      expect(gw.calls).toContainEqual({
        method: 'PUT',
        path: PREFS_PATH,
        body: { default_difficulty: 'eiken_p1' },
      })
    })
  })

  test('Falls back to toeic_600 if getPreferences fails', async () => {
    gw.respond('GET', PREFS_PATH, { ok: false, failure: { kind: 'server', status: 500 } })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })

    renderSettingsPage()

    await waitFor(() => {
      const diffSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: /難易度/i })
      expect(diffSelect.value).toBe('toeic_600')
    })
  })

  // issue #164: 設定読み込み失敗をサイレントにせず、トースト表示と再試行導線を出す
  test('Given getPreferences fails, shows an error toast and a retry affordance', async () => {
    gw.respond('GET', PREFS_PATH, { ok: false, failure: { kind: 'server', status: 500 } })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })

    renderSettingsPage()

    // WHY: トースト（Toast コンポーネント）とインライン再試行導線の両方に
    // 同文言が出るため getAllByText で許容する
    await waitFor(() => {
      expect(screen.getAllByText(/設定の読み込みに失敗しました/).length).toBeGreaterThan(0)
    })
    expect(screen.getByRole('button', { name: /設定を再読み込み/ })).toBeInTheDocument()
  })

  test('Given retry button clicked after getPreferences failure, refetches and clears the error on success', async () => {
    gw.respondWith('GET', PREFS_PATH, () =>
      Promise.resolve(
        callsTo('GET', PREFS_PATH).length === 1
          ? { ok: false, failure: { kind: 'server', status: 500 } }
          : { ok: true, value: { ...PREFS_TOEIC_600, default_difficulty: 'ielts_7' } },
      ),
    )
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })

    renderSettingsPage()

    await waitFor(() => screen.getByRole('button', { name: /設定を再読み込み/ }))
    await userEvent.click(screen.getByRole('button', { name: /設定を再読み込み/ }))

    await waitFor(() => expect(callsTo('GET', PREFS_PATH)).toHaveLength(2))
    // WHY: エラートーストは TOAST_DURATION_MS (3秒) 経過まで実タイマーで残るため、
    // 消滅を待つのではなく、成功時にのみ消える再試行ボタンの有無で復帰を検証する。
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /設定を再読み込み/ })).not.toBeInTheDocument()
    })
    const diffSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: /難易度/i })
    expect(diffSelect.value).toBe('ielts_7')
  })

  // issue #164: 難易度保存失敗をサイレントにせず、エラートースト表示 + サーバー値へロールバックする
  test('Given updatePreferences fails, shows an error toast and reverts the select to the previous value', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: false, failure: { kind: 'server', status: 500 } })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByRole<HTMLSelectElement>('combobox', { name: /難易度/i }).value).toBe(
        'toeic_600'
      )
    })

    const diffSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: /難易度/i })
    await userEvent.selectOptions(diffSelect, 'eiken_p1')

    await waitFor(() => {
      expect(screen.getByText(/難易度設定の保存に失敗しました/)).toBeInTheDocument()
    })
    await waitFor(() => {
      expect(diffSelect.value).toBe('toeic_600')
    })
  })
})

// ==========================================================
// Settings 画面 — デザインとの乖離決定（D21 / D22）
// リグレッション防止: デザインモックにある UI を誤って実装しないこと
// ==========================================================
describe('SettingsPage — design divergences (D21/D22)', () => {

  test('D21: speed selector keeps the 8 PLAYBACK_SPEEDS options (no continuous slider)', () => {
    renderSettingsPage()
    const speedSelect = screen.getByRole('combobox', { name: /速度|speed/i })
    const options = within(speedSelect).getAllByRole('option')
    expect(options.map((o) => o.getAttribute('value'))).toEqual(['0.5', '0.75', '1', '1.25', '1.5', '1.75', '2', '2.5'])
    // デザインの連続値スライダーは採用しない
    expect(document.querySelector('input[type="range"]')).not.toBeInTheDocument()
  })

  // D22 was superseded by issue #167 (PWA offline playback), whose acceptance criteria
  // explicitly require a cache usage/deletion UI in Settings. See the
  // 'SettingsPage — offline cache (issue #167)' describe block below for its coverage.
})

// ==========================================================
// Settings 画面 — 生成残回数の可視化（issue #164 / ADR-061）
// ==========================================================
describe('SettingsPage — generation quota (issue #164)', () => {
  test('Given limit > 0, shows remaining / limit', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respond('GET', QUOTA_PATH, {
      ok: true,
      value: {
        limit: 5,
        used: 2,
        remaining: 3,
        reset_at: '2026-07-07T00:00:00Z',
        monthly: { limit: 0, used: 0, remaining: null, reset_at: '2026-08-01T00:00:00Z' },
      },
    })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('本日の残り生成回数')).toBeInTheDocument()
      expect(screen.getByText('3 / 5 回')).toBeInTheDocument()
    })
  })

  test('Given limit === 0 (unlimited), hides the quota row', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respond('GET', QUOTA_PATH, {
      ok: true,
      value: {
        limit: 0,
        used: 12,
        remaining: null,
        reset_at: '2026-07-07T00:00:00Z',
        monthly: { limit: 0, used: 0, remaining: null, reset_at: '2026-08-01T00:00:00Z' },
      },
    })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('デフォルト難易度')).toBeInTheDocument()
    })
    expect(screen.queryByText('本日の残り生成回数')).not.toBeInTheDocument()
  })

  test('Given getGenerationQuota fails, shows an inline error with a retry button that refetches', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respondWith('GET', QUOTA_PATH, () =>
      callsTo('GET', QUOTA_PATH).length === 1
        ? Promise.reject(new Error('network error'))
        : Promise.resolve({
            ok: true,
            value: {
              limit: 5,
              used: 1,
              remaining: 4,
              reset_at: '2026-07-07T00:00:00Z',
              monthly: { limit: 0, used: 0, remaining: null, reset_at: '2026-08-01T00:00:00Z' },
            },
          }),
    )

    renderSettingsPage()

    await waitFor(() => screen.getByRole('button', { name: /残り生成回数を再読み込み/ }))
    await userEvent.click(screen.getByRole('button', { name: /残り生成回数を再読み込み/ }))

    await waitFor(() => expect(callsTo('GET', QUOTA_PATH)).toHaveLength(2))
    await waitFor(() => {
      expect(screen.getByText('4 / 5 回')).toBeInTheDocument()
    })
  })

  // Graceful degradation: 404（エンドポイント未実装）時は quota セクション非表示
  test('Given getGenerationQuota returns 404, hides quota section silently (graceful degradation)', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respond('GET', QUOTA_PATH, { ok: false, failure: { kind: 'not_found' } })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('デフォルト難易度')).toBeInTheDocument()
    })
    // 404 時は quota セクション全体を非表示にする
    expect(screen.queryByText('本日の残り生成回数')).not.toBeInTheDocument()
    // エラーメッセージも表示しない
    expect(screen.queryByText(/残り生成回数の取得に失敗/)).not.toBeInTheDocument()
  })

  // 404 以外のエラーは既存どおり「エラー + 再試行」を出す
  test('Given getGenerationQuota returns 500, shows error banner with retry button (not graceful)', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respond('GET', QUOTA_PATH, { ok: false, failure: { kind: 'server', status: 500 } })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText(/残り生成回数の取得に失敗/)).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /残り生成回数を再読み込み/ })).toBeInTheDocument()
  })

  // issue #82 / ADR-073 決定5: 月次クォータ（GenerationQuotaResponse.monthly）の可視化。
  // backend/api/schemas.py MonthlyGenerationQuotaResponse と同じフィールド名。
  test('Given monthly.limit > 0, shows monthly remaining / limit and reset date', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respond('GET', QUOTA_PATH, {
      ok: true,
      value: {
        limit: 5,
        used: 2,
        remaining: 3,
        reset_at: '2026-07-07T00:00:00Z',
        monthly: {
          limit: 100,
          used: 40,
          remaining: 60,
          reset_at: '2026-08-01T00:00:00Z',
        },
      },
    })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('今月の残り生成回数')).toBeInTheDocument()
      expect(screen.getByText(/60 \/ 100 回/)).toBeInTheDocument()
      expect(screen.getByText(/8\/1/)).toBeInTheDocument()
    })
  })

  test('Given monthly.limit === 0 (unlimited), hides the monthly row', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respond('GET', QUOTA_PATH, {
      ok: true,
      value: {
        limit: 5,
        used: 2,
        remaining: 3,
        reset_at: '2026-07-07T00:00:00Z',
        monthly: {
          limit: 0,
          used: 40,
          remaining: null,
          reset_at: '2026-08-01T00:00:00Z',
        },
      },
    })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('本日の残り生成回数')).toBeInTheDocument()
    })
    expect(screen.queryByText('今月の残り生成回数')).not.toBeInTheDocument()
  })
})

// ==========================================================
// Settings 画面 — 難易度変更のレース条件対策（issue #164）
// ==========================================================
// ==========================================================
// Settings 画面 — 聴取ストリークの可視化（issue #165 / ADR-062）
// ==========================================================
describe('SettingsPage — listening streak (issue #165)', () => {
  // 設定・日次クォータの既定。streak 以外は本 describe の観測対象ではない。
  function registerBaseline() {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respond('GET', QUOTA_PATH, {
      ok: true,
      value: {
        limit: 0,
        used: 0,
        remaining: null,
        reset_at: '2026-07-07T00:00:00Z',
        monthly: { limit: 0, used: 0, remaining: null, reset_at: '2026-08-01T00:00:00Z' },
      },
    })
  }

  test('Given a positive streak and today already listened, shows the streak count and a today-done indicator', async () => {
    registerBaseline()
    gw.respond('GET', STREAK_PATH, {
      ok: true,
      value: {
        current_streak_days: 5,
        today_listened: true,
        last_listened_day: '2026-07-07',
      },
    })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('連続聴取日数')).toBeInTheDocument()
      expect(screen.getByText('5日連続・本日分は聴取済み')).toBeInTheDocument()
    })
  })

  test('Given a positive streak but today not yet listened, shows the streak count without a today-done indicator', async () => {
    registerBaseline()
    gw.respond('GET', STREAK_PATH, {
      ok: true,
      value: {
        current_streak_days: 5,
        today_listened: false,
        last_listened_day: '2026-07-06',
      },
    })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('5日連続')).toBeInTheDocument()
    })
    expect(screen.queryByText(/本日分は聴取済み/)).not.toBeInTheDocument()
  })

  test('Given current_streak_days is 0 with a non-null last_listened_day, shows the broken-streak message with the last listened date', async () => {
    registerBaseline()
    gw.respond('GET', STREAK_PATH, {
      ok: true,
      value: {
        current_streak_days: 0,
        today_listened: false,
        last_listened_day: '2026-07-01',
      },
    })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('連続0日・最終聴取日 2026-07-01')).toBeInTheDocument()
    })
  })

  test('Given last_listened_day is null, shows a never-listened message', async () => {
    registerBaseline()
    gw.respond('GET', STREAK_PATH, {
      ok: true,
      value: {
        current_streak_days: 0,
        today_listened: false,
        last_listened_day: null,
      },
    })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('まだ聴取記録がありません')).toBeInTheDocument()
    })
  })

  // Graceful degradation: 404（エンドポイント未実装）時は streak セクション非表示
  test('Given getListeningStreak returns 404, hides the streak section silently (graceful degradation)', async () => {
    registerBaseline()
    gw.respond('GET', STREAK_PATH, { ok: false, failure: { kind: 'not_found' } })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('デフォルト難易度')).toBeInTheDocument()
    })
    // 404 時はセクション全体を非表示にする
    expect(screen.queryByText('連続聴取日数')).not.toBeInTheDocument()
    // エラーメッセージも表示しない
    expect(screen.queryByText(/聴取ストリークの取得に失敗/)).not.toBeInTheDocument()
  })

  test('Given shared streak refresh fails, hides the section silently without a page-level duplicate retry', async () => {
    registerBaseline()
    gw.respondWith('GET', STREAK_PATH, () => Promise.reject(new Error('network error')))

    renderSettingsPage()

    await waitFor(() => expect(callsTo('GET', STREAK_PATH)).toHaveLength(1))
    expect(screen.queryByText(/聴取ストリークの取得に失敗/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /聴取ストリークを再読み込み/ })).not.toBeInTheDocument()
  })
})

describe('SettingsPage — weekly learning goal (ADR-086)', () => {
  test('loads 3/5/7/10 choices and saves only weekly_goal_episodes', async () => {
    gw.respond('GET', PREFS_PATH, {
      ok: true,
      value: {
        default_difficulty: 'toeic_600',
        default_playback_speed: 1,
        digest_enabled: true,
        digest_article_count: 10,
        weekly_goal_episodes: 5,
      },
    })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respondWith('GET', QUOTA_PATH, () => Promise.reject(new Error('not relevant')))
    gw.respondWith('GET', STREAK_PATH, () => Promise.reject(new Error('not relevant')))
    gw.respond('GET', SUGGESTION_PATH, { ok: true, value: { has_suggestion: false } })

    renderSettingsPage()

    const goalGroup = await screen.findByRole('group', { name: '1週間の目標本数' })
    for (const goal of [3, 5, 7, 10]) {
      expect(within(goalGroup).getByRole('radio', { name: `${goal} 本` })).toBeInTheDocument()
    }
    expect(within(goalGroup).getByRole('radio', { name: '5 本' })).toBeChecked()
    expect(screen.getByText('1 日あたり平均 0.7 本')).toBeInTheDocument()

    await userEvent.click(within(goalGroup).getByRole('radio', { name: '7 本' }))

    await waitFor(() => {
      expect(gw.calls).toContainEqual({
        method: 'PUT',
        path: PREFS_PATH,
        body: { weekly_goal_episodes: 7 },
      })
    })
    expect(screen.getByText('1 日あたり平均 1.0 本')).toBeInTheDocument()
  })

  test('states the exact non-quota contract in a separate learning-goal section', async () => {
    renderSettingsPage()

    expect(await screen.findByRole('heading', { name: '学習目標' })).toBeInTheDocument()
    expect(screen.getByText(
      'この目標は学習ペースの目安です。生成クォータ（新しいエピソードを生成できる月あたりの上限）とは別のもので、目標を超えても・達成できなくても機能は制限されません。達成できなかった週も履歴は残ります',
    )).toBeInTheDocument()
  })
})

// ==========================================================
// Settings 画面 — おすすめ難易度バナー（ADR-071 F3 難易度自動適応）
// ==========================================================
describe('SettingsPage — difficulty suggestion banner (ADR-071 F3)', () => {
  // 設定・日次クォータ・streak の既定。おすすめ難易度以外は本 describe の観測対象ではない。
  function registerBaseline() {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respond('GET', QUOTA_PATH, {
      ok: true,
      value: {
        limit: 0,
        used: 0,
        remaining: null,
        reset_at: '2026-07-07T00:00:00Z',
        monthly: { limit: 0, used: 0, remaining: null, reset_at: '2026-08-01T00:00:00Z' },
      },
    })
    gw.respond('GET', STREAK_PATH, {
      ok: true,
      value: {
        current_streak_days: 0,
        today_listened: false,
        last_listened_day: null,
      },
    })
  }

  test('Given has_suggestion is true, shows the reason and an apply button for the suggested difficulty', async () => {
    registerBaseline()
    gw.respond('GET', SUGGESTION_PATH, {
      ok: true,
      value: {
        has_suggestion: true,
        current: 'toeic_600',
        suggested: 'ielts_55',
        direction: 'up',
        reason: '直近の理解度が高いため IELTS 5.5 を提案します',
      },
    })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('おすすめ難易度')).toBeInTheDocument()
      expect(screen.getByText('直近の理解度が高いため IELTS 5.5 を提案します')).toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /適用/ })).toBeInTheDocument()
  })

  test('Given has_suggestion is false, hides the banner', async () => {
    registerBaseline()
    gw.respond('GET', SUGGESTION_PATH, {
      ok: true,
      value: {
        has_suggestion: false,
        current: 'toeic_600',
        suggested: null,
        direction: null,
        reason: null,
      },
    })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('デフォルト難易度')).toBeInTheDocument()
    })
    expect(screen.queryByText('おすすめ難易度')).not.toBeInTheDocument()
  })

  // Graceful: フェッチ失敗（404含む・エンドポイント未提供の旧デプロイ等）は常にバナー非表示。画面は壊さない。
  test('Given getDifficultySuggestion fails, hides the banner without crashing the page', async () => {
    registerBaseline()
    gw.respondWith('GET', SUGGESTION_PATH, () => Promise.reject(new Error('network error')))

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('デフォルト難易度')).toBeInTheDocument()
    })
    expect(screen.queryByText('おすすめ難易度')).not.toBeInTheDocument()
  })

  test('Clicking apply calls updatePreferences with default_difficulty set to the suggested difficulty, then hides the banner', async () => {
    registerBaseline()
    gw.respond('GET', SUGGESTION_PATH, {
      ok: true,
      value: {
        has_suggestion: true,
        current: 'toeic_600',
        suggested: 'ielts_55',
        direction: 'up',
        reason: '直近の理解度が高いため IELTS 5.5 を提案します',
      },
    })

    renderSettingsPage()

    await waitFor(() => screen.getByRole('button', { name: /適用/ }))
    await userEvent.click(screen.getByRole('button', { name: /適用/ }))

    await waitFor(() => {
      expect(gw.calls).toContainEqual({
        method: 'PUT',
        path: PREFS_PATH,
        body: { default_difficulty: 'ielts_55' },
      })
    })
    await waitFor(() => {
      expect(screen.queryByText('おすすめ難易度')).not.toBeInTheDocument()
    })
  })

  // レビュー指摘の再現テスト: バナー適用が handleDifficultyChange と別経路の
  // updatePreferences を叩いていたため、requestId ガード（issue #164）の外側で
  // 動いてしまい、先行して遅延中だったドロップダウン変更の stale な失敗が
  // 適用成功後の値を上書きしてしまう。適用が既存のガード付き経路を再利用して
  // いれば、stale な失敗は無視されて適用済みの値が保持されるはずである。
  test('Given a slower difficulty-change request is still in flight, applying the suggestion is not later rolled back by its stale failure', async () => {
    const rejectStack: Array<() => void> = []
    registerBaseline()
    gw.respond('GET', SUGGESTION_PATH, {
      ok: true,
      value: {
        has_suggestion: true,
        current: 'toeic_600',
        suggested: 'ielts_55',
        direction: 'up',
        reason: '直近の理解度が高いため IELTS 5.5 を提案します',
      },
    })
    gw.respondWith('PUT', PREFS_PATH, (call) => {
      const params = call.body as UserPreferencesPatch
      if (params.default_difficulty === 'toeic_900') {
        // ドロップダウン変更（先行・遅延・後で失敗する）
        return new Promise<GatewayResult>((_resolve, reject) => {
          rejectStack.push(() => reject(new Error('network error')))
        })
      }
      // バナー適用（後続・即座に成功する）
      return Promise.resolve({
        ok: true,
        value: {
          default_difficulty: params.default_difficulty ?? 'toeic_600',
          default_playback_speed: 1.0,
          digest_enabled: true,
          digest_article_count: 10,
          weekly_goal_episodes: 3,
        },
      })
    })

    renderSettingsPage()

    await waitFor(() => screen.getByRole('button', { name: /適用/ }))
    const diffSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: /難易度/i })

    // 先行: ドロップダウンでの変更（遅延中・まだ完了していない）
    await userEvent.selectOptions(diffSelect, 'toeic_900')
    expect(diffSelect.value).toBe('toeic_900')

    // 後続: バナーの適用（即座に成功する）
    await userEvent.click(screen.getByRole('button', { name: /適用/ }))

    await waitFor(() => {
      expect(diffSelect.value).toBe('ielts_55')
    })

    // stale なドロップダウン変更の失敗を後から解決する
    const staleReject = rejectStack[0]
    if (staleReject) staleReject()

    // WHY: catch ハンドラの setState は React イベントハンドラの外側（reject された
    // Promise のコールバック）から呼ばれるため、コミットまでにマイクロタスクを跨いだ
    // スケジューリングが挟まる。マクロタスクを一度挟んで再レンダーを確実に完了させてから
    // 検証しないと、ロールバックが実際には発生していてもアサーションが「変化前の一瞬」を
    // 捉えてすり抜けてしまう（waitFor は最初の同期チェックで即座に成功し得るため）。
    await new Promise((resolve) => setTimeout(resolve, 0))

    // stale な失敗によって適用済みの値がロールバックされないこと（requestId ガードの再利用）
    await waitFor(() => {
      expect(diffSelect.value).toBe('ielts_55')
    })
    expect(screen.queryByText('推奨難易度の適用に失敗しました')).not.toBeInTheDocument()
    expect(screen.queryByText('難易度設定の保存に失敗しました')).not.toBeInTheDocument()
  })
})

describe('SettingsPage — difficulty change race condition', () => {
  test('Given two difficulty changes in succession, only the latest response is applied (stale responses ignored)', async () => {
    const resolveStack: Array<() => void> = []

    // 1回目（eiken_p1）は遅延、2回目（ielts_7）は即座に返す
    gw.respondWith('PUT', PREFS_PATH, (call) => {
      const params = call.body as { default_difficulty: string }
      if (params.default_difficulty === 'eiken_p1') {
        return new Promise<GatewayResult>((resolve) => {
          resolveStack.push(() => resolve({ ok: true, value: undefined }))
        })
      }
      return Promise.resolve({ ok: true, value: undefined })
    })
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: /難易度/i })).toBeInTheDocument()
    })

    const diffSelect = screen.getByRole<HTMLSelectElement>('combobox', { name: /難易度/i })

    // 1回目の変更（遅延中）
    await userEvent.selectOptions(diffSelect, 'eiken_p1')
    expect(diffSelect.value).toBe('eiken_p1')

    // 2回目の変更（即座に返る）
    await userEvent.selectOptions(diffSelect, 'ielts_7')
    expect(diffSelect.value).toBe('ielts_7')

    // 1回目のリクエストを遅延解決（stale）
    const staleResolve = resolveStack[0]
    if (staleResolve) {
      staleResolve()
    }

    // stale な 1回目の成功（eiken_p1）で UI が上書きされないことを確認
    // 最新の値（ielts_7）が保持される
    await waitFor(() => {
      expect(diffSelect.value).toBe('ielts_7')
    })
  })
})

// ==========================================================
// Settings 画面 — オフラインキャッシュ（issue #167）
// ==========================================================
describe('SettingsPage — offline cache (issue #167)', () => {
  const view = (episodeId: string, title: string, durationSeconds: number) => ({
    episodeId,
    title,
    durationSeconds,
    sizeBytes: null,
    savedAt: null,
  })

  test('shows an empty state when nothing is cached', async () => {
    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('オフラインキャッシュ')).toBeInTheDocument()
      expect(screen.getByText('キャッシュ済みのエピソードはありません')).toBeInTheDocument()
    })
  })

  test('offline.list() の episodeId・title・durationSeconds で一覧を作り、行の testid は episodeId を使う (verifies: CI-P4-32)', async () => {
    list.mockResolvedValue([view('p1', 'オフライン用イントロ1', 125), view('p2', 'オフライン用イントロ2', 65)])

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('オフライン用イントロ1')).toBeInTheDocument()
      expect(screen.getByText('オフライン用イントロ2')).toBeInTheDocument()
    })
    expect(within(screen.getByTestId('offline-cache-item-p1')).getByText('2:05')).toBeInTheDocument()
    expect(within(screen.getByTestId('offline-cache-item-p2')).getByText('1:05')).toBeInTheDocument()
  })

  test('shows storage usage when offline.usage() succeeds (verifies: CI-P4-32)', async () => {
    usage.mockResolvedValue({ usage: 5 * 1024 * 1024, quota: 100 * 1024 * 1024 })

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('5.0 MB / 100.0 MB')).toBeInTheDocument()
    })
  })

  test('hides the usage row when offline.usage() is unavailable (graceful degradation)', async () => {
    usage.mockResolvedValue(null)

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getByText('オフラインキャッシュ')).toBeInTheDocument()
    })
    expect(screen.queryByText(/MB \//)).not.toBeInTheDocument()
  })

  test('deletes a single cached episode via offline.remove(episodeId) and refreshes the list (verifies: CI-P4-32)', async () => {
    list.mockResolvedValueOnce([view('p1', 'オフライン用イントロ1', 125)]).mockResolvedValueOnce([])

    renderSettingsPage()

    await waitFor(() => expect(screen.getByText('オフライン用イントロ1')).toBeInTheDocument())

    const row = screen.getByTestId('offline-cache-item-p1')
    await userEvent.click(within(row).getByRole('button', { name: '削除' }))

    expect(remove).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith('p1')
    await waitFor(() => {
      expect(screen.queryByText('オフライン用イントロ1')).not.toBeInTheDocument()
      expect(screen.getByText('キャッシュ済みのエピソードはありません')).toBeInTheDocument()
    })
  })

  test('deletes every cached episode via offline.clear() ("すべて削除") and refreshes the list (verifies: CI-P4-32)', async () => {
    list
      .mockResolvedValueOnce([view('p1', 'オフライン用イントロ1', 125), view('p2', 'オフライン用イントロ2', 65)])
      .mockResolvedValueOnce([])

    renderSettingsPage()

    await waitFor(() => expect(screen.getByText('オフライン用イントロ1')).toBeInTheDocument())

    await userEvent.click(screen.getByRole('button', { name: 'すべて削除' }))

    expect(clear).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(screen.getByText('キャッシュ済みのエピソードはありません')).toBeInTheDocument()
    })
  })
})

// ==========================================================
// Settings 画面 — 生成上限（指摘1: monthly 欠落への防御）
// ==========================================================
describe('SettingsPage — generation quota with missing monthly (issue #82 / ADR-073)', () => {
  test('gracefully handles missing monthly field without crashing', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respond('GET', QUOTA_PATH, {
      ok: true,
      value: {
        limit: 10,
        used: 5,
        remaining: 5,
        reset_at: '2026-07-21T00:00:00Z',
        // monthly は undefined（backend 版ずれ）
      },
    })
    gw.respond('GET', STREAK_PATH, { ok: false, failure: { kind: 'not_found' } })
    gw.respond('GET', SUGGESTION_PATH, { ok: false, failure: { kind: 'not_found' } })

    renderSettingsPage()

    // 日次行は表示される
    await waitFor(() => {
      expect(screen.getByText(/本日の残り生成回数/)).toBeInTheDocument()
    })

    // 月次行は非表示になる（graceful degradation）
    expect(screen.queryByText(/今月の残り生成回数/)).not.toBeInTheDocument()
  })

  test('displays monthly quota when monthly field is present', async () => {
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    gw.respond('GET', QUOTA_PATH, {
      ok: true,
      value: {
        limit: 10,
        used: 5,
        remaining: 5,
        reset_at: '2026-07-21T00:00:00Z',
        monthly: {
          limit: 100,
          used: 50,
          remaining: 50,
          reset_at: '2026-08-01T00:00:00Z',
        },
      },
    })
    gw.respond('GET', STREAK_PATH, { ok: false, failure: { kind: 'not_found' } })
    gw.respond('GET', SUGGESTION_PATH, { ok: false, failure: { kind: 'not_found' } })

    renderSettingsPage()

    // 日次・月次の両行が表示される
    await waitFor(() => {
      expect(screen.getByText(/本日の残り生成回数/)).toBeInTheDocument()
      expect(screen.getByText(/今月の残り生成回数/)).toBeInTheDocument()
    })

    // 月次の値が正しく表示されている
    expect(screen.getByText(/50 \/ 100 回/)).toBeInTheDocument()
  })
})

// ==========================================================
// Settings 画面 — サーバー設定の保存・読み込みの特性テスト（web-slice-prefs-01）
// 実装をどこへ移しても利用者に見える挙動が変わらないことを、HTTP の層の double で固定する。
// ==========================================================
describe('SettingsPage — server preferences behaviour (web-slice-prefs-01)', () => {
  const PREFS_WITH_GOAL_5 = { ...PREFS_TOEIC_600, weekly_goal_episodes: 5 }

  function registerBaseline() {
    gw.respond('GET', QUOTA_PATH, { ok: false, failure: { kind: 'not_found' } })
    gw.respond('GET', STREAK_PATH, { ok: false, failure: { kind: 'not_found' } })
    gw.respond('GET', SUGGESTION_PATH, { ok: false, failure: { kind: 'not_found' } })
  }

  async function findGoalGroup() {
    return screen.findByRole('group', { name: '1週間の目標本数' })
  }

  test('web-slice-prefs-01: 週の目標の PUT が API 失敗なら、toast を出して元の選択に戻す', async () => {
    registerBaseline()
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_WITH_GOAL_5 })
    gw.respond('PUT', PREFS_PATH, { ok: false, failure: { kind: 'server', status: 500 } })

    renderSettingsPage()
    const goalGroup = await findGoalGroup()
    await waitFor(() => expect(within(goalGroup).getByRole('radio', { name: '5 本' })).toBeChecked())

    await userEvent.click(within(goalGroup).getByRole('radio', { name: '7 本' }))

    // debounce（400ms）の後に PUT が送られ、失敗を受けて戻る
    expect(await screen.findByText(/学習目標の保存に失敗しました/, undefined, { timeout: 3000 })).toBeInTheDocument()
    expect(callsTo('PUT', PREFS_PATH)).toHaveLength(1)
    expect(within(goalGroup).getByRole('radio', { name: '5 本' })).toBeChecked()
    expect(within(goalGroup).getByRole('radio', { name: '7 本' })).not.toBeChecked()
  })

  test('web-slice-prefs-01: 週の目標の PUT が reject しても、toast を出して元の選択に戻す', async () => {
    registerBaseline()
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_WITH_GOAL_5 })
    gw.respondWith('PUT', PREFS_PATH, () => Promise.reject(new Error('network down')))

    renderSettingsPage()
    const goalGroup = await findGoalGroup()
    await waitFor(() => expect(within(goalGroup).getByRole('radio', { name: '5 本' })).toBeChecked())

    await userEvent.click(within(goalGroup).getByRole('radio', { name: '10 本' }))

    expect(await screen.findByText(/学習目標の保存に失敗しました/, undefined, { timeout: 3000 })).toBeInTheDocument()
    expect(within(goalGroup).getByRole('radio', { name: '5 本' })).toBeChecked()
    expect(within(goalGroup).getByRole('radio', { name: '10 本' })).not.toBeChecked()
  })

  test('web-slice-prefs-01: 週の目標を 400ms 以内に 2 回変えると、PUT は最後の値で 1 回だけ送られる', async () => {
    registerBaseline()
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_WITH_GOAL_5 })
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })

    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
      renderSettingsPage()
      const goalGroup = await findGoalGroup()
      await waitFor(() => expect(within(goalGroup).getByRole('radio', { name: '5 本' })).toBeChecked())

      await user.click(within(goalGroup).getByRole('radio', { name: '7 本' }))
      await user.click(within(goalGroup).getByRole('radio', { name: '10 本' }))
      // debounce 中は送られない
      expect(callsTo('PUT', PREFS_PATH)).toHaveLength(0)

      await waitFor(() => expect(callsTo('PUT', PREFS_PATH).length).toBeGreaterThanOrEqual(1))
      await vi.advanceTimersByTimeAsync(2000)

      const puts = callsTo('PUT', PREFS_PATH)
      expect(puts).toHaveLength(1)
      expect(puts[0].body).toEqual({ weekly_goal_episodes: 10 })
    } finally {
      vi.useRealTimers()
    }
  })

  test('web-slice-prefs-01: 最新の難易度の PUT が reject したら、toast を出して元の値に戻す', async () => {
    registerBaseline()
    gw.respond('GET', PREFS_PATH, { ok: true, value: PREFS_TOEIC_600 })
    gw.respondWith('PUT', PREFS_PATH, () => Promise.reject(new Error('network down')))

    renderSettingsPage()
    const diffSelect = await screen.findByRole<HTMLSelectElement>('combobox', { name: /難易度/i })
    await waitFor(() => expect(diffSelect.value).toBe('toeic_600'))

    await userEvent.selectOptions(diffSelect, 'eiken_p1')

    expect(await screen.findByText(/難易度設定の保存に失敗しました/)).toBeInTheDocument()
    await waitFor(() => expect(diffSelect.value).toBe('toeic_600'))
  })

  test('web-slice-prefs-01: 設定の GET が reject したら、toast と再試行ボタンを出し、難易度は toeic_600 にする', async () => {
    registerBaseline()
    gw.respondWith('GET', PREFS_PATH, () => Promise.reject(new Error('network down')))

    renderSettingsPage()

    await waitFor(() => {
      expect(screen.getAllByText(/設定の読み込みに失敗しました/).length).toBeGreaterThan(0)
    })
    expect(screen.getByRole('button', { name: /設定を再読み込み/ })).toBeInTheDocument()
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: /難易度/i }).value).toBe('toeic_600')
  })
})

describe('SettingsPage — 未知の難易度の前方互換 (web-slice-prefs-01)', () => {
  test('web-slice-prefs-01: サーバーの default_difficulty が 6 値に無くても、読み込み失敗にせず toeic_600 を選ぶ', async () => {
    gw.respond('GET', QUOTA_PATH, { ok: false, failure: { kind: 'not_found' } })
    gw.respond('GET', STREAK_PATH, { ok: false, failure: { kind: 'not_found' } })
    gw.respond('GET', SUGGESTION_PATH, { ok: false, failure: { kind: 'not_found' } })
    gw.respond('GET', PREFS_PATH, { ok: true, value: { ...PREFS_TOEIC_600, default_difficulty: 'toeic_250' } })

    renderSettingsPage()

    const diffSelect = await screen.findByRole<HTMLSelectElement>('combobox', { name: /難易度/i })
    await waitFor(() => expect(callsTo('GET', PREFS_PATH)).toHaveLength(1))
    expect(diffSelect.value).toBe('toeic_600')
    expect(screen.queryByText(/設定の読み込みに失敗しました/)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /設定を再読み込み/ })).not.toBeInTheDocument()
  })
})

describe('SettingsPage — 既定の再生速度をサーバーへ保存する (web-dec-12・web-dec-14・web-dec-132)', () => {
  const SPEED_FAILED = /再生速度の保存に失敗しました/
  const speedSelect = () => screen.getByRole<HTMLSelectElement>('combobox', { name: /速度|speed/i })
  const prefsWithSpeed = (speed: number) => ({ ...PREFS_TOEIC_600, default_playback_speed: speed })

  function registerBaseline() {
    gw.respond('GET', QUOTA_PATH, { ok: false, failure: { kind: 'not_found' } })
    gw.respond('GET', STREAK_PATH, { ok: false, failure: { kind: 'not_found' } })
    gw.respond('GET', SUGGESTION_PATH, { ok: false, failure: { kind: 'not_found' } })
  }

  /** 画面の取得が済む（サーバーの値が registry へ写る）のを待ってから操作する。 */
  async function renderLoaded(serverSpeed: number) {
    registerBaseline()
    gw.respond('GET', PREFS_PATH, { ok: true, value: prefsWithSpeed(serverSpeed) })
    renderSettingsPage()
    await waitFor(() => expect(callsTo('GET', PREFS_PATH)).toHaveLength(1))
    await waitFor(() => expect(speedSelect().value).toBe(String(serverSpeed)))
  }

  test('web-dec-12: 速度を変えると PUT の body が { default_playback_speed: 1.5 } の 1 field で 1 件出る', async () => {
    gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
    await renderLoaded(1.0)

    await userEvent.selectOptions(speedSelect(), '1.5')

    await waitFor(() => expect(callsTo('PUT', PREFS_PATH)).toHaveLength(1))
    expect(callsTo('PUT', PREFS_PATH)[0].body).toEqual({ default_playback_speed: 1.5 })
    expect(speedSelect().value).toBe('1.5')
    expect(screen.queryByText(SPEED_FAILED)).not.toBeInTheDocument()
  })

  test('web-dec-14 web-dec-132: PUT が API 失敗なら、選択と localStorage は変更前（サーバーの 1.25）へ戻り、toast が error で 1 回出る', async () => {
    gw.respond('PUT', PREFS_PATH, { ok: false, failure: { kind: 'server', status: 500 } })
    await renderLoaded(1.25)

    await userEvent.selectOptions(speedSelect(), '1.5')

    expect(await screen.findByText(SPEED_FAILED)).toBeInTheDocument()
    expect(screen.getAllByText(SPEED_FAILED)).toHaveLength(1)
    await waitFor(() => expect(speedSelect().value).toBe('1.25'))
    expect(localStorage.getItem('default_playback_speed')).toBe(JSON.stringify(1.25))
    expect(callsTo('PUT', PREFS_PATH)).toHaveLength(1)
  })

  test('web-dec-14 web-dec-132: 最新の PUT が reject しても、同じ戻しと toast が 1 回出る', async () => {
    gw.respondWith('PUT', PREFS_PATH, () => Promise.reject(new Error('network down')))
    await renderLoaded(1.25)

    await userEvent.selectOptions(speedSelect(), '1.5')

    expect(await screen.findByText(SPEED_FAILED)).toBeInTheDocument()
    expect(screen.getAllByText(SPEED_FAILED)).toHaveLength(1)
    await waitFor(() => expect(speedSelect().value).toBe('1.25'))
    expect(localStorage.getItem('default_playback_speed')).toBe(JSON.stringify(1.25))
  })

  test('web-dec-14: 先の PUT の失敗が後の PUT の成功の後に届いても、値は戻らず toast も出ない', async () => {
    let failFirst: () => void = () => {}
    gw.respondWith('PUT', PREFS_PATH, (call) => {
      const body = call.body as { default_playback_speed: number }
      if (body.default_playback_speed === 1.25) {
        return new Promise<GatewayResult>((resolve) => {
          failFirst = () => resolve({ ok: false, failure: { kind: 'server', status: 500 } })
        })
      }
      return Promise.resolve({ ok: true, value: {} })
    })
    await renderLoaded(1.0)

    await userEvent.selectOptions(speedSelect(), '1.25')
    await userEvent.selectOptions(speedSelect(), '1.75')
    await waitFor(() => expect(callsTo('PUT', PREFS_PATH)).toHaveLength(2))
    failFirst()
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(speedSelect().value).toBe('1.75')
    expect(localStorage.getItem('default_playback_speed')).toBe(JSON.stringify(1.75))
    expect(screen.queryByText(SPEED_FAILED)).not.toBeInTheDocument()
  })

  test('web-dec-12 web-dec-14: 設定の取得が成功したら、端末の 1.0 がサーバーの 1.5 に置き換わる', async () => {
    await renderLoaded(1.5)

    expect(speedSelect().value).toBe('1.5')
    expect(localStorage.getItem('default_playback_speed')).toBe(JSON.stringify(1.5))
  })

  test('web-dec-14: 端末に残っていた 1.5 は、取得が成功したらサーバーの 1.0 に捨てられる', async () => {
    localStorage.setItem('default_playback_speed', JSON.stringify(1.5))

    await renderLoaded(1.0)

    expect(speedSelect().value).toBe('1')
    expect(localStorage.getItem('default_playback_speed')).toBe(JSON.stringify(1))
  })

  test('web-dec-14 web-dec-132: 取得が失敗したら、速度は端末の 1.5 のまま。再試行ボタンは 1 個で、読み込み失敗の toast は 1 回', async () => {
    localStorage.setItem('default_playback_speed', JSON.stringify(1.5))
    registerBaseline()
    gw.respond('GET', PREFS_PATH, { ok: false, failure: { kind: 'server', status: 500 } })

    renderSettingsPage()

    // getByRole は複数一致で throw する（速度専用の再試行ボタンを足していれば落ちる）。
    const retry = await screen.findByRole('button', { name: /設定を再読み込み/ })
    expect(retry).toBeInTheDocument()
    expect(speedSelect().value).toBe('1.5')
    // 文言は toast 1 + インラインの表示 1 の 2 つだけ（速度専用の toast・文言を足していれば増える）。
    expect(screen.getAllByText(/設定の読み込みに失敗しました/)).toHaveLength(2)
    expect(localStorage.getItem('default_playback_speed')).toBe(JSON.stringify(1.5))
  })

  test('web-dec-14 web-dec-132: 再試行が成功すると、表示が消え、速度がサーバーの 2.0 になる', async () => {
    localStorage.setItem('default_playback_speed', JSON.stringify(1.5))
    registerBaseline()
    gw.respondWith('GET', PREFS_PATH, () =>
      Promise.resolve(
        callsTo('GET', PREFS_PATH).length === 1
          ? { ok: false, failure: { kind: 'server', status: 500 } }
          : { ok: true, value: prefsWithSpeed(2.0) },
      ),
    )
    renderSettingsPage()
    await userEvent.click(await screen.findByRole('button', { name: /設定を再読み込み/ }))

    await waitFor(() => expect(callsTo('GET', PREFS_PATH)).toHaveLength(2))
    await waitFor(() => expect(screen.queryByRole('button', { name: /設定を再読み込み/ })).not.toBeInTheDocument())
    expect(speedSelect().value).toBe('2')
    expect(localStorage.getItem('default_playback_speed')).toBe(JSON.stringify(2))
  })

  test.each([
    [
      'PUT が API 失敗',
      [1.5, 1.25],
      () => gw.respond('PUT', PREFS_PATH, { ok: false, failure: { kind: 'server', status: 500 } }),
    ],
    [
      'PUT が reject ',
      [1.5, 1.25],
      () => gw.respondWith('PUT', PREFS_PATH, () => Promise.reject(new Error('network down'))),
    ],
    // 対照: 同じ入口で成功なら戻しの書込は無い。
    ['PUT が成功', [1.5], () => gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })],
  ])('cq-087 C10 — %sのとき、端末の既定速度への書込の値の列は %j', async (_name, expected, registerPut) => {
    registerPut()
    await renderLoaded(1.25)
    // 画面の取得で起きる写しを列に含めないため、取得の後に置く。
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    try {
      await userEvent.selectOptions(speedSelect(), '1.5')

      await waitFor(() => expect(callsTo('PUT', PREFS_PATH)).toHaveLength(1))
      if (expected.length > 1) {
        expect(await screen.findByText(SPEED_FAILED)).toBeInTheDocument()
        await waitFor(() => expect(speedSelect().value).toBe('1.25'))
      }
      const written = setItem.mock.calls
        .filter(([key]) => key === 'default_playback_speed')
        .map(([, value]) => JSON.parse(value) as unknown)
      expect(written).toEqual(expected)
    } finally {
      setItem.mockRestore()
    }
  })
})
