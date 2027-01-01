// 設定画面の条件を崩した実装が落ちる検査（web-slice-oracle-11）。
// - 難易度: cq-086 C7（P-04）・C8（P-05）。
// - 既定の再生速度: cq-087 C10（P-12）・C11（P-13）。
// - 週の目標: cq-088 C7（P-17）・C8（P-18）。
// - サーバーの設定の読み込み: cq-089 C6（P-20）・C7（P-21）。
// - 種類をまたぐ操作: 上の C7・C11・C8 は、別の種類の保存が間に入っても成り立つ（末尾の節）。
// 画面の文言・役割・表示中の選択と、HTTP の層の double へ渡る body・端末の保存の書込で見る。
//
// 「起きない」ことの確認は、決着の処理が流れ切った後に見る（complete）。同じ道具で、最新の失敗の
// 戻しと toast が「起きる」ことを対にして確かめる（その確認は waitFor を使わず、直後に比較する）。
//
// 検出しない形（条件表・分岐表の行の本文の外）:
// - 結果の処理を、決着から時間を置いて（0ms より長い timer で）行う実装が起こす、stale な結果への反応。
// - toast の役割・種類（error かどうか）と、表示の継続時間。
// - alert・status の役割を持たず、失敗の文言でもない通知を stale な結果で出す形。
// - 難易度の再描画の回数と、port の呼出の順。
// - おすすめの適用で始めた保存が stale になるときの扱い（適用の入口は、最新の失敗だけを P-04 で見る）。
// - 4 本以上の要求が重なる形（3 本まで見る）。
// - 同じ種類の失敗が 3 回以上続くときの戻しと toast（2 回まで見る）。
// - 難易度: 直前に要求した値と同じ値は送らない形（失敗して戻った後の選び直しが送られない）。
// - 3 種類を続けて変える形と、同じ種類の要求が重なったところへ別の種類が入る形。
// - 別の種類の保存の失敗が、端末の既定速度の書込の列を増やす形（速度は表示中の選択で見る）。
// - 週の目標: 最後でない保存の結果が失敗したときの選択と toast。debounce の間に元の選択へ戻したときに
//   送るかどうか（5 → 7 → 5）。debounce の間に画面を離れたときの扱い。
// - 読み込み: 文言・ボタンを CSS で隠す形。失敗の toast を、時間を置いて重ねて出す形（0ms より長い timer）。
//   再試行の決着を待つ間の画面の表示。4 回以上続けて読めないときの扱い。
//   インラインの全文を含む通知や、中身が空の通知を、toast に重ねて出す形。
// - 取得の決着前の操作: 速度の変更だけを見る（難易度・週の目標の変更が取得の決着で受ける扱いは見ない）。
//
// mock の形は tests/app/settings/page.test.tsx と同じ（局所の道具は複写している）。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import type { RenderOptions } from '@testing-library/react'
import type { ReactElement } from 'react'
import { ApiClientProvider } from '@/contexts/ApiClientProvider'
import userEvent from '@testing-library/user-event'
import React from 'react'
import SettingsPage from '@/app/(app)/settings/page'
import { PreferencesProvider } from '@/contexts/PreferencesProvider'
import { StreakProvider } from '@/contexts/StreakProvider'
import { ToastProvider } from '@/components/ui/Toast'
import type { PlaybackSpeed } from '@/lib/playback/domain/session'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { DifficultyLevel } from '@/lib/shared/difficulty'
import type { WeeklyGoal } from '@/lib/preferences/domain/settings'
import { createGatewayDouble } from '../../helpers/gatewayDouble'
import type { GatewayDouble } from '../../helpers/gatewayDouble'

const render = (ui: ReactElement, options?: Omit<RenderOptions, 'wrapper'>) =>
  rtlRender(ui, { wrapper: ApiClientProvider, ...options })

const holder = vi.hoisted(() => ({ gw: undefined as GatewayDouble | undefined }))

vi.mock('@/lib/api/gateway', () => ({ createGateway: () => holder.gw }))

vi.mock('@/contexts/SfxProvider', () => ({ useSfx: () => ({ play: vi.fn(), prepare: vi.fn() }) }))

const { list, usage, remove, clear, playback } = vi.hoisted(() => {
  const offline = { list: vi.fn(), usage: vi.fn(), remove: vi.fn(), clear: vi.fn() }
  return { ...offline, playback: { offline } }
})

vi.mock('@/contexts/PlaybackProvider', () => ({
  usePlayback: () => playback,
}))

vi.mock('@/contexts/AuthProvider', () => ({
  useAuth: () => ({
    view: { status: 'authenticated', subject: { username: 'admin', role: 'admin', displayName: 'Admin' } },
    login: vi.fn(),
    logout: vi.fn(),
    refreshMe: vi.fn(),
  }),
}))

// ---------------------------------------------------------------------------
// 共通の道具: 画面の描画
// ---------------------------------------------------------------------------

type GatewayResult = Parameters<GatewayDouble['respond']>[2]

const PREFS_PATH = '/api/backend/settings/preferences'
const QUOTA_PATH = '/api/backend/users/me/generation-quota'
const STREAK_PATH = '/api/backend/users/me/listening-streak'
const SUGGESTION_PATH = '/api/backend/users/me/difficulty-suggestion'
const SPEED_KEY = 'default_playback_speed'

const DIFFICULTY_LABEL: Record<DifficultyLevel, string> = {
  toeic_600: 'TOEIC 600',
  toeic_900: 'TOEIC 900',
  ielts_55: 'IELTS 5.5',
  ielts_7: 'IELTS 7.0',
  eiken_2: '英検2級',
  eiken_p1: '英検準1級',
}

let gw: GatewayDouble

function renderSettingsPage() {
  return render(
    <PreferencesProvider>
      <StreakProvider>
        <ToastProvider>
          <SettingsPage />
        </ToastProvider>
      </StreakProvider>
    </PreferencesProvider>,
  )
}

const difficultySelect = () => screen.getByRole<HTMLSelectElement>('combobox', { name: /難易度/ })
const speedSelect = () => screen.getByRole<HTMLSelectElement>('combobox', { name: /速度/ })

const expectDifficulty = (level: DifficultyLevel) =>
  expect(difficultySelect()).toHaveDisplayValue(DIFFICULTY_LABEL[level])
const expectSpeed = (speed: PlaybackSpeed) => expect(speedSelect()).toHaveDisplayValue(`${speed}x`)

// 操作の間の待ち（既定は 0ms の setTimeout）は省く。件数が多く、負荷のある環境で既定の timeout に近づくため。
const user = () => userEvent.setup({ delay: null })
const chooseDifficulty = (level: DifficultyLevel) => user().selectOptions(difficultySelect(), level)
const chooseSpeed = (speed: PlaybackSpeed) => user().selectOptions(speedSelect(), String(speed))

/**
 * 起きるはずのことを待つ上限。既定の 1 秒は、並列の実行で負荷が高いと切れる回があった。
 * 「起きない」ことの確認には使わない。
 */
const WAIT = { timeout: 10_000 }

interface ServerPreferences {
  readonly difficulty?: DifficultyLevel
  readonly speed?: PlaybackSpeed
  readonly weeklyGoal?: number
}

/** 画面の取得が済み、サーバーの値が選択へ写るのを待ってから返す。 */
async function renderLoaded({ difficulty = 'ielts_55', speed = 1.25, weeklyGoal = 5 }: ServerPreferences = {}) {
  gw.respond('GET', PREFS_PATH, {
    ok: true,
    value: {
      default_difficulty: difficulty,
      default_playback_speed: speed,
      digest_enabled: true,
      digest_article_count: 10,
      weekly_goal_episodes: weeklyGoal,
    },
  })
  renderSettingsPage()
  await waitFor(() => {
    expectDifficulty(difficulty)
    expectSpeed(speed)
  }, WAIT)
}

// ---------------------------------------------------------------------------
// 共通の道具: 保存（PUT）の決着を手で操る偽物
// ---------------------------------------------------------------------------

interface HeldPut {
  readonly body: unknown
  resolve(result: GatewayResult): void
  reject(reason: unknown): void
}

/** 以後の PUT を保留にする。`sent` は、その body の PUT が出るのを待って取り出す（呼出の順に依らない）。 */
function holdPuts() {
  const held: HeldPut[] = []
  gw.respondWith(
    'PUT',
    PREFS_PATH,
    (call) =>
      new Promise<GatewayResult>((resolve, reject) => {
        held.push({ body: call.body, resolve, reject })
      }),
  )
  return {
    async sent(body: Record<string, unknown>): Promise<HeldPut> {
      await waitFor(() => expect(held.map((put) => put.body)).toContainEqual(body), WAIT)
      return held.find((put) => JSON.stringify(put.body) === JSON.stringify(body))!
    },
  }
}

interface Outcome {
  readonly label: string
  readonly failed: boolean
  apply(put: HeldPut): void
}

const SUCCESS: Outcome = { label: '成功', failed: false, apply: (put) => put.resolve({ ok: true, value: {} }) }
const apiFailure = (failure: ApiFailure): Outcome => ({
  label: `API 失敗(${failure.kind})`,
  failed: true,
  apply: (put) => put.resolve({ ok: false, failure }),
})
const rejection = (label: string, reason: unknown): Outcome => ({
  label,
  failed: true,
  apply: (put) => put.reject(reason),
})

// key を型の union にして、失敗の種類が増えたら型検査で気づけるようにする。
const FAILURE_BY_KIND: { readonly [K in ApiFailure['kind']]: Extract<ApiFailure, { kind: K }> } = {
  network: { kind: 'network' },
  timeout: { kind: 'timeout' },
  unauthorized: { kind: 'unauthorized' },
  forbidden: { kind: 'forbidden' },
  not_found: { kind: 'not_found' },
  conflict: { kind: 'conflict' },
  rate_limited: { kind: 'rate_limited', retryAfterSeconds: 30, scope: 'daily', detail: 'limit' },
  validation: { kind: 'validation', detail: 'invalid' },
  server: { kind: 'server', status: 500 },
  unknown: { kind: 'unknown', status: 418 },
}

const API_FAILURE = apiFailure(FAILURE_BY_KIND.server)
const REJECTION = rejection('拒否(Error)', new Error('network down'))
const REJECTIONS: readonly Outcome[] = [
  REJECTION,
  rejection('拒否(文字列)', 'network down'),
  rejection('拒否(object)', { code: 'E_ABORT' }),
  rejection('拒否(undefined)', undefined),
]
const ALL_FAILURES: readonly Outcome[] = [...Object.values(FAILURE_BY_KIND).map(apiFailure), ...REJECTIONS]
/** 失敗が 2 回続くときの組。1 回目が決着して戻った後に、2 回目を始める。 */
const REPEATED_FAILURES = [
  { earlier: API_FAILURE, later: REJECTION, set: 0, label: `${API_FAILURE.label} → ${REJECTION.label}` },
  { earlier: REJECTION, later: API_FAILURE, set: 1, label: `${REJECTION.label} → ${API_FAILURE.label}` },
] as const
/** 先行の結果と後続の結果の組に使う 3 つ。 */
const OUTCOMES: readonly Outcome[] = [SUCCESS, API_FAILURE, REJECTION]

/**
 * PUT を決着させ、画面がその結果を処理し終えるまで流す。処理は microtask の連鎖なので、task の境目を
 * 越えれば残らない（長さを指定した待ちではない）。2 回越えるのは、処理を 0ms の task へ回す実装も
 * 通すため。setTimeout は読み込み時の実物を使うので、fake timer の下でも止まらない。
 */
const realSetTimeout = globalThis.setTimeout
async function complete(put: HeldPut, outcome: Outcome): Promise<void> {
  await act(async () => {
    outcome.apply(put)
    for (let turn = 0; turn < 2; turn += 1) {
      await new Promise<void>((resolve) => realSetTimeout(resolve, 0))
    }
  })
}

// ---------------------------------------------------------------------------
// 共通の道具: toast と端末の保存
// ---------------------------------------------------------------------------

const toastsOf = (message: string) => screen.queryAllByText(message)

/** 呼んだ時点より後に現れた通知（alert・status）の文言。失敗以外の文言の toast も数える。 */
function watchAnnouncements(): () => Array<string | null> {
  const current = () => [...screen.queryAllByRole('alert'), ...screen.queryAllByRole('status')]
  const before = new Set(current())
  return () =>
    current()
      .filter((element) => !before.has(element))
      .map((element) => element.textContent)
}

const restorers: Array<() => void> = []

/**
 * 呼んだ後の、端末の保存 1 key への書込の値の列。削除は null。
 * 画面が registry を通さず直接書いても拾えるように、Web Storage の口で記録する。
 */
function recordDeviceWrites(key: string): () => unknown[] {
  // spy は実物を呼び通す。
  const set = vi.spyOn(Storage.prototype, 'setItem')
  const removal = vi.spyOn(Storage.prototype, 'removeItem')
  restorers.push(
    () => set.mockRestore(),
    () => removal.mockRestore(),
  )
  return () => {
    const sets = set.mock.calls.map(([k, value], i) => ({ k, value, at: set.mock.invocationCallOrder[i] }))
    const removals = removal.mock.calls.map(([k], i) => ({ k, value: null, at: removal.mock.invocationCallOrder[i] }))
    return [...sets, ...removals]
      .filter((write) => write.k === key)
      .sort((a, b) => a.at - b.at)
      .map((write): unknown => (write.value === null ? null : JSON.parse(write.value)))
  }
}

const storedValue = (key: string): unknown => JSON.parse(localStorage.getItem(key) ?? 'null')

beforeEach(() => {
  vi.clearAllMocks()
  gw = createGatewayDouble()
  holder.gw = gw
  gw.respond('GET', QUOTA_PATH, { ok: false, failure: { kind: 'not_found' } })
  gw.respond('GET', STREAK_PATH, { ok: false, failure: { kind: 'not_found' } })
  gw.respond('GET', SUGGESTION_PATH, { ok: false, failure: { kind: 'not_found' } })
  localStorage.clear()
  list.mockResolvedValue([])
  usage.mockResolvedValue(null)
  remove.mockResolvedValue(undefined)
  clear.mockResolvedValue(undefined)
})

afterEach(() => {
  for (const restore of restorers.splice(0)) restore()
})

// 1 件は 1 秒未満だが、並列の実行で負荷が高いと既定の 5000ms を超える回があった（このファイルの各 describe に付ける）。
const DESCRIBE_OPTIONS = { timeout: 30_000 }

// ---------------------------------------------------------------------------
// 難易度
// ---------------------------------------------------------------------------

const DIFFICULTY_SAVE_FAILED = '難易度設定の保存に失敗しました'

/** どの値も互いに違い、既定値（toeic_600）とも違う。 */
const DIFFICULTY_SETS = [
  { server: 'ielts_7', first: 'eiken_p1', second: 'toeic_900', third: 'ielts_55' },
  { server: 'eiken_2', first: 'toeic_900', second: 'ielts_55', third: 'ielts_7' },
] as const satisfies ReadonlyArray<Record<string, DifficultyLevel>>

const difficultyBody = (level: DifficultyLevel) => ({ default_difficulty: level })

/** 先行の結果 × 後続の結果。値の組は、どの結果にも両方が当たるように交互にする。 */
const difficultyPairs = OUTCOMES.flatMap((earlier, i) =>
  OUTCOMES.map((later, j) => ({
    earlier,
    later,
    values: DIFFICULTY_SETS[(i + j) % 2],
    earlierLabel: earlier.label,
    laterLabel: later.label,
  })),
)

/** server → first → second と続けて変え、2 本とも未決着の状態にする。 */
async function changeDifficultyTwice({ server, first, second }: (typeof DIFFICULTY_SETS)[number]) {
  const puts = holdPuts()
  await renderLoaded({ difficulty: server })
  await chooseDifficulty(first)
  expectDifficulty(first)
  await chooseDifficulty(second)
  expectDifficulty(second)
  expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(0)
  return { earlier: await puts.sent(difficultyBody(first)), later: await puts.sent(difficultyBody(second)) }
}

describe('cq-086 C7 (P-04): 最新の保存の失敗は、選択を変更前の値へ戻して toast を出す', DESCRIBE_OPTIONS, () => {
  test.each(
    ALL_FAILURES.map((outcome, i) => ({ outcome, label: outcome.label, ...DIFFICULTY_SETS[i % 2] })),
  )('cq-086 C7 (P-04): 単独の保存が $label なら、$server へ戻り toast は 1 回', async ({ outcome, server, first }) => {
    const puts = holdPuts()
    await renderLoaded({ difficulty: server })

    await chooseDifficulty(first)
    expectDifficulty(first)
    expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(0)
    await complete(await puts.sent(difficultyBody(first)), outcome)

    expectDifficulty(server)
    expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(1)
  })

  test.each([
    { outcome: API_FAILURE, label: API_FAILURE.label, ...DIFFICULTY_SETS[0] },
    { outcome: REJECTION, label: REJECTION.label, ...DIFFICULTY_SETS[1] },
  ])(
    'cq-086 C7 (P-04): 先行が成功した後の保存が $label なら、取得した値でなく直前の $first へ戻る',
    async ({ outcome, server, first, second }) => {
      const puts = holdPuts()
      await renderLoaded({ difficulty: server })
      await chooseDifficulty(first)
      await complete(await puts.sent(difficultyBody(first)), SUCCESS)

      await chooseDifficulty(second)
      expectDifficulty(second)
      await complete(await puts.sent(difficultyBody(second)), outcome)

      expectDifficulty(first)
      expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(1)
    },
  )

  test.each(REPEATED_FAILURES)(
    'cq-086 C7 (P-04): 最新の失敗が $label と続けば、2 回目も取得した値へ戻り toast を新しく 1 件出す',
    async ({ earlier, later, set }) => {
      const { server, first, second } = DIFFICULTY_SETS[set]
      const puts = holdPuts()
      await renderLoaded({ difficulty: server })
      await chooseDifficulty(first)
      await complete(await puts.sent(difficultyBody(first)), earlier)
      expectDifficulty(server)
      const announced = watchAnnouncements()

      await chooseDifficulty(second)
      expectDifficulty(second)
      await complete(await puts.sent(difficultyBody(second)), later)

      expectDifficulty(server)
      expect(announced().filter((text) => text?.includes(DIFFICULTY_SAVE_FAILED))).toHaveLength(1)
    },
  )

  test.each([
    { outcome: API_FAILURE, label: API_FAILURE.label, ...DIFFICULTY_SETS[1] },
    { outcome: REJECTION, label: REJECTION.label, ...DIFFICULTY_SETS[0] },
  ])(
    'cq-086 C7 (P-04): 先行が未決着のまま後続が $label なら、直前の $first へ戻り toast は 1 回',
    async ({ outcome, ...values }) => {
      const { later } = await changeDifficultyTwice(values)

      await complete(later, outcome)

      expectDifficulty(values.first)
      expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(1)
    },
  )

  test.each([
    { outcome: API_FAILURE, label: API_FAILURE.label, ...DIFFICULTY_SETS[0] },
    { outcome: REJECTION, label: REJECTION.label, ...DIFFICULTY_SETS[1] },
  ])(
    'cq-086 C7 (P-04): おすすめの適用で始めた保存が $label でも、$server へ戻り toast は 1 回',
    async ({ outcome, server, first }) => {
      gw.respond('GET', SUGGESTION_PATH, {
        ok: true,
        value: { has_suggestion: true, current: server, suggested: first, direction: 'up', reason: '提案の理由' },
      })
      const puts = holdPuts()
      await renderLoaded({ difficulty: server })

      await user().click(await screen.findByRole('button', { name: '適用する' }, WAIT))
      expectDifficulty(first)
      await complete(await puts.sent(difficultyBody(first)), outcome)

      expectDifficulty(server)
      expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(1)
    },
  )
})

describe('cq-086 C8 (P-05): stale な結果では、選択を戻さず toast も出さない', DESCRIBE_OPTIONS, () => {
  test.each(difficultyPairs)(
    'cq-086 C8 (P-05): 先行が $earlierLabel で先に決着しても何もしない（後続はその後 $laterLabel）',
    async ({ earlier: earlierOutcome, later: laterOutcome, values }) => {
      const { earlier, later } = await changeDifficultyTwice(values)
      const announced = watchAnnouncements()

      await complete(earlier, earlierOutcome)

      expectDifficulty(values.second)
      expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(0)
      expect(announced()).toEqual([])

      // 対照: 同じ手順で、最新の失敗は戻しと toast を起こす。
      await complete(later, laterOutcome)

      expectDifficulty(laterOutcome.failed ? values.first : values.second)
      expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(laterOutcome.failed ? 1 : 0)
    },
  )

  test.each(difficultyPairs)(
    'cq-086 C8 (P-05): 後続が $laterLabel で決着した後に届く先行の $earlierLabel は、何もしない',
    async ({ earlier: earlierOutcome, later: laterOutcome, values }) => {
      const { earlier, later } = await changeDifficultyTwice(values)
      await complete(later, laterOutcome)
      const settledValue = laterOutcome.failed ? values.first : values.second
      const settledToasts = laterOutcome.failed ? 1 : 0
      expectDifficulty(settledValue)
      expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(settledToasts)
      const announced = watchAnnouncements()

      await complete(earlier, earlierOutcome)

      expectDifficulty(settledValue)
      // 前の toast は時間で消えうるので、件数は「増えない」で見る。
      expect(toastsOf(DIFFICULTY_SAVE_FAILED).length).toBeLessThanOrEqual(settledToasts)
      expect(announced()).toEqual([])
    },
  )

  test.each([
    { outcome: API_FAILURE, label: API_FAILURE.label, ...DIFFICULTY_SETS[0] },
    { outcome: REJECTION, label: REJECTION.label, ...DIFFICULTY_SETS[1] },
  ])(
    'cq-086 C8 (P-05): 3 本の中間と先行の $label が後続の決着前に届いても何もせず、最新の $label で中間の値へ戻る',
    async ({ outcome, server, first, second, third }) => {
      const puts = holdPuts()
      await renderLoaded({ difficulty: server })
      for (const level of [first, second, third]) await chooseDifficulty(level)
      const announced = watchAnnouncements()

      for (const level of [second, first]) {
        await complete(await puts.sent(difficultyBody(level)), outcome)
        expectDifficulty(third)
        expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(0)
        expect(announced()).toEqual([])
      }
      await complete(await puts.sent(difficultyBody(third)), outcome)

      expectDifficulty(second)
      expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(1)
    },
  )

  test.each([
    { outcome: API_FAILURE, label: API_FAILURE.label, ...DIFFICULTY_SETS[1] },
    { outcome: REJECTION, label: REJECTION.label, ...DIFFICULTY_SETS[0] },
  ])(
    'cq-086 C8 (P-05): 3 本の最新が成功した後に届く先行と中間の $label は、何もしない',
    async ({ outcome, server, first, second, third }) => {
      const puts = holdPuts()
      await renderLoaded({ difficulty: server })
      for (const level of [first, second, third]) await chooseDifficulty(level)
      await complete(await puts.sent(difficultyBody(third)), SUCCESS)
      const announced = watchAnnouncements()

      for (const level of [first, second]) {
        await complete(await puts.sent(difficultyBody(level)), outcome)
        expectDifficulty(third)
        expect(toastsOf(DIFFICULTY_SAVE_FAILED)).toHaveLength(0)
        expect(announced()).toEqual([])
      }
    },
  )
})

// ---------------------------------------------------------------------------
// 既定の再生速度
// ---------------------------------------------------------------------------

const SPEED_SAVE_FAILED = '再生速度の保存に失敗しました'

/** どの値も互いに違い、既定値（1.0）とも違う。 */
const SPEED_SETS = [
  { server: 1.25, first: 1.5, second: 0.75, third: 2.5 },
  { server: 2, first: 0.5, second: 1.75, third: 0.75 },
] as const satisfies ReadonlyArray<Record<string, PlaybackSpeed>>

const speedBody = (speed: PlaybackSpeed) => ({ default_playback_speed: speed })

const speedPairs = OUTCOMES.flatMap((earlier, i) =>
  OUTCOMES.map((later, j) => ({
    earlier,
    later,
    values: SPEED_SETS[(i + j) % 2],
    earlierLabel: earlier.label,
    laterLabel: later.label,
  })),
)

/** first・second を書いた後に second が決着したときの書込の列。失敗なら直前の first へ 1 回だけ戻る。 */
const writesAfterLatest = ({ first, second }: (typeof SPEED_SETS)[number], latest: Outcome) =>
  latest.failed ? [first, second, first] : [first, second]

/** server → first → second と続けて変え、2 本とも未決着の状態にする。書込の列は取得の後から記録する。 */
async function changeSpeedTwice({ server, first, second }: (typeof SPEED_SETS)[number]) {
  const puts = holdPuts()
  await renderLoaded({ speed: server })
  const writes = recordDeviceWrites(SPEED_KEY)
  await chooseSpeed(first)
  expect(writes()).toEqual([first])
  await chooseSpeed(second)
  expect(writes()).toEqual([first, second])
  expectSpeed(second)
  expect(toastsOf(SPEED_SAVE_FAILED)).toHaveLength(0)
  return { writes, earlier: await puts.sent(speedBody(first)), later: await puts.sent(speedBody(second)) }
}

describe('cq-087 C10 (P-12): page は端末の値を戻さない（戻しの書込は 1 回だけ）', DESCRIBE_OPTIONS, () => {
  test.each(
    [API_FAILURE, ...REJECTIONS].flatMap((outcome, i) =>
      OUTCOMES.map((late, j) => ({
        outcome,
        late,
        values: SPEED_SETS[(i + j) % 2],
        label: outcome.label,
        lateLabel: late.label,
      })),
    ),
  )(
    'cq-087 C10 (P-12): 先行が未決着のまま後続が $label なら書込は [先行, 後続, 先行]。後から先行が $lateLabel でも増えない',
    async ({ outcome, late, values }) => {
      const { first, second } = values
      const { writes, earlier, later } = await changeSpeedTwice(values)

      await complete(later, outcome)

      expect(toastsOf(SPEED_SAVE_FAILED)).toHaveLength(1)
      expect(writes()).toEqual([first, second, first])
      expect(storedValue(SPEED_KEY)).toBe(first)
      expectSpeed(first)

      await complete(earlier, late)

      expect(writes()).toEqual([first, second, first])
      expectSpeed(first)
    },
  )

  test.each([
    { outcome: API_FAILURE, label: API_FAILURE.label, ...SPEED_SETS[0] },
    { outcome: REJECTION, label: REJECTION.label, ...SPEED_SETS[1] },
  ])(
    'cq-087 C10 (P-12): 3 本の先の 2 本が未決着のまま最新が $label なら、書込は中間の値への戻しだけが増える',
    async ({ outcome, server, first, second, third }) => {
      const puts = holdPuts()
      await renderLoaded({ speed: server })
      const writes = recordDeviceWrites(SPEED_KEY)
      for (const speed of [first, second, third]) await chooseSpeed(speed)

      await complete(await puts.sent(speedBody(third)), outcome)

      expect(toastsOf(SPEED_SAVE_FAILED)).toHaveLength(1)
      expect(writes()).toEqual([first, second, third, second])
      expectSpeed(second)
    },
  )
})

describe('cq-087 C11 (P-13): 最新の失敗で toast は 1 回、stale では出さない', DESCRIBE_OPTIONS, () => {
  test.each(ALL_FAILURES.map((outcome, i) => ({ outcome, label: outcome.label, ...SPEED_SETS[i % 2] })))(
    'cq-087 C11 (P-13): 単独の保存が $label なら toast は 1 回',
    async ({ outcome, server, first }) => {
      const puts = holdPuts()
      await renderLoaded({ speed: server })
      await chooseSpeed(first)
      expect(toastsOf(SPEED_SAVE_FAILED)).toHaveLength(0)

      await complete(await puts.sent(speedBody(first)), outcome)

      expect(toastsOf(SPEED_SAVE_FAILED)).toHaveLength(1)
    },
  )

  test.each(REPEATED_FAILURES)(
    'cq-087 C11 (P-13): 最新の失敗が $label と続けば、2 回目も取得した値へ戻り toast を新しく 1 件出す',
    async ({ earlier, later, set }) => {
      const { server, first, second } = SPEED_SETS[set]
      const puts = holdPuts()
      await renderLoaded({ speed: server })
      await chooseSpeed(first)
      await complete(await puts.sent(speedBody(first)), earlier)
      expectSpeed(server)
      const announced = watchAnnouncements()

      await chooseSpeed(second)
      expectSpeed(second)
      await complete(await puts.sent(speedBody(second)), later)

      expectSpeed(server)
      expect(announced().filter((text) => text?.includes(SPEED_SAVE_FAILED))).toHaveLength(1)
    },
  )

  test.each(speedPairs)(
    'cq-087 C11 (P-13): 後続が未決着の間の先行の $earlierLabel は toast 0（後続はその後 $laterLabel）',
    async ({ earlier: earlierOutcome, later: laterOutcome, values }) => {
      const { writes, earlier, later } = await changeSpeedTwice(values)
      const announced = watchAnnouncements()

      await complete(earlier, earlierOutcome)

      expect(toastsOf(SPEED_SAVE_FAILED)).toHaveLength(0)
      expect(announced()).toEqual([])
      expect(writes()).toEqual([values.first, values.second])
      expectSpeed(values.second)

      // 対照: 同じ手順で、最新の失敗は toast を起こす。
      await complete(later, laterOutcome)

      expect(toastsOf(SPEED_SAVE_FAILED)).toHaveLength(laterOutcome.failed ? 1 : 0)
      expect(writes()).toEqual(writesAfterLatest(values, laterOutcome))
    },
  )

  test.each(speedPairs)(
    'cq-087 C11 (P-13): 後続が $laterLabel で決着した後に届く先行の $earlierLabel は toast を増やさない',
    async ({ earlier: earlierOutcome, later: laterOutcome, values }) => {
      const { writes, earlier, later } = await changeSpeedTwice(values)
      await complete(later, laterOutcome)
      const settledToasts = laterOutcome.failed ? 1 : 0
      expect(toastsOf(SPEED_SAVE_FAILED)).toHaveLength(settledToasts)
      expect(writes()).toEqual(writesAfterLatest(values, laterOutcome))
      const announced = watchAnnouncements()

      await complete(earlier, earlierOutcome)

      // 前の toast は時間で消えうるので、件数は「増えない」で見る。
      expect(toastsOf(SPEED_SAVE_FAILED).length).toBeLessThanOrEqual(settledToasts)
      expect(announced()).toEqual([])
      expect(writes()).toEqual(writesAfterLatest(values, laterOutcome))
      expectSpeed(laterOutcome.failed ? values.first : values.second)
    },
  )

  test.each([
    { outcome: API_FAILURE, label: API_FAILURE.label, ...SPEED_SETS[1] },
    { outcome: REJECTION, label: REJECTION.label, ...SPEED_SETS[0] },
  ])(
    'cq-087 C11 (P-13): 3 本の中間と先行の $label は toast 0、最新の $label で 1 回',
    async ({ outcome, server, first, second, third }) => {
      const puts = holdPuts()
      await renderLoaded({ speed: server })
      for (const speed of [first, second, third]) await chooseSpeed(speed)
      const announced = watchAnnouncements()

      for (const speed of [second, first]) {
        await complete(await puts.sent(speedBody(speed)), outcome)
        expect(toastsOf(SPEED_SAVE_FAILED)).toHaveLength(0)
        expect(announced()).toEqual([])
        expectSpeed(third)
      }
      await complete(await puts.sent(speedBody(third)), outcome)

      expect(toastsOf(SPEED_SAVE_FAILED)).toHaveLength(1)
    },
  )
})

// ---------------------------------------------------------------------------
// 週の目標
// ---------------------------------------------------------------------------

const GOAL_SAVE_FAILED = '学習目標の保存に失敗しました'
const DEBOUNCE_MS = 400

const goalRadio = (goal: WeeklyGoal) => screen.getByRole<HTMLInputElement>('radio', { name: `${goal} 本` })
const expectGoal = (goal: WeeklyGoal) => expect(goalRadio(goal)).toBeChecked()
const chooseGoal = (goal: WeeklyGoal) => fireEvent.click(goalRadio(goal))
const goalBody = (goal: WeeklyGoal) => ({ weekly_goal_episodes: goal })
/** 画面が送った保存の body の列。 */
const sentBodies = () => gw.calls.filter((call) => call.method === 'PUT').map((call) => call.body)
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))

/** fake timer の下の決着。結果への反応を 0ms の timer へ回す実装も通すため、0ms 分を進める。 */
async function completeFrozen(put: HeldPut, outcome: Outcome): Promise<void> {
  await complete(put, outcome)
  await advance(0)
}

/** 以後の保存を保留にする。fake timer の下では waitFor が進まないので、holdPuts と違い待たずに取り出す。 */
function holdGoalPuts() {
  const held: HeldPut[] = []
  gw.respondWith(
    'PUT',
    PREFS_PATH,
    (call) =>
      new Promise<GatewayResult>((resolve, reject) => {
        held.push({ body: call.body, resolve, reject })
      }),
  )
  return {
    /** いちばん後に送られた保存。body が goal のものであることも確かめる。 */
    latest(goal: WeeklyGoal): HeldPut {
      const put = held[held.length - 1]
      expect(put?.body).toEqual(goalBody(goal))
      return put
    },
    /** その body の保存の数。 */
    count: (body: object) => held.filter((put) => JSON.stringify(put.body) === JSON.stringify(body)).length,
    /** その body の保存。ちょうど 1 本であることも確かめる。別の種類との送信の順には依らない。 */
    only(body: object): HeldPut {
      const matches = held.filter((put) => JSON.stringify(put.body) === JSON.stringify(body))
      expect(matches.map((put) => put.body)).toEqual([body])
      return matches[0]
    },
  }
}

/**
 * 取得までは実 timer で済ませ、そこから時刻を止める。実時間で時刻が進む形（shouldAdvanceTime）は
 * 399ms と 400ms の境がぶれるので使わない。fake timer の下では操作を fireEvent で行う。
 */
async function renderGoal(server: WeeklyGoal) {
  await renderLoaded({ weeklyGoal: server })
  await waitFor(() => expectGoal(server), WAIT)
  vi.useFakeTimers()
}

/** server は取得する値、changes は続けて選ぶ値。どの並びも隣り合う値が違う。 */
const GOAL_SEQUENCES = [
  { server: 5, changes: [7], label: '5 → 7' },
  { server: 10, changes: [5], label: '10 → 5' },
  { server: 7, changes: [3], label: '7 → 3' },
  { server: 5, changes: [7, 10], label: '5 → 7 → 10' },
  { server: 10, changes: [5, 7], label: '10 → 5 → 7' },
  { server: 5, changes: [7, 10, 3], label: '5 → 7 → 10 → 3' },
] as const satisfies ReadonlyArray<{ server: WeeklyGoal; changes: readonly WeeklyGoal[]; label: string }>

/** 戻り先（first）は、取得した値・最後の値と違い、画面の初期値（3）とも違う。 */
const GOAL_SETS = [
  { server: 5, first: 7, second: 10 },
  { server: 10, first: 5, second: 7 },
  { server: 7, first: 10, second: 3 },
] as const satisfies ReadonlyArray<Record<string, WeeklyGoal>>

/** 失敗の 4 つ（API 失敗と拒否 3 形）× 値の組。 */
const goalFailureCases = [API_FAILURE, ...REJECTIONS].flatMap((outcome) =>
  GOAL_SETS.map((values) => ({ outcome, label: outcome.label, ...values })),
)

describe('cq-088 C7 (P-17): 週の目標は、最後の変更から 400ms 後に、最後の値だけを 1 回送る', DESCRIBE_OPTIONS, () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  test.each(GOAL_SEQUENCES)(
    'cq-088 C7 (P-17): $label は、最後の変更から 399ms まで送らず、400ms で最後の値を 1 回送る',
    async ({ server, changes }) => {
      gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
      await renderGoal(server)
      const last = changes[changes.length - 1]

      for (const [i, goal] of changes.entries()) {
        // 次の変更は、前の変更の debounce が切れる直前に行う。数え直さない実装はこの間に送る。
        if (i > 0) await advance(DEBOUNCE_MS - 1)
        expect(sentBodies()).toEqual([])
        chooseGoal(goal)
        expectGoal(goal)
        expect(sentBodies()).toEqual([])
      }
      await advance(DEBOUNCE_MS - 1)
      expect(sentBodies()).toEqual([])

      await advance(1)
      expect(sentBodies()).toEqual([goalBody(last)])

      await advance(10_000)
      expect(sentBodies()).toEqual([goalBody(last)])
      expectGoal(last)
      expect(toastsOf(GOAL_SAVE_FAILED)).toHaveLength(0)
    },
  )

  test.each(GOAL_SETS)(
    'cq-088 C7 (P-17): $first を送った後の $second への変更も、400ms 後に 1 回送る',
    async ({ server, first, second }) => {
      gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
      await renderGoal(server)

      chooseGoal(first)
      await advance(DEBOUNCE_MS)
      expect(sentBodies()).toEqual([goalBody(first)])

      chooseGoal(second)
      await advance(DEBOUNCE_MS - 1)
      expect(sentBodies()).toEqual([goalBody(first)])
      await advance(1)
      expect(sentBodies()).toEqual([goalBody(first), goalBody(second)])
    },
  )

  test.each([
    { server: 5, first: 7, second: 10, third: 3 },
    { server: 10, first: 5, second: 3, third: 7 },
  ] as const)(
    'cq-088 C7 (P-17): $first を送った後に $second → $third と続けて変えれば、最後の $third だけを 1 回送る',
    async ({ server, first, second, third }) => {
      gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
      await renderGoal(server)
      chooseGoal(first)
      await advance(DEBOUNCE_MS)
      expect(sentBodies()).toEqual([goalBody(first)])

      chooseGoal(second)
      await advance(100)
      chooseGoal(third)
      await advance(DEBOUNCE_MS - 1)
      expect(sentBodies()).toEqual([goalBody(first)])
      await advance(1)
      expect(sentBodies()).toEqual([goalBody(first), goalBody(third)])

      await advance(10_000)
      expect(sentBodies()).toEqual([goalBody(first), goalBody(third)])
    },
  )
})

describe('cq-088 C8 (P-18): 週の目標の保存の失敗は、選択を変更前の値へ戻して toast を出す', DESCRIBE_OPTIONS, () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  test.each(ALL_FAILURES.map((outcome, i) => ({ outcome, label: outcome.label, ...GOAL_SETS[i % 3] })))(
    'cq-088 C8 (P-18): 1 回の変更の保存が $label なら、$server へ戻り toast は 1 回',
    async ({ outcome, server, first }) => {
      const puts = holdGoalPuts()
      await renderGoal(server)

      chooseGoal(first)
      await advance(DEBOUNCE_MS)
      const put = puts.latest(first)
      expectGoal(first)
      expect(toastsOf(GOAL_SAVE_FAILED)).toHaveLength(0)
      await completeFrozen(put, outcome)

      expectGoal(server)
      expect(toastsOf(GOAL_SAVE_FAILED)).toHaveLength(1)
      // 戻した値を保存し直さない。
      await advance(10_000)
      expect(sentBodies()).toEqual([goalBody(first)])
    },
  )

  test.each(goalFailureCases)(
    'cq-088 C8 (P-18): $server → $first → $second と続けて変え、保存が $label なら $first へ戻る',
    async ({ outcome, server, first, second }) => {
      const puts = holdGoalPuts()
      await renderGoal(server)

      chooseGoal(first)
      await advance(100)
      chooseGoal(second)
      await advance(DEBOUNCE_MS)
      const put = puts.latest(second)
      expectGoal(second)
      expect(toastsOf(GOAL_SAVE_FAILED)).toHaveLength(0)
      await completeFrozen(put, outcome)

      expectGoal(first)
      expect(toastsOf(GOAL_SAVE_FAILED)).toHaveLength(1)
      await advance(10_000)
      expect(sentBodies()).toEqual([goalBody(second)])
      // 戻した値は、時間が経っても書き換わらない。
      expectGoal(first)
    },
  )

  test.each(
    goalFailureCases.flatMap((failureCase) => [
      { ...failureCase, earlier: '成功で決着' as const },
      { ...failureCase, earlier: '未決着' as const },
    ]),
  )(
    'cq-088 C8 (P-18): 先行の $first の保存が $earlier の状態で送った $second の保存が $label なら、$first へ戻る',
    async ({ outcome, earlier, server, first, second }) => {
      const puts = holdGoalPuts()
      await renderGoal(server)

      chooseGoal(first)
      await advance(DEBOUNCE_MS)
      const firstPut = puts.latest(first)
      if (earlier === '成功で決着') await completeFrozen(firstPut, SUCCESS)
      chooseGoal(second)
      await advance(DEBOUNCE_MS)
      await completeFrozen(puts.latest(second), outcome)

      expectGoal(first)
      expect(toastsOf(GOAL_SAVE_FAILED)).toHaveLength(1)
    },
  )

  test.each(REPEATED_FAILURES)(
    'cq-088 C8 (P-18): 最新の失敗が $label と続けば、2 回目も取得した値へ戻り toast を新しく 1 件出す',
    async ({ earlier, later, set }) => {
      const { server, first, second } = GOAL_SETS[set]
      const puts = holdGoalPuts()
      await renderGoal(server)
      chooseGoal(first)
      await advance(DEBOUNCE_MS)
      await completeFrozen(puts.latest(first), earlier)
      expectGoal(server)
      const announced = watchAnnouncements()

      chooseGoal(second)
      expectGoal(second)
      await advance(DEBOUNCE_MS)
      await completeFrozen(puts.latest(second), later)

      expectGoal(server)
      expect(announced().filter((text) => text?.includes(GOAL_SAVE_FAILED))).toHaveLength(1)
    },
  )

  test.each([
    { outcome: API_FAILURE, label: API_FAILURE.label, ...GOAL_SETS[0] },
    { outcome: REJECTION, label: REJECTION.label, ...GOAL_SETS[1] },
  ])(
    'cq-088 C7・C8 (P-17・P-18): $first の保存が $label で戻った後に $first を選び直せば、もう一度送る',
    async ({ outcome, server, first }) => {
      const puts = holdGoalPuts()
      await renderGoal(server)
      chooseGoal(first)
      await advance(DEBOUNCE_MS)
      await completeFrozen(puts.latest(first), outcome)
      expectGoal(server)

      chooseGoal(first)
      expectGoal(first)
      await advance(DEBOUNCE_MS)

      expect(sentBodies()).toEqual([goalBody(first), goalBody(first)])
    },
  )
})

// ---------------------------------------------------------------------------
// 種類をまたぐ操作
// ---------------------------------------------------------------------------

// 「最新の要求」と「最後の値」は種類ごとに決まる（cq-086 C6「速度・週の目標の要求と別」、cq-087 C3
// 「難易度と別」、cq-088 C3「連番を持たず」・C5「難易度の連番に影響しない」）。先の種類の保存が未決着の間に
// 後の種類を変えても、それぞれの失敗は自分の選択を戻して toast を出し、週の目標は 400ms 後に 1 回送る。

type Kind = 'difficulty' | 'speed' | 'goal'

/** 種類ごとに、取得する値（画面の初期値と違う）→ 選ぶ値。 */
const CROSS_VALUES = [
  { difficulty: ['ielts_7', 'eiken_p1'], speed: [1.25, 1.5], goal: [5, 7] },
  { difficulty: ['eiken_2', 'toeic_900'], speed: [2, 0.5], goal: [10, 5] },
] as const

function crossKinds({ difficulty, speed, goal }: (typeof CROSS_VALUES)[number]) {
  return {
    difficulty: {
      body: difficultyBody(difficulty[1]),
      failedToast: DIFFICULTY_SAVE_FAILED,
      change: () => fireEvent.change(difficultySelect(), { target: { value: difficulty[1] } }),
      expectPrevious: () => expectDifficulty(difficulty[0]),
      expectChosen: () => expectDifficulty(difficulty[1]),
    },
    speed: {
      body: speedBody(speed[1]),
      failedToast: SPEED_SAVE_FAILED,
      change: () => fireEvent.change(speedSelect(), { target: { value: String(speed[1]) } }),
      expectPrevious: () => expectSpeed(speed[0]),
      expectChosen: () => expectSpeed(speed[1]),
    },
    goal: {
      body: goalBody(goal[1]),
      failedToast: GOAL_SAVE_FAILED,
      change: () => chooseGoal(goal[1]),
      expectPrevious: () => expectGoal(goal[0]),
      expectChosen: () => expectGoal(goal[1]),
    },
  }
}

const KIND_LABEL: Record<Kind, string> = { difficulty: '難易度', speed: '速度', goal: '週の目標' }
const KIND_IDS: Record<Kind, string> = {
  difficulty: 'cq-086 C7 (P-04)',
  speed: 'cq-087 C11 (P-13)',
  goal: 'cq-088 C7・C8 (P-17・P-18)',
}

/**
 * 先に変える種類と後に変える種類。goalSent は、週の目標が先のときに、後の種類を変える時点で目標の保存が
 * 送信済み（未決着）か、400ms の debounce の間か。
 */
const CROSS_ORDERS: ReadonlyArray<{ first: Kind; second: Kind; goalSent?: boolean }> = [
  { first: 'difficulty', second: 'speed' },
  { first: 'speed', second: 'difficulty' },
  { first: 'difficulty', second: 'goal' },
  { first: 'speed', second: 'goal' },
  { first: 'goal', second: 'difficulty', goalSent: false },
  { first: 'goal', second: 'difficulty', goalSent: true },
  { first: 'goal', second: 'speed', goalSent: false },
  { first: 'goal', second: 'speed', goalSent: true },
]

/** 先に決着する保存の結果と、残りの保存の結果。 */
const CROSS_RESULTS = [
  { leadOutcome: API_FAILURE, trailOutcome: REJECTION, values: CROSS_VALUES[0] },
  { leadOutcome: SUCCESS, trailOutcome: API_FAILURE, values: CROSS_VALUES[1] },
]

const crossCases = CROSS_ORDERS.flatMap((order) =>
  (['先', '後'] as const).flatMap((leadIs) =>
    CROSS_RESULTS.map((results) => ({
      ...order,
      ...results,
      leadIs,
      ids: `${KIND_IDS[order.first]}・${KIND_IDS[order.second]}`,
      firstLabel: KIND_LABEL[order.first],
      secondLabel: KIND_LABEL[order.second],
      phase: order.goalSent === undefined ? '' : order.goalSent ? '（目標は送信済み）' : '（目標は送信前）',
      leadLabel: results.leadOutcome.label,
      trailLabel: results.trailOutcome.label,
    })),
  ),
)

describe('種類をまたぐ操作: 保存の失敗の戻しと toast、週の目標の送信は、種類ごと', DESCRIBE_OPTIONS, () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  test.each(crossCases)(
    '$ids: $firstLabel → $secondLabel $phase、$leadIs の種類が先に $leadLabel、残りが $trailLabel',
    async ({ first, second, goalSent, leadIs, leadOutcome, trailOutcome, values }) => {
      const kinds = crossKinds(values)
      const puts = holdGoalPuts()
      await renderLoaded({
        difficulty: values.difficulty[0],
        speed: values.speed[0],
        weeklyGoal: values.goal[0],
      })
      await waitFor(() => expectGoal(values.goal[0]), WAIT)
      vi.useFakeTimers()

      // 目標は選んでから 400ms で送る。別の種類の操作と結果は、その時点を動かさない。
      let goalWait = DEBOUNCE_MS
      let goalPut: HeldPut | undefined
      const change = async (kind: Kind) => {
        kinds[kind].change()
        await advance(0)
        kinds[kind].expectChosen()
      }
      const putOf = async (kind: Kind): Promise<HeldPut> => {
        if (kind !== 'goal') return puts.only(kinds[kind].body)
        if (goalPut === undefined) {
          await advance(goalWait - 1)
          expect(puts.count(kinds.goal.body)).toBe(0)
          await advance(1)
          goalPut = puts.only(kinds.goal.body)
        }
        return goalPut
      }
      const expectResult = (kind: Kind, outcome: Outcome) => {
        if (outcome.failed) kinds[kind].expectPrevious()
        else kinds[kind].expectChosen()
        expect(toastsOf(kinds[kind].failedToast)).toHaveLength(outcome.failed ? 1 : 0)
      }

      await change(first)
      if (goalSent === true) await putOf('goal')
      if (goalSent === false) {
        await advance(100)
        goalWait -= 100
      }
      await change(second)

      const [lead, trail] = leadIs === '先' ? [first, second] : [second, first]
      await completeFrozen(await putOf(lead), leadOutcome)

      expectResult(lead, leadOutcome)
      kinds[trail].expectChosen()
      expect(toastsOf(kinds[trail].failedToast)).toHaveLength(0)

      // 対照: 残りの失敗は、残りの種類の戻しと toast を起こす。
      await completeFrozen(await putOf(trail), trailOutcome)

      expectResult(trail, trailOutcome)
      expectResult(lead, leadOutcome)
      // どの種類も 1 回だけ送っている（目標は、戻しや別の種類の結果で送り直さない）。
      await advance(10_000)
      for (const kind of [first, second]) expect(puts.count(kinds[kind].body)).toBe(1)
    },
  )
})

// ---------------------------------------------------------------------------
// サーバーの設定の読み込み
// ---------------------------------------------------------------------------

const LOAD_FAILED = '設定の読み込みに失敗しました'
const LOAD_FAILED_INLINE = '設定の読み込みに失敗しました。'
const RETRY_NAME = '設定を再読み込み'

/** 取得で返すサーバーの値。どれも画面の初期値・端末に置く値と違う。 */
const LOADED = { difficulty: 'ielts_7', speed: 2, weeklyGoal: 10 } as const
const loadedSuccess: Outcome = {
  label: '成功',
  failed: false,
  apply: (get) =>
    get.resolve({
      ok: true,
      value: {
        default_difficulty: LOADED.difficulty,
        default_playback_speed: LOADED.speed,
        digest_enabled: true,
        digest_article_count: 10,
        weekly_goal_episodes: LOADED.weeklyGoal,
      },
    }),
}

/** 以後の設定の取得を保留にする。決着は保存と同じ complete で流す。 */
function holdLoads() {
  const held: HeldPut[] = []
  gw.respondWith(
    'GET',
    PREFS_PATH,
    (call) =>
      new Promise<GatewayResult>((resolve, reject) => {
        held.push({ body: call.body, resolve, reject })
      }),
  )
  return {
    count: () => held.length,
    /** nth 回目の取得が出るのを待って取り出す。描画や押下の直後に出るかどうかは条件が定めない。 */
    async sent(nth: number): Promise<HeldPut> {
      await waitFor(() => expect(held).toHaveLength(nth), WAIT)
      return held[nth - 1]
    },
  }
}

const retryButton = () => screen.queryByRole('button', { name: RETRY_NAME })

/**
 * 通知のうち toast。条件は通知の役割を定めないので、インラインの表示が通知の役割を持つ形（文と再試行の
 * ボタンを含む領域・文だけの領域）と、中身が空の通知領域は数えない。
 */
const toastTexts = (announced: () => Array<string | null>) =>
  announced().filter((text) => text !== '' && !text?.includes('再試行') && !text?.includes(LOAD_FAILED_INLINE))

function expectNoLoadError() {
  expect(screen.queryByText(LOAD_FAILED_INLINE)).not.toBeInTheDocument()
  expect(retryButton()).not.toBeInTheDocument()
}

function expectLoadError() {
  // get の照会は例外で落ちるので、query で取って、欠けているものが分かる assert にする。
  expect(screen.queryByText(LOAD_FAILED_INLINE), `インラインの全文「${LOAD_FAILED_INLINE}」`).not.toBeNull()
  expect(retryButton(), `アクセシブル名「${RETRY_NAME}」のボタン`).not.toBeNull()
  expect(retryButton()?.textContent?.trim()).toBe('再試行')
}

function expectOneLoadToast(announced: () => Array<string | null>) {
  expect(toastTexts(announced)).toEqual([expect.stringContaining(LOAD_FAILED)])
}

/** 端末に deviceSpeed を置いて描画し、書込の記録を始める。最初の取得が出て、未決着の状態で返る。 */
async function renderLoading(deviceSpeed: PlaybackSpeed) {
  localStorage.setItem(SPEED_KEY, JSON.stringify(deviceSpeed))
  const loads = holdLoads()
  const writes = recordDeviceWrites(SPEED_KEY)
  renderSettingsPage()
  const firstLoad = await loads.sent(1)
  // 常設の通知領域を数えないように、最初の取得が出た後（失敗が起きる前）を基準にする。
  const announced = watchAnnouncements()
  return { loads, writes, announced, firstLoad }
}

describe('cq-089 C6 (P-20): 設定を読めなければ、端末の既定速度を書き換えない', DESCRIBE_OPTIONS, () => {
  test.each([
    ...ALL_FAILURES.map((outcome, i) => ({ outcome, label: outcome.label, device: i % 2 === 0 ? 1.5 : 0.75 }) as const),
    { outcome: API_FAILURE, label: API_FAILURE.label, device: 2.5 } as const,
    { outcome: REJECTION, label: REJECTION.label, device: 2.5 } as const,
  ])(
    'cq-089 C6 (P-20): 取得が $label なら、選択と保存は端末の $device のまま',
    async ({ outcome, device }) => {
      gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
      const { writes, announced, firstLoad } = await renderLoading(device)

      await complete(firstLoad, outcome)

      // 前提: 失敗の分岐を通った。
      expectLoadError()
      expectOneLoadToast(announced)
      expectSpeed(device)
      expect(storedValue(SPEED_KEY)).toBe(device)
      expect(writes()).toEqual([])

      // 対照: 同じ記録器は、速度を変えたときの書込を記録する。再描画で toast は増えない。
      await chooseSpeed(1.25)
      expect(writes()).toEqual([1.25])
      // 前の toast は時間で消えうるので、件数は「増えない」で見る。
      expect(toastTexts(announced).filter((text) => text?.includes(LOAD_FAILED)).length).toBeLessThanOrEqual(1)
    },
  )

  // 前提は「初回の取得中も速度を操作できる」現物の挙動。取得中の入力を無効にする形へ変えるなら、この検査も見直す。
  test.each([
    { outcome: API_FAILURE, label: API_FAILURE.label, device: 1.5, chosen: 0.75 } as const,
    { outcome: REJECTION, label: REJECTION.label, device: 2.5, chosen: 1.75 } as const,
  ])(
    'cq-089 C6 (P-20): 取得中（操作できる）に $device から $chosen へ変えた後で取得が $label でも、選択と保存は $chosen のまま',
    async ({ outcome, device, chosen }) => {
      gw.respond('PUT', PREFS_PATH, { ok: true, value: {} })
      const { firstLoad } = await renderLoading(device)
      await chooseSpeed(chosen)
      expect(storedValue(SPEED_KEY)).toBe(chosen)

      await complete(firstLoad, outcome)

      expectLoadError()
      expectSpeed(chosen)
      expect(storedValue(SPEED_KEY)).toBe(chosen)
    },
  )
})

describe('cq-089 C7 (P-21): 設定を読めなければ、文言と再試行を出し、toast は 1 回', DESCRIBE_OPTIONS, () => {
  test.each(ALL_FAILURES.map((outcome) => ({ outcome, label: outcome.label })))(
    'cq-089 C7 (P-21): 取得が $label なら、toast 1 回と、インラインの全文と、再試行ボタンを出す',
    async ({ outcome }) => {
      const { loads, announced, firstLoad } = await renderLoading(1.5)
      expectNoLoadError()
      expect(toastTexts(announced)).toEqual([])

      await complete(firstLoad, outcome)

      expectOneLoadToast(announced)
      expectLoadError()
      expect(loads.count()).toBe(1)
    },
  )

  test.each([API_FAILURE, ...REJECTIONS].map((outcome) => ({ outcome, label: outcome.label })))(
    'cq-089 C7 (P-21): $label の後の再試行が成功すれば、取得し直して表示が消え、サーバーの設定を出す',
    async ({ outcome }) => {
      const { loads, announced, firstLoad } = await renderLoading(1.5)
      await complete(firstLoad, outcome)
      expectOneLoadToast(announced)
      const afterRetry = watchAnnouncements()

      fireEvent.click(screen.getByRole('button', { name: RETRY_NAME }))
      await complete(await loads.sent(2), loadedSuccess)

      expectNoLoadError()
      expectDifficulty(LOADED.difficulty)
      expectSpeed(LOADED.speed)
      expectGoal(LOADED.weeklyGoal)
      expect(storedValue(SPEED_KEY)).toBe(LOADED.speed)
      expect(toastTexts(afterRetry).filter((text) => text?.includes(LOAD_FAILED))).toEqual([])
    },
  )

  // 再試行の失敗も「読めなかった」1 回として、同じ表示と 1 回の toast を期待する。
  test.each(
    [API_FAILURE, REJECTION].flatMap((outcome) =>
      [API_FAILURE, ...REJECTIONS].map((retry) => ({
        outcome,
        retry,
        label: outcome.label,
        retryLabel: retry.label,
      })),
    ),
  )(
    'cq-089 C6・C7 (P-20・P-21): $label の後の再試行が 2 回とも $retryLabel なら、端末を書かず、そのたびに toast を出し、次の再試行で復帰する',
    async ({ outcome, retry }) => {
      const { loads, writes, announced, firstLoad } = await renderLoading(0.75)
      await complete(firstLoad, outcome)
      expectOneLoadToast(announced)

      // 2 回目と 3 回目の取得も失敗する。
      for (const nth of [2, 3]) {
        const afterRetry = watchAnnouncements()
        fireEvent.click(screen.getByRole('button', { name: RETRY_NAME }))
        await complete(await loads.sent(nth), retry)

        expectOneLoadToast(afterRetry)
        expectLoadError()
        expectSpeed(0.75)
        expect(storedValue(SPEED_KEY)).toBe(0.75)
        expect(writes()).toEqual([])
      }

      fireEvent.click(screen.getByRole('button', { name: RETRY_NAME }))
      await complete(await loads.sent(4), loadedSuccess)

      expectNoLoadError()
      expectSpeed(LOADED.speed)
      expect(writes()).toEqual([LOADED.speed])
    },
  )
})
