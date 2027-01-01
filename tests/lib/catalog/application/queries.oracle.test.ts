// Catalog の query の、gateway をまたぐ独立・2 回の取得の独立・公開する key・出典の混在・完了の順
// （cq-045 C2・cq-046 C2・cq-047 C9・C11・C13・C14。web-slice-oracle-05 の分岐表 B・C）。
//
// 検出しない形:
// - 失敗値（failure・cause）の参照が 2 回で同じかは見ない（web-dec-241）。
// - stale の戻りどうしの別参照は見ない（2 回の比較は、追い越されない取得だけ）。
// - 3 つ以上の gateway でだけ連番が混ざる実装。
// - 出典が 3 件以上のときだけ、途中の要素を読み飛ばす実装。
//
// 分類の理由: queries.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createCatalogQueries } from '@/lib/catalog/application/queries'
import type { CatalogGateway, EpisodeRecord } from '@/lib/catalog/application/ports'
import type { FeedLoaded, FeedView } from '@/lib/catalog/application/readModels'
import type { ArticleRef } from '@/lib/catalog/domain/article'
import type { SourceCredit } from '@/lib/catalog/domain/episode'
import type { GenerationSnapshot } from '@/lib/catalog/domain/generationWatch'
import type { ApiFailure } from '@/lib/shared/apiFailure'

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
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

/** 毎回同じ応答を返す feed・starred。tag で gateway ごとの値を分ける。非空の並びは、id・score・日付のどれの昇順・降順でもない。 */
function feedGateway(feedState: State, starredState: State, tag = 'g') {
  const articles =
    feedState === 'empty'
      ? []
      : [article(`${tag}-f5`, 'Beta', 0.4, '02'), article(`${tag}-f9`, 'Gamma', 0.9, '03'), article(`${tag}-f2`, 'Alpha', 0.2, '01')]
  const starredIds = feedState === 'empty' ? [] : [`${tag}-f9`, `${tag}-s9`, `${tag}-f2`]
  const starredArticles =
    starredState === 'empty'
      ? []
      : [article(`${tag}-s4`, 'Delta', 0.7, '12'), article(`${tag}-s9`, 'Epsilon', 0.8, '13'), article(`${tag}-s2`, 'Zeta', 0.1, '11')]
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
  return { gateway: gatewayOf({ getFeed: feed, getStarredArticles: starred }), feed, starred }
}

function latest(view: FeedView) {
  if (!('feed' in view)) throw new Error('stale の戻り')
  return view
}

describe('cq-047 C9 getFeed の連番は gateway ごと（ctr-08）', () => {
  test('cq-047 C9: gateway A の取得の保留中に gateway B が取得しても、A・B の feed と starred はどちらも有効', async () => {
    const a = feedGateway('nonEmpty', 'nonEmpty', 'a')
    const b = feedGateway('nonEmpty', 'nonEmpty', 'b')
    const gate = deferred<void>()
    const queriesA = createCatalogQueries({ gateway: { ...a.gateway, getFeed: () => gate.promise.then(a.feed) } })
    const queriesB = createCatalogQueries({ gateway: b.gateway })

    const pendingA = queriesA.getFeed()
    const viewB = await queriesB.getFeed()
    gate.resolve()
    const viewA = await pendingA

    expect(viewA).not.toHaveProperty('stale')
    expect(viewB).not.toHaveProperty('stale')
    expect(latest(viewA).feed).toMatchObject({ articles: [{ id: 'a-f5' }, { id: 'a-f9' }, { id: 'a-f2' }], starredIds: ['a-f9', 'a-s9', 'a-f2'] })
    expect(latest(viewB).feed).toMatchObject({ articles: [{ id: 'b-f5' }, { id: 'b-f9' }, { id: 'b-f2' }], starredIds: ['b-f9', 'b-s9', 'b-f2'] })
    expect(await latest(viewA).starred).toMatchObject({ articles: [{ id: 'a-s4' }, { id: 'a-s9' }, { id: 'a-s2' }] })
    expect(await latest(viewB).starred).toMatchObject({ articles: [{ id: 'b-s4' }, { id: 'b-s9' }, { id: 'b-s2' }] })
  })

  test('cq-047 C9: 対照。同じ gateway の取得が重なると、先発の 1 段目と starred は stale', async () => {
    const a = feedGateway('nonEmpty', 'nonEmpty', 'a')
    const gate = deferred<void>()
    let count = 0
    const queries = createCatalogQueries({
      gateway: { ...a.gateway, getFeed: () => (++count === 1 ? gate.promise.then(a.feed) : a.feed()) },
    })

    const pending = queries.getFeed()
    await queries.getFeed()
    gate.resolve()
    const first = await pending

    expect(first).toMatchObject({ stale: true })
    expect(await first.starred).toMatchObject({ stale: true })
  })
})

/** 応答が、そのマスの分岐を通ったこと（通っていなければ、下の別参照の比較は別のマスを見ている）。 */
function expectBranches(view: ReturnType<typeof latest>, starred: unknown, feedState: State, starredState: State) {
  if (feedState === 'failed') expect(view.feed).toHaveProperty('failure.kind', 'server')
  else if (feedState === 'rejected') expect(view.feed).toHaveProperty('unexpected', true)
  else expect('articles' in view.feed ? view.feed.articles : undefined).toHaveLength(feedState === 'empty' ? 0 : 3)
  if (starredState === 'failed') expect(starred).toHaveProperty('cause.kind', 'timeout')
  else if (starredState === 'rejected') expect(starred).toHaveProperty('cause.message', 'starred boom')
  else expect(starred).toHaveProperty('articles.length', starredState === 'empty' ? 0 : 3)
}

describe('cq-047 C11 cq-047 C13 同じ結果になる 2 回の取得（分岐表 B の全マス）', () => {
  test.each(CELLS)('cq-047 C11 C13: feed=%s starred=%s の 2 回は同じ値で別参照', async (feedState, starredState) => {
    const queries = createCatalogQueries({ gateway: feedGateway(feedState, starredState).gateway })

    const first = latest(await queries.getFeed())
    const firstStarred = await first.starred
    const second = latest(await queries.getFeed())
    const secondStarred = await second.starred

    expectBranches(first, firstStarred, feedState, starredState)
    expectBranches(second, secondStarred, feedState, starredState)
    expect(second.feed).toEqual(first.feed)
    expect(secondStarred).toEqual(firstStarred)
    expect(second).not.toBe(first)
    expect(second.feed).not.toBe(first.feed)
    expect(secondStarred).not.toBe(firstStarred)
    if ('articles' in first.feed && 'articles' in second.feed) {
      expect(second.feed.articles).not.toBe(first.feed.articles)
      expect(second.feed.starredIds).not.toBe(first.feed.starredIds)
      second.feed.articles.forEach((card, i) => expect(card).not.toBe((first.feed as FeedLoaded).articles[i]))
    }
    if ('articles' in firstStarred && 'articles' in secondStarred) {
      expect(secondStarred.articles).not.toBe(firstStarred.articles)
      secondStarred.articles.forEach((card, i) => expect(card).not.toBe(firstStarred.articles[i]))
    }
  })
})

describe('cq-047 C14 FeedLoaded の key', () => {
  // 型の key が増減したらこの宣言が型検査で落ちる（目標 Spec web-dec-103: 記事・フィード由来の Star 済み id・日付）。
  const KEYS: Record<keyof FeedLoaded, true> = { articles: true, starredIds: true, date: true }

  test.each(['nonEmpty', 'empty'] as const)('cq-047 C14: %s の loaded は articles・date・starredIds だけを持つ', async (feedState) => {
    const queries = createCatalogQueries({ gateway: feedGateway(feedState, 'nonEmpty').gateway })

    const view = latest(await queries.getFeed())

    expect(Object.keys(view.feed).sort()).toStrictEqual(Object.keys(KEYS).sort())
  })
})

function isDeepFrozen(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true
  return Object.isFrozen(value) && Object.values(value).every(isDeepFrozen)
}

describe('cq-045 C2 判定の対照', () => {
  test('cq-045 C2: 出典が 0 件でも入れ子が未凍結なら false、全部凍結なら true', () => {
    expect(isDeepFrozen(Object.freeze({ sources: Object.freeze([]), transcript: [] }))).toBe(false)
    expect(isDeepFrozen(Object.freeze({ transcript: Object.freeze([{ speaker: 'A' }]) }))).toBe(false)
    expect(isDeepFrozen(Object.freeze({ transcript: Object.freeze([Object.freeze({ speaker: 'A' })]) }))).toBe(true)
  })
})

/** value の中の object のうち、source の中にも在る同じ参照のもの。 */
function sharedObjects(value: unknown, source: unknown): object[] {
  const objectsIn = (v: unknown): object[] => (v === null || typeof v !== 'object' ? [] : [v, ...Object.values(v).flatMap(objectsIn)])
  const owned = new Set(objectsIn(source))
  return objectsIn(value).filter((o) => owned.has(o))
}

describe('cq-045 C2 参照の共有の判定の対照', () => {
  test('cq-045 C2: 入れ子の object を共有していれば返し、複製なら空', () => {
    const source = { transcript: [{ speaker: 'A' }] }

    expect(sharedObjects({ transcript: source.transcript }, source)).toEqual([source.transcript, source.transcript[0]])
    expect(sharedObjects({ transcript: [source.transcript[0]] }, source)).toEqual([source.transcript[0]])
    expect(sharedObjects(structuredClone(source), source)).toEqual([])
  })
})

const credit = (id: string, showsShareAlikeNotice: boolean): SourceCredit => ({
  articleId: id,
  title: `title ${id}`,
  url: `https://example.com/${id}`,
  siteName: `site ${id}`,
  showsShareAlikeNotice,
})

const episodeWith = (sources: ReadonlyArray<SourceCredit>): EpisodeRecord => ({
  episode: { kind: 'generating', id: 'p1', title: 'title p1', difficulty: 'toeic_600', createdAt: '2026-05-21T06:00:00Z' },
  generation: 'processing',
  isDigest: false,
  intro: 'intro p1',
  label: { title: 'label p1', intro: 'label intro p1' },
  difficulty: 'toeic_600',
  durationSeconds: 321,
  createdAt: '2026-05-22T06:00:00Z',
  transcript: [{ speaker: 'A', text: 'hello' }],
  glossary: [{ term: 'term', meaningJa: '語', example: 'ex' }],
  quiz: [{ question: 'q?', options: ['a', 'b'] }],
  sources,
})

describe('cq-045 C2 getEpisodeDetail の CC BY-SA の通知', () => {
  test.each([
    ['user の次が operator', [credit('u1', false), credit('o1', true)], true],
    ['operator の次が user', [credit('o2', true), credit('u2', false)], true],
    ['operator が無い', [credit('u3', false), credit('u4', false)], false],
    ['出典が 0 件', [], false],
  ] as const)('cq-045 C2: 出典が %s なら通知は期待どおりで、戻りは呼ぶたびに別の凍結した値', async (_label, sources, expected) => {
    const record = episodeWith(sources)
    const queries = createCatalogQueries({ gateway: gatewayOf({ getEpisode: () => Promise.resolve({ ok: true, value: record }) }) })

    const first = await queries.getEpisodeDetail('p1')
    const second = await queries.getEpisodeDetail('p1')

    if (!first.ok || !second.ok) throw new Error('成功のはず')
    expect(first.value.showsShareAlikeNotice).toBe(expected)
    expect(first.value.sources).toEqual(sources)
    expect(isDeepFrozen(first.value)).toBe(true)
    expect(isDeepFrozen(second.value)).toBe(true)
    expect(second.value).not.toBe(first.value)
    expect(second.value.sources).not.toBe(first.value.sources)
    expect(first.value.sources).not.toBe(record.sources)
    expect(sharedObjects(first.value, record)).toEqual([])
    expect(sharedObjects(second.value, record)).toEqual([])
  })
})

const snapshot = (id: string, generation: GenerationSnapshot['generation']): GenerationSnapshot => ({ id, generation })

describe('cq-046 C2 watchGeneration の completedIds の順', () => {
  test('cq-046 C2: 完了が複数なら next に現れる順（previous の順でも逆順でもない）', () => {
    const queries = createCatalogQueries({ gateway: gatewayOf({}) })

    const result = queries.watchGeneration(
      [snapshot('c', 'processing'), snapshot('a', 'processing'), snapshot('b', 'completed')],
      [
        snapshot('a', 'completed'),
        snapshot('x', 'completed'),
        snapshot('b', 'completed'),
        snapshot('c', 'completed'),
        snapshot('d', 'processing'),
      ],
    )

    expect(result.completedIds).toEqual(['a', 'x', 'c'])
  })
})
