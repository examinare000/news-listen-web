// @vitest-environment node
// PushRegistration.resolve の判定の優先順（web-slice-oracle-07 の条件表 #16・表 D。cq-069 C3）。
// 非対応は許可より先に判定する（非対応なら許可を読まない）。denied は既存購読より先に判定する。
// 読みについて固定するのは cq-069 C3 が述べる「非対応なら許可を読まない」だけで、ほかの読みの順と回数は固定しない。
// 全部のマスで既存購読がある状態にして、順が入れ替わると戻りが変わるようにする。
//
// 検出しない形:
// - 3 回目以降の呼出で初めて判定の順が変わる実装（同じ instance で呼ぶのは 2 回）。
// - 対応判定・許可の読取りが例外を投げる環境の順（表 D の外。pushRegistration.test.ts が error を見ている）。
//
// 分類の理由: pushRegistration.ts（APP）と fake の port だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createPushRegistration } from '@/lib/notifications/application/pushRegistration'
import type { NotificationsGateway } from '@/lib/notifications/application/ports'
import { createFakePushBrowserPort } from '../../helpers/fakePushBrowserPort'

const unused = () => Promise.reject(new Error('resolve は gateway を呼ばない'))
const GATEWAY: NotificationsGateway = { getVapidPublicKey: unused, subscribePush: unused, unsubscribePush: unused }

describe('#16 cq-069 C3 resolve の判定の順は、非対応、denied、既存購読', () => {
  test.each<{ readonly support: string; readonly permission: NotificationPermission; readonly expected: string }>([
    { support: '対応', permission: 'default', expected: 'subscribed' },
    { support: '対応', permission: 'granted', expected: 'subscribed' },
    { support: '対応', permission: 'denied', expected: 'denied' },
    { support: '非対応', permission: 'default', expected: 'unsupported' },
    { support: '非対応', permission: 'granted', expected: 'unsupported' },
    { support: '非対応', permission: 'denied', expected: 'unsupported' },
  ])('#16 cq-069 C3 [表D pushRegistration.resolve/$support/$permission] $expected', async ({ support, permission, expected }) => {
    const supported = support === '対応'
    const reads: string[] = []
    const registration = createPushRegistration({
      port: createFakePushBrowserPort({
        isSupported: () => {
          reads.push('isSupported')
          return supported
        },
        getPermission: () => {
          reads.push('getPermission')
          return permission
        },
        getExistingSubscription: () => {
          reads.push('getExistingSubscription')
          return Promise.resolve({ endpoint: 'https://push.example.com/d-4', keys: { p256dh: 'd4', auth: 'w4' } })
        },
      }),
      client: GATEWAY,
    })

    const first = await registration.resolve()
    const second = await registration.resolve()

    expect([first, second]).toStrictEqual([expected, expected])
    expect(reads.includes('getPermission')).toBe(supported)
  })
})
