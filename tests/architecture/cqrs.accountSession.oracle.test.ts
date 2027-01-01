// @vitest-environment node
// 認証 session の query が、どの状態でも変更系を呼ばないことの検査（web-check-07・account:ctr-03-a〜d。web-slice-oracle-03）。
// gateway の全 method・WebAuthn の start*・後始末・回収・通知の解除・写し・速度の消去を 1 つの記録器に残し、
// query 1 回の前後で増えないことを見る。どの fake も記録してから成功を返すので、呼出を握りつぶす実装でも記録に残る。
//
// 分類の理由: port は型だけで、本物の infrastructure を値で import しない（台帳の unit 分類）。
import { describe, expect, test } from 'vitest'
import { createAccountSession } from '@/lib/account/application/accountSession'
import type { AccountSessionDeps } from '@/lib/account/application/accountSession'
import type { AccountGateway, WebAuthnPort } from '@/lib/account/application/ports'
import type { AuthSession } from '@/lib/account/domain/authSession'
import type { Subject } from '@/lib/account/domain/subject'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

type Me = Result<Subject, ApiFailure>
type Account = ReturnType<typeof createAccountSession>
type State = AuthSession['kind']

const USER: Subject = { userId: 'u-1', username: 'alice', displayName: 'Alice', role: 'user' }
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function makeHarness() {
  const log: string[] = []
  const record = <T>(name: string, result: T): T => {
    log.push(name)
    return result
  }
  const done = (): Promise<void> => Promise.resolve()
  const succeed = <T>(name: string, value: T) => record(name, Promise.resolve({ ok: true as const, value }))
  const challenge = { challenge_id: 'c-1', options: {} }
  let me: Me = { ok: true, value: USER }
  const gateway: AccountGateway = {
    getMe: () => record('gateway.getMe', Promise.resolve(me)),
    logout: () => succeed('gateway.logout', undefined),
    login: () => succeed('gateway.login', USER),
    register: () => succeed('gateway.register', USER),
    getPasskeyRegisterOptions: () => succeed('gateway.getPasskeyRegisterOptions', challenge),
    getPasskeyLoginOptions: () => succeed('gateway.getPasskeyLoginOptions', challenge),
    verifyPasskeyRegistration: () => succeed('gateway.verifyPasskeyRegistration', { status: 'ok' }),
    verifyPasskeyLogin: () => succeed('gateway.verifyPasskeyLogin', { token: 't-1', user: USER }),
    updateProfile: () => succeed('gateway.updateProfile', undefined),
    changePassword: () => succeed('gateway.changePassword', undefined),
    deleteAccount: () => succeed('gateway.deleteAccount', undefined),
    deletePasskey: () => succeed('gateway.deletePasskey', undefined),
    revokeSession: () => succeed('gateway.revokeSession', undefined),
    listPasskeys: () => succeed('gateway.listPasskeys', []),
    listSessions: () => succeed('gateway.listSessions', []),
    revokeOtherSessions: () => succeed('gateway.revokeOtherSessions', { revoked: 0 }),
  }
  const webAuthn: WebAuthnPort = {
    startRegistration: () => record('webAuthn.startRegistration', Promise.resolve({})),
    startAuthentication: () => record('webAuthn.startAuthentication', Promise.resolve({})),
    supportsWebAuthn: () => true,
  }
  const deps: AccountSessionDeps = {
    gateway,
    webAuthn,
    cleanupSteps: () =>
      record('cleanupSteps', {
        deleteAudio: () => record('deleteAudio', done()),
        clearServiceWorkerCaches: () => record('clearServiceWorkerCaches', done()),
        clearSubjectSettings: () => record('clearSubjectSettings', undefined),
      }),
    reclaim: {
      positions: () => record('reclaim.positions', undefined),
      audio: () => record('reclaim.audio', done()),
    },
    detachNotifications: () => record('detachNotifications', done()),
    speed: {
      copy: () => record('speed.copy', done()),
      forget: () => record('speed.forget', undefined),
      clearAfterLeave: () => record('speed.clearAfterLeave', undefined),
    },
  }
  const account = createAccountSession(deps)
  account.registerSubjectLeaveStep(() => record('stopPlayback', undefined))
  return {
    account,
    log,
    respondGetMe: (next: Me): void => {
      me = next
    },
  }
}

type Harness = ReturnType<typeof makeHarness>

async function resolveWith(h: Harness, me: Me): Promise<void> {
  h.respondGetMe(me)
  await h.account.resolveSession()
  await flush()
}

const REACH: Readonly<Record<State, (h: Harness) => Promise<void>>> = {
  resolving: () => Promise.resolve(),
  authenticated: (h) => resolveWith(h, { ok: true, value: USER }),
  anonymous: (h) => resolveWith(h, { ok: false, failure: { kind: 'unauthorized' } }),
  unavailable: (h) => resolveWith(h, { ok: false, failure: { kind: 'network' } }),
}

interface Query {
  readonly id: string
  readonly name: string
  /** 記録を控える前の準備をして、測る呼出だけを返す。 */
  readonly arm: (account: Account) => () => void
}

const QUERIES: readonly Query[] = [
  { id: 'account:ctr-03-a', name: 'session()', arm: (account) => () => void account.session() },
  { id: 'account:ctr-03-b', name: 'view()', arm: (account) => () => void account.view() },
  { id: 'account:ctr-03-c', name: 'currentUserId()', arm: (account) => () => void account.currentUserId() },
  { id: 'account:ctr-03-d', name: 'subscribe() の登録', arm: (account) => () => void account.subscribe(() => undefined) },
  { id: 'account:ctr-03-d', name: 'subscribe() の解除の関数', arm: (account) => account.subscribe(() => undefined) },
]

const CASES = (['resolving', 'authenticated', 'anonymous', 'unavailable'] as const).flatMap((state) =>
  QUERIES.map((query) => ({ ...query, state })),
)

/**
 * どの状態の logout() も残す記録。deleteAudio は確定した主体がある logout() だけが呼ぶので、authenticated で足す。
 * speed.clearAfterLeave は認証 session の command が直接は呼ばない（AuthProvider が組み立てる後始末の手順が呼ぶ）ので、
 * ここに「呼ぶ」対照は作れない。
 */
const LOGOUT_RECORDS = [
  'detachNotifications',
  'gateway.logout',
  'speed.forget',
  'cleanupSteps',
  'stopPlayback',
  'clearServiceWorkerCaches',
  'clearSubjectSettings',
]

describe('account:ctr-03-a〜d: 認証 session の query は、どの状態でも変更系を呼ばない', () => {
  test.each(CASES)('$id — $state の $name は記録を増やさない', async ({ state, arm }) => {
    const h = makeHarness()
    await REACH[state](h)
    const query = arm(h.account)
    await flush()
    const before = [...h.log]

    query()
    await flush()

    expect(h.log).toStrictEqual(before)
    expect(h.account.session().kind).toBe(state)

    // 対照: 同じ記録器に、command の logout() は記録を残す。
    await h.account.logout()
    await flush()
    const expected = state === 'authenticated' ? [...LOGOUT_RECORDS, 'deleteAudio'] : LOGOUT_RECORDS
    expect(h.log.slice(before.length)).toEqual(expect.arrayContaining(expected))
  })

  test('account:ctr-03-a〜d — 対照: resolveSession() は取得・写し・回収の記録を残す', async () => {
    const h = makeHarness()

    await h.account.resolveSession()

    expect(h.log).toEqual(['gateway.getMe', 'speed.forget', 'speed.copy', 'reclaim.positions', 'reclaim.audio'])
  })
})
