import type { AuthSession } from '@/lib/account/domain/authSession'
import type { Subject } from '@/lib/account/domain/subject'

/** 画面が読む認証の見え方。session から毎回作る派生値で、保存しない。 */
export interface AuthView {
  readonly status: 'resolving' | 'authenticated' | 'anonymous' | 'unavailable'
  /** 表示と権限判定に使う項目だけ。主体の user_id は currentUserId() で読む。 */
  readonly subject: Pick<Subject, 'username' | 'displayName' | 'role'> | null
}

export interface SessionRow {
  readonly id: string
  readonly deviceLabel: string | null
  readonly createdAt: string
  readonly lastUsedAt: string | null
  readonly isCurrent: boolean
}

export interface PasskeyRow {
  readonly credentialId: string
  readonly name: string | null
  readonly createdAt: string
  readonly lastUsedAt: string | null
}

export function authView(session: AuthSession): AuthView {
  const subject =
    session.kind === 'authenticated'
      ? Object.freeze({
          username: session.user.username,
          role: session.user.role,
          displayName: session.user.displayName,
        })
      : null
  return Object.freeze({ status: session.kind, subject })
}
