// @vitest-environment node
// Admin の一覧 query が空の成功値でも凍結した新しい配列を返すこと（admin:ctr-02-a・b。web-slice-oracle-04）。
// fake は毎回同じ配列の instance を返すので、gateway の配列を素通しする実装も別参照の assert で分かる。
// 非空の行は、同じ assert が中身のある成功値にも成り立つことの対照。
//
// 分類の理由: queries.ts（APP）だけを値で import する unit。
import { describe, expect, test } from 'vitest'
import { createAdminQueries } from '@/lib/admin/application/queries'
import type { AdminQueries } from '@/lib/admin/application/queries'
import type { AdminGateway, AdminUserRecord, FeaturedSiteRecord, InviteRecord } from '@/lib/admin/application/ports'

const USER: AdminUserRecord = { username: 'alice', displayName: 'Alice', role: 'user' }
const INVITE: InviteRecord = { id: 'i1', note: null, status: 'active', useCount: 0, maxUses: 1, expiresAt: null, createdBy: 'root' }
const SITE: FeaturedSiteRecord = {
  id: 's1',
  name: 'Site',
  url: 'https://example.com',
  thumbnailUrl: null,
  description: null,
  category: 'sports',
  order: 0,
}

function setup(size: 0 | 1) {
  const users = size === 0 ? [] : [USER]
  const invites = size === 0 ? [] : [INVITE]
  const sites = size === 0 ? [] : [SITE]
  const unused = () => Promise.reject(new Error('not used'))
  const gateway: AdminGateway = {
    listUsers: () => Promise.resolve({ ok: true, value: users }),
    listInvites: () => Promise.resolve({ ok: true, value: invites }),
    listFeaturedSites: () => Promise.resolve({ ok: true, value: sites }),
    getMetrics: unused,
    createUser: unused,
    updateUser: unused,
    deleteUser: unused,
    createInvite: unused,
    revokeInvite: unused,
    createFeaturedSite: unused,
    updateFeaturedSite: unused,
    deleteFeaturedSite: unused,
  }
  return { queries: createAdminQueries({ gateway }), source: { listUsers: users, listInvites: invites, listFeaturedSites: sites } }
}

async function valueOf(queries: AdminQueries, name: 'listUsers' | 'listInvites' | 'listFeaturedSites') {
  const result = await queries[name]()
  if (!result.ok) throw new Error(`${name} が失敗した`)
  return result.value
}

describe.each(['listUsers', 'listInvites', 'listFeaturedSites'] as const)('admin:ctr-02-a admin:ctr-02-b %s', (name) => {
  test.each([
    ['空', 0],
    ['非空（対照）', 1],
  ] as const)('admin:ctr-02-a admin:ctr-02-b: %s の成功は凍結した配列で、2 回は別の配列、gateway の配列とも別', async (_label, size) => {
    const { queries, source } = setup(size)

    const first = await valueOf(queries, name)
    const second = await valueOf(queries, name)

    expect(first).toHaveLength(size)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(second)).toBe(true)
    expect(second).not.toBe(first)
    expect(first).not.toBe(source[name])
    expect(second).not.toBe(source[name])
  })
})
