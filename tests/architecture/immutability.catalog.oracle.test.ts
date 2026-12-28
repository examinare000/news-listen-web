// @vitest-environment node
// Catalog の query の成功値が、空・false・null・初回の結果と、失敗・想定外・stale の分岐でも深く凍結された新しい値であること
// （cq-044 C3・cq-046 C3・cq-047 C10・C12・cq-048 C3・cq-049 C3・cq-050 C3・cq-051 C3。web-slice-oracle-05）。
// fake は同じ gateway の中で毎回同じ instance を返すので、gateway の値を素通しする実装も、gateway の値を凍結して返す実装も別参照の assert で分かる。
// 「非空（対照）」「true（対照）」「非 null（対照）」は、同じ assert が中身のある成功値にも成り立つことの対照。
//
// 検出しない形:
// - 失敗値（failure・cause）と失敗の Result の凍結・複製（web-dec-241 で検査の範囲外）。成功の Result の外側の object も見ない（値だけを見る）。
// - FeedView の starred は Promise なので、Promise の object 自体の凍結は見ず、解決した値を見る。
// - stale の戻りが前の stale の戻りと同じ参照かは見ない（別参照の検査は、追い越されない取得の 2 回だけ）。
// - 列挙できない property・symbol の property は辿らない。
// - feed の articles と starredIds の片方だけが空の応答でだけ崩れる実装（空の応答は両方が空の組だけを流す）。
//
// 分類の理由: queries.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createCatalogQueries } from '@/lib/catalog/application/queries'
import type { CatalogGateway, EpisodeRecord, QuotaRecord } from '@/lib/catalog/application/ports'
import type { FeedView } from '@/lib/catalog/application/readModels'
import type { ArticleRef } from '@/lib/catalog/domain/article'
import type { GenerationSnapshot } from '@/lib/catalog/domain/generationWatch'
import type { FeaturedSourceRef, SourceRef } from '@/lib/catalog/domain/source'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

/** 失敗値は検査の対象外（web-dec-241）。 */
const FAILURE_KEYS = ['failure', 'cause']

function isDeepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || value instanceof Promise) return true
  return Object.isFrozen(value) && Object.entries(value).every(([key, v]) => FAILURE_KEYS.includes(key) || isDeepFrozen(v))
}

describe('cq-047 C12 判定の対照', () => {
  test('cq-047 C12: 外側・入れ子のどれかが未凍結なら false、全部凍結なら true。failure・cause は辿らない', () => {
    expect(isDeepFrozen({ articles: Object.freeze([]) })).toBe(false)
    expect(isDeepFrozen(Object.freeze({ articles: [] }))).toBe(false)
    expect(isDeepFrozen(Object.freeze({ articles: Object.freeze([{ id: 'x' }]) }))).toBe(false)
    expect(isDeepFrozen(Object.freeze({ articles: Object.freeze([Object.freeze({ id: 'x' })]) }))).toBe(true)
    expect(isDeepFrozen(Object.freeze({ failure: { kind: 'network' }, cause: { kind: 'timeout' } }))).toBe(true)
  })
})

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(reason: unknown): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const unused = () => Promise.reject(new Error('not used'))

function gatewayOf(overrides: Partial<CatalogGateway>): CatalogGateway {
  return {
    listEpisodes: unused,
    getEpisode: unused,
    getFeed: unused,
    getStarredArticles: unused,
    starArticle: unused,
    dismissArticle: unused,
    unstarArticle: unused,
    getSources: unused,
    addSource: unused,
    deleteSource: unused,
    getFeaturedSources: unused,
    getOnboardingStatus: unused,
    getGenerationQuota: unused,
    completeOnboarding: unused,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// getFeed（分岐表 B: feed の結果 × starred の結果）
// ---------------------------------------------------------------------------

type State = 'nonEmpty' | 'empty' | 'failed' | 'rejected'
const STATES: ReadonlyArray<State> = ['nonEmpty', 'empty', 'failed', 'rejected']
const CELLS = STATES.flatMap((feed) => STATES.map((starred): [State, State] => [feed, starred]))

type FeedResult = Awaited<ReturnType<CatalogGateway['getFeed']>>
type StarredResult = Awaited<ReturnType<CatalogGateway['getStarredArticles']>>

const article = (id: string, source: string, score: number, day: string): ArticleRef => ({
  id,
  title: `title ${id}`,
  source,
  url: `https://example.com/${id}`,
  score,
  publishedAt: `2026-05-${day}T06:00:00Z`,
})

/** 1 回分の feed・starred の応答を、状態ごとに作る。値は行・項目ごとに違う。 */
function feedSources(feedState: State, starredState: State) {
  const articles = feedState === 'empty' ? [] : [article('f1', 'Alpha', 0.9, '01'), article('f2', 'Beta', 0.4, '02')]
  const starredIds = feedState === 'empty' ? [] : ['f2', 's9']
  const starredArticles = starredState === 'empty' ? [] : [article('s1', 'Gamma', 0.7, '11'), article('s2', 'Delta', 0.2, '12')]
  const failure: ApiFailure = { kind: 'server', status: 500 }
  const starredFailure: ApiFailure = { kind: 'timeout' }
  const feed = (): Promise<FeedResult> => {
    if (feedState === 'rejected') return Promise.reject(new Error('feed boom'))
    if (feedState === 'failed') return Promise.resolve({ ok: false, failure })
    return Promise.resolve({ ok: true, value: { articles, starredIds, date: '2026-06-03' } })
  }
  const starred = (): Promise<StarredResult> => {
    if (starredState === 'rejected') return Promise.reject(new Error('starred boom'))
    if (starredState === 'failed') return Promise.resolve({ ok: false, failure: starredFailure })
    return Promise.resolve({ ok: true, value: starredArticles })
  }
  return { feed, starred, articles, starredIds, starredArticles }
}

/** 応答が、その状態の分岐を通ったこと（fake の取り違えで別の分岐を見ていないこと）。 */
function expectFeedState(view: FeedView, state: State) {
  if (!('feed' in view)) throw new Error('最新の取得は stale でない')
  if (state === 'failed') expect(view.feed).toHaveProperty('failure')
  else if (state === 'rejected') expect(view.feed).toHaveProperty('unexpected', true)
  else expect('articles' in view.feed ? view.feed.articles : undefined).toHaveLength(state === 'empty' ? 0 : 2)
  return view
}

describe('cq-047 C10 cq-047 C12 getFeed の最新の戻り（分岐表 B の全マス）', () => {
  test.each(CELLS)('cq-047 C10 C12: feed=%s starred=%s は深く凍結し、gateway の配列・要素と別参照', async (feedState, starredState) => {
    const source = feedSources(feedState, starredState)
    const queries = createCatalogQueries({ gateway: gatewayOf({ getFeed: source.feed, getStarredArticles: source.starred }) })

    const view = expectFeedState(await queries.getFeed(), feedState)
    const starred = await view.starred

    expect(isDeepFrozen(view)).toBe(true)
    expect(isDeepFrozen(starred)).toBe(true)
    if ('articles' in view.feed) {
      expect(view.feed.articles).not.toBe(source.articles)
      expect(view.feed.starredIds).not.toBe(source.starredIds)
      view.feed.articles.forEach((card, i) => expect(card).not.toBe(source.articles[i]))
    }
    expect('articles' in starred).toBe(starredState === 'nonEmpty' || starredState === 'empty')
    if ('articles' in starred) {
      expect(starred.articles).toHaveLength(source.starredArticles.length)
      expect(starred.articles).not.toBe(source.starredArticles)
      starred.articles.forEach((card, i) => expect(card).not.toBe(source.starredArticles[i]))
    }
  })
})

const SUCCESSORS = ['nonEmpty', 'failed'] as const
const STALE_CASES = CELLS.flatMap(([feed, starred]) =>
  SUCCESSORS.map((successor): [State, State, State] => [feed, starred, successor]),
)

/** 1 回目は first、2 回目は successor の応答を返す gateway。held の側は外から解決する。 */
function overtaken(first: ReturnType<typeof feedSources>, successor: State, held: 'feed' | 'starred') {
  const second = feedSources(successor, successor)
  const gate = deferred<void>()
  let feedCount = 0
  let starredCount = 0
  const gateway = gatewayOf({
    getFeed: () => {
      feedCount += 1
      if (feedCount > 1) return second.feed()
      return held === 'feed' ? gate.promise.then(first.feed) : first.feed()
    },
    getStarredArticles: () => {
      starredCount += 1
      if (starredCount > 1) return second.starred()
      return held === 'starred' ? gate.promise.then(first.starred) : first.starred()
    },
  })
  return { queries: createCatalogQueries({ gateway }), release: () => gate.resolve() }
}

describe('cq-047 C10 cq-047 C12 後発に追い越された getFeed の戻り', () => {
  test.each(STALE_CASES)(
    'cq-047 C10 C12: feed=%s starred=%s の先発を %s の後発が追い越した 1 段目と starred は深く凍結',
    async (feedState, starredState, successor) => {
      const { queries, release } = overtaken(feedSources(feedState, starredState), successor, 'feed')

      const pending = queries.getFeed()
      await queries.getFeed()
      release()
      const view = await pending
      const starred = await view.starred

      expect('stale' in view).toBe(true)
      expect(isDeepFrozen(view)).toBe(true)
      expect('stale' in starred).toBe(true)
      expect(isDeepFrozen(starred)).toBe(true)
    },
  )

  test.each(STALE_CASES)(
    'cq-047 C10 C12: 1 段目が最新の feed=%s starred=%s の決着の前に %s の後発が始まった starred は深く凍結',
    async (feedState, starredState, successor) => {
      const { queries, release } = overtaken(feedSources(feedState, starredState), successor, 'starred')

      const view = expectFeedState(await queries.getFeed(), feedState)
      const next = queries.getFeed()
      release()
      const starred = await view.starred
      await next

      expect('stale' in starred).toBe(true)
      expect(isDeepFrozen(view)).toBe(true)
      expect(isDeepFrozen(starred)).toBe(true)
    },
  )
})

// ---------------------------------------------------------------------------
// watchGeneration（条件表 #9）
// ---------------------------------------------------------------------------

const snapshot = (id: string, generation: GenerationSnapshot['generation']): GenerationSnapshot => ({ id, generation })

describe('cq-046 C3 watchGeneration の戻り', () => {
  test.each([
    ['初回', [], [snapshot('a', 'completed'), snapshot('b', 'processing')], []],
    ['継続で完了 0 件', [snapshot('c', 'processing')], [snapshot('c', 'failed')], []],
    [
      '完了あり',
      [snapshot('e', 'processing'), snapshot('h', 'processing'), snapshot('d', 'processing')],
      [snapshot('e', 'completed'), snapshot('h', 'completed'), snapshot('d', 'completed')],
      ['e', 'h', 'd'],
    ],
  ] as const)('cq-046 C3: %s の戻りと completedIds は凍結し、同じ入力の 2 回は別参照', (_label, previous, next, completed) => {
    const queries = createCatalogQueries({ gateway: gatewayOf({}) })

    const first = queries.watchGeneration(previous, next)
    const second = queries.watchGeneration(previous, next)

    expect(first.completedIds).toEqual(completed)
    expect(isDeepFrozen(first)).toBe(true)
    expect(isDeepFrozen(second)).toBe(true)
    expect(second).not.toBe(first)
    expect(second.completedIds).not.toBe(first.completedIds)
  })
})

// ---------------------------------------------------------------------------
// 一覧の query（条件表 #11〜#13）
// ---------------------------------------------------------------------------

const episode = (id: string): EpisodeRecord => ({
  episode: { kind: 'generating', id, title: `title ${id}`, difficulty: 'toeic_600', createdAt: '2026-05-21T06:00:00Z' },
  generation: 'processing',
  isDigest: true,
  intro: `intro ${id}`,
  label: { title: `label ${id}`, intro: `label intro ${id}` },
  difficulty: 'toeic_600',
  durationSeconds: 321,
  createdAt: '2026-05-22T06:00:00Z',
  transcript: [{ speaker: 'A', text: `text ${id}` }],
  glossary: [{ term: `term ${id}`, meaningJa: '語', example: 'ex' }],
  quiz: [{ question: `q ${id}`, options: ['yes', 'no'] }],
  sources: [],
})
const source = (id: string): SourceRef => ({ name: `name ${id}`, url: `https://example.com/${id}.xml` })
const featured = (id: string): FeaturedSourceRef => ({
  id,
  name: `featured ${id}`,
  url: `https://featured.example/${id}.xml`,
  category: 'business',
  thumbnailUrl: `https://img.example/${id}.png`,
  description: `about ${id}`,
})

const LIST_ENTRIES: ReadonlyArray<
  readonly [string, string, (size: 0 | 2) => { gateway: CatalogGateway; raw: ReadonlyArray<object> }, 'listEpisodes' | 'listSources' | 'getFeaturedSources']
> = [
  [
    'cq-044 C3',
    'listEpisodes',
    (size) => {
      const raw = size === 0 ? [] : [episode('e1'), episode('e2')]
      return { raw, gateway: gatewayOf({ listEpisodes: () => Promise.resolve({ ok: true, value: raw }) }) }
    },
    'listEpisodes',
  ],
  [
    'cq-048 C3',
    'listSources',
    (size) => {
      const raw = size === 0 ? [] : [source('r1'), source('r2')]
      return { raw, gateway: gatewayOf({ getSources: () => Promise.resolve({ ok: true, value: raw }) }) }
    },
    'listSources',
  ],
  [
    'cq-049 C3',
    'getFeaturedSources',
    (size) => {
      const raw = size === 0 ? [] : [featured('g1'), featured('g2')]
      return { raw, gateway: gatewayOf({ getFeaturedSources: () => Promise.resolve({ ok: true, value: raw }) }) }
    },
    'getFeaturedSources',
  ],
]

async function valueOf<T>(pending: Promise<Result<T, ApiFailure>>): Promise<T> {
  const result = await pending
  if (!result.ok) throw new Error('成功のはず')
  return result.value
}

describe.each(LIST_ENTRIES)('%s %s の成功値', (row, _name, setup, method) => {
  test.each([
    ['空', 0],
    ['非空（対照）', 2],
  ] as const)(`${row}: %s の一覧は凍結し、2 回は別参照、gateway の配列・要素とも別`, async (_label, size) => {
    const { gateway, raw } = setup(size)
    const queries = createCatalogQueries({ gateway })

    const first = await valueOf<ReadonlyArray<object>>(queries[method]())
    const second = await valueOf<ReadonlyArray<object>>(queries[method]())

    expect(first).toHaveLength(size)
    expect(isDeepFrozen(first)).toBe(true)
    expect(isDeepFrozen(second)).toBe(true)
    expect(second).not.toBe(first)
    expect(first).not.toBe(raw)
    expect(second).not.toBe(raw)
    first.forEach((item, i) => {
      expect(item).not.toBe(raw[i])
      expect(second[i]).not.toBe(item)
      // カードの入れ子（label）も gateway の object そのものではない。
      for (const nested of Object.values(item).filter((v: unknown) => typeof v === 'object' && v !== null)) {
        expect(Object.values(raw[i])).not.toContain(nested)
      }
    })
  })
})

// ---------------------------------------------------------------------------
// onboarding・生成の残回数（条件表 #14・#15）
// ---------------------------------------------------------------------------

describe('cq-050 C3 getOnboardingStatus の成功値', () => {
  test.each([
    ['false', false],
    ['true（対照）', true],
  ] as const)('cq-050 C3: %s の結果は凍結し、2 回は別参照、gateway の値とも別', async (_label, completed) => {
    const raw = { completed }
    const queries = createCatalogQueries({ gateway: gatewayOf({ getOnboardingStatus: () => Promise.resolve({ ok: true, value: raw }) }) })

    const first = await valueOf(queries.getOnboardingStatus())
    const second = await valueOf(queries.getOnboardingStatus())

    expect(first.completed).toBe(completed)
    expect(isDeepFrozen(first)).toBe(true)
    expect(isDeepFrozen(second)).toBe(true)
    expect(second).not.toBe(first)
    expect(first).not.toBe(raw)
    expect(second).not.toBe(raw)
  })
})

describe('cq-051 C3 getGenerationQuota の成功値', () => {
  test.each([
    ['monthly が null', { limit: 7, remaining: 3, monthly: null }],
    ['monthly が非 null（対照）', { limit: 8, remaining: 2, monthly: { limit: 90, remaining: 40, resetAt: '2026-08-01T00:00:00Z' } }],
  ] satisfies ReadonlyArray<readonly [string, QuotaRecord]>)(
    'cq-051 C3: %s の結果は凍結し、2 回は別参照、gateway の値とも別',
    async (_label, raw) => {
      const queries = createCatalogQueries({ gateway: gatewayOf({ getGenerationQuota: () => Promise.resolve({ ok: true, value: raw }) }) })

      const first = await valueOf(queries.getGenerationQuota())
      const second = await valueOf(queries.getGenerationQuota())

      expect(first).toEqual(raw)
      expect(isDeepFrozen(first)).toBe(true)
      expect(isDeepFrozen(second)).toBe(true)
      expect(second).not.toBe(first)
      expect(first).not.toBe(raw)
      expect(second).not.toBe(raw)
      if (first.monthly !== null) {
        expect(first.monthly).not.toBe(raw.monthly)
        expect(second.monthly).not.toBe(first.monthly)
      }
    },
  )
})
