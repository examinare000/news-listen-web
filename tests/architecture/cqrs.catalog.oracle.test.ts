// @vitest-environment node
// Catalog の query が失敗の時も書込系を呼ばず、gateway の失敗を同じ内容で返すこと（catalog:ctr-03-cat-a。web-slice-oracle-05 の分岐表 C）。
// gateway の全 method は「記録してから型に合う値を返す」ので、呼出を握りつぶす実装でも記録に残る。
//
// 検出しない形:
// - 書込系を timer などで後回しにして呼ぶ実装（待つのは 1 回の macrotask まで）。
// - gateway を介さない書込（storage など）。
// - 失敗の Result の外側の object を作り直すかは見ない（web-dec-241。内容の一致だけを見る）。
// - watchGeneration は gateway を呼ばない同期の関数で失敗の経路が無いので、この表の行に含めない。
//
// 分類の理由: queries.ts と commands.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createCatalogCommands } from '@/lib/catalog/application/commands'
import { createCatalogQueries } from '@/lib/catalog/application/queries'
import type { CatalogQueries } from '@/lib/catalog/application/queries'
import type { CatalogGateway } from '@/lib/catalog/application/ports'
import type { ApiFailure } from '@/lib/shared/apiFailure'

const WRITE_METHODS = ['starArticle', 'dismissArticle', 'unstarArticle', 'addSource', 'deleteSource', 'completeOnboarding']
const OK_VOID = { ok: true, value: undefined } as const
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

type Read = () => Promise<never>
type ReadMethod =
  | 'listEpisodes'
  | 'getEpisode'
  | 'getFeed'
  | 'getStarredArticles'
  | 'getSources'
  | 'getFeaturedSources'
  | 'getOnboardingStatus'
  | 'getGenerationQuota'

const article = (id: string, score: number) => ({
  id,
  title: `title ${id}`,
  source: `source ${id}`,
  url: `https://example.com/${id}`,
  score,
  publishedAt: `2026-05-0${score}T06:00:00Z`,
})

// getFeed の 2 つの読込は、片方が失敗してももう片方に複数件ある（各記事を走査して書く実装が記録に出るように）。
// 並びは id・score・日付のどれの昇順・降順でもない（戻りを並べ替える実装が同じ内容に見えないように）。
const feedResponse = () => ({
  articles: [article('f5', 2), article('f9', 3), article('f2', 1)],
  starredIds: ['f9', 's9', 'f2'],
  date: '2026-06-03',
})
const starredResponse = () => [article('s4', 5), article('s9', 6), article('s2', 4)]

/** 指定の読込 method だけを失敗させ、ほかの読込は成功を返す（getFeed の 2 つは非空、それ以外は空）。 */
function harness(failing?: ReadMethod, answer?: () => Promise<unknown>) {
  const calls: string[] = []
  const record = <T>(name: string, result: T): T => {
    calls.push(name)
    return result
  }
  const read = <T>(name: ReadMethod, value: T) =>
    record(name, (name === failing ? answer!() : Promise.resolve({ ok: true, value })) as ReturnType<Read>)
  const write = <T>(name: string, value: T) => record(name, Promise.resolve(value))
  const gateway: CatalogGateway = {
    listEpisodes: () => read('listEpisodes', []),
    getEpisode: () => read('getEpisode', undefined),
    getFeed: () => read('getFeed', feedResponse()),
    getStarredArticles: () => read('getStarredArticles', starredResponse()),
    getSources: () => read('getSources', []),
    getFeaturedSources: () => read('getFeaturedSources', []),
    getOnboardingStatus: () => read('getOnboardingStatus', { completed: false }),
    getGenerationQuota: () => read('getGenerationQuota', { limit: 0, remaining: null, monthly: null }),
    starArticle: () => write('starArticle', { ok: true, value: { remaining: 1 } }),
    dismissArticle: () => write('dismissArticle', OK_VOID),
    unstarArticle: () => write('unstarArticle', OK_VOID),
    addSource: () => write('addSource', { ok: true, value: [] }),
    deleteSource: () => write('deleteSource', { ok: true, value: [] }),
    completeOnboarding: () => write('completeOnboarding', OK_VOID),
  }
  const writes = () => calls.filter((name) => WRITE_METHODS.includes(name))
  return { queries: createCatalogQueries({ gateway }), commands: createCatalogCommands({ gateway }), calls, writes }
}

describe('catalog:ctr-03-cat-a 記録器の対照', () => {
  test('catalog:ctr-03-cat-a: command を呼ぶと書込系 6 method の記録が残る', async () => {
    const { commands, writes } = harness()

    await commands.starArticle('a1')
    await commands.dismissArticle('a2')
    await commands.unstarArticle('a3')
    await commands.addSource('N', 'https://example.com/rss')
    await commands.removeSource('https://example.com/rss')
    await commands.completeOnboarding()

    expect(writes()).toEqual(WRITE_METHODS)
  })
})

type Entry = 'listEpisodes' | 'getEpisodeDetail' | 'listSources' | 'getFeaturedSources' | 'getOnboardingStatus' | 'getGenerationQuota'

const ENTRIES: ReadonlyArray<readonly [Entry, ReadMethod, ApiFailure, (q: CatalogQueries) => Promise<unknown>]> = [
  ['listEpisodes', 'listEpisodes', { kind: 'server', status: 501 }, (q) => q.listEpisodes()],
  ['getEpisodeDetail', 'getEpisode', { kind: 'not_found', subject: 'podcast' }, (q) => q.getEpisodeDetail('p1')],
  ['listSources', 'getSources', { kind: 'server', status: 503 }, (q) => q.listSources()],
  ['getFeaturedSources', 'getFeaturedSources', { kind: 'network' }, (q) => q.getFeaturedSources()],
  ['getOnboardingStatus', 'getOnboardingStatus', { kind: 'timeout' }, (q) => q.getOnboardingStatus()],
  ['getGenerationQuota', 'getGenerationQuota', { kind: 'unauthorized' }, (q) => q.getGenerationQuota()],
]

describe.each(ENTRIES)('catalog:ctr-03-cat-a %s の失敗', (_entry, method, failure, run) => {
  test('catalog:ctr-03-cat-a: 失敗 Result は同じ内容で返り、書込系を呼ばない', async () => {
    const { queries, calls, writes } = harness(method, () => Promise.resolve({ ok: false, failure: { ...failure } }))

    const result = await run(queries)
    await flush()

    expect(result).toStrictEqual({ ok: false, failure })
    expect(calls).toEqual([method])
    expect(writes()).toEqual([])
  })

  test('catalog:ctr-03-cat-a: reject は同じ例外のまま伝わり、書込系を呼ばない', async () => {
    const error = new Error(`boom ${method}`)
    const { queries, calls, writes } = harness(method, () => Promise.reject(error))

    await expect(run(queries)).rejects.toBe(error)
    await flush()

    expect(calls).toEqual([method])
    expect(writes()).toEqual([])
  })
})

async function runFeed(queries: CatalogQueries) {
  const view = await queries.getFeed()
  if (!('feed' in view)) throw new Error('最新の取得は stale でない')
  const starred = await view.starred
  await flush()
  return { feed: view.feed, starred }
}

const OTHER_FEED = feedResponse()
const OTHER_STARRED = { articles: starredResponse() }

describe('catalog:ctr-03-cat-a getFeed の失敗', () => {
  test('catalog:ctr-03-cat-a: feed 側の失敗 Result は failure を持つ戻りになり、書込系を呼ばない', async () => {
    const failure: ApiFailure = { kind: 'server', status: 500 }
    const { queries, calls, writes } = harness('getFeed', () => Promise.resolve({ ok: false, failure: { ...failure } }))

    const result = await runFeed(queries)

    expect(result).toStrictEqual({ feed: { failure }, starred: OTHER_STARRED })
    expect(calls).toEqual(['getStarredArticles', 'getFeed'])
    expect(writes()).toEqual([])
  })

  test('catalog:ctr-03-cat-a: feed 側の reject は unexpected の戻りになり、書込系を呼ばない', async () => {
    const { queries, calls, writes } = harness('getFeed', () => Promise.reject(new Error('feed boom')))

    const result = await runFeed(queries)

    expect(result).toStrictEqual({ feed: { unexpected: true }, starred: OTHER_STARRED })
    expect(calls).toEqual(['getStarredArticles', 'getFeed'])
    expect(writes()).toEqual([])
  })

  test('catalog:ctr-03-cat-a: starred 側の失敗 Result は cause を持つ戻りになり、書込系を呼ばない', async () => {
    const failure: ApiFailure = { kind: 'server', status: 502 }
    const { queries, calls, writes } = harness('getStarredArticles', () => Promise.resolve({ ok: false, failure: { ...failure } }))

    const result = await runFeed(queries)

    expect(result).toStrictEqual({ feed: OTHER_FEED, starred: { cause: failure } })
    expect(calls).toEqual(['getStarredArticles', 'getFeed'])
    expect(writes()).toEqual([])
  })

  test('catalog:ctr-03-cat-a: starred 側の reject は同じ例外が cause になり、書込系を呼ばない', async () => {
    const error = new Error('starred boom')
    const { queries, calls, writes } = harness('getStarredArticles', () => Promise.reject(error))

    const result = await runFeed(queries)

    expect(result.feed).toStrictEqual(OTHER_FEED)
    expect('cause' in result.starred && result.starred.cause).toBe(error)
    expect(calls).toEqual(['getStarredArticles', 'getFeed'])
    expect(writes()).toEqual([])
  })
})
