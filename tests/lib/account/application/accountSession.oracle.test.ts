// @vitest-environment node
// 認証 session の公開 query（session・view）の値と参照の検査（cq-006・cq-010・account:ctr-02。web-slice-oracle-03）。
// 状態へは公開の command で到達させる。テスト専用の initialSession は使わない。
// 同じ利用者を再解決した前後の参照は、期待値が未確定なので assert しない（order「本 order で扱わないマス」）。
//
// 分類の理由: port は型だけで、本物の infrastructure を値で import しない（台帳の unit 分類）。
import { describe, expect, test } from 'vitest'
import { createAccountSession } from '@/lib/account/application/accountSession'
import type { AccountSessionDeps } from '@/lib/account/application/accountSession'
import type { AccountGateway, WebAuthnPort } from '@/lib/account/application/ports'
import type { AuthView } from '@/lib/account/application/readModels'
import type { AuthSession } from '@/lib/account/domain/authSession'
import type { Subject } from '@/lib/account/domain/subject'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

// ---------------------------------------------------------------------------
// fake と helper
// ---------------------------------------------------------------------------
type Me = Result<Subject, ApiFailure>
type Account = ReturnType<typeof createAccountSession>
type State = AuthSession['kind']

const ALICE: Subject = Object.freeze({ userId: 'u-1', username: 'alice', displayName: 'Alice', role: 'user' })
const BOB: Subject = Object.freeze({ userId: 'u-2', username: 'bob', displayName: 'Bob', role: 'admin' })

const okMe = (user: Subject): Me => ({ ok: true, value: user })
const failedMe = (failure: ApiFailure): Me => ({ ok: false, failure })
const unused = (): never => {
  throw new Error('この test では使わない')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function makeHarness() {
  let getMeCalls = 0
  const respond = {
    getMe: (): Promise<Me> => Promise.resolve(okMe(ALICE)),
    login: (): Promise<Me> => Promise.resolve(okMe(ALICE)),
  }
  const gateway: AccountGateway = {
    getMe: () => {
      getMeCalls += 1
      return respond.getMe()
    },
    login: () => respond.login(),
    logout: () => Promise.resolve({ ok: true, value: undefined }),
    register: unused,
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
  }
  const webAuthn: WebAuthnPort = {
    startRegistration: unused,
    startAuthentication: unused,
    supportsWebAuthn: () => true,
  }
  const deps: AccountSessionDeps = {
    gateway,
    webAuthn,
    cleanupSteps: () => ({
      deleteAudio: () => Promise.resolve(),
      clearServiceWorkerCaches: () => Promise.resolve(),
      clearSubjectSettings: () => undefined,
    }),
    reclaim: { positions: () => undefined, audio: () => Promise.resolve() },
    detachNotifications: () => Promise.resolve(),
    speed: { copy: () => Promise.resolve(), forget: () => undefined, clearAfterLeave: () => undefined },
  }
  return { account: createAccountSession(deps), respond, getMeCalls: () => getMeCalls }
}

type Harness = ReturnType<typeof makeHarness>

async function resolveWith(h: Harness, me: Me): Promise<void> {
  h.respond.getMe = () => Promise.resolve(me)
  await h.account.resolveSession()
}

async function loginAs(h: Harness, user: Subject): Promise<void> {
  h.respond.login = () => Promise.resolve(okMe(user))
  await h.account.login(user.username, 'Passw0rd!x')
}

/** 作りたての harness を、公開の command だけで指定の状態にする。 */
const REACH: Readonly<Record<State, (h: Harness) => Promise<void>>> = {
  resolving: () => Promise.resolve(),
  authenticated: (h) => resolveWith(h, okMe(ALICE)),
  anonymous: (h) => resolveWith(h, failedMe({ kind: 'unauthorized' })),
  unavailable: (h) => resolveWith(h, failedMe({ kind: 'network' })),
}

async function reach(state: State): Promise<Harness> {
  const h = makeHarness()
  await REACH[state](h)
  expect(h.account.session().kind).toBe(state)
  return h
}

const STATES: readonly State[] = ['resolving', 'authenticated', 'anonymous', 'unavailable']

// ---------------------------------------------------------------------------
// 表 A: retry
// ---------------------------------------------------------------------------
describe('cq-006 C3: retry はどの状態で呼んでも resolving を経て解決し、anonymous を通らない', () => {
  test.each(STATES)('cq-006 C3 — %s で retry() を呼ぶ', async (from) => {
    const h = makeHarness()
    const gate = deferred<Me>()
    let first: Promise<unknown> = Promise.resolve()
    if (from === 'resolving') {
      // 1 回目の取得を保留中にして、retry() を 2 回目の取得にする。
      h.respond.getMe = () => gate.promise
      first = h.account.resolveSession()
    } else {
      await REACH[from](h)
    }
    expect(h.account.session().kind).toBe(from)
    const seen: string[] = []
    h.account.subscribe(() => seen.push(h.account.session().kind, h.account.view().status))
    h.respond.getMe = () => gate.promise
    const getMeBefore = h.getMeCalls()

    const retried = h.account.retry()

    expect(h.getMeCalls()).toBe(getMeBefore + 1)
    expect(h.account.session().kind).toBe('resolving')
    expect(h.account.view().status).toBe('resolving')
    // 呼出で通知するかは問わない（同じ resolving のままなら通知しなくてもよい）。通知したなら値は resolving。
    expect(seen.filter((kind) => kind !== 'resolving')).toEqual([])

    gate.resolve(okMe(ALICE))
    await Promise.all([first, retried])

    expect(h.account.session().kind).toBe('authenticated')
    expect(h.account.view().status).toBe('authenticated')
    expect(seen).toContain('authenticated')
    expect(seen).not.toContain('anonymous')

    // 対照: 同じ記録は、anonymous へ移れば anonymous を受け取る。
    await h.account.logout()
    expect(seen).toContain('anonymous')
  })
})

// ---------------------------------------------------------------------------
// 表 B: view の値と、同じ状態の間の参照
// ---------------------------------------------------------------------------
const VIEWS: Readonly<Record<State, AuthView>> = {
  resolving: { status: 'resolving', subject: null },
  authenticated: { status: 'authenticated', subject: { username: 'alice', displayName: 'Alice', role: 'user' } },
  anonymous: { status: 'anonymous', subject: null },
  unavailable: { status: 'unavailable', subject: null },
}

describe('cq-010 C1: 公開 view() の値とキー', () => {
  test.each(STATES)('cq-010 C1 — %s の view() は status と subject だけを持つ', async (state) => {
    const h = await reach(state)

    const view = h.account.view()

    expect(view).toStrictEqual(VIEWS[state])
    if (state === 'authenticated') {
      expect(Object.keys(view.subject ?? {}).sort()).toEqual(['displayName', 'role', 'username'])
    }
  })
})

describe('cq-010 C2: 状態が同じ間の view() は、凍結済みの同じ object', () => {
  test.each(STATES)('cq-010 C2・account:ctr-02-view-a — %s の view() を 3 回読む', async (state) => {
    const h = await reach(state)

    const first = h.account.view()
    const second = h.account.view()
    const third = h.account.view()

    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(Object.isFrozen(first)).toBe(true)
    // null は isFrozen が真。authenticated の subject だけがここで効く。
    expect(Object.isFrozen(first.subject)).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// 表 C: 状態が変わる遷移
// ---------------------------------------------------------------------------
const authenticatedSession = (user: Subject): AuthSession => ({ kind: 'authenticated', user })
const unavailableSession = (reason: 'network' | 'server'): AuthSession => ({
  kind: 'unavailable',
  failure: { reason },
})
const RESOLVING: AuthSession = { kind: 'resolving' }
const ANONYMOUS: AuthSession = { kind: 'anonymous' }

/** 取得を保留したまま retry() を呼ぶ。呼出の直後は resolving。 */
function retryAndHold(h: Harness): void {
  h.respond.getMe = () => new Promise<Me>(() => undefined)
  void h.account.retry()
}

interface Transition {
  readonly name: string
  readonly from: State
  readonly act: (h: Harness) => void | Promise<void>
  readonly session: AuthSession
  readonly view: AuthView
}

const TRANSITIONS: readonly Transition[] = [
  {
    name: 'resolving → authenticated（resolveSession の成功）',
    from: 'resolving',
    act: (h) => resolveWith(h, okMe(ALICE)),
    session: authenticatedSession(ALICE),
    view: VIEWS.authenticated,
  },
  {
    name: 'resolving → anonymous（getMe が unauthorized）',
    from: 'resolving',
    act: (h) => resolveWith(h, failedMe({ kind: 'unauthorized' })),
    session: ANONYMOUS,
    view: VIEWS.anonymous,
  },
  {
    name: 'resolving → unavailable（getMe が network）',
    from: 'resolving',
    act: (h) => resolveWith(h, failedMe({ kind: 'network' })),
    session: unavailableSession('network'),
    view: VIEWS.unavailable,
  },
  { name: 'anonymous → resolving（retry）', from: 'anonymous', act: retryAndHold, session: RESOLVING, view: VIEWS.resolving },
  { name: 'unavailable → resolving（retry）', from: 'unavailable', act: retryAndHold, session: RESOLVING, view: VIEWS.resolving },
  { name: 'authenticated → resolving（retry）', from: 'authenticated', act: retryAndHold, session: RESOLVING, view: VIEWS.resolving },
  {
    name: 'anonymous → authenticated（login の成功）',
    from: 'anonymous',
    act: (h) => loginAs(h, ALICE),
    session: authenticatedSession(ALICE),
    view: VIEWS.authenticated,
  },
  {
    name: 'authenticated(A) → authenticated(B)（別の利用者の login）',
    from: 'authenticated',
    act: (h) => loginAs(h, BOB),
    session: authenticatedSession(BOB),
    view: { status: 'authenticated', subject: { username: 'bob', displayName: 'Bob', role: 'admin' } },
  },
  {
    name: 'authenticated → anonymous（logout）',
    from: 'authenticated',
    act: (h) => h.account.logout(),
    session: ANONYMOUS,
    view: VIEWS.anonymous,
  },
  {
    name: 'authenticated → anonymous（expire）',
    from: 'authenticated',
    act: (h) => h.account.expire(),
    session: ANONYMOUS,
    view: VIEWS.anonymous,
  },
  {
    name: 'authenticated → anonymous（resolveSession の 401）',
    from: 'authenticated',
    act: (h) => resolveWith(h, failedMe({ kind: 'unauthorized' })),
    session: ANONYMOUS,
    view: VIEWS.anonymous,
  },
  {
    name: 'authenticated → unavailable（resolveSession が network）',
    from: 'authenticated',
    act: (h) => resolveWith(h, failedMe({ kind: 'network' })),
    session: unavailableSession('network'),
    view: VIEWS.unavailable,
  },
  {
    name: 'unavailable(network) → unavailable(server)（別の理由の失敗）',
    from: 'unavailable',
    act: (h) => resolveWith(h, failedMe({ kind: 'server', status: 503 })),
    session: unavailableSession('server'),
    view: VIEWS.unavailable,
  },
]

// test 名に遷移の名前を切り詰めずに出すため、名前を引数として渡す。
const NAMED_TRANSITIONS = TRANSITIONS.map((t) => [t.name, t] as const)

const isDeepFrozen = (value: unknown): boolean =>
  typeof value !== 'object' || value === null || (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen))

/**
 * 遷移の前後で公開 query を比べる。前の object は遷移後も同じ値を持つ（中身を書き換える wrapper を落とす）。
 * 戻り値は遷移後の object。
 */
async function expectReplaced<T>(t: Transition, read: (account: Account) => T, expected: T): Promise<T> {
  const h = await reach(t.from)
  const before = read(h.account)
  const beforeValue = structuredClone(before)

  await t.act(h)
  const after = read(h.account)

  expect(after).not.toBe(before)
  expect(before).toStrictEqual(beforeValue)
  expect(after).toStrictEqual(expected)
  expect(read(h.account)).toBe(after)
  return after
}

describe('cq-010 C3: 状態が変わると view() は別の object になり、前の object は変わらない', () => {
  test.each(NAMED_TRANSITIONS)('cq-010 C3 — %s', async (_name, t) => {
    await expectReplaced(t, (account) => account.view(), t.view)
  })
})

describe('account:ctr-02-session-c: 状態が変わると session() は別の凍結済み object になり、前の object は変わらない', () => {
  test.each(NAMED_TRANSITIONS)('account:ctr-02-session-c — %s', async (_name, t) => {
    const after = await expectReplaced(t, (account) => account.session(), t.session)

    expect(isDeepFrozen(after)).toBe(true)
  })
})
