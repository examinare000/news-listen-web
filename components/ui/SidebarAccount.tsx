'use client'

import React from 'react'
import { useAuth } from '@/contexts/AuthProvider'
import { formatAuthUserLabel } from '@/lib/presentation/format'
import { LogoutButton } from '@/components/ui/LogoutButton'

/**
 * サイドバー下部に常設するアカウントステータス・ログアウトパーツ。
 * 認証済み状態のときのみ表示。未認証・ローディング中は何も描画しない。
 */
export function SidebarAccount() {
  const { view } = useAuth()

  // 認証済み以外は何も描画しない
  if (view.status !== 'authenticated' || !view.subject) {
    return null
  }

  return (
    <div className="sidebar-account">
      <div className="sidebar-account-label">
        {formatAuthUserLabel(view.subject)}
      </div>
      <LogoutButton />
    </div>
  )
}
