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
