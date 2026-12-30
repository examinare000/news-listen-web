import type { SettingDescriptor } from '@/lib/preferences/domain/settings'
import type { LocalSettingsStore } from './ports'

export interface LocalSettings {
  readonly get: <T>(setting: SettingDescriptor<T>) => T
  readonly set: <T>(setting: SettingDescriptor<T>, value: T) => void
  readonly clearSubjectScoped: () => void
  readonly subscribe: (listener: () => void) => () => void
  readonly version: () => number
}

// object・配列は複製してから凍結する。元の object（記述子の default・保存先が渡した値）は持ち主のもので、凍結しない。
// 今の記述子の値は primitive と string の配列だけで、JSON の形を前提に配列と object の 2 つを辿る。
// SettingDescriptor<T> の型はそれ以外も許すので、Date や Map を値にする記述子を足すときはここも直す。
function frozenCopy(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value
  const copy: unknown = Array.isArray(value)
    ? value.map((item: unknown) => frozenCopy(item))
    : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, frozenCopy(item)]))
  return Object.freeze(copy)
}

export function createLocalSettings(input: {
  readonly storage: LocalSettingsStore
  readonly settings: readonly SettingDescriptor<unknown>[]
}): LocalSettings {
  const { storage, settings } = input
  const values = new Map<SettingDescriptor<unknown>, unknown>()
  for (const setting of settings) {
    values.set(setting, storage.read<unknown>(setting))
  }
  const listeners = new Set<() => void>()
  let version = 0

  // version を通知より先に増やす。購読側（useSyncExternalStore）は通知の中で同期に version を読んで比べる。
  const publish = (): void => {
    version += 1
    for (const listener of [...listeners]) listener()
  }

  return {
    get: <T,>(setting: SettingDescriptor<T>): T =>
      // values は登録済みの記述子から作った値だけを持ち、値は同じ記述子の normalize 済みなので T である。
      frozenCopy(values.has(setting) ? values.get(setting) : setting.default) as T,
    set: <T,>(setting: SettingDescriptor<T>, value: T): void => {
      if (!values.has(setting)) return
      values.set(setting, storage.write(setting, value))
      publish()
    },
    clearSubjectScoped: (): void => {
      for (const setting of settings) {
        if (setting.subjectScoped) values.set(setting, setting.default)
      }
      storage.clearSubjectScoped()
      publish()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    version: () => version,
  }
}
