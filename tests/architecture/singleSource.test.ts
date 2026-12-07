// @vitest-environment node
// 「式の置き場は 1 か所」の構造の検査（web-dec-230・web-acceptance-03/finding-02）。
// 週の目標を分母に持つ比の式は lib/learning/domain/weeklyGoal.ts だけに置く。
// 行ごとの正規表現なので、引数の順が違う guard や、改行をまたぐ除算は検出しない。
import { describe, expect, test } from 'vitest'
import { listScanFiles, readSource, stripComments } from '../helpers/architecture'

const OWNER = 'lib/learning/domain/weeklyGoal.ts'
const PAGE = 'app/(app)/dashboard/page.tsx'
const GOAL_DIVISION = /\/\s*(?:Math\.max\(\s*)?[\w.]*\b(?:goal|goalEpisodes)\b/

/** 週の目標を分母に持つ除算がある行番号（1 始まり）。置き場のファイルは対象外。 */
function goalDivisionLines(file: string, source: string): number[] {
  if (file === OWNER) return []
  return stripComments(file, source)
    .split('\n')
    .flatMap((line, index) => (GOAL_DIVISION.test(line) ? [index + 1] : []))
}

const PAGE_RATIO_LINE = 'transform: `scaleX(${Math.min(record.completed / Math.max(record.goal, 1), 1)})`,'

describe('web-acceptance-03/finding-02: 週の目標の比の式の写しが無い', () => {
  test('web-acceptance-03/finding-02: 走査集合のうち、置き場の外で週の目標を分母に持つ除算は 0 行', () => {
    const hits = listScanFiles().flatMap((file) =>
      goalDivisionLines(file, readSource(file)).map((line) => `${file}:${line}`),
    )

    expect(hits).toEqual([])
  })

  test('走査集合は空でなく、dashboard の page と式の置き場を含む', () => {
    const files = listScanFiles()

    expect(files.length).toBeGreaterThan(0)
    expect(files).toEqual(expect.arrayContaining([PAGE, OWNER]))
  })

  test.each([
    PAGE_RATIO_LINE,
    'const r = weeklyGoal.completedThisWeek / weeklyGoal.goalEpisodes',
  ])('正の対照: %s は 1 行当たる', (source) => {
    expect(goalDivisionLines(PAGE, source)).toEqual([1])
  })

  test.each([
    { file: PAGE, source: 'progress(weeklyGoal.completedThisWeek, weeklyGoal.goalEpisodes)' },
    { file: PAGE, source: 'const label = <p>今週 {weeklyGoal.completedThisWeek}/{weeklyGoal.goalEpisodes} 本</p>' },
    { file: PAGE, source: "import { progress } from '@/lib/learning/domain/weeklyGoal'" },
    { file: PAGE, source: '// Math.min(record.completed / Math.max(record.goal, 1), 1)' },
    { file: OWNER, source: PAGE_RATIO_LINE },
  ])('負の対照: $file の $source は当たらない', ({ file, source }) => {
    expect(goalDivisionLines(file, source)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 失効の後始末の本体は 1 つ（cq-007 ctr-17-a）。
// 失効の後始末だけが持つ「音声を消さない後始末の呼出」を行ごとの正規表現で読むので、改行をまたぐ呼出は検出しない。
// ---------------------------------------------------------------------------
const ACCOUNT_SESSION = 'lib/account/application/accountSession.ts'
const EXPIRY_CLEANUP_CALL = /\bcleanup\(.*\{\s*audio:\s*false\s*\}/
const FUNCTION_DECLARATION = /\bconst (\w+) = (?:async )?\(/

const codeLines = (file: string, source: string): string[] => stripComments(file, source).split('\n')

/** 音声を消さない後始末を呼ぶ行番号（1 始まり）。 */
function expiryCleanupLines(file: string, source: string): number[] {
  return codeLines(file, source).flatMap((line, index) => (EXPIRY_CLEANUP_CALL.test(line) ? [index + 1] : []))
}

/** 行 lineNumber より前で最も近い関数の宣言の名前。 */
function enclosingFunction(lines: readonly string[], lineNumber: number): string | undefined {
  return lines
    .slice(0, lineNumber - 1)
    .reverse()
    .map((line) => FUNCTION_DECLARATION.exec(line)?.[1])
    .find((name) => name !== undefined)
}

/** name を呼ぶ行番号（1 始まり）。宣言の行は除く。 */
function callLines(lines: readonly string[], name: string): number[] {
  const call = new RegExp(`\\b${name}\\(`)
  return lines.flatMap((line, index) =>
    call.test(line) && FUNCTION_DECLARATION.exec(line)?.[1] !== name ? [index + 1] : [],
  )
}

describe('cq-007 ctr-17-a: 失効の後始末の本体は 1 つ', () => {
  test('cq-007 ctr-17-a — 音声を消さない後始末の呼出は 1 行で、その関数を resolveSession と expire の両方が呼ぶ', () => {
    const hits = listScanFiles().flatMap((file) => expiryCleanupLines(file, readSource(file)).map(() => file))
    expect(hits).toEqual([ACCOUNT_SESSION])

    const source = readSource(ACCOUNT_SESSION)
    const lines = codeLines(ACCOUNT_SESSION, source)
    const owner = enclosingFunction(lines, expiryCleanupLines(ACCOUNT_SESSION, source)[0] ?? 0)
    expect(owner).toBeDefined()
    const callers = callLines(lines, owner ?? '').map((line) => enclosingFunction(lines, line))

    expect(callers.sort()).toEqual(['expire', 'resolveSession'])
  })

  test('走査集合は accountSession.ts を含み、読めた行は空でない', () => {
    expect(listScanFiles()).toContain(ACCOUNT_SESSION)
    expect(codeLines(ACCOUNT_SESSION, readSource(ACCOUNT_SESSION)).filter((line) => line.trim() !== '')).not.toEqual([])
    expect(expiryCleanupLines(ACCOUNT_SESSION, readSource(ACCOUNT_SESSION))).not.toEqual([])
  })

  test('正の対照: 同じ手順の写しを足して expire がそれを呼ぶと、呼出は 2 行になり、元の本体を呼ぶのは 1 行になる', () => {
    const original = readSource(ACCOUNT_SESSION)
    const copy = [
      '  const cleanupAfterExpire = async (): Promise<void> => {',
      '    const previous = lastSubject',
      '    if (previous !== null) await cleanup(previous, { audio: false })',
      '  }',
      '',
    ].join('\n')
    const withCopy = original.replace('  const resolveSession = async', `${copy}\n  const resolveSession = async`)
    const split = withCopy.replace('void cleanupAfterExpiry()', 'void cleanupAfterExpire()')
    expect(withCopy).not.toBe(original)
    expect(split).not.toBe(withCopy)

    expect(expiryCleanupLines(ACCOUNT_SESSION, split)).toHaveLength(2)
    const lines = codeLines(ACCOUNT_SESSION, split)
    expect(callLines(lines, 'cleanupAfterExpiry').map((line) => enclosingFunction(lines, line))).toEqual([
      'resolveSession',
    ])
  })

  test('負の対照: 現物の本文で当たるのは 1 行だけ', () => {
    expect(expiryCleanupLines(ACCOUNT_SESSION, readSource(ACCOUNT_SESSION))).toHaveLength(1)
  })

  test.each([
    'if (previous !== null && !sameSubject) void cleanup(previous, { audio: true })',
    '// await cleanup(previous, { audio: false })',
  ])('負の対照: %s は当たらない', (source) => {
    expect(expiryCleanupLines(ACCOUNT_SESSION, source)).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 実績の id の集合と順は domain の 1 か所（cq-054 C4・cq-057 C5）。
// 配列のリテラルは内側に配列を持たないものだけを読むので、入れ子の配列に分けた写しは検出しない。
// ---------------------------------------------------------------------------
const ACHIEVEMENTS = 'lib/learning/domain/achievements.ts'
const INNERMOST_ARRAY = /\[[^[\]]*\]/g
const STRING_LITERAL = /(['"`])(\w+)\1/g

const literalsIn = (text: string): string[] => [...text.matchAll(STRING_LITERAL)].map((match) => match[2])

/** domain の ACHIEVEMENT_IDS の配列から読んだ id（検査の中に一覧を書き写さない）。 */
function achievementIds(): string[] {
  const declared = /ACHIEVEMENT_IDS = Object\.freeze\(\[([^\]]*)\]/.exec(
    stripComments(ACHIEVEMENTS, readSource(ACHIEVEMENTS)),
  )
  return literalsIn(declared?.[1] ?? '')
}

/** 実績の id の文字列を 2 つ以上含む配列の開始行（1 始まり）。置き場のファイルは対象外。 */
function idArrayLines(file: string, source: string, ids: readonly string[]): number[] {
  if (file === ACHIEVEMENTS) return []
  const code = stripComments(file, source)
  return [...code.matchAll(INNERMOST_ARRAY)]
    .filter((array) => literalsIn(array[0]).filter((literal) => ids.includes(literal)).length >= 2)
    .map((array) => code.slice(0, array.index).split('\n').length)
}

const PAGE_IDS_LINE =
  "const PAGE_IDS = ['first_episode_completed', 'first_quiz_correct', 'streak_7', 'streak_30', 'streak_100', 'completed_10', 'completed_50'] as const"

describe('cq-054 C4・cq-057 C5: 実績の id の一覧は domain の 1 か所', () => {
  test('cq-054 C4・cq-057 C5 — 走査集合のうち、置き場の外で実績の id を 2 つ以上含む配列は 0 件', () => {
    const ids = achievementIds()

    const hits = listScanFiles().flatMap((file) =>
      idArrayLines(file, readSource(file), ids).map((line) => `${file}:${line}`),
    )

    expect(hits).toEqual([])
  })

  test('読めた id は空でなく first_episode_completed を含み、走査集合は置き場と dashboard の page を含む', () => {
    expect(achievementIds()).not.toEqual([])
    expect(achievementIds()).toContain('first_episode_completed')
    expect(listScanFiles()).toEqual(expect.arrayContaining([ACHIEVEMENTS, PAGE]))
  })

  test.each([
    [PAGE_IDS_LINE, 1],
    ["import x from 'y'\nconst PAGE_IDS = [\n  'streak_7',\n  'streak_30',\n]", 2],
  ])('正の対照: %s は %i 行目から当たる', (source, line) => {
    expect(idArrayLines(PAGE, source, achievementIds())).toEqual([line])
  })

  test('負の対照: 現物の dashboard の page（id → 文言の表）は当たらない', () => {
    expect(readSource(PAGE)).toContain('first_episode_completed')
    expect(idArrayLines(PAGE, readSource(PAGE), achievementIds())).toEqual([])
  })

  test.each([
    { file: PAGE, source: "const first = ['first_episode_completed', 'other']" },
    { file: PAGE, source: `// ${PAGE_IDS_LINE}` },
    { file: ACHIEVEMENTS, source: PAGE_IDS_LINE },
  ])('負の対照: $file の $source は当たらない', ({ file, source }) => {
    expect(idArrayLines(file, source, achievementIds())).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 保存先の port の宣言は application の 1 つ（web-acceptance-02/finding-05）。
// ---------------------------------------------------------------------------
const PREFERENCES_PORTS = 'lib/preferences/application/ports.ts'
const SETTINGS_STORE = 'lib/preferences/infrastructure/localSettingsStore.ts'
const STORE_DECLARATION = /\binterface LocalSettingsStore(?=\s|\{|$)|\btype LocalSettingsStore\s*=/

/** LocalSettingsStore を宣言する行番号（1 始まり）。 */
function localSettingsStoreDeclarations(file: string, source: string): number[] {
  return codeLines(file, source).flatMap((line, index) => (STORE_DECLARATION.test(line) ? [index + 1] : []))
}

const declaringFiles = (sources: ReadonlyArray<readonly [string, string]>): string[] =>
  sources.filter(([file, source]) => localSettingsStoreDeclarations(file, source).length > 0).map(([file]) => file)

describe('web-acceptance-02/finding-05: 保存先の port の宣言は application の 1 つ', () => {
  test('web-acceptance-02/finding-05 — LocalSettingsStore を宣言するのは ports.ts だけで、infrastructure はそこから import する', () => {
    const files = declaringFiles(listScanFiles().map((file) => [file, readSource(file)] as const))

    expect(files).toEqual([PREFERENCES_PORTS])
    expect(stripComments(SETTINGS_STORE, readSource(SETTINGS_STORE))).toMatch(
      /import type \{[^}]*\bLocalSettingsStore\b[^}]*\} from '@\/lib\/preferences\/application\/ports'/,
    )
  })

  test('走査集合は ports.ts と infrastructure の保存先を含み、読めた行は空でない', () => {
    expect(listScanFiles()).toEqual(expect.arrayContaining([PREFERENCES_PORTS, SETTINGS_STORE]))
    for (const file of [PREFERENCES_PORTS, SETTINGS_STORE]) {
      expect(codeLines(file, readSource(file)).filter((line) => line.trim() !== ''), file).not.toEqual([])
    }
  })

  test('正の対照: infrastructure にも宣言を足すと、宣言するファイルは 2 つになる', () => {
    const redeclared = `${readSource(SETTINGS_STORE)}\nexport interface LocalSettingsStore {\n}\n`

    expect(
      declaringFiles([
        [PREFERENCES_PORTS, readSource(PREFERENCES_PORTS)],
        [SETTINGS_STORE, redeclared],
      ]),
    ).toEqual([PREFERENCES_PORTS, SETTINGS_STORE])
  })

  test.each(['export interface LocalSettingsStore {', 'type LocalSettingsStore = {'])(
    '正の対照: %s は 1 行当たる',
    (source) => {
      expect(localSettingsStoreDeclarations(SETTINGS_STORE, source)).toEqual([1])
    },
  )

  test.each([
    "import type { LocalSettingsStore } from '@/lib/preferences/application/ports'",
    'export function createLocalSettingsStore(kv: KeyValueStore): LocalSettingsStore {',
    '// export interface LocalSettingsStore {',
  ])('負の対照: %s は当たらない', (source) => {
    expect(localSettingsStoreDeclarations(SETTINGS_STORE, source)).toEqual([])
  })
})
