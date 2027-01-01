// @vitest-environment node
// 通知の query は、どの状態でも読むだけ（web-slice-oracle-07 の条件表 #15。notifications:ctr-03-a）。
// resolve と subscription を、状態へ至る経路ごとに別々の harness で呼び、戻りと変更系 7 method の呼出 0 件を見る。
// 併せて、notifications.resolve の入口の判定の優先順（表 D。cq-069 C3: 非対応なら許可を読まない）を見る。
// 型の上で resolve の戻り（PushResolveResult）は 'unsupported'・'denied'・'unsubscribed'・'subscribed'・'error' の 5 つで、
// 表 C の列の全部を取る（'subscribing' は PushSubscriptionState にだけあり、表の列に無い）。
// gateway と port は手書きの fake。
//
// 検出しない形:
// - 3 回目以降の呼出、または別の入口を呼んだ後にだけ変更系を呼ぶ実装（同じ入口を 2 回呼ぶ）。
// - タイマー・microtask を使わず、別の event を待ってから変更系を呼ぶ実装。
// - 経路（許可の値・例外の出どころ）の組のうち、ここに無い組だけで崩れる形。
//
// 分類の理由: queries.ts・commands.ts（APP）だけを値で import する unit。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createNotificationsCommands } from '@/lib/notifications/application/commands'
import { createNotificationsQueries, type NotificationsQueries } from '@/lib/notifications/application/queries'
import type { NotificationsGateway, PushBrowserPort, PushSubscriptionRecord } from '@/lib/notifications/application/ports'
import type { PushResolveResult } from '@/lib/notifications/application/readModels'

const EXISTING: PushSubscriptionRecord = {
  endpoint: 'https://push.example.com/q-2',
  keys: { p256dh: 'q2', auth: 'z2' },
}

interface Situation {
  readonly supported?: boolean | 'throw'
  readonly permission?: NotificationPermission | 'throw'
  readonly existing?: 'found' | 'none' | 'reject' | 'throw'
}

function harness({ supported = true, permission = 'default', existing = 'found' }: Situation) {
  const mutations: string[] = []
  const reads: string[] = []
  const mutate = <T,>(name: string, value: T): Promise<T> => {
    mutations.push(name)
    return Promise.resolve(value)
  }
  const browser: PushBrowserPort = {
    isSupported: () => {
      reads.push('isSupported')
      if (supported === 'throw') throw new TypeError('support')
      return supported
    },
    getPermission: () => {
      reads.push('getPermission')
      if (permission === 'throw') throw new ReferenceError('permission')
      return permission
    },
    getExistingSubscription: () => {
      reads.push('getExistingSubscription')
      if (existing === 'throw') throw new Error('lookup sync')
      if (existing === 'reject') return Promise.reject(new Error('lookup'))
      return Promise.resolve(existing === 'found' ? EXISTING : null)
    },
    requestPermission: () => mutate<NotificationPermission>('requestPermission', 'granted'),
    registerServiceWorker: () => mutate('registerServiceWorker', undefined),
    subscribe: () => mutate('subscribe', EXISTING),
    unsubscribe: () => mutate('unsubscribe', true),
  }
  const gateway: NotificationsGateway = {
    getVapidPublicKey: () => mutate('getVapidPublicKey', { ok: true, value: { applicationServerKey: new Uint8Array([2]) } }),
    subscribePush: () => mutate('subscribePush', { ok: true, value: undefined }),
    unsubscribePush: () => mutate('unsubscribePush', { ok: true, value: undefined }),
  }
  return {
    mutations,
    reads,
    queries: createNotificationsQueries({ gateway, browser }),
    commands: createNotificationsCommands({ gateway, browser }),
  }
}

async function passTime(): Promise<void> {
  await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('#15 対照: 同じ記録器に、command の変更系 7 method が残る', () => {
  test('#15 notifications:ctr-03-a 対照: subscribe と unsubscribe で 7 method が全部記録される', async () => {
    const { commands, mutations } = harness({})

    await commands.subscribe()
    await commands.unsubscribe()

    expect(mutations).toStrictEqual([
      'requestPermission',
      'registerServiceWorker',
      'getVapidPublicKey',
      'subscribe',
      'subscribePush',
      'unsubscribe',
      'unsubscribePush',
    ])
  })
})

const ROUTES: ReadonlyArray<{ readonly state: PushResolveResult; readonly route: string; readonly situation: Situation }> = [
  { state: 'subscribed', route: '許可 default', situation: {} },
  { state: 'subscribed', route: '許可 granted', situation: { permission: 'granted' } },
  { state: 'unsubscribed', route: '許可 default', situation: { existing: 'none' } },
  { state: 'unsubscribed', route: '許可 granted', situation: { permission: 'granted', existing: 'none' } },
  { state: 'unsupported', route: '許可 default', situation: { supported: false } },
  { state: 'unsupported', route: '許可 denied', situation: { supported: false, permission: 'denied' } },
  { state: 'denied', route: '既存購読あり', situation: { permission: 'denied' } },
  { state: 'denied', route: '既存購読なし', situation: { permission: 'denied', existing: 'none' } },
  { state: 'error', route: '購読の取得の reject', situation: { existing: 'reject' } },
  { state: 'error', route: '購読の取得の同期例外', situation: { existing: 'throw' } },
  { state: 'error', route: '対応判定の例外', situation: { supported: 'throw' } },
  { state: 'error', route: '許可の読取りの例外', situation: { permission: 'throw' } },
]

const ENTRIES: ReadonlyArray<{
  readonly entry: string
  readonly call: (queries: NotificationsQueries) => Promise<unknown>
  readonly returned: (state: PushResolveResult) => unknown
}> = [
  { entry: 'resolve', call: (queries) => queries.resolve(), returned: (state) => state },
  {
    entry: 'subscription',
    call: (queries) => queries.subscription(),
    returned: (state) => ({ state, supported: state !== 'unsupported' }),
  },
]

describe('#15 notifications:ctr-03-a query は変更系を呼ばない', () => {
  test.each(ENTRIES.flatMap((entry) => ROUTES.map((route) => ({ ...entry, ...route }))))(
    '#15 notifications:ctr-03-a [表C $entry/$state] $route: 戻りは状態どおりで、変更系 7 method は 0 件',
    async ({ call, returned, state, situation }) => {
      const { queries, mutations } = harness(situation)

      const first = await call(queries)
      await passTime()
      const mutationsAfterFirst = [...mutations]
      const second = await call(queries)
      await passTime()

      expect([first, second]).toStrictEqual([returned(state), returned(state)])
      expect(mutationsAfterFirst).toStrictEqual([])
      expect(mutations).toStrictEqual([])
      expect(vi.getTimerCount()).toBe(0)
    },
  )
})

describe('#16 cq-069 C3 notifications.resolve の判定の順は、非対応、denied、既存購読', () => {
  test.each<{ readonly support: string; readonly permission: NotificationPermission; readonly expected: PushResolveResult }>([
    { support: '対応', permission: 'default', expected: 'subscribed' },
    { support: '対応', permission: 'granted', expected: 'subscribed' },
    { support: '対応', permission: 'denied', expected: 'denied' },
    { support: '非対応', permission: 'default', expected: 'unsupported' },
    { support: '非対応', permission: 'granted', expected: 'unsupported' },
    { support: '非対応', permission: 'denied', expected: 'unsupported' },
  ])('#16 cq-069 C3 [表D notifications.resolve/$support/$permission] $expected', async ({ support, permission, expected }) => {
    const supported = support === '対応'
    const { queries, reads } = harness({ supported, permission })

    await expect(queries.resolve()).resolves.toBe(expected)

    // 読みについて固定するのは「非対応なら許可を読まない」だけ。
    expect(reads.includes('getPermission')).toBe(supported)
  })
})
