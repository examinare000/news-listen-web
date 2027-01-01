import { describe, test, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import SignupPage from '@/app/signup/page'

const mockReplace = vi.fn()
const register = vi.fn()
const authStatusOverride = vi.hoisted(() => ({ current: 'unauthenticated' }))

vi.mock('@/contexts/AuthProvider', () => ({
  useAuth: () => ({
    view: { status: authStatusOverride.current === 'authenticated' ? 'authenticated' : 'anonymous', subject: null },
    login: vi.fn(),
    logout: vi.fn(),
    register,
    refreshMe: vi.fn(),
  }),
}))

const VALID_PASSWORD = 'Sup3r-Secret!!'

beforeEach(async () => {
  vi.clearAllMocks()
  authStatusOverride.current = 'unauthenticated'
  const { useRouter, useSearchParams } = await import('next/navigation')
  vi.mocked(useRouter).mockReturnValue({ replace: mockReplace } as unknown as ReturnType<typeof useRouter>)
  vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>)
})

async function fillValidForm(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText('ユーザーID'), 'newbie')
  await user.type(screen.getByLabelText('パスワード'), VALID_PASSWORD)
  await user.type(screen.getByLabelText('パスワード（確認）'), VALID_PASSWORD)
}

describe('SignupPage — invite prefill', () => {
  test('prefills the invite code field from ?invite= query param', async () => {
    const { useSearchParams } = await import('next/navigation')
    vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams('invite=E2ECODE') as unknown as ReturnType<typeof useSearchParams>)

    render(<SignupPage />)

    expect(await screen.findByLabelText('招待コード')).toHaveValue('E2ECODE')
  })
})

describe('SignupPage — client-side validation', () => {
  test('shows an error when the username fails the allowed pattern', async () => {
    const user = userEvent.setup()
    render(<SignupPage />)

    await user.type(screen.getByLabelText('ユーザーID'), 'A!')
    await user.type(screen.getByLabelText('パスワード'), VALID_PASSWORD)
    await user.type(screen.getByLabelText('パスワード（確認）'), VALID_PASSWORD)
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText(/ユーザーIDは/)).toBeInTheDocument()
    expect(register).not.toHaveBeenCalled()
  })

  test('shows an error when the password is too weak', async () => {
    const user = userEvent.setup()
    render(<SignupPage />)

    await user.type(screen.getByLabelText('ユーザーID'), 'newbie')
    await user.type(screen.getByLabelText('パスワード'), 'short1A')
    await user.type(screen.getByLabelText('パスワード（確認）'), 'short1A')
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText('パスワードは12文字以上にしてください')).toBeInTheDocument()
    expect(register).not.toHaveBeenCalled()
  })

  test('shows the minimum-length message and does not register when the password is 11 characters (3 classes)', async () => {
    const user = userEvent.setup()
    render(<SignupPage />)

    await user.type(screen.getByLabelText('ユーザーID'), 'newbie')
    await user.type(screen.getByLabelText('パスワード'), 'Abc12345678')
    await user.type(screen.getByLabelText('パスワード（確認）'), 'Abc12345678')
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText('パスワードは12文字以上にしてください')).toBeInTheDocument()
    expect(register).not.toHaveBeenCalled()
  })

  test('shows the 20-character upper-limit message and does not register when the password is 21 characters', async () => {
    const user = userEvent.setup()
    render(<SignupPage />)
    const tooLong = 'Abcdefghij12345678901'

    await user.type(screen.getByLabelText('ユーザーID'), 'newbie')
    await user.type(screen.getByLabelText('パスワード'), tooLong)
    await user.type(screen.getByLabelText('パスワード（確認）'), tooLong)
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText('パスワードは20文字以下にしてください')).toBeInTheDocument()
    expect(register).not.toHaveBeenCalled()
  })

  test('shows the character-class message for a 12-character password with only 2 classes', async () => {
    const user = userEvent.setup()
    render(<SignupPage />)

    await user.type(screen.getByLabelText('ユーザーID'), 'newbie')
    await user.type(screen.getByLabelText('パスワード'), 'abcdefgh1234')
    await user.type(screen.getByLabelText('パスワード（確認）'), 'abcdefgh1234')
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText('小文字・大文字・数字・記号のうち3種類以上を含めてください')).toBeInTheDocument()
    expect(register).not.toHaveBeenCalled()
  })

  test.each([
    ['12 characters', 'Abcd12345678'],
    ['20 characters', 'Abcdefghij1234567890'],
  ])('registers when the password is %s with 3 classes (boundary)', async (_label, password) => {
    register.mockResolvedValue({ ok: true, value: undefined })
    const user = userEvent.setup()
    render(<SignupPage />)

    await user.type(screen.getByLabelText('ユーザーID'), 'newbie')
    await user.type(screen.getByLabelText('パスワード'), password)
    await user.type(screen.getByLabelText('パスワード（確認）'), password)
    await user.click(screen.getByRole('button', { name: '登録する' }))

    await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
    expect(screen.queryByText('パスワードは20文字以下にしてください')).not.toBeInTheDocument()
  })

  test('the hint states 12-20 characters and 3 or more classes', () => {
    render(<SignupPage />)

    expect(screen.getByText('12〜20文字・小文字/大文字/数字/記号のうち3種類以上')).toBeInTheDocument()
    expect(screen.queryByText('12文字以上・小文字/大文字/数字/記号のうち3種類以上')).not.toBeInTheDocument()
  })

  test('shows an error when password confirmation does not match', async () => {
    const user = userEvent.setup()
    render(<SignupPage />)

    await user.type(screen.getByLabelText('ユーザーID'), 'newbie')
    await user.type(screen.getByLabelText('パスワード'), VALID_PASSWORD)
    await user.type(screen.getByLabelText('パスワード（確認）'), 'DifferentPassw0rd!!')
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText(/一致しません/)).toBeInTheDocument()
    expect(register).not.toHaveBeenCalled()
  })
})

describe('SignupPage — submit success', () => {
  test('calls register with the form values and replaces to "/"', async () => {
    register.mockResolvedValue({ ok: true, value: undefined })
    const user = userEvent.setup()
    const { useSearchParams } = await import('next/navigation')
    vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams('invite=E2ECODE') as unknown as ReturnType<typeof useSearchParams>)

    render(<SignupPage />)
    await user.type(screen.getByLabelText('ユーザーID'), 'newbie')
    await user.type(screen.getByLabelText('表示名（任意）'), 'Newbie')
    await user.type(screen.getByLabelText('パスワード'), VALID_PASSWORD)
    await user.type(screen.getByLabelText('パスワード（確認）'), VALID_PASSWORD)
    await user.click(screen.getByRole('button', { name: '登録する' }))

    await waitFor(() =>
      expect(register).toHaveBeenCalledWith({
        invite_code: 'E2ECODE',
        username: 'newbie',
        password: VALID_PASSWORD,
        display_name: 'Newbie',
      }),
    )
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/'))
  })

  // 回帰防止: register() 成功で status が 'authenticated' に変わると、下部の「既にログイン
  // 済みなら /feed へ」効果とレースし、root gate（オンボーディング判定）を素通りして直接
  // /feed へ飛んでしまうバグが実ブラウザ（Playwright）で発現した。
  test('does NOT also replace to "/feed" (would bypass the root onboarding gate)', async () => {
    register.mockResolvedValue({ ok: true, value: undefined })
    const user = userEvent.setup()

    render(<SignupPage />)
    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: '登録する' }))

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/'))
    expect(mockReplace).not.toHaveBeenCalledWith('/feed')
  })
})

describe('SignupPage — server error mapping', () => {
  test.each([
    [400, { kind: 'validation', detail: 'server detail', reason: 'rule' }, '招待コードが無効または期限切れです'],
    [409, { kind: 'conflict' }, 'このユーザーIDは使用できません'],
    [403, { kind: 'forbidden' }, '現在、新規登録は受け付けていません'],
    [
      429,
      { kind: 'rate_limited', retryAfterSeconds: undefined, scope: 'unknown', detail: 'server detail' },
      '試行回数が上限に達しました。しばらくしてからお試しください',
    ],
  ])('maps %i to the expected message', async (_status, failure, expected) => {
    register.mockResolvedValue({ ok: false, failure })
    const user = userEvent.setup()
    render(<SignupPage />)
    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText(expected)).toBeInTheDocument()
  })

  test('422 shows the server-provided validation detail', async () => {
    register.mockResolvedValue({
      ok: false,
      failure: { kind: 'validation', detail: 'password must not contain the username', reason: 'schema' },
    })
    const user = userEvent.setup()
    render(<SignupPage />)
    await fillValidForm(user)
    await user.click(screen.getByRole('button', { name: '登録する' }))

    expect(await screen.findByText('password must not contain the username')).toBeInTheDocument()
  })
})

describe('SignupPage — already authenticated', () => {
  test('replaces to "/feed" when already authenticated', async () => {
    authStatusOverride.current = 'authenticated'
    render(<SignupPage />)

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/feed'))
  })
})

describe('SignupPage — web-slice-account-01 の特性テスト', () => {
  async function submitWithUsername(raw: string) {
    const user = userEvent.setup()
    render(<SignupPage />)
    // user.type は先頭・末尾の空白もそのまま入力する
    await user.type(screen.getByLabelText('ユーザーID'), raw)
    await user.type(screen.getByLabelText('パスワード'), VALID_PASSWORD)
    await user.type(screen.getByLabelText('パスワード（確認）'), VALID_PASSWORD)
    await user.click(screen.getByRole('button', { name: '登録する' }))
  }

  test('web-slice-account-01: 大文字と前後の空白を含む ID は trim + lowercase されて register に渡る', async () => {
    register.mockResolvedValue({ ok: true, value: undefined })

    await submitWithUsername('  Alice_01 ')

    await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ username: 'alice_01' }))
  })

  test.each([['3 文字', 'abc'], ['32 文字', 'a'.repeat(32)]])('web-slice-account-01: ID が %s なら境界内なので register に渡る', async (_label, username) => {
    register.mockResolvedValue({ ok: true, value: undefined })

    await submitWithUsername(username)

    await waitFor(() => expect(register).toHaveBeenCalledTimes(1))
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ username }))
    expect(screen.queryByText(/ユーザーIDは/)).not.toBeInTheDocument()
  })

  test.each([['2 文字', 'ab'], ['33 文字', 'a'.repeat(33)], ['先頭が -', '-abc']])('web-slice-account-01: ID が %s なら「ユーザーIDは…」で拒否され、register は呼ばれない', async (_label, username) => {
    await submitWithUsername(username)

    expect(await screen.findByText(/ユーザーIDは/)).toBeInTheDocument()
    expect(register).not.toHaveBeenCalled()
  })
})
