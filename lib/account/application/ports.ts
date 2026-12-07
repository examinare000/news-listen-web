import type { Subject } from '@/lib/account/domain/subject'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'
import type { PasskeyRow, SessionRow } from './readModels'

export interface PasskeyChallenge {
  readonly challenge_id: string
  readonly options: unknown
}

export interface PasskeyLogin {
  readonly token: string
  readonly user: Subject
}

export interface RegisterForm {
  readonly invite_code?: string
  readonly username: string
  readonly password: string
  readonly display_name?: string
}

export interface AccountGateway {
  getMe(): Promise<Result<Subject, ApiFailure>>
  login(username: string, password: string): Promise<Result<Subject, ApiFailure>>
  register(form: RegisterForm): Promise<Result<Subject, ApiFailure>>
  logout(): Promise<Result<void, ApiFailure>>
  getPasskeyRegisterOptions(): Promise<Result<PasskeyChallenge, ApiFailure>>
  getPasskeyLoginOptions(): Promise<Result<PasskeyChallenge, ApiFailure>>
  verifyPasskeyRegistration(
    challenge_id: string,
    credential: unknown,
  ): Promise<Result<{ readonly status: string }, ApiFailure>>
  verifyPasskeyLogin(challenge_id: string, credential: unknown): Promise<Result<PasskeyLogin, ApiFailure>>
  updateProfile(displayName: string): Promise<Result<void, ApiFailure>>
  changePassword(current: string, next: string): Promise<Result<void, ApiFailure>>
  deleteAccount(password: string): Promise<Result<void, ApiFailure>>
  deletePasskey(credentialId: string): Promise<Result<void, ApiFailure>>
  revokeSession(sessionId: string): Promise<Result<void, ApiFailure>>
  listPasskeys(): Promise<Result<ReadonlyArray<PasskeyRow>, ApiFailure>>
  listSessions(): Promise<Result<ReadonlyArray<SessionRow>, ApiFailure>>
  revokeOtherSessions(): Promise<Result<{ readonly revoked: number }, ApiFailure>>
}

export interface WebAuthnPort {
  startRegistration(options: unknown): Promise<unknown>
  startAuthentication(options: unknown): Promise<unknown>
  supportsWebAuthn(): boolean
}
