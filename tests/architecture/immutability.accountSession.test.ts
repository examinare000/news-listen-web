// @vitest-environment node
// 認証 session の現在値の不変性（web-check-06）。session() が返す値は凍結済みで、書き換えようとすると
// strict mode の module では TypeError になり、次の読みは同じ値を返す。
// 本物の infrastructure は import しない（台帳の unit 分類）。
import { describe, expect, test, vi } from 'vitest'
import { createAccountSession } from '@/lib/account/application/accountSession'
import type { AccountSessionDeps } from '@/lib/account/application/accountSession'
import type { AccountGateway } from '@/lib/account/application/ports'
import type { Subject } from '@/lib/account/domain/subject'

const USER: Subject = { username: 'alice', role: 'user', displayName: 'Alice', userId: 'u-1' }
const unused = (): never => {
  throw new Error('この test では使わない')
}

function makeGateway(overrides: Partial<AccountGateway> = {}): AccountGateway {
  return {
    getMe: () => Promise.resolve({ ok: true, value: USER }),
    login: unused,
    register: unused,
    logout: () => Promise.resolve({ ok: true, value: undefined }),
    getPasskeyRegisterOptions: unused,
    getPasskeyLoginOptions: unused,
    verifyPasskeyRegistration: unused,
    verifyPasskeyLogin: unused,
    updateProfile: unused,
    changePassword: unused,
    deleteAccount: unused,
    deletePasskey: unused,
    revokeSession: unused,
    listPasskeys: unused,
    listSessions: unused,
    revokeOtherSessions: unused,
    ...overrides,
  }
}

function makeAccount(overrides: Partial<AccountSessionDeps> = {}) {
  const deps: AccountSessionDeps = {
    gateway: makeGateway(),
    webAuthn: { startRegistration: unused, startAuthentication: unused, supportsWebAuthn: () => true },
    cleanupSteps: () => ({
      deleteAudio: () => Promise.resolve(),
      clearServiceWorkerCaches: () => Promise.resolve(),
      clearSubjectSettings: () => undefined,
    }),
    reclaim: { positions: () => undefined, audio: () => Promise.resolve() },
    detachNotifications: () => Promise.resolve(),
    speed: { copy: vi.fn(() => Promise.resolve()), forget: () => undefined, clearAfterLeave: () => undefined },
    ...overrides,
  }
  return createAccountSession(deps)
}

// logout は後始末の完了を待たないので、1 周まわして lastCleanup に結果が記録されるのを待つ。
async function logoutAndSettle(account: ReturnType<typeof makeAccount>) {
  await account.logout()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

const failingServiceWorkerCleanup = () => ({
  deleteAudio: () => Promise.resolve(),
  clearServiceWorkerCaches: () => Promise.reject(new Error('sw')),
  clearSubjectSettings: () => undefined,
})

describe('web-check-06 session(): 戻り値は凍結済みで、書き換えは TypeError', () => {
  test('生成直後（resolving）の session の property へ代入すると TypeError で、次の session() は同じ値', () => {
    const account = makeAccount()
    const before = account.session()

    expect(() => {
      ;(before as { kind: string }).kind = 'authenticated'
    }).toThrow(TypeError)

    expect(account.session()).toBe(before)
    expect(account.session()).toEqual({ kind: 'resolving' })
  })

  test('resolveSession 後（authenticated）の user.userId と kind へ代入すると TypeError で、次の読みは変わらない', async () => {
    const account = makeAccount()
    await account.resolveSession()
    const session = account.session()
    if (session.kind !== 'authenticated') throw new Error('authenticated になっていない')

    expect(() => {
      ;(session.user as { userId: string | null }).userId = 'u-mallory'
    }).toThrow(TypeError)
    expect(() => {
      ;(session as { kind: string }).kind = 'anonymous'
    }).toThrow(TypeError)

    expect(account.session()).toEqual({ kind: 'authenticated', user: USER })
    expect(account.currentUserId()).toBe('u-1')
  })
})

describe('web-check-06 lastCleanup(): 戻り値は凍結済みで、書き換えは TypeError', () => {
  test('未完了を含む後始末の結果の ok へ代入・incomplete へ push すると TypeError で、次の読みは同じ値', async () => {
    const account = makeAccount({
      initialSession: { kind: 'authenticated', user: USER },
      cleanupSteps: () => ({
        deleteAudio: () => Promise.resolve(),
        clearServiceWorkerCaches: () => Promise.reject(new Error('sw')),
        clearSubjectSettings: () => undefined,
      }),
    })
    await account.logout()
    await new Promise((resolve) => setTimeout(resolve, 0))
    const result = account.lastCleanup()
    if (result === null || result.ok) throw new Error('未完了の結果になっていない')

    expect(() => {
      ;(result as { ok: boolean }).ok = true
    }).toThrow(TypeError)
    expect(() => {
      ;(result.incomplete as string[]).push('audio')
    }).toThrow(TypeError)

    expect(account.lastCleanup()).toEqual({ ok: false, incomplete: ['serviceWorkerCaches'] })
  })
})

describe('web-acceptance-03/finding-01 ctr-02-lastCleanup-b: lastCleanup() は呼ぶたびに新しい凍結済みの object を返す', () => {
  test('ctr-02-lastCleanup-b: 未完了の結果は、2 回の読みが内容は等しく、object も incomplete の配列も別の凍結済みの値', async () => {
    const account = makeAccount({
      initialSession: { kind: 'authenticated', user: USER },
      cleanupSteps: failingServiceWorkerCleanup,
    })
    await logoutAndSettle(account)

    const first = account.lastCleanup()
    const second = account.lastCleanup()

    expect(first).toEqual({ ok: false, incomplete: ['serviceWorkerCaches'] })
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
    if (first === null || first.ok || second === null || second.ok) throw new Error('未完了の結果になっていない')
    expect(second.incomplete).not.toBe(first.incomplete)
    for (const value of [first, first.incomplete, second, second.incomplete]) {
      expect(Object.isFrozen(value)).toBe(true)
    }
  })

  test('ctr-02-lastCleanup-b: 全手順が成功した結果も、2 回の読みは別の凍結済みの object', async () => {
    const account = makeAccount({ initialSession: { kind: 'authenticated', user: USER } })
    await logoutAndSettle(account)

    const first = account.lastCleanup()
    const second = account.lastCleanup()

    expect(first).toEqual({ ok: true })
    expect(second).toEqual({ ok: true })
    expect(second).not.toBe(first)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(second)).toBe(true)
  })

  test('ctr-02-lastCleanup-b: 後始末が 1 回も終わっていなければ、2 回とも null', () => {
    const account = makeAccount()

    expect(account.lastCleanup()).toBeNull()
    expect(account.lastCleanup()).toBeNull()
  })

  test('ctr-02-lastCleanup-a: 全手順が成功した結果は凍結済みで、ok への代入は TypeError', async () => {
    const account = makeAccount({ initialSession: { kind: 'authenticated', user: USER } })
    await logoutAndSettle(account)
    const result = account.lastCleanup()

    expect(Object.isFrozen(result)).toBe(true)
    expect(() => {
      ;(result as { ok: boolean }).ok = false
    }).toThrow(TypeError)

    expect(account.lastCleanup()).toEqual({ ok: true })
  })
})

// web-dec-229: session() は購読の snapshot なので複製しない。その条件として、4 状態すべての値が凍結済みで、
// 状態が変わるまで同じ参照を返すことを固定する（resolving・authenticated は上の 2 件）。
describe('web-dec-229 ctr-02-session-a ctr-02-session-b: session() の anonymous・unavailable も凍結済みの snapshot', () => {
  const gatewayFailingGetMe = (kind: 'unauthorized' | 'network'): AccountGateway =>
    makeGateway({ getMe: () => Promise.resolve({ ok: false, failure: { kind } }) })

  test('ctr-02-session-a: anonymous の session は凍結済みで、kind への代入は TypeError', async () => {
    const account = makeAccount({ gateway: gatewayFailingGetMe('unauthorized') })
    await account.resolveSession()
    const session = account.session()

    expect(session.kind).toBe('anonymous')
    expect(Object.isFrozen(session)).toBe(true)
    expect(() => {
      ;(session as { kind: string }).kind = 'authenticated'
    }).toThrow(TypeError)

    expect(account.session()).toBe(session)
  })

  test('ctr-02-session-a: unavailable の session と failure は凍結済みで、failure.reason への代入は TypeError', async () => {
    const account = makeAccount({ gateway: gatewayFailingGetMe('network') })
    await account.resolveSession()
    const session = account.session()
    if (session.kind !== 'unavailable') throw new Error('unavailable になっていない')

    expect(session).toEqual({ kind: 'unavailable', failure: { reason: 'network' } })
    expect(Object.isFrozen(session)).toBe(true)
    expect(Object.isFrozen(session.failure)).toBe(true)
    expect(() => {
      ;(session.failure as { reason: string }).reason = 'server'
    }).toThrow(TypeError)

    expect(account.session()).toBe(session)
  })

  test.each([
    { next: 'anonymous', failure: 'unauthorized' },
    { next: 'unavailable', failure: 'network' },
  ] as const)(
    'ctr-02-session-b: 状態が変わる前の 2 回は同じ参照で、$next へ変わった後は別の凍結済みの参照',
    async ({ next, failure }) => {
      const account = makeAccount({
        initialSession: { kind: 'authenticated', user: USER },
        gateway: gatewayFailingGetMe(failure),
      })
      const before = account.session()
      expect(account.session()).toBe(before)

      await account.resolveSession()
      const after = account.session()

      expect(after.kind).toBe(next)
      expect(after).not.toBe(before)
      expect(Object.isFrozen(after)).toBe(true)
      expect(account.session()).toBe(after)
    },
  )
})
