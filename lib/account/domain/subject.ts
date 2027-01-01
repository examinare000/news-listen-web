// 主体 = backend の user_id（ADR-104 決定 6）。形式の検査はこのファイルにだけ置く。
// 形式不正・欠落は userId: null（主体別の資産を使えない。shared-leave-10）。

import type { UserRole } from './role'

export interface Subject {
  /** backend の user_id。欠落・形式不正は null（主体別の資産を使えない）。 */
  readonly userId: string | null
  readonly username: string
  readonly displayName: string
  readonly role: UserRole
}

const USER_ID_FORMAT = /^[A-Za-z0-9_-]+$/

export function subjectOf(input: {
  readonly userId: unknown
  readonly username: string
  readonly displayName: string
  readonly role: UserRole
}): Subject {
  const { userId, username, displayName, role } = input
  return Object.freeze({
    userId: typeof userId === 'string' && USER_ID_FORMAT.test(userId) ? userId : null,
    username,
    displayName,
    role,
  })
}
