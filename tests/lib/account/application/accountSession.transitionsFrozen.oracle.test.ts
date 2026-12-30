// @vitest-environment node
// W15-E account:ctr-02-session-a-<状態>・account:ctr-02-view-a: accountSession.transitions.oracle.test.ts と同じ 3 遷移
// （anonymous→unavailable、unavailable→authenticated、unavailable→anonymous。入口も同じ）で、遷移の後に返る
// session() と view() が、その状態の形で、凍結されていることを見る。
// あちらは「前と別の object」を先に見るので、同じ object を使い回す実装では凍結の検査に届かない。
// こちらは参照を比べず、状態ごとに 1 test に分けて、ある状態の失敗が別の状態の検査を隠さないようにする。
// 値は返った時点で見る（後で書き換わる object を、書き換え後の形で判定しないため）。
// 「遷移の後」には、遷移元へ公開の command で到達した直後の読みも含む（2 周目は遷移先から戻る遷移になる）。
//
// 検出しない形:
// - 凍結されていれば、同じ object の使い回し・前の object の書き換え（別の file の not.toBe の担当）。
// - resolving の session() と view()（3 遷移に現れない）。
// - 同じ instance の同じ遷移で 3 回目以降にだけ現れる形。
// - 通知（subscribe の listener）の中で読むときだけ現れる形。読むのは command の完了後。
// - command の完了より後（timer など）で凍結でない object に差し替わる形。
// - 購読者が 2 人以上のときや、購読を解除した後にだけ現れる形。
// - 遷移元へ到達する前、遷移の前に一度も読まない場合にだけ現れる形。
// - unavailable の理由を変えた形（network だけ）、利用者を変えた形（ALICE だけ）、失敗した login 系、並行する command。
// - prototype に足した property・getter、列挙できない項目の未凍結（Object.values の範囲だけを辿る）。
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
  readonly session: AuthSession
  readonly view: AuthView
}

const ANONYMOUS: State = {
  session: { kind: 'anonymous' },
  view: { status: 'anonymous', subject: null },
}
const UNAVAILABLE: State = {
  session: { kind: 'unavailable', failure: { reason: 'network' } },
  view: { status: 'unavailable', subject: null },
}
const AUTHENTICATED: State = {
  session: { kind: 'authenticated', user: ALICE },
  view: { status: 'authenticated', subject: { username: 'alice', displayName: 'Alice', role: 'user' } },
}

interface Transition {
  readonly name: string
  readonly from: State
  readonly reach: (h: Harness) => Promise<void>
  readonly to: State
  readonly act: (h: Harness) => Promise<unknown>
}

const fromAnonymous = { from: ANONYMOUS, reach: resolveUnauthorized }
const fromUnavailable = { from: UNAVAILABLE, reach: resolveNetworkFailure }

const TRANSITIONS: readonly Transition[] = [
  {
    name: 'anonymous → unavailable（resolveSession が network）',
    ...fromAnonymous,
    to: UNAVAILABLE,
    act: resolveNetworkFailure,
  },
  {
    name: 'unavailable → authenticated（resolveSession の成功）',
    ...fromUnavailable,
    to: AUTHENTICATED,
    act: (h) => resolveWith(h, okMe),
  },
  {
    name: 'unavailable → authenticated（login の成功）',
    ...fromUnavailable,
    to: AUTHENTICATED,
    act: (h) => h.account.login('alice', 'Passw0rd!x'),
  },
  {
    name: 'unavailable → authenticated（register の成功）',
    ...fromUnavailable,
    to: AUTHENTICATED,
    act: (h) => h.account.register({ username: 'alice', password: 'Passw0rd!x' }),
  },
  {
    name: 'unavailable → authenticated（loginWithPasskey の成功）',
    ...fromUnavailable,
    to: AUTHENTICATED,
    act: (h) => h.account.loginWithPasskey(),
  },
  {
    name: 'unavailable → anonymous（getMe が unauthorized）',
    ...fromUnavailable,
    to: ANONYMOUS,
    act: resolveUnauthorized,
  },
  {
    name: 'unavailable → anonymous（logout）',
    ...fromUnavailable,
    to: ANONYMOUS,
    act: (h) => h.account.logout(),
  },
]

// 遷移元と遷移先の状態ごとに 1 case。test 名に条件と遷移を切り詰めずに出すため、名前は引数として渡す。
const CASES = TRANSITIONS.flatMap((t) =>
  [t.from, t.to].flatMap((state) =>
    [false, true].map(
      (subscribed) => [state.session.kind, t.name, subscribed ? '購読あり' : '購読なし', t, state, subscribed] as const,
    ),
  ),
)

const isDeepFrozen = (value: unknown): boolean =>
  typeof value !== 'object' || value === null || (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen))

/** 遷移を 2 周起こし、target の状態にあるはずの読みだけを、返った時点で形と凍結について見る。 */
async function expectFrozenIn(
  t: Transition,
  target: State,
  subscribed: boolean,
  read: (account: Account) => unknown,
  expected: unknown,
): Promise<void> {
  const h = makeHarness()
  if (subscribed) h.account.subscribe(() => undefined)
  let checked = 0
  const observe = (state: State, when: string): void => {
    // 対象でない状態の読みも行う（前を読んでから遷移させる）。
    const value = read(h.account)
    if (state !== target) return
    expect(value, `${when}の形`).toStrictEqual(expected)
    expect(isDeepFrozen(value), `${when}の凍結`).toBe(true)
    checked += 1
  }

  for (const round of ['1 周目', '2 周目']) {
    await t.reach(h)
    observe(t.from, `${round} の遷移元`)
    await t.act(h)
    observe(t.to, `${round} の遷移先`)
  }

  expect(checked, '対象の状態を読んだ回数').toBe(2)
}

describe('W15-E account:ctr-02-session-a: 遷移の後に返る session() は、その状態の形で深く凍結されている', () => {
  test.each(CASES)('W15-E account:ctr-02-session-a-%s — %s（%s）', async (_kind, _name, _label, t, state, subscribed) => {
    await expectFrozenIn(t, state, subscribed, (account) => account.session(), state.session)
  })
})

describe('W15-E account:ctr-02-view-a: 遷移の後に返る view() は、その状態の形で深く凍結されている', () => {
  test.each(CASES)(
    'W15-E account:ctr-02-view-a（%s）— %s（%s）',
    async (_kind, _name, _label, t, state, subscribed) => {
      await expectFrozenIn(t, state, subscribed, (account) => account.view(), state.view)
    },
  )
})
