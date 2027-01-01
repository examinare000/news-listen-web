// @vitest-environment node
// subscription() の戻りの不変性（web-slice-oracle-07 の条件表 #14。notifications:ctr-02-N-a）。
// subscribed・unsubscribed・unsupported・denied・error のそれぞれを、そこへ至る全部の経路で作り、
// 4 回読んで（続けて 2 回と、同時に 2 回）値の一致・深い凍結・別参照を比べる。
// gateway は呼ばれない fake、browser は fakePushBrowserPort。
//
// 検出しない形:
// - 5 回目以降の呼出から初めて前の参照を使い回す実装（同じ経路で読むのは 4 回）。
// - 経路（許可の値・例外の出どころ）の組のうち、ここに無い組だけで崩れる形。
// - prototype に足した property・getter（own property だけを見る）。
//
// 分類の理由: queries.ts（APP）と fake の port だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createNotificationsQueries } from '@/lib/notifications/application/queries'
import type { NotificationsGateway, PushBrowserPort, PushSubscriptionRecord } from '@/lib/notifications/application/ports'
import type { PushSubscriptionView } from '@/lib/notifications/application/readModels'
import { createFakePushBrowserPort } from '../helpers/fakePushBrowserPort'

/** 凍結されていない object の path。 */
function unfrozenPaths(value: unknown, path = '$'): string[] {
  if (value === null || typeof value !== 'object') return []
  const own = Object.isFrozen(value) ? [] : [path]
  return own.concat(
    Reflect.ownKeys(value).flatMap((key) => unfrozenPaths(Reflect.get(value, key), `${path}.${String(key)}`)),
  )
}

const EXISTING: PushSubscriptionRecord = {
  endpoint: 'https://push.example.com/e-5',
  keys: { p256dh: 'p5', auth: 'a5' },
}

const found = () => Promise.resolve(EXISTING)
const none = () => Promise.resolve(null)

const ROUTES: ReadonlyArray<{
  readonly state: PushSubscriptionView['state']
  readonly route: string
  readonly port: Partial<PushBrowserPort>
}> = [
  { state: 'subscribed', route: '許可 default', port: { getExistingSubscription: found } },
  { state: 'subscribed', route: '許可 granted', port: { getPermission: () => 'granted', getExistingSubscription: found } },
  { state: 'unsubscribed', route: '許可 default', port: { getExistingSubscription: none } },
  { state: 'unsubscribed', route: '許可 granted', port: { getPermission: () => 'granted', getExistingSubscription: none } },
  { state: 'unsupported', route: '許可 default', port: { isSupported: () => false, getExistingSubscription: found } },
  {
    state: 'unsupported',
    route: '許可 denied',
    port: { isSupported: () => false, getPermission: () => 'denied', getExistingSubscription: found },
  },
  { state: 'denied', route: '既存購読あり', port: { getPermission: () => 'denied', getExistingSubscription: found } },
  { state: 'denied', route: '既存購読なし', port: { getPermission: () => 'denied', getExistingSubscription: none } },
  {
    state: 'error',
    route: '購読の取得の reject',
    port: { getExistingSubscription: () => Promise.reject(new Error('lookup')) },
  },
  {
    state: 'error',
    route: '購読の取得の同期例外',
    port: {
      getExistingSubscription: () => {
        throw new Error('lookup sync')
      },
    },
  },
  {
    state: 'error',
    route: '対応判定の例外',
    port: {
      isSupported: () => {
        throw new TypeError('support')
      },
    },
  },
  {
    state: 'error',
    route: '許可の読取りの例外',
    port: {
      getPermission: () => {
        throw new ReferenceError('permission')
      },
    },
  },
]

function queriesWith(port: PushBrowserPort) {
  const unused = () => Promise.reject(new Error('query は gateway を呼ばない'))
  const gateway: NotificationsGateway = { getVapidPublicKey: unused, subscribePush: unused, unsubscribePush: unused }
  return createNotificationsQueries({ gateway, browser: port })
}

const viewOf = (state: PushSubscriptionView['state']) => ({ state, supported: state !== 'unsupported' })

describe('#14 判定の対照', () => {
  test('凍結の判定は、外側と入れ子の未凍結を拾う', () => {
    expect(unfrozenPaths({ state: 'denied' })).toStrictEqual(['$'])
    expect(unfrozenPaths(Object.freeze({ inner: {} }))).toStrictEqual(['$.inner'])
    expect(unfrozenPaths(Object.freeze({ state: 'denied' }))).toStrictEqual([])
  })
})

describe('#14 notifications:ctr-02-N-a subscription は呼ぶたびに別の凍結済みの view', () => {
  test.each(ROUTES)(
    '#14 notifications:ctr-02-N-a [表C subscription/$state] $route: 4 回の読みは値が同じで、凍結され、別の object',
    async ({ state, port }) => {
      const queries = queriesWith(createFakePushBrowserPort(port))

      const first = await queries.subscription()
      const second = await queries.subscription()
      const concurrent = await Promise.all([queries.subscription(), queries.subscription()])
      const reads = [first, second, ...concurrent]

      expect(reads).toStrictEqual([viewOf(state), viewOf(state), viewOf(state), viewOf(state)])
      expect(reads.flatMap((read) => unfrozenPaths(read))).toStrictEqual([])
      expect(new Set(reads).size).toBe(4)
    },
  )

  test('#14 notifications:ctr-02-N-a 状態が移って元へ戻っても、戻りは前に返した view と別の object', async () => {
    let supported = true
    let permission: NotificationPermission = 'default'
    let existing: () => Promise<PushSubscriptionRecord | null> = found
    const queries = queriesWith(
      createFakePushBrowserPort({
        isSupported: () => supported,
        getPermission: () => permission,
        getExistingSubscription: () => existing(),
      }),
    )
    const steps: ReadonlyArray<[PushSubscriptionView['state'], () => void]> = [
      ['subscribed', () => {}],
      ['unsubscribed', () => (existing = none)],
      ['denied', () => (permission = 'denied')],
      ['unsupported', () => (supported = false)],
      [
        'error',
        () => {
          supported = true
          permission = 'default'
          existing = () => Promise.reject(new Error('lookup'))
        },
      ],
    ]
    const views: PushSubscriptionView[] = []
    for (let round = 0; round < 2; round += 1) {
      supported = true
      permission = 'default'
      existing = found
      for (const [, move] of steps) {
        move()
        views.push(await queries.subscription())
      }
    }

    const expected = steps.map(([state]) => viewOf(state))
    expect(views).toStrictEqual([...expected, ...expected])
    expect(new Set(views).size).toBe(views.length)
    expect(views.flatMap((view) => unfrozenPaths(view))).toStrictEqual([])
  })
})
