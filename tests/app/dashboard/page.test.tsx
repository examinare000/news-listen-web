import { describe, test, expect, beforeEach, vi } from 'vitest'
import { render as rtlRender, screen, waitFor } from '@testing-library/react'
import type { RenderOptions } from '@testing-library/react'
import type { ReactElement } from 'react'
import { ApiClientProvider } from '@/contexts/ApiClientProvider'
import userEvent from '@testing-library/user-event'
import DashboardPage from '@/app/(app)/dashboard/page'
import { PreferencesProvider } from '@/contexts/PreferencesProvider'
import { createBrowserSeenAchievementsStore } from '@/contexts/seenAchievementsSession'
import type { Result } from '@/lib/shared/result'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import { createGatewayDouble } from '../../helpers/gatewayDouble'
import type { GatewayDouble } from '../../helpers/gatewayDouble'

const render = (ui: ReactElement, options?: Omit<RenderOptions, 'wrapper'>) =>
  rtlRender(ui, { wrapper: ApiClientProvider, ...options })

const { playSfx, showToast } = vi.hoisted(() => ({
  playSfx: vi.fn(),
  showToast: vi.fn(),
}))

vi.mock('@/contexts/SfxProvider', () => ({ useSfx: () => ({ play: playSfx, prepare: vi.fn() }) }))
vi.mock('@/components/ui/Toast', () => ({
  useToast: () => ({ showToast }),
}))

const holder = vi.hoisted(() => ({ gw: undefined as GatewayDouble | undefined }))

vi.mock('@/lib/api/gateway', () => ({ createGateway: () => holder.gw }))

const DASHBOARD_PATH = '/api/backend/users/me/learning-dashboard'
const VOCABULARY_PATH = '/api/backend/vocabulary'
const TEST_SESSION_PATH = '/api/backend/vocabulary/test-session'

let gw: GatewayDouble

function callsTo(method: string, path: string) {
  return gw.calls.filter((c) => c.method === method && c.path === path)
}

function respondDashboard(value: unknown) {
  gw.respond('GET', DASHBOARD_PATH, { ok: true, value })
}

// 呼出順に応答を返す。Error は Result でない reject（想定外の例外）としてそのまま届ける
function respondDashboardInOrder(...outcomes: Array<Result<unknown, ApiFailure> | Error>) {
  gw.respondWith('GET', DASHBOARD_PATH, () => {
    const outcome = outcomes[callsTo('GET', DASHBOARD_PATH).length - 1]
    return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome)
  })
}

const POPULATED_DASHBOARD = {
  streak: { current_streak_days: 5, today_listened: true, last_listened_day: '2026-07-12' },
  total_episodes: 12,
  vocabulary_acquired: 34,
  quiz: {
    quizzed_episodes: 3,
    average_correct_rate: 0.75,
    trend: [
      { graded_at: '2026-07-01T00:00:00Z', correct_rate: 0.6 },
      { graded_at: '2026-07-05T00:00:00Z', correct_rate: 0.9 },
    ],
  },
  monthly_activity: [{ month: '2026-07', active_days: 5 }],
  current_difficulty: 'toeic_600',
  weekly_goal: {
    goal_episodes: 5,
    week: '2026-W31',
    completed_this_week: 3,
    history: [{ week: '2026-W30', goal: 5, completed: 4 }],
  },
  achievements: [
    { id: 'first_episode_completed', unlocked_at: '2026-07-01' },
  ],
}

const EMPTY_DASHBOARD = {
  streak: { current_streak_days: 0, today_listened: false, last_listened_day: null },
  total_episodes: 0,
  vocabulary_acquired: 0,
  quiz: { quizzed_episodes: 0, average_correct_rate: null, trend: [] },
  monthly_activity: [],
  current_difficulty: 'toeic_600',
  weekly_goal: {
    goal_episodes: 3,
    week: '2026-W31',
    completed_this_week: 0,
    history: [],
  },
  achievements: [],
}

// 既読の実績の保存先は localStorage（既読の store は KeyValueStore の組み立て済みの実物。PreferencesProvider を経由しない）。
// テストごとに空にして seed し、書かれた値は localStorage.getItem で読む。
function renderDashboard(initial: Record<string, string> = {}) {
  for (const [key, value] of Object.entries(initial)) localStorage.setItem(key, value)
  render(
    <PreferencesProvider>
      <DashboardPage />
    </PreferencesProvider>,
  )
  return { get: (key: string) => localStorage.getItem(key) }
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  // 通知済みの記憶は module の状態（session で 1 つ）なので、テストごとに主体離脱の消去と同じ経路で空にする。
  createBrowserSeenAchievementsStore().clear()
  gw = createGatewayDouble()
  holder.gw = gw
})

// ==========================================================
// DashboardPage — データ取得・表示（F4 / ADR-072）
// ==========================================================
describe('DashboardPage — display', () => {
  test('renders the page header', async () => {
    respondDashboard(EMPTY_DASHBOARD)

    renderDashboard()

    expect(await screen.findByText('ダッシュボード')).toBeInTheDocument()
  })

  test('Given a populated response, renders streak days', async () => {
    respondDashboard(POPULATED_DASHBOARD)

    renderDashboard()

    expect(await screen.findByText(/5日連続/)).toBeInTheDocument()
  })

  test('Given a populated response, renders total_episodes labeled 生成済みエピソード数', async () => {
    respondDashboard(POPULATED_DASHBOARD)

    renderDashboard()

    expect(await screen.findByText('生成済みエピソード数')).toBeInTheDocument()
    expect(screen.getByText('12')).toBeInTheDocument()
  })

  test('Given a populated response, renders vocabulary_acquired labeled 習得語彙数', async () => {
    respondDashboard(POPULATED_DASHBOARD)

    renderDashboard()

    expect(await screen.findByText('習得語彙数')).toBeInTheDocument()
    expect(screen.getByText('34')).toBeInTheDocument()
  })

  test('Given a populated response, renders quiz stats (quizzed_episodes + average_correct_rate) and trend labeled クイズ成績の推移', async () => {
    respondDashboard(POPULATED_DASHBOARD)

    renderDashboard()

    expect(await screen.findByText('クイズ成績の推移')).toBeInTheDocument()
    // quizzed_episodes=3・average_correct_rate=0.75(75%) の要約表示
    expect(screen.getByText('3件')).toBeInTheDocument()
    expect(screen.getByText('75%')).toBeInTheDocument()
    // trend の各点（正答率%表記）
    expect(screen.getByText('60%')).toBeInTheDocument()
    expect(screen.getByText('90%')).toBeInTheDocument()
  })

  test('Given a populated response, renders monthly_activity labeled 月別活動', async () => {
    respondDashboard(POPULATED_DASHBOARD)

    renderDashboard()

    expect(await screen.findByText('月別活動')).toBeInTheDocument()
    expect(screen.getByText('2026-07')).toBeInTheDocument()
    // WHY 完全一致文字列: 正規表現 /5日/ だと streak の「5日連続」ノードにも部分一致し
    // 複数要素ヒットで曖昧になるため、月別活動セルの厳密な表示文字列で検証する
    expect(screen.getByText('5日')).toBeInTheDocument()
  })

  test('Given a populated response, renders current_difficulty as a human-readable label', async () => {
    respondDashboard(POPULATED_DASHBOARD)

    renderDashboard()

    expect(await screen.findByText('TOEIC 600')).toBeInTheDocument()
  })

  test('renders weekly progress, factual history, and CSS activity bars without warning language', async () => {
    respondDashboard(POPULATED_DASHBOARD)

    renderDashboard()

    expect(await screen.findByText('今週 3/5 本')).toBeInTheDocument()
    expect(screen.getByText('目標: 5 → 実績: 4')).toBeInTheDocument()
    expect(screen.getAllByRole('meter').length).toBeGreaterThanOrEqual(2)
    expect(screen.queryByText(/未達|失敗|あと.*本/)).not.toBeInTheDocument()
  })

  test('web-acceptance-03/finding-02: 週ごとの履歴のメーターは、目標超え・目標 0 を含めて比の幅で描く', async () => {
    const history = [
      { week: '2026-W27', goal: 5, completed: 4 },
      { week: '2026-W28', goal: 3, completed: 5 },
      { week: '2026-W29', goal: 0, completed: 0 },
      { week: '2026-W30', goal: 0, completed: 2 },
    ]
    respondDashboard({ ...POPULATED_DASHBOARD, weekly_goal: { ...POPULATED_DASHBOARD.weekly_goal, history } })

    renderDashboard()

    await screen.findByText('今週 3/5 本')
    const transforms = history.map(
      ({ week }) => screen.getByRole('meter', { name: `${week}の実績` }).querySelector('span')?.style.transform,
    )
    expect(transforms).toEqual(['scaleX(0.8)', 'scaleX(1)', 'scaleX(0)', 'scaleX(1)'])
  })

  test('renders all seven catalog achievements with unlocked date and subdued locked entries', async () => {
    respondDashboard(POPULATED_DASHBOARD)

    renderDashboard()

    expect(await screen.findByText('実績')).toBeInTheDocument()
    expect(screen.getByText('初回エピソード完聴')).toBeInTheDocument()
    expect(screen.getByText('解錠: 2026-07-01')).toBeInTheDocument()
    expect(screen.getByText('100 日連続聴取')).toBeInTheDocument()
    expect(document.querySelectorAll('.achievement-item')).toHaveLength(7)
    expect(document.querySelectorAll('.achievement-item.locked')).toHaveLength(6)
  })

  test('特性: 実績は 7 件を固定の順で、名前と説明つきで描く。解錠済みだけ unlocked になる', async () => {
    respondDashboard(POPULATED_DASHBOARD)

    renderDashboard()

    await screen.findByText('実績')
    const items = [...document.querySelectorAll('.achievement-item')]
    expect(items.map((item) => item.querySelector('h3')?.textContent)).toEqual([
      '初回エピソード完聴',
      '初回クイズ正解',
      '7 日連続聴取',
      '30 日連続聴取',
      '100 日連続聴取',
      '累計 10 本完聴',
      '累計 50 本完聴',
    ])
    expect(items.map((item) => item.querySelector('p')?.textContent)).toEqual([
      'はじめてエピソードを最後まで聴く',
      'はじめて理解度クイズに正解する',
      '7 日間連続で聴く',
      '30 日間連続で聴く',
      '100 日間連続で聴く',
      'エピソードを累計 10 本聴き終える',
      'エピソードを累計 50 本聴き終える',
    ])
    expect(items.map((item) => item.classList.contains('unlocked'))).toEqual([true, false, false, false, false, false, false])
  })

  test('detects only achievements added after the initial response and emits editorial toast + sound', async () => {
    respondDashboardInOrder(
      { ok: true, value: POPULATED_DASHBOARD },
      {
        ok: true,
        value: {
          ...POPULATED_DASHBOARD,
          achievements: [
            ...POPULATED_DASHBOARD.achievements,
            { id: 'first_quiz_correct', unlocked_at: '2026-07-29' },
          ],
        },
      },
    )

    // 初回の応答に含まれる解錠済み実績は「見た」扱いである、という前提を保存値で明示する
    renderDashboard({ seen_achievement_ids: JSON.stringify(['first_episode_completed']) })
    await screen.findByText('解錠: 2026-07-01')
    expect(showToast).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'ダッシュボードを再読み込み' }))

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith('実績を解錠しました：初回クイズ正解', 'success')
    })
    expect(playSfx).toHaveBeenCalledWith('achievement')
  })

  test('seen_achievement_ids の保存値が壊れていれば空とみなし、解除済みの実績を音つきでトースト表示して既読として保存する', async () => {
    respondDashboard(POPULATED_DASHBOARD)

    const saved = renderDashboard({ seen_achievement_ids: 'not-json' })

    await waitFor(() => {
      expect(showToast).toHaveBeenCalledWith('実績を解錠しました：初回エピソード完聴', 'success')
    })
    expect(playSfx).toHaveBeenCalledWith('achievement')
    expect(JSON.parse(saved.get('seen_achievement_ids') ?? 'null')).toContain('first_episode_completed')
  })

  test('shows registered vocabulary count/latest five and hides the test link when no words are due', async () => {
    respondDashboard(POPULATED_DASHBOARD)
    gw.respond('GET', VOCABULARY_PATH, {
      ok: true,
      value: {
        count: 6,
        vocabulary: Array.from({ length: 6 }, (_, index) => ({
          vocabulary_id: `v${index}`,
          podcast_id: 'p1',
          term: `term-${index}`,
          meaning: `meaning-${index}`,
          example: `example-${index}`,
          registered_at: `2026-07-${29 - index}`,
        })),
      },
    })
    gw.respond('GET', TEST_SESSION_PATH, { ok: true, value: { items: [] } })

    renderDashboard()

    expect(await screen.findByText('登録語彙')).toBeInTheDocument()
    expect(screen.getByText('6 語')).toBeInTheDocument()
    expect(screen.getByText('term-0')).toBeInTheDocument()
    expect(screen.getByText('term-4')).toBeInTheDocument()
    expect(screen.queryByText('term-5')).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '単語テスト' })).not.toBeInTheDocument()
  })

  test('shows the vocabulary test link when at least one due word exists', async () => {
    respondDashboard(EMPTY_DASHBOARD)
    gw.respond('GET', VOCABULARY_PATH, { ok: true, value: { count: 0, vocabulary: [] } })
    gw.respond('GET', TEST_SESSION_PATH, {
      ok: true,
      value: {
        items: [{
          vocabulary_id: 'v1',
          term: 'accelerate',
          meaning: '加速する',
          example: 'Sales accelerate.',
          distractors: [],
        }],
      },
    })

    renderDashboard()

    expect(await screen.findByRole('link', { name: '単語テスト' })).toHaveAttribute(
      'href',
      '/vocabulary-test',
    )
  })
})

describe('DashboardPage — graceful degradation', () => {
  test('Given a new-user (all-zero) response, renders without crashing', async () => {
    respondDashboard(EMPTY_DASHBOARD)

    renderDashboard()

    expect(await screen.findByText('ダッシュボード')).toBeInTheDocument()
    // ゼロ表示（クラッシュしない）
    expect(screen.getAllByText('0').length).toBeGreaterThan(0)
  })

  test('Given fetch failure, renders without crashing and shows a neutral empty state', async () => {
    gw.respond('GET', DASHBOARD_PATH, { ok: false, failure: { kind: 'network' } })

    renderDashboard()

    expect(await screen.findByText('ダッシュボード')).toBeInTheDocument()
    expect(await screen.findByText(/取得できませんでした/)).toBeInTheDocument()
  })

  // ADR-072 決定5・決定8: fetch 失敗時は前回値を保持し、再試行導線を出す（settings の
  // quota/streak ローダーと同じ慣習）。null 上書きによる前回値の破棄は不具合として扱う。
  test('Given fetch failure, the retry button re-invokes getLearningDashboard and renders data on success', async () => {
    respondDashboardInOrder({ ok: false, failure: { kind: 'network' } }, { ok: true, value: POPULATED_DASHBOARD })

    renderDashboard()

    expect(await screen.findByText(/取得できませんでした/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /ダッシュボードを再読み込み/ }))

    expect(await screen.findByText(/5日連続/)).toBeInTheDocument()
    expect(callsTo('GET', DASHBOARD_PATH)).toHaveLength(2)
  })

  test('Given a successful load, a subsequent failed re-fetch does not blank the previously-shown dashboard', async () => {
    respondDashboardInOrder({ ok: true, value: POPULATED_DASHBOARD }, { ok: false, failure: { kind: 'network' } })

    renderDashboard()

    expect(await screen.findByText(/5日連続/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: /ダッシュボードを再読み込み/ }))

    // 再取得が失敗しても、直前に表示していたダッシュボードは消えない（前回値保持）
    await screen.findByText(/最新のデータ取得に失敗しました/)
    expect(screen.getByText(/5日連続/)).toBeInTheDocument()
    expect(callsTo('GET', DASHBOARD_PATH)).toHaveLength(2)
  })
})

// ==========================================================
// 再試行の組合せ（product-learn-04・product-learn-09・product-learn-10・web-dec-174）。
// 初回に 3 つとも成功した状態から再試行し、失敗した slot だけが前の値を保ち、成功した slot は新しい値に更新される。
// ==========================================================
const VOCAB_ITEM = (term: string) => ({
  vocabulary_id: `v-${term}`,
  podcast_id: 'p1',
  term,
  meaning: `meaning-${term}`,
  example: `example-${term}`,
  registered_at: '2026-07-05T00:00:00Z',
})
const DUE_ITEM = { vocabulary_id: 'v1', term: 'accelerate', meaning: '加速する', example: 'e', distractors: [] }

type Outcome = Result<unknown, ApiFailure>
const FAIL: Outcome = { ok: false, failure: { kind: 'network' } }

function respondInOrder(path: string, ...outcomes: Outcome[]) {
  gw.respondWith('GET', path, () => Promise.resolve(outcomes[Math.min(callsTo('GET', path).length - 1, outcomes.length - 1)]))
}

function setupRetry(second: { dashboard: Outcome; vocabulary: Outcome; due: Outcome }) {
  respondInOrder(DASHBOARD_PATH, { ok: true, value: POPULATED_DASHBOARD }, second.dashboard)
  respondInOrder(VOCABULARY_PATH, { ok: true, value: { count: 1, vocabulary: [VOCAB_ITEM('alpha')] } }, second.vocabulary)
  respondInOrder(TEST_SESSION_PATH, { ok: true, value: { items: [DUE_ITEM] } }, second.due)
}

async function retry() {
  await screen.findByText('alpha')
  await userEvent.click(screen.getByRole('button', { name: 'ダッシュボードを再読み込み' }))
  await waitFor(() => expect(callsTo('GET', DASHBOARD_PATH)).toHaveLength(2))
  await waitFor(() => expect(callsTo('GET', VOCABULARY_PATH)).toHaveLength(2))
  await waitFor(() => expect(callsTo('GET', TEST_SESSION_PATH)).toHaveLength(2))
}

describe('DashboardPage — retry combinations (product-learn-04・product-learn-09・product-learn-10)', () => {
  test('verifies: CI-LD17 — 再試行で本体だけ失敗: 前の「5日連続」を保ち、loadError の文言と再試行ボタンが出る。語彙・出題は更新される', async () => {
    setupRetry({
      dashboard: FAIL,
      vocabulary: { ok: true, value: { count: 2, vocabulary: [VOCAB_ITEM('alpha'), VOCAB_ITEM('beta')] } },
      due: { ok: true, value: { items: [] } },
    })

    renderDashboard()
    await retry()

    expect(await screen.findByText(/最新のデータ取得に失敗しました/)).toBeInTheDocument()
    expect(screen.getByText(/5日連続/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'ダッシュボードを再読み込み' })).toBeInTheDocument()
    expect(await screen.findByText('2 語')).toBeInTheDocument()
    expect(screen.getByText('beta')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '単語テスト' })).not.toBeInTheDocument()
  })

  test('verifies: CI-LD17 — 再試行で語彙だけ失敗: 前の語彙の節（前の件数）を保ち、本体・出題は成功として扱う', async () => {
    setupRetry({
      dashboard: { ok: true, value: { ...POPULATED_DASHBOARD, total_episodes: 99 } },
      vocabulary: FAIL,
      due: { ok: true, value: { items: [DUE_ITEM] } },
    })

    renderDashboard()
    await retry()

    expect(await screen.findByText('99')).toBeInTheDocument()
    expect(screen.getByText('1 語')).toBeInTheDocument()
    expect(screen.getByText('alpha')).toBeInTheDocument()
    expect(screen.queryByText(/最新のデータ取得に失敗しました/)).not.toBeInTheDocument()
  })

  test('verifies: CI-LD17 — 再試行で出題だけ失敗: 前の単語テストのリンクを保つ', async () => {
    setupRetry({
      dashboard: { ok: true, value: POPULATED_DASHBOARD },
      vocabulary: { ok: true, value: { count: 1, vocabulary: [VOCAB_ITEM('alpha')] } },
      due: FAIL,
    })

    renderDashboard()
    await retry()

    expect(screen.getByRole('link', { name: '単語テスト' })).toHaveAttribute('href', '/vocabulary-test')
  })

  test('verifies: CI-LD17 — 再試行で本体が失敗し語彙・出題が成功: 語彙の節・リンクは新しい値に更新される（出題 0 件ならリンクが消える）', async () => {
    setupRetry({
      dashboard: FAIL,
      vocabulary: { ok: true, value: { count: 3, vocabulary: [VOCAB_ITEM('alpha'), VOCAB_ITEM('beta'), VOCAB_ITEM('gamma')] } },
      due: { ok: true, value: { items: [] } },
    })

    renderDashboard()
    await retry()

    expect(await screen.findByText('3 語')).toBeInTheDocument()
    expect(screen.getByText('gamma')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '単語テスト' })).not.toBeInTheDocument()
    expect(screen.getByText(/5日連続/)).toBeInTheDocument()
  })

  test('verifies: CI-LD17 — 初回に本体が失敗 → 再試行で成功: 本体が出て、loadError の文言は消える', async () => {
    respondInOrder(DASHBOARD_PATH, FAIL, { ok: true, value: POPULATED_DASHBOARD })

    renderDashboard()
    await screen.findByText(/取得できませんでした/)
    await userEvent.click(screen.getByRole('button', { name: /ダッシュボードを再読み込み/ }))

    expect(await screen.findByText(/5日連続/)).toBeInTheDocument()
    expect(screen.queryByText(/取得できませんでした/)).not.toBeInTheDocument()
  })
})

describe('DashboardPage — achievements order and optional sections (product-learn-04・product-learn-09)', () => {
  const WITH_NEW = {
    ...POPULATED_DASHBOARD,
    achievements: [
      { id: 'first_episode_completed', unlocked_at: '2026-07-01' },
      { id: 'first_quiz_correct', unlocked_at: '2026-07-29' },
    ],
  }

  test('verifies: CI-LD17 — 解錠ありは play(achievement) → toast → 既読の書込みの順で、効果音は 1 回、既読は既存に続けて保存される', async () => {
    respondDashboard(WITH_NEW)
    localStorage.setItem('seen_achievement_ids', JSON.stringify(['first_episode_completed']))
    // 素通しの spy（実際に保存もされる）。呼出順は invocationCallOrder で比べる。
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    renderDashboard()
    await waitFor(() => expect(setItem).toHaveBeenCalledWith('seen_achievement_ids', expect.any(String)))
    const writeOrder = setItem.mock.invocationCallOrder[setItem.mock.calls.findIndex(([key]) => key === 'seen_achievement_ids')]
    setItem.mockRestore()

    expect(playSfx.mock.invocationCallOrder[0]).toBeLessThan(showToast.mock.invocationCallOrder[0])
    expect(showToast.mock.invocationCallOrder[0]).toBeLessThan(writeOrder)
    expect(playSfx).toHaveBeenCalledTimes(1)
    expect(showToast).toHaveBeenCalledTimes(1)
    expect(showToast).toHaveBeenCalledWith('実績を解錠しました：初回クイズ正解', 'success')
    expect(localStorage.getItem('seen_achievement_ids')).toBe('["first_episode_completed","first_quiz_correct"]')
  })

  test('verifies: CI-LD17 — 全部が既読なら、効果音・toast・既読の書込みのどれもしない', async () => {
    respondDashboard(WITH_NEW)
    localStorage.setItem('seen_achievement_ids', JSON.stringify(['first_episode_completed', 'first_quiz_correct']))
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    renderDashboard()
    await screen.findByText(/5日連続/)

    expect(playSfx).not.toHaveBeenCalled()
    expect(showToast).not.toHaveBeenCalled()
    expect(setItem.mock.calls.filter(([key]) => key === 'seen_achievement_ids')).toEqual([])
    setItem.mockRestore()
  })

  test('verifies: CI-LD17 — weekly_goal の無い応答では「今週の進捗」の節だけが出ず、ほかの節（連続聴取日数）は出る（現行の挙動。現 main でも通る）', async () => {
    const { weekly_goal: _omitted, ...withoutGoal } = POPULATED_DASHBOARD
    void _omitted
    respondDashboard(withoutGoal)

    renderDashboard()

    expect(await screen.findByText(/5日連続/)).toBeInTheDocument()
    expect(screen.queryByText('今週の進捗')).not.toBeInTheDocument()
    expect(screen.getByText('連続聴取日数')).toBeInTheDocument()
  })

  test('verifies: CI-LD17 — 同じ新しい実績を含む 2 つの取得が並行に完了しても（再試行の重ね押し）、効果音・toast は 1 回で、既読は重複せず保存される', async () => {
    const releases: Array<() => void> = []
    gw.respondWith('GET', DASHBOARD_PATH, () => {
      if (callsTo('GET', DASHBOARD_PATH).length === 1) return Promise.resolve({ ok: true, value: POPULATED_DASHBOARD })
      return new Promise((resolve) => {
        releases.push(() => resolve({ ok: true, value: WITH_NEW }))
      })
    })
    renderDashboard({ seen_achievement_ids: JSON.stringify(['first_episode_completed']) })
    await screen.findByText(/5日連続/)
    expect(showToast).not.toHaveBeenCalled()

    const retryButton = screen.getByRole('button', { name: 'ダッシュボードを再読み込み' })
    await userEvent.click(retryButton)
    await userEvent.click(retryButton)
    await waitFor(() => expect(releases).toHaveLength(2))
    for (const release of releases) release()
    await waitFor(() => expect(showToast).toHaveBeenCalled())
    await waitFor(() => expect(localStorage.getItem('seen_achievement_ids')).toBe('["first_episode_completed","first_quiz_correct"]'))

    expect(playSfx).toHaveBeenCalledTimes(1)
    expect(showToast).toHaveBeenCalledTimes(1)
  })

  test('verifies: CI-LD17 — 取得中に page を unmount して再 mount し、両方の応答を完了させても、同じ実績の効果音・toast は 1 回', async () => {
    const releases: Array<() => void> = []
    gw.respondWith('GET', DASHBOARD_PATH, () =>
      new Promise((resolve) => {
        releases.push(() => resolve({ ok: true, value: WITH_NEW }))
      }),
    )
    const { unmount } = rtlRender(
      <PreferencesProvider>
        <DashboardPage />
      </PreferencesProvider>,
      { wrapper: ApiClientProvider },
    )
    await waitFor(() => expect(releases).toHaveLength(1))
    unmount()
    renderDashboard()
    await waitFor(() => expect(releases).toHaveLength(2))
    for (const release of releases) release()
    await waitFor(() => expect(showToast).toHaveBeenCalled())
    await screen.findByText(/5日連続/)

    expect(playSfx).toHaveBeenCalledTimes(1)
    expect(showToast).toHaveBeenCalledTimes(2)
  })
})
