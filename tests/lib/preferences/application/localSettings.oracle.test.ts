// @vitest-environment node
// LocalSettings の get・set の条件を崩した実装が落ちる検査（cq-090 C1・C2・C4、cq-091 C3。
// web-slice-repair-02 の S-01〜S-04・S-08）。cq-090 C1 は ctr-02/preferences-b が参照する条件でもある。
// storage は手書きの fake。infrastructure・context・page は値で import しない（unit の分類）。
//
// 検出しない形（条件表・分岐表の行の本文の外）:
// - get が非同期に（microtask・timer の後で）保存先へ書く・通知する・version を変える形。呼出の直後だけを比べる。
// - 登録外の get がその記述子を登録してしまい、後の set が書く形（set の登録外の条件 cq-091 C4 の側）。
// - 配列と plain object 以外の object（Date・Map・class の instance）の複製の仕方。見本は JSON の形だけ。
// - symbol の key や列挙されない own property の先に在る入れ子。
// - set の引数に渡した object を set が凍結・書き換える形（条件は get の戻り値・default・保持している値を定める）。
import { describe, expect, test } from 'vitest'
import { createLocalSettings } from '@/lib/preferences/application/localSettings'
import type { LocalSettings } from '@/lib/preferences/application/localSettings'
import type { LocalSettingsStore } from '@/lib/preferences/application/ports'
import { seenAchievementIds, timeFormat } from '@/lib/preferences/domain/settings'
import type { SettingDescriptor } from '@/lib/preferences/domain/settings'

// ---------------------------------------------------------------------------
// 共通の道具: 参照と凍結の照合
// ---------------------------------------------------------------------------

/** 自分自身を含め、入れ子で辿れる object・配列の全部。 */
function nodesOf(value: unknown): object[] {
  if (typeof value !== 'object' || value === null) return []
  return [value, ...Object.values(value).flatMap(nodesOf)]
}

interface Snapshot {
  readonly content: unknown
  readonly frozen: readonly boolean[]
  readonly extensible: readonly boolean[]
}

const snapshot = (value: unknown): Snapshot => ({
  content: structuredClone(value),
  frozen: nodesOf(value).map((node) => Object.isFrozen(node)),
  extensible: nodesOf(value).map((node) => Object.isExtensible(node)),
})

/** 持ち主の object（記述子の default・保存先が渡した object）が、書き換えも凍結もされていない。 */
function expectUntouched(value: unknown, before: Snapshot): void {
  expect(snapshot(value)).toEqual(before)
}

/** primitive は辿る先が無いので素通り。object・配列であることは、呼び手が先に内容の一致で確かめる。 */
function expectDeeplyFrozen(value: unknown): void {
  const nodes = nodesOf(value)
  expect(nodes.map((node) => Object.isFrozen(node))).toEqual(nodes.map(() => true))
}

/** どの 2 つの値の間にも、どの階でも同じ参照が無い。 */
function expectNoSharedReference(values: readonly unknown[]): void {
  const seen = new Set<object>()
  let shared = 0
  for (const value of values) {
    const nodes = new Set(nodesOf(value))
    for (const node of nodes) {
      if (seen.has(node)) shared += 1
      seen.add(node)
    }
  }
  expect(shared).toBe(0)
}

function deepFreeze<T>(value: T): T {
  for (const node of nodesOf(value)) Object.freeze(node)
  return value
}

// ---------------------------------------------------------------------------
// 共通の道具: 記述子と保存先の fake
// ---------------------------------------------------------------------------

function descriptor<T>(id: string, defaultValue: T, subjectScoped = true): SettingDescriptor<T> {
  return Object.freeze({ id, scope: 'local' as const, default: defaultValue, subjectScoped, normalize: (raw: unknown) => raw as T })
}

/** 保存先が渡す object の形。凍結して渡されても、get は別の参照を返す。 */
const HAND_OUT = {
  凍結なし: <T>(value: T): T => structuredClone(value),
  外側だけ凍結: <T>(value: T): T => Object.freeze(structuredClone(value)),
  全階を凍結: <T>(value: T): T => deepFreeze(structuredClone(value)),
} as const
type HandOutMode = keyof typeof HAND_OUT

interface FakeStorage extends LocalSettingsStore {
  /** write と clearSubjectScoped の呼出の列。 */
  readonly log: string[]
  /** 保存先が渡した object と、渡した時点の姿。 */
  readonly handouts: { readonly value: unknown; readonly before: Snapshot }[]
}

function createFakeStorage(initial: Record<string, unknown> = {}, mode: HandOutMode = '凍結なし'): FakeStorage {
  const saved = new Map<string, unknown>(Object.entries(initial))
  const log: string[] = []
  // clearSubjectScoped は引数を持たないので、read・write で受けた記述子から主体依存の id を覚える。
  const subjectIds = new Set<string>()
  const remember = (setting: SettingDescriptor<unknown>): void => {
    if (setting.subjectScoped) subjectIds.add(setting.id)
  }
  const handouts: { value: unknown; before: Snapshot }[] = []
  const handOut = <T>(value: T): T => {
    const given = HAND_OUT[mode](value)
    handouts.push({ value: given, before: snapshot(given) })
    return given
  }
  return {
    log,
    handouts,
    read: <T>(setting: SettingDescriptor<T>): T => {
      remember(setting)
      return saved.has(setting.id) ? handOut(saved.get(setting.id) as T) : setting.default
    },
    write: <T>(setting: SettingDescriptor<T>, value: T): T => {
      remember(setting)
      log.push(`write:${setting.id}`)
      saved.set(setting.id, value)
      return handOut(value)
    },
    clearSubjectScoped: () => {
      log.push('clearSubjectScoped')
      for (const id of subjectIds) saved.delete(id)
    },
  }
}

// ---------------------------------------------------------------------------
// 共通の道具: get の戻り値の観測
// ---------------------------------------------------------------------------

/**
 * 呼ぶたびに別の深く凍結した複製であることを観測する関数を作る。通知の中の get も「呼ぶたび」に入る。
 * 観測は、その前の通知の中で得た戻り値と、続けて 3 回呼んだ戻り値を、過去の戻り値・記述子の default・
 * 保存先が渡した object の全部と照合し、通知の中で得た件数を返す。
 */
function watchCopies(input: {
  readonly local: LocalSettings
  readonly setting: SettingDescriptor<unknown>
  readonly storage: FakeStorage
  /** 組み立てより前の default の姿。 */
  readonly defaultBefore: Snapshot
}): (expected: unknown) => number {
  const { local, setting, storage, defaultBefore } = input
  const returned: unknown[] = []
  const inNotification: unknown[] = []
  // get が通知する形では再帰するので、入れ子の呼出は止める（副作用は S-02 が assert で落とす）。
  let reading = false
  local.subscribe(() => {
    if (reading) return
    reading = true
    inNotification.push(local.get(setting))
    reading = false
  })
  return (expected) => {
    const notified = inNotification.splice(0)
    const results = [...notified, local.get(setting), local.get(setting), local.get(setting)]
    for (const result of results) {
      expect(result).toEqual(expected)
      expectDeeplyFrozen(result)
    }
    returned.push(...results)
    const owned = storage.handouts.map((handout) => handout.value)
    expectNoSharedReference([...returned, setting.default, ...owned])
    expectUntouched(setting.default, defaultBefore)
    for (const handout of storage.handouts) expectUntouched(handout.value, handout.before)
    return notified.length
  }
}

// ---------------------------------------------------------------------------
// 共通の道具: 値が object・配列の見本。既定値・保存先の値・set する値は互いに違う。
// ---------------------------------------------------------------------------

interface ObjectCase {
  readonly name: string
  /** 呼ぶたびに新しい default を持つ記述子を作る（検査の間で default を共有しない）。 */
  readonly make: () => SettingDescriptor<unknown>
  readonly defaultContent: unknown
  readonly stored: unknown
  readonly next: unknown
}

// null・false・0・''・{} は、複製が中身を落とす形と素通しする形を区別するための値。呼ぶたびに新しく作る。
const blankFields = () => ({ memo: null, done: false, streak: 0, title: '', extra: {} })
const blankItems = (): unknown[] => [null, false, 0, '', {}]

const nested = (day: string, label: string, count: number) => ({
  goal: { days: [day, `${day}-2`], note: { label, ...blankFields() } },
  history: [{ at: [count, ...blankItems()] }],
})

const entries = (tags: readonly string[], inner: readonly string[]): unknown[] => [
  { tags: [...tags], ...blankFields() },
  [...inner, ...blankItems()],
]

const OBJECT_CASES: readonly ObjectCase[] = [
  {
    name: '凍結済みの配列（組み込みの seenAchievementIds）',
    make: () => seenAchievementIds,
    defaultContent: [],
    stored: ['stored-a', 'stored-b'],
    next: ['next-c'],
  },
  {
    name: '可変の配列',
    make: () => descriptor('mutableList', ['default-x', 'default-y']),
    defaultContent: ['default-x', 'default-y'],
    stored: ['stored-z'],
    next: ['next-p', 'next-q', 'next-r'],
  },
  {
    name: '配列の中の object と配列',
    make: () => descriptor('entries', entries(['default'], ['default-inner']), false),
    defaultContent: entries(['default'], ['default-inner']),
    stored: entries(['stored-1', 'stored-2'], ['stored-inner']),
    next: entries(['next'], ['next-inner-1', 'next-inner-2']),
  },
  {
    name: '入れ子の object',
    make: () => descriptor('profile', nested('mon', 'default', 1)),
    defaultContent: nested('mon', 'default', 1),
    stored: nested('tue', 'stored', 2),
    next: nested('wed', 'next', 3),
  },
  {
    name: '外側だけ凍結した入れ子の既定値',
    make: () =>
      descriptor('sealedOuter', Object.freeze({ list: [{ id: 'default', ...blankFields() }, ...blankItems()] }), false),
    defaultContent: { list: [{ id: 'default', ...blankFields() }, ...blankItems()] },
    stored: { list: [{ id: 'stored' }, { id: 'stored-2', ...blankFields() }] },
    next: { list: blankItems() },
  },
  {
    name: '空の object の既定値',
    make: () => descriptor('emptyObject', {}),
    defaultContent: {},
    stored: { only: {} },
    next: { list: [{}] },
  },
]

interface PrimitiveCase {
  readonly name: string
  readonly make: () => SettingDescriptor<unknown>
  readonly defaultValue: unknown
  readonly stored: unknown
  readonly next: unknown
}

const primitiveCase = (name: string, defaultValue: unknown, stored: unknown, next: unknown): PrimitiveCase => ({
  name,
  make: () => descriptor(`primitive:${name}`, defaultValue),
  defaultValue,
  stored,
  next,
})

// null は typeof が 'object' になる primitive。
const PRIMITIVE_CASES: readonly PrimitiveCase[] = [
  primitiveCase('文字列', 'default', 'stored', 'next'),
  primitiveCase('数値 0 の保存値', 1.5, 0, 2.5),
  primitiveCase('false の保存値', true, false, true),
  primitiveCase('null の保存値', 'default', null, 'next'),
  primitiveCase('null の既定値', null, 'stored', null),
]

// ---------------------------------------------------------------------------
// S-01: 登録外の記述子の get と、登録済みの primitive の get
// ---------------------------------------------------------------------------

describe('cq-090 C1 S-01: 登録外の記述子の get（object・配列は別の深く凍結した複製、primitive は既定値）', () => {
  test.each(OBJECT_CASES)('cq-090 C1 S-01: 登録外の $name', ({ make, defaultContent }) => {
    const setting = make()
    const defaultBefore = snapshot(setting.default)
    const storage = createFakeStorage()
    const local = createLocalSettings({ storage, settings: [timeFormat] })
    const observe = watchCopies({ local, setting, storage, defaultBefore })

    observe(defaultContent) // 組み立て直後
    local.set(timeFormat, 'relative')
    expect(observe(defaultContent)).toBeGreaterThan(0) // 登録済みへの set の後（通知の中の get を含む）
    local.clearSubjectScoped()
    expect(observe(defaultContent)).toBeGreaterThan(0) // 主体依存の戻しの後
  })

  test.each(PRIMITIVE_CASES)('cq-090 C1 S-01: 登録外の primitive（$name）は既定値そのもの', ({ make, defaultValue }) => {
    const local = createLocalSettings({ storage: createFakeStorage(), settings: [timeFormat] })
    const setting = make()
    const expectDefault = (): void => {
      expect(local.get(setting)).toBe(defaultValue)
      expect(local.get(setting)).toBe(defaultValue)
    }

    expectDefault()
    local.set(timeFormat, 'relative')
    expectDefault()
    local.clearSubjectScoped()
    expectDefault()
  })
})

describe('cq-090 C1 S-01: 登録済みの primitive の get は、保持している値そのもの', () => {
  test.each(PRIMITIVE_CASES)(
    'cq-090 C1 S-01: 登録済みの primitive（$name）',
    ({ make, defaultValue, stored, next }) => {
      const setting = make()
      const local = createLocalSettings({
        storage: createFakeStorage({ [setting.id]: stored }),
        settings: [setting],
      })

      expect(local.get(setting)).toBe(stored)
      expect(local.get(setting)).toBe(stored)
      local.set(setting, next)
      expect(local.get(setting)).toBe(next)
      local.clearSubjectScoped()
      expect(local.get(setting)).toBe(defaultValue)
    },
  )
})

// ---------------------------------------------------------------------------
// S-08: 登録済みの object・配列の get
// ---------------------------------------------------------------------------

const HELD_CASES = OBJECT_CASES.flatMap((objectCase) =>
  (Object.keys(HAND_OUT) as HandOutMode[]).map((mode) => ({ ...objectCase, mode })),
)

describe('cq-090 C1 S-08: 登録済みの object・配列は、呼ぶたびに別の深く凍結した複製を返す', () => {
  test.each(HELD_CASES)(
    'cq-090 C1 S-08: $name（保存先が渡す形: $mode）',
    ({ make, defaultContent, stored, next, mode }) => {
      const setting = make()
      const defaultBefore = snapshot(setting.default)
      const storage = createFakeStorage({ [setting.id]: stored }, mode)
      const local = createLocalSettings({ storage, settings: [setting] })
      const observe = watchCopies({ local, setting, storage, defaultBefore })

      // 前提: 3 つの段階の値は互いに違う（どれを返しても同じ、にならない）。
      expect(stored).not.toEqual(defaultContent)
      expect(next).not.toEqual(stored)
      expect(next).not.toEqual(defaultContent)

      observe(stored) // 保存先から読んだ値
      local.set(setting, next)
      expect(storage.log).toContain(`write:${setting.id}`) // 前提: set が保存先まで届いた
      expect(observe(next)).toBeGreaterThan(0) // set の後の値（通知の中の get を含む）
      local.clearSubjectScoped()
      // 主体依存の戻しの後の値（主体依存でなければ保持）
      expect(observe(setting.subjectScoped ? defaultContent : next)).toBeGreaterThan(0)
    },
  )

  // 初回起動: 保持値が記述子の default そのもの。
  test.each(OBJECT_CASES)('cq-090 C1 S-08: $name（保存なし）', ({ make, defaultContent, next }) => {
    const setting = make()
    const defaultBefore = snapshot(setting.default)
    const storage = createFakeStorage()
    const local = createLocalSettings({ storage, settings: [setting] })
    const observe = watchCopies({ local, setting, storage, defaultBefore })

    observe(defaultContent) // set の前
    local.set(setting, next)
    expect(observe(next)).toBeGreaterThan(0)
    local.clearSubjectScoped()
    expect(observe(setting.subjectScoped ? defaultContent : next)).toBeGreaterThan(0)
  })
})

// ---------------------------------------------------------------------------
// S-02: get は読むだけ（保存先への書込・通知・version を起こさない）
// ---------------------------------------------------------------------------

const HELD_PRIMITIVE = descriptor('heldPrimitive', 'default')
const HELD_ARRAY = descriptor<readonly string[]>('heldArray', ['default'])
const HELD_NESTED = descriptor('heldNested', nested('mon', 'default', 1), false)

const READ_TARGETS: readonly { readonly name: string; readonly target: SettingDescriptor<unknown> }[] = [
  { name: '登録済みの primitive', target: HELD_PRIMITIVE },
  { name: '登録済みの配列', target: HELD_ARRAY },
  { name: '登録済みの入れ子の object', target: HELD_NESTED },
  { name: '登録外の primitive の既定値', target: descriptor('loosePrimitive', 'default', false) },
  { name: '登録外の凍結済み配列の既定値', target: seenAchievementIds },
  { name: '登録外の可変配列の既定値', target: descriptor('looseArray', ['default']) },
  { name: '登録外の入れ子の既定値', target: descriptor('looseNested', nested('mon', 'default', 1), false) },
]

// 保存なしでは、登録済みの保持値が記述子の default そのもの（初回起動）。
const SAVED_STATES = [
  {
    savedName: '保存あり',
    initial: { heldPrimitive: 'stored', heldArray: ['stored'], heldNested: nested('tue', 'stored', 2) },
  },
  { savedName: '保存なし', initial: {} },
] as const

const READ_CASES = READ_TARGETS.flatMap((entry) => SAVED_STATES.map((state) => ({ ...entry, ...state })))

describe('cq-090 C2 S-02: get は保存先へ書かず、通知せず、version を変えない', () => {
  test.each(READ_CASES)('cq-090 C2 S-02: $name の get（$savedName）', ({ target, initial }) => {
    const storage = createFakeStorage(initial)
    const local = createLocalSettings({ storage, settings: [HELD_PRIMITIVE, HELD_ARRAY, HELD_NESTED] })
    let notified = 0
    local.subscribe(() => {
      notified += 1
    })
    const observed = () => ({ log: [...storage.log], notified, version: local.version() })
    const expectReadOnly = (): void => {
      const before = observed()
      local.get(target)
      expect(observed()).toEqual(before)
      local.get(target)
      expect(observed()).toEqual(before)
    }

    expectReadOnly() // 組み立て直後

    // 対照: 書けば、同じ記録が 3 つとも変わる。
    const beforeWrite = observed()
    local.set(HELD_PRIMITIVE, 'next')
    expect(observed().log.length).toBeGreaterThan(beforeWrite.log.length)
    expect(observed().notified).toBeGreaterThan(beforeWrite.notified)
    expect(observed().version).toBeGreaterThan(beforeWrite.version)

    expectReadOnly() // set の後（version が 0 でない）
    local.clearSubjectScoped()
    expectReadOnly() // 主体依存の戻しの後
  })
})

// ---------------------------------------------------------------------------
// S-03: 登録外の記述子は、保存先や別の記述子の値でなく、自分の既定値を返す
// ---------------------------------------------------------------------------

const UNREGISTERED_CASES = [
  ...OBJECT_CASES.map(({ name, make, defaultContent, stored }) => ({ name, make, defaultContent, stored })),
  ...PRIMITIVE_CASES.map(({ name, make, defaultValue, stored }) => ({
    name,
    make,
    defaultContent: defaultValue,
    stored,
  })),
]

describe('cq-090 C4 S-03: 登録外の記述子の get は記述子の既定値を返す', () => {
  test.each(UNREGISTERED_CASES)(
    'cq-090 C4 S-03: 保存先に別の値が在る $name',
    ({ make, defaultContent, stored }) => {
      const setting = make()
      const storage = createFakeStorage({ [setting.id]: stored })
      const local = createLocalSettings({ storage, settings: [timeFormat] })

      expect(stored).not.toEqual(defaultContent)
      expect(storage.read(setting)).toEqual(stored)
      expect(local.get(setting)).toEqual(defaultContent)
    },
  )

  test.each(UNREGISTERED_CASES)(
    'cq-090 C4 S-03: 同じ id の登録済みの記述子が別の値を持つ $name',
    ({ make, defaultContent, stored }) => {
      const setting = make()
      const twin: SettingDescriptor<unknown> = { ...setting }
      const local = createLocalSettings({
        storage: createFakeStorage({ [setting.id]: stored }),
        settings: [twin],
      })

      expect(local.get(twin)).toEqual(stored)
      expect(local.get(setting)).toEqual(defaultContent)
    },
  )
})

// ---------------------------------------------------------------------------
// S-04: write が同期 throw したら、値・version・通知は変わらない
// ---------------------------------------------------------------------------

interface WriteCase {
  readonly name: string
  readonly make: () => SettingDescriptor<unknown>
  readonly stored: unknown
  readonly next: unknown
  readonly rejected: unknown
}

// 既定値・保存先の値・成功した set の値・失敗する set の値は、どれも互いに違う。
const WRITE_CASES: readonly WriteCase[] = [
  {
    name: '登録済みの primitive',
    make: () => descriptor('speed', 'default'),
    stored: 'stored',
    next: 'next',
    rejected: 'rejected',
  },
  {
    name: '登録済みの配列',
    make: () => seenAchievementIds,
    stored: ['stored'],
    next: ['next'],
    rejected: ['rejected'],
  },
  {
    name: '登録済みの入れ子の object',
    make: () => descriptor('profile', nested('mon', 'default', 1), false),
    stored: nested('tue', 'stored', 2),
    next: nested('wed', 'next', 3),
    rejected: nested('thu', 'rejected', 4),
  },
]

const THROW_REASONS: readonly { readonly reasonName: string; readonly reason: unknown }[] = [
  { reasonName: 'Error', reason: new Error('write failed') },
  { reasonName: '文字列', reason: 'write failed' },
  { reasonName: 'object', reason: { code: 'quota' } },
  { reasonName: 'undefined', reason: undefined },
]

const FAILING_WRITES = WRITE_CASES.flatMap((writeCase) => THROW_REASONS.map((entry) => ({ ...writeCase, ...entry })))

describe('cq-091 C3 S-04: write が throw したら例外を伝播し、値・version・通知は変わらない', () => {
  test.each(FAILING_WRITES)(
    'cq-091 C3 S-04: $name（throw する理由: $reasonName）',
    ({ make, stored, next, rejected, reason }) => {
      const setting = make()
      const defaultBefore = snapshot(setting.default)
      const storage = createFakeStorage({ [setting.id]: stored })
      let failing = false
      const local = createLocalSettings({
        storage: {
          ...storage,
          write: <T>(target: SettingDescriptor<T>, value: T): T => {
            if (failing) throw reason
            return storage.write(target, value)
          },
        },
        settings: [setting],
      })
      let notified = 0
      local.subscribe(() => {
        notified += 1
      })
      const observe = watchCopies({ local, setting, storage, defaultBefore })

      const expectRejectedWrite = (kept: unknown): void => {
        const before = { notified, version: local.version() }
        failing = true
        let caught: { readonly reason: unknown } | null = null
        try {
          local.set(setting, rejected)
        } catch (error) {
          caught = { reason: error }
        }
        failing = false

        expect(caught).not.toBeNull()
        expect(caught?.reason).toBe(reason)
        expect({ notified, version: local.version() }).toEqual(before)
        observe(kept)
      }

      // 前提: 保持している値は既定値と違う（既定値へ戻す実装と区別できる）。
      expect(stored).not.toEqual(setting.default)
      expect(next).not.toEqual(setting.default)

      expectRejectedWrite(stored) // 保存先から読んだ値を保持している状態

      local.set(setting, next) // 対照: 成功する write は値・version・通知を変える
      observe(next)
      expect(local.version()).toBeGreaterThan(0)
      expect(notified).toBeGreaterThan(0)

      expectRejectedWrite(next) // set で保存した値を保持している状態
    },
  )
})
