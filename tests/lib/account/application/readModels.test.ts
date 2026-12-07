// Account application の read model（web-query-account-01）: authView(session) は session から毎回作る派生値。
// status は session.kind と同じ。subject は authenticated のときだけ非 null で、username・displayName・role の 3 field の複製
// （userId は持たない）。unavailable の failure は持たない。
import { describe, expect, test } from 'vitest'
import { authView } from '@/lib/account/application/readModels'
import type { AuthSession } from '@/lib/account/domain/authSession'

const USER = { username: 'alice', role: 'admin', displayName: 'Alice', userId: 'u-alice' } as const

const authenticated: AuthSession = { kind: 'authenticated', user: USER }

describe('authView: 4 状態の写し (verifies: web-query-account-01)', () => {
  test('web-query-account-01 — authenticated は status と subject の 3 field を返し、kind・user・userId・display_name を含まない', () => {
    const view = authView(authenticated)

    expect(view).toEqual({
      status: 'authenticated',
      subject: { username: 'alice', role: 'admin', displayName: 'Alice' },
    })
    expect(Object.keys(view).sort()).toEqual(['status', 'subject'])
    expect(Object.keys(view.subject ?? {}).sort()).toEqual(['displayName', 'role', 'username'])
  })

  test('web-query-account-01 — resolving・anonymous・unavailable は status を写し、subject は null', () => {
    expect(authView({ kind: 'resolving' })).toEqual({ status: 'resolving', subject: null })
    expect(authView({ kind: 'anonymous' })).toEqual({ status: 'anonymous', subject: null })
    expect(authView({ kind: 'unavailable', failure: { reason: 'network' } })).toEqual({
      status: 'unavailable',
      subject: null,
    })
  })

  test('web-query-account-01 — unavailable の値は failure の key を持たない', () => {
    const view = authView({ kind: 'unavailable', failure: { reason: 'server' } })
    expect('failure' in view).toBe(false)
    expect(Object.keys(view).sort()).toEqual(['status', 'subject'])
  })

  test('web-query-account-01 — user の余分な property は写さない（subject は 3 key だけ）', () => {
    const withExtra = {
      kind: 'authenticated',
      user: { ...USER, password: 'leak' },
    } as unknown as AuthSession
    const view = authView(withExtra)
    expect(Object.keys(view.subject ?? {}).sort()).toEqual(['displayName', 'role', 'username'])
  })

  test('web-dec-82 — userId が null の user でも subject は 3 field を持つ（表示を消さない）', () => {
    const view = authView({ kind: 'authenticated', user: { ...USER, userId: null } })
    expect(view.subject).toEqual({ username: 'alice', role: 'admin', displayName: 'Alice' })
  })
})

describe('authView: 呼ぶたびに別の凍結済みの値 (verifies: web-query-account-01)', () => {
  test('web-query-account-01 — 2 回呼ぶと別の object で、subject も session.user と参照を共有しない', () => {
    const first = authView(authenticated)
    const second = authView(authenticated)
    expect(first).not.toBe(second)
    expect(first.subject).not.toBe(second.subject)
    expect(first.subject).not.toBe(USER)
  })

  test('web-query-account-01 — 値と subject は凍結済み', () => {
    const view = authView(authenticated)
    expect(Object.isFrozen(view)).toBe(true)
    expect(Object.isFrozen(view.subject)).toBe(true)
    expect(Object.isFrozen(authView({ kind: 'anonymous' }))).toBe(true)
  })

  test('web-query-account-01 — 入力 user を後から書き換えても値は変わらない', () => {
    const user = { username: 'bob', role: 'user' as 'admin' | 'user', displayName: 'Bob', userId: 'u-bob' as string | null }
    const view = authView({ kind: 'authenticated', user })
    user.username = 'mallory'
    user.role = 'admin'
    expect(view.subject).toEqual({ username: 'bob', role: 'user', displayName: 'Bob' })
  })
})
