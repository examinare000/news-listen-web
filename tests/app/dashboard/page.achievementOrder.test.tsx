// dashboard の実績の表示順は、domain の ACHIEVEMENT_IDS の順と集合に従う（web-slice-oracle-07 の条件表 #1・表 A。cq-054 C4・cq-057 C5）。
// domain の module を差し替え、id の列を逆順・非単調な並び・1 件少ない列にして描画する。
// 画面の文言表の列挙順や、応答の achievements の順から並びを作る実装は、差し替えた順と食い違う。
//
// page と provider は、列を差し替えた後に module を読み込み直す（vi.resetModules と動的 import）。描画のたびに列を読む実装も、
// module の読み込み時に列を写す実装も、差し替えた列を読む。
//
// 検出しない形:
// - 表示順を DOM の順でなく CSS で入れ替える実装（DOM の順だけを見る）。
// - 外した実績を、実績の節の外に、名前以外の形（解錠日など）で出す実装。
import { act, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type * as Achievements from '@/lib/learning/domain/achievements'
import { createGatewayDouble } from '../../helpers/gatewayDouble'
import type { GatewayDouble } from '../../helpers/gatewayDouble'

const holder = vi.hoisted(() => ({
  gw: undefined as GatewayDouble | undefined,
  /** null なら実物の列。 */
  ids: null as ReadonlyArray<string> | null,
}))

vi.mock('@/lib/learning/domain/achievements', async (importOriginal) => {
  const actual = await importOriginal<typeof Achievements>()
  return {
    ...actual,
    get ACHIEVEMENT_IDS() {
      return holder.ids ?? actual.ACHIEVEMENT_IDS
    },
  }
})
// 関数の参照は描画をまたいで同じにする（変わると page の取得の effect が走り直し続ける）。
vi.mock('@/contexts/SfxProvider', () => {
  const sfx = { play: vi.fn(), prepare: vi.fn() }
  return { useSfx: () => sfx }
})
vi.mock('@/components/ui/Toast', () => {
  const showToast = vi.fn()
  return { useToast: () => ({ showToast }) }
})
vi.mock('@/lib/api/gateway', () => ({ createGateway: () => holder.gw }))

const NAMES: Readonly<Record<string, string>> = {
  first_episode_completed: '初回エピソード完聴',
  first_quiz_correct: '初回クイズ正解',
  streak_7: '7 日連続聴取',
  streak_30: '30 日連続聴取',
  streak_100: '100 日連続聴取',
  completed_10: '累計 10 本完聴',
  completed_50: '累計 50 本完聴',
}

const DOMAIN_ORDER = [
  'first_episode_completed',
  'first_quiz_correct',
  'streak_7',
  'streak_30',
  'streak_100',
  'completed_10',
  'completed_50',
]

// 応答の順は domain の順とも差し替える順とも違う。解錠日は id ごとに違う。
const UNLOCKED: Readonly<Record<string, string>> = {
  completed_10: '2026-11-19',
  first_quiz_correct: '2026-10-02',
  streak_30: '2026-12-13',
  completed_50: '2026-09-27',
}

const DASHBOARD = {
  streak: { current_streak_days: 31, today_listened: true, last_listened_day: '2026-12-24' },
  total_episodes: 52,
  vocabulary_acquired: 3,
  quiz: { quizzed_episodes: 0, average_correct_rate: null, trend: [] },
  monthly_activity: [],
  current_difficulty: 'toeic_600',
  weekly_goal: { goal_episodes: 3, week: '2026-W52', completed_this_week: 1, history: [] },
  achievements: Object.entries(UNLOCKED).map(([id, unlocked_at]) => ({ id, unlocked_at })),
}

beforeEach(() => {
  localStorage.clear()
  holder.ids = null
  const gw = createGatewayDouble()
  gw.respond('GET', '/api/backend/users/me/learning-dashboard', { ok: true, value: DASHBOARD })
  holder.gw = gw
})

/** 描画して、取得と後続の描画を流し切る。 */
async function renderDashboard(): Promise<void> {
  vi.resetModules()
  const { default: DashboardPage } = await import('@/app/(app)/dashboard/page')
  const { ApiClientProvider } = await import('@/contexts/ApiClientProvider')
  const { PreferencesProvider } = await import('@/contexts/PreferencesProvider')
  render(
    <ApiClientProvider>
      <PreferencesProvider>
        <DashboardPage />
      </PreferencesProvider>
    </ApiClientProvider>,
  )
  await act(async () => {
    await new Promise((done) => setTimeout(done, 0))
  })
}

/** 実績の節に出ている順の、名前と解錠の表示。 */
function shownAchievements(): Array<[string, string | null]> {
  const section = screen.getByRole('heading', { name: '実績' }).closest('section')
  return Array.from(section!.querySelectorAll('article'), (article) => [
    article.querySelector('h3')!.textContent,
    article.querySelector('span')?.textContent ?? null,
  ])
}

const rowsOf = (ids: ReadonlyArray<string>): Array<[string, string | null]> =>
  ids.map((id) => [NAMES[id], id in UNLOCKED ? `解錠: ${UNLOCKED[id]}` : null])

describe('#1 cq-054 C4・cq-057 C5 実績の表示順は domain の id の列に従う', () => {
  test('#1 cq-054 C4・cq-057 C5 [表A domain の順が現物] 対照: 実物の順で 7 件が出る', async () => {
    await renderDashboard()

    expect(shownAchievements()).toStrictEqual(rowsOf(DOMAIN_ORDER))
  })

  test.each([
    { cell: '逆順', ids: [...DOMAIN_ORDER].reverse() },
    {
      cell: '非単調な並び',
      ids: ['streak_30', 'completed_50', 'first_episode_completed', 'streak_100', 'first_quiz_correct', 'completed_10', 'streak_7'],
    },
  ])('#1 cq-054 C4・cq-057 C5 [表A domain の順が逆] $cell: その順で出て、解錠の表示は id に付いて動く', async ({ ids }) => {
    holder.ids = ids

    await renderDashboard()

    expect(shownAchievements()).toStrictEqual(rowsOf(ids))
  })

  test.each([
    { removed: 'streak_30', kind: '解錠済み' },
    { removed: 'streak_7', kind: '未解錠' },
  ])('#1 cq-054 C4・cq-057 C5 [表A id が 1 つ少ない] $kind の $removed を外すと、その実績は出ない', async ({ removed }) => {
    const ids = DOMAIN_ORDER.filter((id) => id !== removed)
    holder.ids = ids

    await renderDashboard()

    expect(shownAchievements()).toStrictEqual(rowsOf(ids))
    expect(screen.queryByText(NAMES[removed])).not.toBeInTheDocument()
  })
})
