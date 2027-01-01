import { describe, test, expect } from 'vitest'
import { subjectOf } from '@/lib/account/domain/subject'

// 主体 = backend の user_id（ADR-104 決定 6）。形式は subject.ts にだけ置く。

const PROFILE = { username: 'alice', displayName: 'Alice', role: 'admin' } as const

const of = (userId: unknown) => subjectOf({ userId, ...PROFILE })

describe('subjectOf: 形式を満たす user_id だけが主体になる (verifies: shared-leave-10)', () => {
  test.each(['u-alice_1', 'A-z_0-9'])('shared-leave-10: %s はそのまま userId になり、4 項目の値を返す', (id) => {
    const subject = of(id)

    expect(subject).toEqual({ userId: id, ...PROFILE })
    expect(Object.keys(subject).sort()).toEqual(['displayName', 'role', 'userId', 'username'])
  })

  test.each([
    ['undefined', undefined],
    ['null', null],
    ['number', 123],
    ['empty string', ''],
    ['space を含む', 'a b'],
    ['slash を含む', 'a/b'],
    ['非 ASCII', 'é'],
    ['末尾の改行', 'a\n'],
  ])('shared-leave-10: %s は userId: null（主体別の資産を使えない）で、username・displayName・role は保つ', (_name, value) => {
    expect(of(value)).toEqual({ userId: null, ...PROFILE })
  })
})

describe('subjectOf: 凍結 (verifies: web-check-05)', () => {
  test('返した値の property を書き換えても次の読みが変わらない', () => {
    const subject = of('u-a') as { userId: string | null; username: string }
    expect(() => {
      subject.userId = 'u-evil'
    }).toThrow(TypeError)
    expect(() => {
      subject.username = 'mallory'
    }).toThrow(TypeError)
    expect(subject.userId).toBe('u-a')
    expect(subject.username).toBe('alice')
    expect(Object.isFrozen(subject)).toBe(true)
  })

  test('userId: null の値も凍結されている', () => {
    expect(Object.isFrozen(of(null))).toBe(true)
  })
})
