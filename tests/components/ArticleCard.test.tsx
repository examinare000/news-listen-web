import { describe, test, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import { ArticleCard } from '@/components/ArticleCard'
import { DIFFICULTY_LABELS } from '@/components/ui/DifficultyBadge'
import { DIFFICULTY_LEVELS } from '@/lib/shared/difficulty'
import { formatDate, formatRelativeTime } from '@/lib/presentation/format'
import { PreferencesProvider } from '@/contexts/PreferencesProvider'
import type { KeyValueStore } from '@/lib/platform/keyValueStore'
import type { ArticleCardView } from '@/lib/catalog/application/readModels'

// 設定の保存先は、テストごとに新しい in-memory の KeyValueStore
const memoryStore = (initial: Record<string, string> = {}): KeyValueStore => {
  const data = new Map(Object.entries(initial))
  return {
    get: (key) => data.get(key) ?? null,
    set: (key, value) => {
      data.set(key, value)
      return true
    },
    remove: (key) => {
      data.delete(key)
    },
  }
}

const SAMPLE_ARTICLE: ArticleCardView = {
  id: 'a1',
  title: 'TypeScript 5.5 Released',
  url: 'https://devblogs.microsoft.com/typescript/typescript-5-5',
  source: 'Microsoft Blog',
  score: 0.85,
  publishedAt: '2026-06-10T09:00:00+09:00',
}

function renderCard(overrides: Partial<{
  article: ArticleCardView
  onStar: (id: string) => void
  onDismiss: (id: string) => void
  onUnstar: (id: string) => void
  busy: boolean
  starred: boolean
  readOnly: boolean
  timeFormat?: 'absolute' | 'relative'
}> = {}) {
  const props = {
    article: SAMPLE_ARTICLE,
    onStar: vi.fn(),
    onDismiss: vi.fn(),
    busy: false,
    starred: false,
    ...overrides,
  }
  const timeFormat = overrides.timeFormat || 'absolute'
  return {
    ...render(
      <PreferencesProvider store={memoryStore({ time_format: JSON.stringify(timeFormat) })}>
        <ArticleCard {...props} />
      </PreferencesProvider>
    ),
    props,
  }
}

// ==========================================================
// ArticleCard — 表示コンテンツ
// ==========================================================
describe('ArticleCard display', () => {
  test('renders article title', () => {
    renderCard()
    expect(screen.getByText(SAMPLE_ARTICLE.title)).toBeInTheDocument()
  })

  test('renders article source', () => {
    renderCard()
    expect(screen.getByText(SAMPLE_ARTICLE.source)).toBeInTheDocument()
  })

  test('title is an external link with target=_blank and rel=noopener noreferrer', () => {
    renderCard()
    const titleLink = screen.getByRole('link', { name: SAMPLE_ARTICLE.title })
    expect(titleLink).toHaveAttribute('href', SAMPLE_ARTICLE.url)
    expect(titleLink).toHaveAttribute('target', '_blank')
    expect(titleLink).toHaveAttribute('rel', expect.stringContaining('noopener'))
    expect(titleLink).toHaveAttribute('rel', expect.stringContaining('noreferrer'))
  })

  test('renders score bar with aria-valuenow set to score', () => {
    renderCard()
    const scoreBar = screen.getByRole('progressbar')
    expect(scoreBar).toHaveAttribute('aria-valuenow', String(SAMPLE_ARTICLE.score))
  })

  test('Given score=0 (boundary), renders score bar without throwing', () => {
    expect(() =>
      renderCard({ article: { ...SAMPLE_ARTICLE, score: 0 } })
    ).not.toThrow()
  })

  test('Given score=1.0 (boundary), renders score bar without throwing', () => {
    expect(() =>
      renderCard({ article: { ...SAMPLE_ARTICLE, score: 1.0 } })
    ).not.toThrow()
  })
})

// ==========================================================
// ArticleCard — Star / Dismiss 操作
// ==========================================================
describe('ArticleCard interactions', () => {
  test('Given star button clicked, calls onStar with article id', async () => {
    const onStar = vi.fn()
    renderCard({ onStar })

    await userEvent.click(screen.getByRole('button', { name: /star|★|スター/i }))

    expect(onStar).toHaveBeenCalledWith(SAMPLE_ARTICLE.id)
  })

  test('Given dismiss button clicked, calls onDismiss with article id', async () => {
    const onDismiss = vi.fn()
    renderCard({ onDismiss })

    await userEvent.click(screen.getByRole('button', { name: /dismiss|×|閉じる|非表示/i }))

    expect(onDismiss).toHaveBeenCalledWith(SAMPLE_ARTICLE.id)
  })

  test('Given busy=true, star button is disabled (prevents double submission)', () => {
    renderCard({ busy: true })
    expect(screen.getByRole('button', { name: /star|★|スター/i })).toBeDisabled()
  })

  test('Given busy=true, dismiss button is disabled', () => {
    renderCard({ busy: true })
    expect(screen.getByRole('button', { name: /dismiss|×|閉じる|非表示/i })).toBeDisabled()
  })

  test('Given busy=false, buttons are enabled', () => {
    renderCard({ busy: false })
    expect(screen.getByRole('button', { name: /star|★|スター/i })).not.toBeDisabled()
  })

  test('Given starred=true, star button shows active/filled state', () => {
    renderCard({ starred: true })
    // starred 状態で特定のクラスや aria-pressed が付く
    const starBtn = screen.getByRole('button', { name: /star|★|スター/i })
    // いずれかの方法で starred を表現していることを確認
    const isStarred =
      starBtn.getAttribute('aria-pressed') === 'true' ||
      starBtn.classList.contains('starred') ||
      starBtn.textContent?.includes('★')
    expect(isStarred).toBe(true)
  })
})

// ==========================================================
// ArticleCard — リスタイル（デザイン app-ui.html 準拠）
// ==========================================================
describe('ArticleCard restyle (design markup)', () => {
  test('Given starred=true, root card element has "starred" class', () => {
    const { container } = renderCard({ starred: true })
    const card = container.querySelector('.article-card')
    expect(card).not.toBeNull()
    expect(card!.classList.contains('starred')).toBe(true)
  })

  test('Given starred=false, root card element does not have "starred" class', () => {
    const { container } = renderCard({ starred: false })
    const card = container.querySelector('.article-card')
    expect(card).not.toBeNull()
    expect(card!.classList.contains('starred')).toBe(false)
  })

  test('score bar fill width equals score * 100%', () => {
    const { container } = renderCard()
    const fill = container.querySelector('.score-bar-fill') as HTMLElement
    expect(fill).not.toBeNull()
    expect(fill.style.width).toBe(`${SAMPLE_ARTICLE.score * 100}%`)
  })

  test('Given score=0 (boundary), fill width is 0%', () => {
    const { container } = renderCard({ article: { ...SAMPLE_ARTICLE, score: 0 } })
    const fill = container.querySelector('.score-bar-fill') as HTMLElement
    expect(fill.style.width).toBe('0%')
  })

  test('Given score=1.0 (boundary), fill width is 100%', () => {
    const { container } = renderCard({ article: { ...SAMPLE_ARTICLE, score: 1.0 } })
    const fill = container.querySelector('.score-bar-fill') as HTMLElement
    expect(fill.style.width).toBe('100%')
  })

  test('renders score label "{score.toFixed(2)} 関連度"', () => {
    renderCard()
    expect(
      screen.getByText(`${SAMPLE_ARTICLE.score.toFixed(2)} 関連度`)
    ).toBeInTheDocument()
  })

  test('renders published date via formatDate in absolute mode (default)', () => {
    renderCard({ timeFormat: 'absolute' })
    expect(
      screen.getByText(formatDate(SAMPLE_ARTICLE.publishedAt))
    ).toBeInTheDocument()
  })

  test('renders published date via formatRelativeTime in relative mode', () => {
    renderCard({ timeFormat: 'relative' })
    // formatRelativeTime with current now will produce relative string
    const now = new Date()
    const relativeDate = formatRelativeTime(new Date(SAMPLE_ARTICLE.publishedAt), now)
    expect(screen.getByText(relativeDate)).toBeInTheDocument()
  })

  test('progressbar role with aria-valuenow stays on the score bar track', () => {
    const { container } = renderCard()
    const track = container.querySelector('.score-bar-track')
    expect(track).not.toBeNull()
    expect(track!).toHaveAttribute('role', 'progressbar')
    expect(track!).toHaveAttribute('aria-valuenow', String(SAMPLE_ARTICLE.score))
  })
})

// ==========================================================
// ArticleCard — 記事単位の難易度指定 star（issue #163）
// ==========================================================
describe('ArticleCard difficulty menu (issue #163)', () => {
  test('Given starred=false, shows a difficulty menu trigger next to the star button', () => {
    renderCard({ starred: false })
    expect(screen.getByRole('button', { name: /記事の生成難易度を指定/ })).toBeInTheDocument()
  })

  test('Given starred=true, does not show the difficulty menu trigger', () => {
    renderCard({ starred: true })
    expect(screen.queryByRole('button', { name: /記事の生成難易度を指定/ })).not.toBeInTheDocument()
  })

  test('Given busy=true, difficulty menu trigger is disabled', () => {
    renderCard({ busy: true })
    expect(screen.getByRole('button', { name: /記事の生成難易度を指定/ })).toBeDisabled()
  })

  test('Given a difficulty selected from the menu, calls onStar with id and difficulty', async () => {
    const onStar = vi.fn()
    renderCard({ onStar })

    await userEvent.click(screen.getByRole('button', { name: /記事の生成難易度を指定/ }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'TOEIC 900' }))

    expect(onStar).toHaveBeenCalledWith(SAMPLE_ARTICLE.id, 'toeic_900')
  })

  test('Given the menu lists all 6 difficulty levels', async () => {
    renderCard()
    await userEvent.click(screen.getByRole('button', { name: /記事の生成難易度を指定/ }))

    expect(screen.getByRole('menuitem', { name: 'TOEIC 600' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'TOEIC 900' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'IELTS 5.5' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'IELTS 7.0' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '英検2級' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '英検準1級' })).toBeInTheDocument()
  })

  test('web-acceptance-03/finding-03: メニューの項目と順は、難易度の値域の一覧のとおり', async () => {
    renderCard()
    await userEvent.click(screen.getByRole('button', { name: /記事の生成難易度を指定/ }))

    const names = screen.getAllByRole('menuitem').map((item) => item.textContent)

    expect(names).toEqual(DIFFICULTY_LEVELS.map((level) => DIFFICULTY_LABELS[level]))
    // 上の期待値は値域の一覧と一緒に縮むので、一覧から値が欠けたことはリテラルとの比較で検出する。
    expect(names).toEqual(['TOEIC 600', 'TOEIC 900', 'IELTS 5.5', 'IELTS 7.0', '英検2級', '英検準1級'])
  })

  test('web-acceptance-03/finding-03: ラベル表に値域の外の key があっても、メニューは値域の外へ広がらない', async () => {
    // ArticleCard が module の評価時に一覧を作る形も検出できるように、読み込み直す前に key を足す。
    vi.resetModules()
    const { DIFFICULTY_LABELS: labels } = await import('@/components/ui/DifficultyBadge')
    labels.zz_outside_range = 'ZZ 範囲外'
    try {
      const { ArticleCard: FreshArticleCard } = await import('@/components/ArticleCard')
      const { PreferencesProvider: FreshPreferencesProvider } = await import('@/contexts/PreferencesProvider')
      const { DIFFICULTY_LEVELS: levels } = await import('@/lib/shared/difficulty')
      render(
        <FreshPreferencesProvider store={memoryStore()}>
          <FreshArticleCard article={SAMPLE_ARTICLE} onStar={vi.fn()} onDismiss={vi.fn()} busy={false} starred={false} />
        </FreshPreferencesProvider>
      )
      await userEvent.click(screen.getByRole('button', { name: /記事の生成難易度を指定/ }))

      const names = screen.getAllByRole('menuitem').map((item) => item.textContent)

      expect(names).toEqual(levels.map((level) => labels[level]))
      expect(names).not.toContain('ZZ 範囲外')
    } finally {
      delete labels.zz_outside_range
    }
  })

  test('Given the plain star button clicked (not the menu), calls onStar with only the id', async () => {
    const onStar = vi.fn()
    renderCard({ onStar })

    await userEvent.click(screen.getByRole('button', { name: /^スターする$/ }))

    expect(onStar).toHaveBeenCalledWith(SAMPLE_ARTICLE.id)
    expect(onStar).toHaveBeenCalledTimes(1)
  })
})

// ==========================================================
// ArticleCard — Starタブのun-star導線
// ==========================================================
describe('ArticleCard unstar', () => {
  test('Given readOnly and onUnstar, renders an unstar button', () => {
    renderCard({ readOnly: true, onUnstar: vi.fn() })

    const button = screen.getByTestId(`unstar-button-${SAMPLE_ARTICLE.id}`)
    expect(button).toBeInTheDocument()
    expect(button).toHaveAttribute('aria-label', 'スター解除')
  })

  test('Given readOnly without onUnstar, renders no actions as before', () => {
    renderCard({ readOnly: true })

    expect(screen.queryByTestId(`unstar-button-${SAMPLE_ARTICLE.id}`)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'スターする' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '非表示' })).not.toBeInTheDocument()
  })

  test('Given readOnly=false even with onUnstar, does not render the unstar button', () => {
    renderCard({ readOnly: false, onUnstar: vi.fn() })

    expect(screen.queryByTestId(`unstar-button-${SAMPLE_ARTICLE.id}`)).not.toBeInTheDocument()
  })

  test('Given the unstar button clicked, calls onUnstar with the article id', async () => {
    const onUnstar = vi.fn()
    renderCard({ readOnly: true, onUnstar })

    await userEvent.click(screen.getByTestId(`unstar-button-${SAMPLE_ARTICLE.id}`))

    expect(onUnstar).toHaveBeenCalledWith(SAMPLE_ARTICLE.id)
  })

  test('Given busy=true, the unstar button is disabled', () => {
    renderCard({ readOnly: true, onUnstar: vi.fn(), busy: true })

    expect(screen.getByTestId(`unstar-button-${SAMPLE_ARTICLE.id}`)).toBeDisabled()
  })
})
