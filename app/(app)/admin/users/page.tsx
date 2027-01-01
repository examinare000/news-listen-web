'use client'

import React, { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useAuth } from '@/contexts/AuthProvider'
import { useAdminCommands } from '@/contexts/useAdminCommands'
import { useAdminQueries } from '@/contexts/useAdminQueries'
import { isAdmin } from '@/lib/account/domain/adminAccess'
import { validatePassword } from '@/lib/account/domain/password'
import type { UserRole } from '@/lib/account/domain/role'
import type { AdminUserRow } from '@/lib/admin/application/readModels'
import { canChangeRole, canDelete } from '@/lib/admin/domain/userGuard'
import { AdminGate } from '@/components/AdminGate'

// 管理者用ユーザー管理画面。一覧・作成・ロール変更・削除を行う。
// admin ロール以外には操作 UI を出さない（バックエンドでも require_admin で 403）。
// gating（未認証・非 admin・読み込み中）は AdminGate に集約する（web-contract-19）。
export default function AdminUsersPage() {
  return (
    <AdminGate title="ユーザー管理">
      <AdminUsersPanel />
    </AdminGate>
  )
}

function AdminUsersPanel() {
  const { view } = useAuth()
  const commands = useAdminCommands()
  const queries = useAdminQueries()

  const [users, setUsers] = useState<ReadonlyArray<AdminUserRow>>([])
  const [loadError, setLoadError] = useState('')

  // 作成フォーム
  const [newUsername, setNewUsername] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newDisplayName, setNewDisplayName] = useState('')
  const [newRole, setNewRole] = useState<UserRole>('user')
  const [formError, setFormError] = useState('')

  const reload = useCallback(async () => {
    setLoadError('')
    try {
      const result = await queries.listUsers()
      if (!result.ok) {
        setLoadError('ユーザー一覧の取得に失敗しました')
        return
      }
      setUsers(result.value)
    } catch {
      setLoadError('ユーザー一覧の取得に失敗しました')
    }
  }, [queries])

  // AdminGate が granted のときだけ mount するため、ロード effect は無条件でよい。
  useEffect(() => {
    void reload()
  }, [reload])

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault()
    setFormError('')
    if (!newUsername || !validatePassword(newPassword).ok) {
      setFormError('ユーザーIDと12〜20文字のパスワードを入力してください')
      return
    }
    try {
      const result = await commands.createUser({
        username: newUsername,
        password: newPassword,
        displayName: newDisplayName || undefined,
        role: newRole,
      })
      if (!result.ok) {
        setFormError('ユーザー作成に失敗しました（既に存在する可能性があります）')
        return
      }
      setNewUsername('')
      setNewPassword('')
      setNewDisplayName('')
      setNewRole('user')
      await reload()
    } catch {
      setFormError('ユーザー作成に失敗しました（既に存在する可能性があります）')
    }
  }

  async function handleDelete(username: string) {
    try {
      const result = await commands.deleteUser(username)
      if (!result.ok) {
        setLoadError(`${username} の削除に失敗しました`)
        return
      }
      await reload()
    } catch {
      setLoadError(`${username} の削除に失敗しました`)
    }
  }

  async function handleToggleRole(target: AdminUserRow) {
    const nextRole: UserRole = isAdmin(target) ? 'user' : 'admin'
    try {
      const result = await commands.updateUser(target.username, { role: nextRole })
      if (!result.ok) {
        setLoadError(`${target.username} のロール変更に失敗しました`)
        return
      }
      await reload()
    } catch {
      setLoadError(`${target.username} のロール変更に失敗しました`)
    }
  }

  return (
    <>
      <div className="page-header">
        <div>
          <h1 className="page-title">ユーザー管理</h1>
          <div className="page-subtitle">ユーザーの一覧・作成・削除（管理者のみ）</div>
        </div>
      </div>

      <div className="content-area content-narrow">
        {/* 作成フォーム */}
        <section className="settings-section">
          <div className="settings-section-header">
            <h2 className="settings-section-title">ユーザーを追加</h2>
          </div>
          <form onSubmit={handleCreate} style={{ padding: '0 20px 16px', display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input
              className="form-input"
              type="text"
              placeholder="ユーザーID"
              value={newUsername}
              onChange={(e) => setNewUsername(e.target.value)}
              aria-label="新規ユーザーID"
            />
            <input
              className="form-input"
              type="password"
              placeholder="パスワード（12〜20文字）"
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              aria-label="新規パスワード"
            />
            <input
              className="form-input"
              type="text"
              placeholder="表示名（任意）"
              value={newDisplayName}
              onChange={(e) => setNewDisplayName(e.target.value)}
              aria-label="新規表示名"
            />
            <select
              className="select-input"
              value={newRole}
              onChange={(e) => setNewRole(e.target.value as UserRole)}
              aria-label="新規ロール"
            >
              <option value="user">user</option>
              <option value="admin">admin</option>
            </select>
            {formError && <p className="form-error">{formError}</p>}
            <button className="btn btn-primary" type="submit" style={{ alignSelf: 'flex-end' }}>
              追加
            </button>
          </form>
        </section>

        {/* 一覧 */}
        <section className="settings-section">
          <div className="settings-section-header">
            <h2 className="settings-section-title">ユーザー一覧</h2>
          </div>
          {loadError && <p className="form-error" style={{ padding: '0 20px' }}>{loadError}</p>}
          <ul style={{ listStyle: 'none', margin: 0, padding: 0 }}>
            {users.map((u) => (
              <li key={u.username} className="settings-row">
                <div>
                  <div className="settings-row-label">
                    {u.displayName}（{u.username}）
                  </div>
                  <div className="settings-row-desc">ロール: {u.role}</div>
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  {/* 自分自身のロール変更・削除はさせない（自己ロックアウト防止。サーバー側でも
                      最後の admin は 409 で保護される） */}
                  {canChangeRole(view.subject, u) && (
                    <button className="btn btn-ghost" onClick={() => handleToggleRole(u)} aria-label={`${u.username} のロールを変更`}>
                      {isAdmin(u) ? 'user へ' : 'admin へ'}
                    </button>
                  )}
                  {canDelete(view.subject, u) && (
                    <button className="btn btn-ghost" onClick={() => handleDelete(u.username)} aria-label={`${u.username} を削除`}>
                      削除
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>

        <Link className="btn btn-ghost" href="/settings">
          設定へ戻る
        </Link>
      </div>
    </>
  )
}
