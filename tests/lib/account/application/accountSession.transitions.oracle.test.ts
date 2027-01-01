// @vitest-environment node
// web-slice-oracle-14 A: cq-010 C3・account:ctr-02-session-c のうち、accountSession.oracle.test.ts の遷移表に無い
// 3 遷移（anonymous→unavailable、unavailable→authenticated、unavailable→anonymous）を、直接起こせる公開の
// command の全部で見る。状態へも公開の command で到達させる。
// 本番は購読してから読むので、購読者の有無の両方で見る。同じ instance で同じ遷移を 2 周し、前の object の値は
// timer を 1 分ぶん進めた後に比べる。
//
// 検出しない形:
// - 2 つ以上前の状態の object を使い回す形（比べるのは遷移の直前と直後だけ）。
// - 同じ instance の同じ遷移で 3 回目以降にだけ現れる形。
// - 通知（subscribe の listener）の中で読むと古い object が返る形（listener は何もせず、読むのは command の完了後）。
// - 購読者が 2 人以上のときや、購読を解除した後にだけ現れる形。
// - timer で 1 分を超えて遅らせる、または timer ではない遅延（実 I/O など）の後で前の object を書き換える形。
// - 遷移の前に一度も読まれていない query の参照（前を読んでから遷移させる）。
// - unavailable の理由を変えた遷移元・遷移先（network だけを使う）。失敗の起こし方は getMe の Result の失敗だけで、reject は通さない。
// - 利用者を変えた遷移先（ALICE だけ）。
// - 直前に主体が確定していた unavailable から anonymous への遷移（authenticated への遷移は 2 周目が該当する）。
// - 失敗した login 系、並行して走る command が重なる順序。
//
// 分類の理由: port は型だけで、本物の infrastructure を値で import しない（台帳の unit 分類）。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createAccountSession } from '@/lib/account/application/accountSession'
import type { AccountSessionDeps } from '@/lib/account/application/accountSession'
import type { AccountGateway, WebAuthnPort } from '@/lib/account/application/ports'
import type { AuthView } from '@/lib/account/application/readModels'
import type { AuthSession } from '@/lib/account/domain/authSession'
import type { Subject } from '@/lib/account/domain/subject'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

type Me = Result<Subject, ApiFailure>
type Account = ReturnType<typeof createAccountSession>

const ALICE: Subject = Object.freeze({ userId: 'u-1', username: 'alice', displayName: 'Alice', role: 'user' })

const okMe: Me = { ok: true, value: ALICE }
const unused = (): never => {
  throw new Error('この test では使わない')
}

function makeHarness() {
  const respond = { getMe: (): Promise<Me> => Promise.resolve(okMe) }
  const gateway: AccountGateway = {
    getMe: () => respond.getMe(),
    login: () => Promise.resolve(okMe),
    register: () => Promise.resolve(okMe),
    logout: () => Promise.resolve({ ok: true, value: undefined }),
    getPasskeyLoginOptions: () => Promise.resolve({ ok: true, value: { challenge_id: 'c-1', options: {} } }),
    verifyPasskeyLogin: () => Promise.resolve({ ok: true, value: { token: 'unused', user: ALICE } }),
    getPasskeyRegisterOptions: unused,
    verifyPasskeyRegistration: unused,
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
    startAuthentication: () => Promise.resolve({}),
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
  return { account: createAccountSession(deps), respond }
}

type Harness = ReturnType<typeof makeHarness>

async function resolveWith(h: Harness, me: Me): Promise<void> {
  h.respond.getMe = () => Promise.resolve(me)
  await h.account.resolveSession()
}

const resolveUnauthorized = (h: Harness): Promise<void> =>
  resolveWith(h, { ok: false, failure: { kind: 'unauthorized' } })
const resolveNetworkFailure = (h: Harness): Promise<void> =>
  resolveWith(h, { ok: false, failure: { kind: 'network' } })

interface State {
  readonly reach: (h: Harness) => Promise<void>
  readonly session: AuthSession
  readonly view: AuthView
}

const ANONYMOUS: State = {
  reach: resolveUnauthorized,
  session: { kind: 'anonymous' },
  view: { status: 'anonymous', subject: null },
}
const UNAVAILABLE: State = {
  reach: resolveNetworkFailure,
  session: { kind: 'unavailable', failure: { reason: 'network' } },
  view: { status: 'unavailable', subject: null },
}
const AUTHENTICATED: Omit<State, 'reach'> = {
  session: { kind: 'authenticated', user: ALICE },
  view: { status: 'authenticated', subject: { username: 'alice', displayName: 'Alice', role: 'user' } },
}

interface Transition {
  readonly name: string
  readonly from: State
  readonly to: Omit<State, 'reach'>
  readonly act: (h: Harness) => Promise<unknown>
}

const TRANSITIONS: readonly Transition[] = [
  {
    name: 'anonymous → unavailable（resolveSession が network）',
    from: ANONYMOUS,
    to: UNAVAILABLE,
    act: resolveNetworkFailure,
  },
  {
    name: 'unavailable → authenticated（resolveSession の成功）',
    from: UNAVAILABLE,
    to: AUTHENTICATED,
    act: (h) => resolveWith(h, okMe),
  },
  {
    name: 'unavailable → authenticated（login の成功）',
    from: UNAVAILABLE,
    to: AUTHENTICATED,
    act: (h) => h.account.login('alice', 'Passw0rd!x'),
  },
  {
    name: 'unavailable → authenticated（register の成功）',
    from: UNAVAILABLE,
    to: AUTHENTICATED,
    act: (h) => h.account.register({ username: 'alice', password: 'Passw0rd!x' }),
  },
  {
    name: 'unavailable → authenticated（loginWithPasskey の成功）',
    from: UNAVAILABLE,
    to: AUTHENTICATED,
    act: (h) => h.account.loginWithPasskey(),
  },
  {
    name: 'unavailable → anonymous（getMe が unauthorized）',
    from: UNAVAILABLE,
    to: ANONYMOUS,
    act: resolveUnauthorized,
  },
  {
    name: 'unavailable → anonymous（logout）',
    from: UNAVAILABLE,
    to: ANONYMOUS,
    act: (h) => h.account.logout(),
  },
]

// test 名に遷移の名前を切り詰めずに出すため、名前を引数として渡す。
const CASES = TRANSITIONS.flatMap((t) =>
  [false, true].map((subscribed) => [t.name, subscribed ? '購読あり' : '購読なし', t, subscribed] as const),
)

const isDeepFrozen = (value: unknown): boolean =>
  typeof value !== 'object' || value === null || (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen))

/** 遷移の直前に読んだ object と直後の object を比べる。前の値は literal と比べ、書き換える実装を落とす。 */
async function expectReplaced<T>(
  t: Transition,
  subscribed: boolean,
  read: (account: Account) => T,
  expected: { readonly before: T; readonly after: T },
): Promise<void> {
  const h = makeHarness()
  if (subscribed) h.account.subscribe(() => undefined)

  // 2 周目は、遷移先から公開の command で遷移元へ戻して、同じ遷移をもう一度起こす。
  for (const round of ['1 周目', '2 周目']) {
    await t.from.reach(h)
    const before = read(h.account)
    expect(before, round).toStrictEqual(expected.before)

    await t.act(h)
    const after = read(h.account)

    expect(after, round).not.toBe(before)
    expect(after, round).toStrictEqual(expected.after)
    // command の完了より後に予約された書き換えも、走らせてから前の値を見る。
    await vi.advanceTimersByTimeAsync(60_000)
    expect(before, round).toStrictEqual(expected.before)
    expect(isDeepFrozen(before), round).toBe(true)
    expect(isDeepFrozen(after), round).toBe(true)
    // 呼ぶたびに新しい object を返す実装では、上の not.toBe が常に通ってしまう。
    expect(read(h.account), round).toBe(after)
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('W14-A cq-010 C3: 状態が変わると view() は別の object になり、前の object は変わらない', () => {
  test.each(CASES)('W14-A cq-010 C3 — %s（%s）', async (_name, _label, t, subscribed) => {
    await expectReplaced(t, subscribed, (account) => account.view(), { before: t.from.view, after: t.to.view })
  })
})

describe('W14-A account:ctr-02-session-c: 状態が変わると session() は別の object になり、前の object は変わらない', () => {
  test.each(CASES)('W14-A account:ctr-02-session-c — %s（%s）', async (_name, _label, t, subscribed) => {
    await expectReplaced(t, subscribed, (account) => account.session(), { before: t.from.session, after: t.to.session })
  })
})
