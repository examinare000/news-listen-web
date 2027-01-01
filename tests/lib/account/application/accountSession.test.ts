// @vitest-environment node
// 認証 session の持ち主（web-contract-18・web-dec-66〜71・web-dec-80・web-dec-83・shared-dec-28・shared-leave-05・08・09）。
// 現在の session・確定した主体・回収の 1 回・失効/確立/離脱の順序・logout の手順を createAccountSession が持つ。
// React・infrastructure・document を import しない。gateway・webAuthn・cleanupSteps・reclaim・detachNotifications・speed は呼出を記録する手書きの fake。
// 順序は制御できる promise（deferred）で確かめる。
//
// 分類の理由: AccountGateway・WebAuthnPort は型だけの port で、本物の infrastructure を値で import しない（台帳の unit 分類）。
import { describe, expect, test, vi } from 'vitest'
import { createAccountSession } from '@/lib/account/application/accountSession'
import type { AccountSessionDeps } from '@/lib/account/application/accountSession'
import type { AccountGateway, RegisterForm, WebAuthnPort } from '@/lib/account/application/ports'
import type { AuthSession } from '@/lib/account/domain/authSession'
import type { Subject } from '@/lib/account/domain/subject'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

// ---------------------------------------------------------------------------
// fake と helper
// ---------------------------------------------------------------------------
type Me = Result<Subject, ApiFailure>

const user = (userId: string | null): Subject => ({
  username: 'alice',
  role: 'user',
  displayName: 'Alice',
  userId,
})
const okMe = (userId: string | null): Me => ({ ok: true, value: user(userId) })
const authenticated = (userId: string | null): AuthSession => ({ kind: 'authenticated', user: user(userId) })
const OK_VOID: Result<void, ApiFailure> = { ok: true, value: undefined }
const FORM: RegisterForm = { username: 'alice', password: 'Passw0rd!x' }
const unused = (): never => {
  throw new Error('この test では使わない')
}

// マイクロタスクを全部流す。deferred を解決していない promise は進まない。
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeHarness(initialSession?: AuthSession) {
  const log: string[] = []
  const responders = {
    getMe: (): Promise<Me> => Promise.resolve(okMe('u-1')),
    login: (): Promise<Me> => Promise.resolve(okMe('u-1')),
    register: (): Promise<Me> => Promise.resolve(okMe('u-1')),
    logout: (): Promise<Result<void, ApiFailure>> => Promise.resolve(OK_VOID),
    verifyPasskeyLogin: (): Promise<Result<{ readonly token: string; readonly user: Subject }, ApiFailure>> =>
      Promise.resolve({ ok: true, value: { token: 't', user: user('u-1') } }),
    detach: (): Promise<void> => Promise.resolve(),
  }
  const gateway: AccountGateway = {
    getMe: () => {
      log.push('getMe')
      return responders.getMe()
    },
    login: () => {
      log.push('login')
      return responders.login()
    },
    register: () => {
      log.push('register')
      return responders.register()
    },
    logout: () => {
      log.push('logout')
      return responders.logout()
    },
    getPasskeyLoginOptions: () => {
      log.push('getPasskeyLoginOptions')
      return Promise.resolve({ ok: true, value: { challenge_id: 'cid', options: {} } })
    },
    verifyPasskeyLogin: () => {
      log.push('verifyPasskeyLogin')
      return responders.verifyPasskeyLogin()
    },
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
  const steps = {
    deleteAudio: vi.fn<(userId: string) => Promise<void>>(() => Promise.resolve()),
    clearServiceWorkerCaches: vi.fn((): Promise<void> => Promise.resolve()),
    clearSubjectSettings: vi.fn((): void | Promise<void> => undefined),
  }
  const cleanupSteps = vi.fn<AccountSessionDeps['cleanupSteps']>(() => ({
    deleteAudio: steps.deleteAudio,
    clearServiceWorkerCaches: steps.clearServiceWorkerCaches,
    clearSubjectSettings: steps.clearSubjectSettings,
  }))
  const reclaim = {
    positions: vi.fn<(userId: string | null) => void>(() => undefined),
    audio: vi.fn<(currentUserId: () => string | null) => Promise<void>>(() => Promise.resolve()),
  }
  const detachNotifications = vi.fn((): Promise<void> => {
    log.push('detach')
    return responders.detach()
  })
  const speed = {
    copy: vi.fn<(currentSubject: () => Pick<Subject, 'userId'> | null) => Promise<void>>(() => Promise.resolve()),
    forget: vi.fn((): void => undefined),
    clearAfterLeave: vi.fn<(cleaned: string | null, current: string | null) => void>(() => undefined),
  }
  const stop = vi.fn((): void | Promise<void> => undefined)

  const deps: AccountSessionDeps = {
    gateway,
    webAuthn,
    cleanupSteps,
    reclaim,
    detachNotifications,
    speed,
    ...(initialSession === undefined ? {} : { initialSession }),
  }
  const account = createAccountSession(deps)
  return { account, log, responders, steps, cleanupSteps, reclaim, detachNotifications, speed, stop }
}

// ---------------------------------------------------------------------------
// 起動時の解決
// ---------------------------------------------------------------------------
describe('web-contract-18 resolveSession: 成功 — 確定・写し・回収（shared-leave-08・09）', () => {
  test('getMe が user を返すと authenticated・主体の確定・写しと回収を 1 回ずつ行い、後始末は走らせず skipped を返す', async () => {
    const h = makeHarness()

    const result = await h.account.resolveSession()

    expect(result).toEqual({ cleanup: 'skipped' })
    expect(h.account.session()).toEqual({ kind: 'authenticated', user: user('u-1') })
    expect(h.account.currentUserId()).toBe('u-1')
    expect(h.speed.copy).toHaveBeenCalledTimes(1)
    expect(h.reclaim.positions).toHaveBeenCalledTimes(1)
    expect(h.reclaim.audio).toHaveBeenCalledTimes(1)
    expect(h.cleanupSteps).not.toHaveBeenCalled()
  })

  test('shared-leave-08: 並行する 2 件の解決と続く login の成功でも、回収は位置・音声とも計 1 回（印は同期に立つ）', async () => {
    const h = makeHarness()
    const audioGate = deferred()
    h.reclaim.audio.mockImplementation(() => audioGate.promise)

    const first = h.account.resolveSession()
    const second = h.account.resolveSession()
    await flush()
    const login = h.account.login('alice', 'pw')
    await flush()
    audioGate.resolve()
    await Promise.all([first, second, login])

    expect(h.reclaim.positions).toHaveBeenCalledTimes(1)
    expect(h.reclaim.audio).toHaveBeenCalledTimes(1)
  })

  test('shared-leave-09: 回収の失敗（位置の throw・音声の reject）は握り、状態と結果に影響しない', async () => {
    const h = makeHarness()
    h.reclaim.positions.mockImplementation(() => {
      throw new Error('positions')
    })
    h.reclaim.audio.mockImplementation(() => Promise.reject(new Error('audio')))

    const result = await h.account.resolveSession()

    expect(result).toEqual({ cleanup: 'skipped' })
    expect(h.account.session().kind).toBe('authenticated')
  })

  test('shared-leave-08: 解決済みの後の login の成功でも、回収は計 1 回のまま', async () => {
    const h = makeHarness()
    await h.account.resolveSession()

    const login = await h.account.login('alice', 'pw')
    await flush()

    expect(login).toEqual({ ok: true, value: undefined })
    expect(h.reclaim.positions).toHaveBeenCalledTimes(1)
    expect(h.reclaim.audio).toHaveBeenCalledTimes(1)
  })
})

describe('web-dec-67 resolveSession: 401 以外の失敗は一時障害で、主体を保ち、後始末も回収も走らせない', () => {
  test('network・timeout → network、server → server、他 → unknown。currentUserId は直前の主体のまま（web-dec-80）', async () => {
    const h = makeHarness(authenticated('u-1'))
    const cases: ReadonlyArray<readonly [ApiFailure, 'network' | 'server' | 'unknown']> = [
      [{ kind: 'network' }, 'network'],
      [{ kind: 'timeout' }, 'network'],
      [{ kind: 'server', status: 500 }, 'server'],
      [{ kind: 'unknown', status: 0 }, 'unknown'],
    ]

    for (const [failure, reason] of cases) {
      h.responders.getMe = () => Promise.resolve({ ok: false, failure })

      await h.account.retry()
      expect(h.account.session(), reason).toEqual({ kind: 'unavailable', failure: { reason } })
      expect(h.account.currentUserId(), reason).toBe('u-1')

      await expect(h.account.resolveSession()).resolves.toEqual({ cleanup: 'skipped' })
      expect(h.account.session(), reason).toEqual({ kind: 'unavailable', failure: { reason } })
    }

    expect(h.cleanupSteps).not.toHaveBeenCalled()
    expect(h.reclaim.positions).not.toHaveBeenCalled()
    expect(h.reclaim.audio).not.toHaveBeenCalled()
  })

  test('getMe の reject は reject せず unavailable(unknown) にして skipped を返す', async () => {
    const h = makeHarness()
    h.responders.getMe = () => Promise.reject(new Error('boom'))

    await expect(h.account.resolveSession()).resolves.toEqual({ cleanup: 'skipped' })

    expect(h.account.session()).toEqual({ kind: 'unavailable', failure: { reason: 'unknown' } })
  })
})

describe('web-dec-83 resolveSession: 401 の失効の後始末', () => {
  test('主体がいる 401 は anonymous・写しの印を外し、音声を消さない後始末（停止・SW キャッシュ・設定）を走らせて done を返す', async () => {
    const h = makeHarness(authenticated('u-1'))
    h.account.registerSubjectLeaveStep(h.stop)
    h.responders.getMe = () => Promise.resolve({ ok: false, failure: { kind: 'unauthorized' } })

    const result = await h.account.resolveSession()

    expect(result).toEqual({ cleanup: 'done' })
    expect(h.account.session().kind).toBe('anonymous')
    expect(h.account.currentUserId()).toBeNull()
    expect(h.speed.forget).toHaveBeenCalledTimes(1)
    expect(h.cleanupSteps).toHaveBeenCalledTimes(1)
    expect(h.cleanupSteps.mock.calls[0]?.[0]).toEqual({ userId: 'u-1' })
    expect(h.steps.deleteAudio).not.toHaveBeenCalled()
    expect(h.steps.clearServiceWorkerCaches).toHaveBeenCalledTimes(1)
    expect(h.steps.clearSubjectSettings).toHaveBeenCalledTimes(1)
    expect(h.stop).toHaveBeenCalledTimes(1)
  })

  test('手順の 1 つが reject なら incomplete を返し、状態は anonymous のまま', async () => {
    const h = makeHarness(authenticated('u-1'))
    h.steps.clearSubjectSettings.mockImplementation(() => Promise.reject(new Error('settings')))
    h.responders.getMe = () => Promise.resolve({ ok: false, failure: { kind: 'unauthorized' } })

    const result = await h.account.resolveSession()

    expect(result).toEqual({ cleanup: 'incomplete' })
    expect(h.account.session().kind).toBe('anonymous')
  })

  test('起動時の 401（主体なし）は SW 管理キャッシュだけを消し、音声・設定・停止は走らせず done。reject なら incomplete', async () => {
    const h = makeHarness()
    h.account.registerSubjectLeaveStep(h.stop)
    h.responders.getMe = () => Promise.resolve({ ok: false, failure: { kind: 'unauthorized' } })

    await expect(h.account.resolveSession()).resolves.toEqual({ cleanup: 'done' })

    expect(h.account.session().kind).toBe('anonymous')
    expect(h.steps.clearServiceWorkerCaches).toHaveBeenCalledTimes(1)
    expect(h.steps.deleteAudio).not.toHaveBeenCalled()
    expect(h.steps.clearSubjectSettings).not.toHaveBeenCalled()
    expect(h.stop).not.toHaveBeenCalled()

    const rejecting = makeHarness()
    rejecting.steps.clearServiceWorkerCaches.mockImplementation(() => Promise.reject(new Error('sw')))
    rejecting.responders.getMe = () => Promise.resolve({ ok: false, failure: { kind: 'unauthorized' } })
    await expect(rejecting.account.resolveSession()).resolves.toEqual({ cleanup: 'incomplete' })
  })
})

// ---------------------------------------------------------------------------
// 確立（login・register・passkey）
// ---------------------------------------------------------------------------
describe('shared-dec-28 確立: A から B へ直接ログインし直すと、B が先に確立し A の後始末を待たない', () => {
  test('A の停止が未解決でも login は settled で、B が authenticated。A の後始末は開始済みだが完了していない', async () => {
    const h = makeHarness(authenticated('u-a'))
    const stopGate = deferred()
    h.stop.mockImplementation(() => stopGate.promise)
    h.account.registerSubjectLeaveStep(h.stop)
    h.responders.login = () => Promise.resolve(okMe('u-b'))
    let settled = false

    void h.account.login('bob', 'pw').then(() => {
      settled = true
    })
    await flush()

    expect(settled).toBe(true)
    expect(h.account.session()).toEqual({ kind: 'authenticated', user: user('u-b') })
    expect(h.account.currentUserId()).toBe('u-b')
    expect(h.stop).toHaveBeenCalledTimes(1)
    expect(h.steps.clearSubjectSettings).not.toHaveBeenCalled()
    expect(h.speed.forget).toHaveBeenCalledTimes(1)
    expect(h.speed.copy).toHaveBeenCalledTimes(1)
  })

  test('同じ主体の再 login は後始末も写しの印の解除も行わない', async () => {
    const h = makeHarness(authenticated('u-a'))
    h.account.registerSubjectLeaveStep(h.stop)
    h.responders.login = () => Promise.resolve(okMe('u-a'))

    await h.account.login('alice', 'pw')
    await flush()

    expect(h.cleanupSteps).not.toHaveBeenCalled()
    expect(h.stop).not.toHaveBeenCalled()
    expect(h.speed.forget).not.toHaveBeenCalled()
  })

  test('userId が null どうしは同じ主体とみなさず、後始末を走らせる', async () => {
    const h = makeHarness(authenticated(null))
    h.account.registerSubjectLeaveStep(h.stop)
    h.responders.login = () => Promise.resolve(okMe(null))

    await h.account.login('alice', 'pw')
    await flush()

    expect(h.stop).toHaveBeenCalledTimes(1)
  })

  test('login・register・passkey の API 失敗は Result をそのまま返し、状態・通知・主体・写し・後始末・回収を変えない', async () => {
    const h = makeHarness(authenticated('u-a'))
    const failure: Result<never, ApiFailure> = { ok: false, failure: { kind: 'validation', detail: 'bad' } }
    h.responders.login = () => Promise.resolve(failure)
    h.responders.register = () => Promise.resolve(failure)
    h.responders.verifyPasskeyLogin = () => Promise.resolve(failure)
    const listener = vi.fn()
    h.account.subscribe(listener)
    const before = h.account.session()

    await expect(h.account.login('alice', 'pw')).resolves.toBe(failure)
    await expect(h.account.register(FORM)).resolves.toBe(failure)
    await expect(h.account.loginWithPasskey()).resolves.toBe(failure)
    await flush()

    expect(h.account.session()).toBe(before)
    expect(h.account.currentUserId()).toBe('u-a')
    expect(listener).not.toHaveBeenCalled()
    expect(h.speed.copy).not.toHaveBeenCalled()
    expect(h.speed.forget).not.toHaveBeenCalled()
    expect(h.cleanupSteps).not.toHaveBeenCalled()
    expect(h.reclaim.positions).not.toHaveBeenCalled()
    expect(h.reclaim.audio).not.toHaveBeenCalled()
  })

  test('register・passkey の成功も確立として authenticated にし、{ ok: true, value: undefined } を返す', async () => {
    const h = makeHarness()
    h.responders.register = () => Promise.resolve(okMe('u-r'))
    h.responders.verifyPasskeyLogin = () =>
      Promise.resolve({ ok: true, value: { token: 't', user: user('u-p') } })

    await expect(h.account.register(FORM)).resolves.toEqual({ ok: true, value: undefined })
    expect(h.account.currentUserId()).toBe('u-r')
    await expect(h.account.loginWithPasskey()).resolves.toEqual({ ok: true, value: undefined })
    expect(h.account.currentUserId()).toBe('u-p')
    expect(h.log).toContain('getPasskeyLoginOptions')
  })
})

// ---------------------------------------------------------------------------
// 失効（expire）と retry
// ---------------------------------------------------------------------------
describe('shared-leave-05 expire: authenticated のときだけ同期に anonymous へ移り、後始末を 1 回走らせる', () => {
  test('同じ同期区間で anonymous・通知 1・戻り値 undefined。流した後に音声を消さない後始末が 1 回', async () => {
    const h = makeHarness(authenticated('u-1'))
    h.account.registerSubjectLeaveStep(h.stop)
    const listener = vi.fn()
    h.account.subscribe(listener)

    const returned = h.account.expire()

    expect(returned).toBeUndefined()
    expect(h.account.session().kind).toBe('anonymous')
    expect(listener).toHaveBeenCalledTimes(1)
    await flush()
    expect(h.stop).toHaveBeenCalledTimes(1)
    expect(h.steps.deleteAudio).not.toHaveBeenCalled()
    expect(h.cleanupSteps).toHaveBeenCalledTimes(1)
  })

  test('resolving 中の expire は何も動かさない（状態・通知・後始末・写し・回収のどれも 0）', async () => {
    const h = makeHarness()
    h.account.registerSubjectLeaveStep(h.stop)
    const listener = vi.fn()
    h.account.subscribe(listener)

    h.account.expire()
    await flush()

    expect(h.account.session().kind).toBe('resolving')
    expect(listener).not.toHaveBeenCalled()
    expect(h.cleanupSteps).not.toHaveBeenCalled()
    expect(h.stop).not.toHaveBeenCalled()
    expect(h.speed.forget).not.toHaveBeenCalled()
    expect(h.reclaim.positions).not.toHaveBeenCalled()
    expect(h.reclaim.audio).not.toHaveBeenCalled()
  })

  test('同期に 2 回続けて expire しても、後始末・SW キャッシュの消去・通知は各 1 回（2 回目は最新の状態を見る）', async () => {
    const h = makeHarness(authenticated('u-1'))
    h.account.registerSubjectLeaveStep(h.stop)
    const listener = vi.fn()
    h.account.subscribe(listener)

    h.account.expire()
    h.account.expire()
    await flush()

    expect(h.cleanupSteps).toHaveBeenCalledTimes(1)
    expect(h.cleanupSteps.mock.calls[0]?.[0]).toEqual({ userId: 'u-1' })
    expect(h.steps.clearServiceWorkerCaches).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledTimes(1)
    expect(h.stop).toHaveBeenCalledTimes(1)
    expect(h.steps.clearSubjectSettings).toHaveBeenCalledTimes(1)
  })
})

describe('web-dec-67 retry: resolving に戻して解決し直す', () => {
  test('unavailable からの retry は呼んだ直後に resolving になり、getMe を 1 回呼び、解決後に authenticated', async () => {
    const h = makeHarness({ kind: 'unavailable', failure: { reason: 'network' } })
    const meGate = deferred<Me>()
    h.responders.getMe = () => meGate.promise

    const pending = h.account.retry()

    expect(h.account.session().kind).toBe('resolving')
    expect(h.log.filter((entry) => entry === 'getMe')).toHaveLength(1)
    meGate.resolve(okMe('u-1'))
    await pending
    expect(h.account.session().kind).toBe('authenticated')
  })
})

// ---------------------------------------------------------------------------
// view・購読・離脱の登録
// ---------------------------------------------------------------------------
describe('view: session が同じ間は同じ object（useSyncExternalStore の snapshot）', () => {
  test('遷移前の 2 回は同じ object、遷移後は別 object で status が一致する', () => {
    const h = makeHarness(authenticated('u-1'))

    const first = h.account.view()
    const second = h.account.view()
    h.account.expire()
    const after = h.account.view()

    expect(second).toBe(first)
    expect(first.status).toBe('authenticated')
    expect(after).not.toBe(first)
    expect(after.status).toBe('anonymous')
    expect(h.account.view()).toBe(after)
  })
})

describe('web-dec-73 registerSubjectLeaveStep: 最後の登録が勝ち、解除は自分が最後のときだけ効く', () => {
  test('stop1・stop2 を登録して後始末を起こすと stop2 だけ呼ばれ、stop1 の解除後も stop2 が呼ばれ、stop2 の解除後は 0。解除の 2 回呼びは何もしない', async () => {
    const h = makeHarness(authenticated('u-1'))
    const stop1 = vi.fn((): void | Promise<void> => undefined)
    const stop2 = vi.fn((): void | Promise<void> => undefined)
    const stop3 = vi.fn((): void | Promise<void> => undefined)
    const release1 = h.account.registerSubjectLeaveStep(stop1)
    const release2 = h.account.registerSubjectLeaveStep(stop2)

    await h.account.logout()
    await flush()
    expect(stop1).not.toHaveBeenCalled()
    expect(stop2).toHaveBeenCalledTimes(1)

    release1()
    await h.account.logout()
    await flush()
    expect(stop2).toHaveBeenCalledTimes(2)

    release2()
    await h.account.logout()
    await flush()
    expect(stop1).not.toHaveBeenCalled()
    expect(stop2).toHaveBeenCalledTimes(2)

    h.account.registerSubjectLeaveStep(stop3)
    release2()
    await h.account.logout()
    await flush()
    expect(stop3).toHaveBeenCalledTimes(1)
  })
})

describe('購読と生成: 呼出ごとに独立した状態で、重複登録は 1 つとして扱う', () => {
  test('initialSession をそのまま返し、a の遷移ごとに listener は 1 回（2 回登録しても）、解除後は 0。b は a の影響を受けない', async () => {
    const initial = authenticated('u-1')
    const a = makeHarness(initial)
    const b = makeHarness(initial)
    const listener = vi.fn()
    const otherListener = vi.fn()
    b.account.subscribe(otherListener)

    expect(a.account.session()).toBe(initial)
    expect(a.account.currentUserId()).toBe('u-1')
    expect(a.log).toEqual([])

    const unsubscribe = a.account.subscribe(listener)
    a.account.subscribe(listener)
    expect(listener).not.toHaveBeenCalled()

    a.account.expire()
    expect(listener).toHaveBeenCalledTimes(1)
    await a.account.login('alice', 'pw')
    expect(listener).toHaveBeenCalledTimes(2)

    unsubscribe()
    await a.account.logout()
    await flush()
    expect(listener).toHaveBeenCalledTimes(2)

    expect(b.account.session()).toBe(initial)
    expect(b.account.currentUserId()).toBe('u-1')
    expect(otherListener).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// logout
// ---------------------------------------------------------------------------
describe('決定 23 logout: 通知の解除 → サーバー logout → ローカルを落とす。失敗は握り、後始末は待たない', () => {
  test('detach と logout が reject しても reject せず、順は detach → logout。anonymous・主体 null・写しの印の解除 1 回・回収は呼ばない', async () => {
    const h = makeHarness(authenticated('u-1'))
    h.responders.detach = () => Promise.reject(new Error('detach'))
    h.responders.logout = () => Promise.reject(new Error('logout'))

    await expect(h.account.logout()).resolves.toBeUndefined()

    expect(h.log).toEqual(['detach', 'logout'])
    expect(h.account.session().kind).toBe('anonymous')
    expect(h.account.currentUserId()).toBeNull()
    expect(h.speed.forget).toHaveBeenCalledTimes(1)
    expect(h.reclaim.positions).not.toHaveBeenCalled()
    expect(h.reclaim.audio).not.toHaveBeenCalled()
  })

  test('停止が未解決でも logout は settled で音声は消さず、停止が終わると音声（u-1）を 1 回消す', async () => {
    const h = makeHarness(authenticated('u-1'))
    const stopGate = deferred()
    h.stop.mockImplementation(() => stopGate.promise)
    h.account.registerSubjectLeaveStep(h.stop)
    let settled = false

    void h.account.logout().then(() => {
      settled = true
    })
    await flush()

    expect(settled).toBe(true)
    expect(h.steps.deleteAudio).not.toHaveBeenCalled()

    stopGate.resolve()
    await flush()

    expect(h.steps.deleteAudio).toHaveBeenCalledTimes(1)
    expect(h.steps.deleteAudio).toHaveBeenCalledWith('u-1')
  })
})

// ---------------------------------------------------------------------------
// 後始末の結果の観測（lastCleanup）
// ---------------------------------------------------------------------------
describe('web-cmd-account-04 lastCleanup: logout は待たず、後始末が終わった結果を後から読める（shared-leave-04）', () => {
  test('手順の 1 つが失敗する logout: 解決済みでも後始末が終わるまで null、終わると未完了の手順を返し、通知は増えない', async () => {
    const h = makeHarness(authenticated('u-1'))
    const stopGate = deferred()
    h.stop.mockImplementation(() => stopGate.promise)
    h.account.registerSubjectLeaveStep(h.stop)
    h.steps.clearSubjectSettings.mockImplementation(() => Promise.reject(new Error('settings')))
    const listener = vi.fn()
    h.account.subscribe(listener)
    let settled = false

    void h.account.logout().then(() => {
      settled = true
    })
    await flush()

    expect(settled).toBe(true)
    expect(h.account.lastCleanup()).toBeNull()

    stopGate.resolve()
    await flush()

    expect(h.account.lastCleanup()).toEqual({ ok: false, incomplete: ['subjectSettings'] })
    expect(h.steps.clearServiceWorkerCaches).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledTimes(1)
  })

  test('次の後始末が終わると結果は置き換わる（失敗 → 全手順の成功）', async () => {
    const h = makeHarness(authenticated('u-1'))
    h.steps.clearSubjectSettings.mockImplementationOnce(() => Promise.reject(new Error('settings')))

    await h.account.logout()
    await flush()
    expect(h.account.lastCleanup()).toEqual({ ok: false, incomplete: ['subjectSettings'] })

    await h.account.login('alice', 'pw')
    await h.account.logout()
    await flush()
    expect(h.account.lastCleanup()).toEqual({ ok: true })
  })
})

describe('web-query-account-01 lastCleanup: 直接交代と失効の後始末の結果も読める', () => {
  test('shared-dec-28: A → B の直接交代は B の確立が先で、A の後始末が終わると結果を返す', async () => {
    const h = makeHarness(authenticated('u-a'))
    const stopGate = deferred()
    h.stop.mockImplementation(() => stopGate.promise)
    h.account.registerSubjectLeaveStep(h.stop)
    h.responders.login = () => Promise.resolve(okMe('u-b'))

    await h.account.login('bob', 'pw')
    await flush()

    expect(h.account.currentUserId()).toBe('u-b')
    expect(h.account.lastCleanup()).toBeNull()

    stopGate.resolve()
    await flush()

    expect(h.account.lastCleanup()).toEqual({ ok: true })
  })

  test('同じ主体の再 login は後始末が無いので null のまま', async () => {
    const h = makeHarness(authenticated('u-1'))

    await h.account.login('alice', 'pw')
    await flush()

    expect(h.cleanupSteps).not.toHaveBeenCalled()
    expect(h.account.lastCleanup()).toBeNull()
  })

  test('expire は同期区間では null で、後始末が終わると結果を返す', async () => {
    const h = makeHarness(authenticated('u-1'))
    h.steps.clearServiceWorkerCaches.mockImplementation(() => Promise.reject(new Error('sw')))

    h.account.expire()
    expect(h.account.lastCleanup()).toBeNull()
    await flush()

    expect(h.account.lastCleanup()).toEqual({ ok: false, incomplete: ['serviceWorkerCaches'] })
  })

  test('主体がいる 401 の resolveSession は、戻り値の incomplete と同じ後始末の結果を返す', async () => {
    const h = makeHarness(authenticated('u-1'))
    h.steps.clearSubjectSettings.mockImplementation(() => Promise.reject(new Error('settings')))
    h.responders.getMe = () => Promise.resolve({ ok: false, failure: { kind: 'unauthorized' } })

    await expect(h.account.resolveSession()).resolves.toEqual({ cleanup: 'incomplete' })

    expect(h.account.lastCleanup()).toEqual({ ok: false, incomplete: ['subjectSettings'] })
  })

  test('主体がいない 401 は、SW キャッシュの消去が成功しても失敗しても null のまま', async () => {
    const succeeding = makeHarness()
    succeeding.responders.getMe = () => Promise.resolve({ ok: false, failure: { kind: 'unauthorized' } })
    const rejecting = makeHarness()
    rejecting.responders.getMe = () => Promise.resolve({ ok: false, failure: { kind: 'unauthorized' } })
    rejecting.steps.clearServiceWorkerCaches.mockImplementation(() => Promise.reject(new Error('sw')))

    await expect(succeeding.account.resolveSession()).resolves.toEqual({ cleanup: 'done' })
    await expect(rejecting.account.resolveSession()).resolves.toEqual({ cleanup: 'incomplete' })
    await flush()

    expect(succeeding.account.lastCleanup()).toBeNull()
    expect(rejecting.account.lastCleanup()).toBeNull()
  })

  test('並行する後始末は、開始順でなく後に終わった方の結果を返す', async () => {
    const h = makeHarness(authenticated('u-a'))
    const firstGate = deferred()
    const secondGate = deferred()
    h.stop.mockImplementationOnce(() => firstGate.promise).mockImplementationOnce(() => secondGate.promise)
    h.account.registerSubjectLeaveStep(h.stop)
    h.responders.login = () => Promise.resolve(okMe('u-b'))

    await h.account.login('bob', 'pw')
    await h.account.logout()
    await flush()
    expect(h.stop).toHaveBeenCalledTimes(2)
    expect(h.account.lastCleanup()).toBeNull()

    secondGate.resolve()
    await flush()
    expect(h.account.lastCleanup()).toEqual({ ok: true })

    firstGate.reject(new Error('stop'))
    await flush()
    expect(h.account.lastCleanup()).toEqual({ ok: false, incomplete: ['playback'] })
  })
})

describe('web-dec-77 後始末に渡る主体は、形式を再検査した userId だけを持つ（shared-leave-10）', () => {
  test.each([
    ['形式不正', 'a b', null],
    ['正常', 'u-b', 'u-b'],
  ])('確立の経路（%s の user_id）', async (_name, received, expected) => {
    const h = makeHarness()
    h.responders.login = () => Promise.resolve(okMe(received))

    await h.account.login('bob', 'pw')
    expect(h.account.currentUserId()).toBe(expected)
    await h.account.logout()
    await flush()

    expect(h.cleanupSteps.mock.calls[0]?.[0]).toEqual({ userId: expected })
  })

  test.each([
    ['形式不正', 'a b', null],
    ['正常', 'u-1', 'u-1'],
  ])('resolveSession の経路（%s の user_id）', async (_name, received, expected) => {
    const h = makeHarness()
    h.responders.getMe = () => Promise.resolve(okMe(received))

    await h.account.resolveSession()
    expect(h.account.currentUserId()).toBe(expected)
    await h.account.logout()
    await flush()

    expect(h.cleanupSteps.mock.calls[0]?.[0]).toEqual({ userId: expected })
  })
})

// ---------------------------------------------------------------------------
// 再受入で未観測だった条件（web-slice-oracle-01）
// ---------------------------------------------------------------------------
type Account = ReturnType<typeof createAccountSession>

describe('login・register: gateway の reject は伝播し、何も変えない', () => {
  test.each([
    ['cq-001 C2', 'login', (account: Account) => account.login('alice', 'pw')],
    ['cq-002 C3', 'register', (account: Account) => account.register(FORM)],
  ] as const)(
    '%s — gateway.%s の reject は同じ Error で reject し、状態・主体・通知・写し・後始末・回収を変えない',
    async (_row, operation, call) => {
      const h = makeHarness(authenticated('u-1'))
      const listener = vi.fn()
      h.account.subscribe(listener)
      const boom = new Error('boom')
      h.responders[operation] = () => Promise.reject(boom)
      const before = h.account.session()

      await expect(call(h.account)).rejects.toBe(boom)
      await flush()

      expect(h.account.session()).toBe(before)
      expect(h.account.currentUserId()).toBe('u-1')
      expect(listener).not.toHaveBeenCalled()
      expect(h.speed.copy).not.toHaveBeenCalled()
      expect(h.speed.forget).not.toHaveBeenCalled()
      expect(h.cleanupSteps).not.toHaveBeenCalled()
      expect(h.reclaim.positions).not.toHaveBeenCalled()
      expect(h.reclaim.audio).not.toHaveBeenCalled()

      // 対照: 同じ入口で別の主体の成功なら、上で 0 だったものがすべて起きる。
      const succeeding = makeHarness(authenticated('u-1'))
      const notified = vi.fn()
      succeeding.account.subscribe(notified)
      succeeding.responders[operation] = () => Promise.resolve(okMe('u-2'))

      await call(succeeding.account)
      await flush()

      expect(succeeding.account.currentUserId()).toBe('u-2')
      expect(notified).toHaveBeenCalledTimes(1)
      expect(succeeding.speed.copy).toHaveBeenCalledTimes(1)
      expect(succeeding.speed.forget).toHaveBeenCalledTimes(1)
      expect(succeeding.cleanupSteps).toHaveBeenCalledTimes(1)
      expect(succeeding.reclaim.positions).toHaveBeenCalledTimes(1)
      expect(succeeding.reclaim.audio).toHaveBeenCalledTimes(1)
    },
  )
})

describe('register・loginWithPasskey: A の後始末を待たずに B を確立して解決する', () => {
  test.each([
    ['cq-002 C5（ctr-14-b）', 'register', (account: Account) => account.register(FORM)],
    ['cq-003 C5（ctr-14-c）', 'loginWithPasskey', (account: Account) => account.loginWithPasskey()],
  ] as const)('%s — A の停止が未解決でも %s は解決し、後始末は開始済みで未完了', async (_row, _operation, call) => {
    const h = makeHarness(authenticated('u-1'))
    const stopGate = deferred()
    h.stop.mockImplementation(() => stopGate.promise)
    h.account.registerSubjectLeaveStep(h.stop)
    h.responders.register = () => Promise.resolve(okMe('u-2'))
    h.responders.verifyPasskeyLogin = () => Promise.resolve({ ok: true, value: { token: 't', user: user('u-2') } })
    let settled = false
    let result: unknown

    // 決着しない実装を timeout でなく assert で落とすため、await しない。
    void call(h.account).then((value) => {
      settled = true
      result = value
    })
    await flush()

    expect(settled).toBe(true)
    expect(result).toEqual({ ok: true, value: undefined })
    expect(h.account.session()).toEqual({ kind: 'authenticated', user: user('u-2') })
    expect(h.account.currentUserId()).toBe('u-2')
    expect(h.stop).toHaveBeenCalledTimes(1)
    expect(h.account.lastCleanup()).toBeNull()
  })
})

describe('logout・resolveSession・expire: 主体と写しの印が変わる時点', () => {
  test('cq-004 C2 — gateway.logout が未解決の間は authenticated のままで通知せず、解決した後に anonymous へ移る', async () => {
    const h = makeHarness(authenticated('u-1'))
    const listener = vi.fn()
    h.account.subscribe(listener)
    const logoutGate = deferred<Result<void, ApiFailure>>()
    h.responders.logout = () => logoutGate.promise

    const pending = h.account.logout()
    await flush()

    expect(h.log).toContain('logout')
    expect(h.account.session()).toEqual(authenticated('u-1'))
    expect(h.account.currentUserId()).toBe('u-1')
    expect(listener).not.toHaveBeenCalled()

    logoutGate.resolve(OK_VOID)
    await pending

    expect(h.account.session().kind).toBe('anonymous')
    expect(h.account.currentUserId()).toBeNull()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  test('cq-005 C10 — resolveSession で確定する主体が変わると写しの印を外し、同じ主体なら外さない', async () => {
    const switching = makeHarness()
    await switching.account.resolveSession()
    expect(switching.speed.forget).toHaveBeenCalledTimes(1)
    switching.responders.getMe = () => Promise.resolve(okMe('u-2'))

    await switching.account.resolveSession()

    expect(switching.account.currentUserId()).toBe('u-2')
    expect(switching.speed.forget).toHaveBeenCalledTimes(2)

    // 対照: 同じ入口で 2 回目も同じ主体なら増えない。
    const staying = makeHarness()
    await staying.account.resolveSession()
    await staying.account.resolveSession()

    expect(staying.account.currentUserId()).toBe('u-1')
    expect(staying.speed.forget).toHaveBeenCalledTimes(1)
  })

  test('cq-007 C7 — authenticated の expire は主体を落として写しの印を外し、resolving 中はどちらも変えない', async () => {
    const h = makeHarness(authenticated('u-1'))
    h.account.registerSubjectLeaveStep(h.stop)

    h.account.expire()
    await flush()

    expect(h.account.currentUserId()).toBeNull()
    expect(h.speed.forget).toHaveBeenCalledTimes(1)

    const resolving = makeHarness()
    resolving.account.expire()
    await flush()

    expect(resolving.account.currentUserId()).toBeNull()
    expect(resolving.speed.forget).not.toHaveBeenCalled()
  })
})
