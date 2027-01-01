// @vitest-environment node
// 公開 subscribe・reregister の最終段（web-slice-oracle-07 の条件表 #12・#13。cq-065 C1・C3、cq-067 C3）。
// #12: サーバ登録が成功の Result のときだけ 'subscribed'。失敗の Result と reject は 'error'。
// #13: 再送は、成功・失敗 Result・reject のどれでも undefined で解決し、送信は呼出 1 回につき 1 回、予約タイマーは 0。
//      失敗 Result のときも、現物は再送を予約しない（reject と同じく「予約なし」に固定する）。
// gateway は手書きの fake、browser は fakePushBrowserPort。
//
// 検出しない形:
// - タイマー・microtask を使わず、別の event（online・visibilitychange など）を待って再送する実装。
// - 失敗を覚えて、次の呼出より後（2 回以上後）で初めて追加の送信をする実装。
// - 同時に走る reregister の間の扱い（送信中にもう 1 回呼んだ場合。cq-067 C4 の側で、この slice の行に無い）。
// - reregister の「失敗を成功扱いにする」形は、戻りが void で状態も持たないので、観測できる差が無い。
// - 失敗の Result の field（status・scope・reason など）の値で分ける形のうち、ここで流す 1 つの値に当たらないもの。
//
// 分類の理由: commands.ts（APP）と fake の port だけを値で import する unit。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createNotificationsCommands } from '@/lib/notifications/application/commands'
import type { NotificationsGateway, PushBrowserPort, PushSubscriptionRecord } from '@/lib/notifications/application/ports'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'
import { createFakePushBrowserPort } from '../../../helpers/fakePushBrowserPort'

const EXISTING: PushSubscriptionRecord = {
  endpoint: 'https://push.example.com/held-7',
  keys: { p256dh: 'held-p256dh', auth: 'held-auth' },
}
const FRESH: PushSubscriptionRecord = {
  endpoint: 'https://push.example.com/new-3',
  keys: { p256dh: 'new-p256dh', auth: 'new-auth' },
}

type Send = () => Promise<Result<void, ApiFailure>>

const succeed: Send = () => Promise.resolve({ ok: true, value: undefined })
const failWith =
  (failure: ApiFailure): Send =>
  () =>
    Promise.resolve({ ok: false, failure })
const rejectWith =
  (reason: Error): Send =>
  () =>
    Promise.reject(reason)

// ApiFailure の種類が増えたら、ここが型エラーになる。
const EVERY_FAILURE: { readonly [K in ApiFailure['kind']]: Extract<ApiFailure, { readonly kind: K }> } = {
  network: { kind: 'network' },
  timeout: { kind: 'timeout' },
  unauthorized: { kind: 'unauthorized' },
  forbidden: { kind: 'forbidden' },
  not_found: { kind: 'not_found', subject: 'subscription' },
  conflict: { kind: 'conflict' },
  rate_limited: { kind: 'rate_limited', retryAfterSeconds: 60, scope: 'daily', detail: 'busy' },
  validation: { kind: 'validation', detail: 'bad endpoint', reason: 'rule' },
  server: { kind: 'server', status: 500 },
  unknown: { kind: 'unknown', status: 418 },
}

const FAILING: ReadonlyArray<{ readonly name: string; readonly send: Send }> = [
  ...Object.values(EVERY_FAILURE).map((failure) => ({ name: `失敗 Result ${failure.kind}`, send: failWith(failure) })),
  { name: 'reject Error', send: rejectWith(new Error('offline')) },
  { name: 'reject TypeError', send: rejectWith(new TypeError('failed to fetch')) },
  { name: 'reject AbortError', send: rejectWith(new DOMException('aborted', 'AbortError')) },
]

/** subscribePush は呼ばれた順に sends を使い、尽きたら成功する。 */
function harness(sends: ReadonlyArray<Send> = [], port: Partial<PushBrowserPort> = {}) {
  const sent: PushSubscriptionRecord[] = []
  const gateway: NotificationsGateway = {
    getVapidPublicKey: () => Promise.resolve({ ok: true, value: { applicationServerKey: new Uint8Array([9, 4]) } }),
    subscribePush: (record) => {
      const send = sends[sent.length] ?? succeed
      sent.push(record)
      return send()
    },
    unsubscribePush: () => Promise.reject(new Error('使わない')),
  }
  const browser = createFakePushBrowserPort({ subscribe: () => Promise.resolve(FRESH), ...port })
  return { sent, commands: createNotificationsCommands({ gateway, browser }) }
}

function deferredSend() {
  let resolve: (value: Result<void, ApiFailure>) => void = () => {}
  let reject: (reason: Error) => void = () => {}
  const promise = new Promise<Result<void, ApiFailure>>((done, fail) => {
    resolve = done
    reject = fail
  })
  return {
    send: () => promise,
    settle(outcome: '成功' | '失敗 Result' | 'reject') {
      if (outcome === '成功') resolve({ ok: true, value: undefined })
      else if (outcome === '失敗 Result') resolve({ ok: false, failure: EVERY_FAILURE.rate_limited })
      else reject(new Error('rejected later'))
    },
  }
}

/** 予約された後続があれば走らせる。 */
async function passTime(): Promise<void> {
  await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('#12 cq-065 C1・C3 subscribe はサーバ登録が成功したときだけ subscribed', () => {
  test.each([
    { cell: '最終段が成功', send: succeed, expected: 'subscribed' },
    ...FAILING.map(({ name, send }) => ({
      cell: `最終段が${name}`,
      send,
      expected: 'error',
    })),
  ])('#12 cq-065 C1・C3 [表C subscribe/$cell] 戻りは $expected で、送信は 1 回、予約は 0', async ({ send, expected }) => {
    const { commands, sent } = harness([send])

    await expect(commands.subscribe()).resolves.toBe(expected)
    const sentAtSettle = [...sent]
    const timersAtSettle = vi.getTimerCount()
    await passTime()

    expect(sentAtSettle).toStrictEqual([FRESH])
    expect(timersAtSettle).toBe(0)
    expect(sent).toStrictEqual([FRESH])
  })

  // 端末の subscribe は、購読が既にあれば同じ record を返す。どちらを送っても送信の中身は変わらない。
  test.each([
    { cell: '最終段が成功', send: succeed, expected: 'subscribed' },
    ...FAILING.map(({ name, send }) => ({
      cell: `最終段が${name}`,
      send,
      expected: 'error',
    })),
  ])('#12 cq-065 C1・C3 [表C subscribe/$cell] 端末に購読がある: 戻りは $expected で、送信は 1 回、予約は 0', async ({ send, expected }) => {
    const { commands, sent } = harness([send], {
      getPermission: () => 'granted',
      getExistingSubscription: () => Promise.resolve(EXISTING),
      subscribe: () => Promise.resolve(EXISTING),
    })

    await expect(commands.subscribe()).resolves.toBe(expected)
    const sentAtSettle = [...sent]
    const timersAtSettle = vi.getTimerCount()
    await passTime()

    expect(sentAtSettle).toStrictEqual([EXISTING])
    expect(timersAtSettle).toBe(0)
    expect(sent).toStrictEqual([EXISTING])
  })

  test('#12 cq-065 C1・C3 登録に失敗して端末の購読だけが残った後の再試行でも、戻りはその回の最終段で決まる', async () => {
    let held: PushSubscriptionRecord | null = null
    const sends = [
      rejectWith(new Error('first')),
      failWith(EVERY_FAILURE.conflict),
      succeed,
      failWith(EVERY_FAILURE.server),
      rejectWith(new TypeError('again')),
      succeed,
    ]
    const { commands, sent } = harness(sends, {
      getExistingSubscription: () => Promise.resolve(held),
      subscribe: () => {
        held = EXISTING
        return Promise.resolve(EXISTING)
      },
    })
    const results: string[] = []

    for (let attempt = 0; attempt < sends.length; attempt += 1) results.push(await commands.subscribe())
    await passTime()

    expect(results).toStrictEqual(['error', 'error', 'subscribed', 'error', 'error', 'subscribed'])
    expect(sent).toHaveLength(sends.length)
  })

  test('#12 cq-065 C1・C3 失敗の後の再試行・成功の後の失敗でも、戻りはその回の最終段で決まる', async () => {
    const sends = [
      rejectWith(new Error('first')),
      failWith(EVERY_FAILURE.rate_limited),
      succeed,
      rejectWith(new Error('again')),
      failWith(EVERY_FAILURE.server),
      succeed,
    ]
    const { commands, sent } = harness(sends)
    const results: string[] = []

    for (let attempt = 0; attempt < sends.length; attempt += 1) results.push(await commands.subscribe())
    await passTime()

    expect(results).toStrictEqual(['error', 'error', 'subscribed', 'error', 'error', 'subscribed'])
    expect(sent).toHaveLength(sends.length)
  })

  test.each(
    (
      [
        { first: '成功', second: 'reject', expected: ['subscribed', 'error'] },
        { first: 'reject', second: '成功', expected: ['error', 'subscribed'] },
        { first: '成功', second: '失敗 Result', expected: ['subscribed', 'error'] },
        { first: '失敗 Result', second: '成功', expected: ['error', 'subscribed'] },
      ] as const
    ).flatMap((entry) => (['後の回', '同じ回'] as const).map((turn) => ({ ...entry, turn }))),
  )('#12 cq-065 C1 サーバ登録を待つ 2 回の subscribe（1 回目は $first 、2 回目は $second 、1 回目の決着は $turn ）は、決着まで返らず、各自の結果を返す', async ({ first, second, turn, expected }) => {
    const sends = [deferredSend(), deferredSend()]
    const { commands, sent } = harness(sends.map(({ send }) => send))
    const settled: string[] = []
    const track = async () => {
      const result = await commands.subscribe()
      settled.push(result)
      return result
    }
    const pending = [track(), track()]
    await passTime()
    expect(sent).toHaveLength(2)
    expect(settled).toStrictEqual([])

    // 後に送った方から先に決着させる。
    sends[1].settle(second)
    if (turn === '後の回') await passTime()
    sends[0].settle(first)

    await expect(Promise.all(pending)).resolves.toStrictEqual(expected)
    await passTime()
    expect(sent).toHaveLength(2)
  })
})

describe('#13 cq-067 C3 reregister は失敗を伝えず、再送を予約しない', () => {
  const PERMISSIONS = ['default', 'granted'] as const

  test.each(
    PERMISSIONS.flatMap((permission) =>
      [
        { cell: '最終段が成功（対照）', send: succeed },
        ...FAILING.map(({ name, send }) => ({
          cell: `最終段が${name}`,
          send,
        })),
      ].map((entry) => ({ ...entry, permission })),
    ),
  )('#13 cq-067 C3 [表C reregister/$cell] 許可 $permission: undefined で解決し、送信 1 回、予約 0、時間を進めても再送なし', async ({ send, permission }) => {
    const { commands, sent } = harness([send], {
      getPermission: () => permission,
      getExistingSubscription: () => Promise.resolve(EXISTING),
    })

    await expect(commands.reregister()).resolves.toBeUndefined()
    const sentAtSettle = [...sent]
    const timersAtSettle = vi.getTimerCount()
    await passTime()
    const sentAfterWait = [...sent]
    // 次の呼出でも、前の失敗の分を追加で送らない。
    await expect(commands.reregister()).resolves.toBeUndefined()
    await passTime()

    expect(sentAtSettle).toStrictEqual([EXISTING])
    expect(timersAtSettle).toBe(0)
    expect(sentAfterWait).toStrictEqual([EXISTING])
    expect(sent).toStrictEqual([EXISTING, EXISTING])
    expect(vi.getTimerCount()).toBe(0)
  })

  test('#13 cq-067 C3 送信を待つ間は解決せず、reject が後から届いても undefined で、予約 0・再送なし', async () => {
    const held = deferredSend()
    const { commands, sent } = harness([held.send], { getExistingSubscription: () => Promise.resolve(EXISTING) })
    let settled = false

    const pending = commands.reregister().then((value) => {
      settled = true
      return value
    })
    await passTime()
    expect(sent).toStrictEqual([EXISTING])
    expect(settled).toBe(false)
    held.settle('reject')

    await expect(pending).resolves.toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
    await passTime()
    expect(sent).toStrictEqual([EXISTING])
  })

  test('#13 cq-067 C3 対照: 購読の取得の reject でも undefined で解決し、送信 0 回、予約 0。次の呼出の送信は 1 回', async () => {
    const lookups = [Promise.reject<PushSubscriptionRecord>(new Error('lookup'))]
    lookups[0].catch(() => {})
    const { commands, sent } = harness([], {
      getExistingSubscription: () => lookups.shift() ?? Promise.resolve(EXISTING),
    })

    await expect(commands.reregister()).resolves.toBeUndefined()
    const timersAtSettle = vi.getTimerCount()
    await passTime()
    const sentAfterFailure = [...sent]
    await expect(commands.reregister()).resolves.toBeUndefined()
    await passTime()

    expect(timersAtSettle).toBe(0)
    expect(sentAfterFailure).toStrictEqual([])
    expect(sent).toStrictEqual([EXISTING])
    expect(vi.getTimerCount()).toBe(0)
  })
})
