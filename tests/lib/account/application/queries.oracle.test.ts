// @vitest-environment node
// Account の一覧 query の失敗値・成功値・書込の無呼出の検査（cq-020・cq-021・account:ctr-02・account:ctr-03。web-slice-oracle-03）。
// 失敗の Result の外側と失敗値の凍結・複製は検査しない（web-dec-241）。
//
// 分類の理由: AccountGateway は型だけの port で、本物の infrastructure を値で import しない（台帳の unit 分類）。
import { describe, expect, test } from 'vitest'
import { createAccountCommands } from '@/lib/account/application/commands'
import type { AccountGateway, WebAuthnPort } from '@/lib/account/application/ports'
import { createAccountQueries } from '@/lib/account/application/queries'
import type { PasskeyRow, SessionRow } from '@/lib/account/application/readModels'
import type { ApiFailure } from '@/lib/shared/apiFailure'
import type { Result } from '@/lib/shared/result'

// ---------------------------------------------------------------------------
// fake と helper
// ---------------------------------------------------------------------------
type Row = SessionRow | PasskeyRow
type ListResult = Result<ReadonlyArray<Row>, ApiFailure>
type ListName = 'listSessions' | 'listPasskeys'

const SESSIONS: ReadonlyArray<SessionRow> = [
  { id: 's1', deviceLabel: 'Chrome', createdAt: '2026-01-01T00:00:00Z', lastUsedAt: '2026-01-02T00:00:00Z', isCurrent: true },
  { id: 's2', deviceLabel: null, createdAt: '2026-01-03T00:00:00Z', lastUsedAt: null, isCurrent: false },
]
const PASSKEYS: ReadonlyArray<PasskeyRow> = [
  { credentialId: 'c1', name: 'MacBook', createdAt: '2026-02-01T00:00:00Z', lastUsedAt: null },
  { credentialId: 'c2', name: null, createdAt: '2026-02-02T00:00:00Z', lastUsedAt: '2026-02-03T00:00:00Z' },
]

const unused = (): never => {
  throw new Error('この test では使わない')
}
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** gateway の呼出はすべて 1 つの記録に残る。query が書込を呼べば、ここに現れる。 */
function harness(respond: () => Promise<ListResult>) {
  const calls: string[] = []
  const record = <T>(name: string, result: T): T => {
    calls.push(name)
    return result
  }
  const write = (name: string) => () => record(name, Promise.resolve({ ok: true as const, value: undefined }))
  const gateway: AccountGateway = {
    listSessions: () => record('listSessions', respond() as ReturnType<AccountGateway['listSessions']>),
    listPasskeys: () => record('listPasskeys', respond() as ReturnType<AccountGateway['listPasskeys']>),
    logout: write('logout'),
    updateProfile: write('updateProfile'),
    changePassword: write('changePassword'),
    deleteAccount: write('deleteAccount'),
    deletePasskey: write('deletePasskey'),
    revokeSession: write('revokeSession'),
    revokeOtherSessions: () => record('revokeOtherSessions', Promise.resolve({ ok: true, value: { revoked: 0 } })),
    getMe: unused,
    login: unused,
    register: unused,
    getPasskeyRegisterOptions: unused,
    getPasskeyLoginOptions: unused,
    verifyPasskeyRegistration: unused,
    verifyPasskeyLogin: unused,
  }
  const webAuthn: WebAuthnPort = {
    startRegistration: unused,
    startAuthentication: unused,
    supportsWebAuthn: () => true,
  }
  return {
    calls,
    queries: createAccountQueries({ gateway }),
    commands: createAccountCommands({ gateway, webAuthn }),
  }
}

interface Entry {
  readonly name: ListName
  readonly rows: ReadonlyArray<Row>
  readonly failureId: string
  readonly valueId: string
  readonly noWriteId: string
}

const ENTRIES: readonly Entry[] = [
  {
    name: 'listSessions',
    rows: SESSIONS,
    failureId: 'cq-020 C2',
    valueId: 'account:ctr-02-listSessions-a/b',
    noWriteId: 'account:ctr-03-g',
  },
  {
    name: 'listPasskeys',
    rows: PASSKEYS,
    failureId: 'cq-021 C2',
    valueId: 'account:ctr-02-listPasskeys-a/b',
    noWriteId: 'account:ctr-03-h',
  },
]

// ---------------------------------------------------------------------------
// 失敗 Result は、呼んだ回のものがそのまま返る
// ---------------------------------------------------------------------------
describe('cq-020 C2・cq-021 C2: 一覧 query は各回の gateway の失敗 Result を返す', () => {
  test.each(ENTRIES)('$failureId — $name() は 2 回目にも、その回の失敗 Result を返す', async ({ name }) => {
    const failures: readonly ListResult[] = [
      { ok: false, failure: { kind: 'network' } },
      { ok: false, failure: { kind: 'server', status: 500 } },
    ]
    let call = 0
    const { queries } = harness(() => Promise.resolve(failures[call++]))

    const first = await queries[name]()
    const second = await queries[name]()

    expect(first).toBe(failures[0])
    expect(second).toBe(failures[1])
  })
})

// ---------------------------------------------------------------------------
// 成功値は、呼ぶたびに新しい凍結済みの object
// ---------------------------------------------------------------------------
const VALUE_CASES = ENTRIES.flatMap((entry) => [
  { ...entry, label: '非空', source: entry.rows },
  { ...entry, label: '空', source: [] as ReadonlyArray<Row> },
])

describe('account:ctr-02: 一覧 query の成功値は凍結済みで、呼出の間でも gateway とも共有しない', () => {
  test.each(VALUE_CASES)('$valueId — $name() の値（$label）', async ({ name, source }) => {
    // gateway は同じ配列を 2 回返す（凍結していない複製にして、query が凍結するかを見る）。
    const gatewayRows = source.map((row) => ({ ...row }))
    const expected = structuredClone(gatewayRows)
    const { queries } = harness(() => Promise.resolve({ ok: true, value: gatewayRows }))

    const first = await queries[name]()
    const second = await queries[name]()

    if (!first.ok || !second.ok) throw new Error('成功を期待')
    for (const value of [first.value, second.value] as ReadonlyArray<ReadonlyArray<Row>>) {
      expect(value).toStrictEqual(expected)
      expect(Object.isFrozen(value)).toBe(true)
      expect(value).not.toBe(gatewayRows)
      value.forEach((row, index) => {
        expect(Object.isFrozen(row)).toBe(true)
        expect(row).not.toBe(gatewayRows[index])
      })
    }
    expect(second.value).not.toBe(first.value)
    first.value.forEach((row, index) => expect(second.value[index]).not.toBe(row))
  })
})

// ---------------------------------------------------------------------------
// 失敗と reject では、伝えるだけで書込を呼ばない
// ---------------------------------------------------------------------------
/** 対照: 同じ記録に、command の呼出は残る。 */
async function expectCommandIsRecorded(h: ReturnType<typeof harness>, name: ListName): Promise<void> {
  await h.commands.revokeSession('s1')
  expect(h.calls).toStrictEqual([name, 'revokeSession'])
}

describe('account:ctr-03-g・h: 一覧 query は失敗しても書込を呼ばない', () => {
  test.each(ENTRIES)('$noWriteId — $name() が失敗 Result のとき、同じ参照を返して書込の記録は 0', async ({ name }) => {
    const failed: ListResult = { ok: false, failure: { kind: 'server', status: 500 } }
    const h = harness(() => Promise.resolve(failed))

    const result = await h.queries[name]()
    await flush()

    expect(result).toBe(failed)
    expect(h.calls).toStrictEqual([name])
    await expectCommandIsRecorded(h, name)
  })

  test.each(ENTRIES)('$noWriteId — $name() が reject のとき、同じ例外が伝わって書込の記録は 0', async ({ name }) => {
    const error = new Error('gateway が落ちた')
    const h = harness(() => Promise.reject(error))

    await expect(h.queries[name]()).rejects.toBe(error)
    await flush()

    expect(h.calls).toStrictEqual([name])
    await expectCommandIsRecorded(h, name)
  })
})
