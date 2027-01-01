// @vitest-environment node
// 失効の後始末の本体は 1 つ（account:ctr-17-a。web-slice-oracle-03）。
// 失効の後始末だけが持つ「音声を消さない cleanup の呼出」を構文木で読む。改行・局所名・options の変数渡しには依らない。
// 検出しないもの: resolveSession と expire が共有の本体を呼んだまま別の写しが足され、その写しが cleanup 以外の名前
// （別名の参照・createSubjectCleanup の直接の呼出）か、静的に false と解けない options（引数・別ファイル・spread・
// 計算した値）で後始末する形。呼び手をそうした写しへ付け替える形は、呼び手の assert で落ちる。
import ts from 'typescript'
import { describe, expect, test } from 'vitest'
import { listScanFiles, parseSource, readSource } from '../helpers/architecture'

const ACCOUNT_SESSION = 'lib/account/application/accountSession.ts'

const isObjectFreeze = (expression: ts.Expression): expression is ts.CallExpression =>
  ts.isCallExpression(expression) &&
  ts.isPropertyAccessExpression(expression.expression) &&
  ts.isIdentifier(expression.expression.expression) &&
  expression.expression.expression.text === 'Object' &&
  expression.expression.name.text === 'freeze'

/** 値を変えない包み（括弧・as・satisfies・Object.freeze）を外す。 */
function unwrap(expression: ts.Expression): ts.Expression {
  if (isObjectFreeze(expression) && expression.arguments.length === 1) return unwrap(expression.arguments[0])
  return ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)
    ? unwrap(expression.expression)
    : expression
}

/** 識別子を、使う位置から外側へ向かって最も近い変数宣言の初期化式に解く。 */
function initializerOf(identifier: ts.Identifier): ts.Expression | undefined {
  for (let scope: ts.Node | undefined = identifier.parent; scope !== undefined; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue
    const declaration = scope.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => [...statement.declarationList.declarations])
      .find((d) => ts.isIdentifier(d.name) && d.name.text === identifier.text)
    if (declaration !== undefined) return declaration.initializer
  }
  return undefined
}

function resolved(expression: ts.Expression): ts.Expression {
  const value = unwrap(expression)
  if (!ts.isIdentifier(value)) return value
  const initializer = initializerOf(value)
  return initializer === undefined ? value : resolved(initializer)
}

function turnsAudioOff(options: ts.Expression): boolean {
  const value = resolved(options)
  if (!ts.isObjectLiteralExpression(value)) return false
  return value.properties.some((property) => {
    if (ts.isShorthandPropertyAssignment(property)) {
      return property.name.text === 'audio' && resolved(property.name).kind === ts.SyntaxKind.FalseKeyword
    }
    return (
      ts.isPropertyAssignment(property) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)) &&
      property.name.text === 'audio' &&
      resolved(property.initializer).kind === ts.SyntaxKind.FalseKeyword
    )
  })
}

/** 呼出を囲む関数のうち、名前を持つ最も内側のものの名前。 */
function enclosingName(node: ts.Node): string | undefined {
  for (let scope: ts.Node | undefined = node.parent; scope !== undefined; scope = scope.parent) {
    if (ts.isFunctionDeclaration(scope) && scope.name !== undefined) return scope.name.text
    if (
      (ts.isArrowFunction(scope) || ts.isFunctionExpression(scope)) &&
      ts.isVariableDeclaration(scope.parent) &&
      ts.isIdentifier(scope.parent.name)
    ) {
      return scope.parent.name.text
    }
  }
  return undefined
}

function callsOf(file: string, source: string, callee: string): ts.CallExpression[] {
  const found: ts.CallExpression[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === callee) {
      found.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(parseSource(file, source))
  return found
}

/** `cleanup(<任意の式>, <audio が false の引数>)` の呼出を、囲む関数の名前にして返す。 */
function expiryCleanupOwners(file: string, source: string): Array<string | undefined> {
  return callsOf(file, source, 'cleanup')
    .filter((call) => call.arguments.length === 2 && turnsAudioOff(call.arguments[1]))
    .map(enclosingName)
}

const callersOf = (file: string, source: string, name: string): Array<string | undefined> =>
  callsOf(file, source, name).map(enclosingName).sort()

// 実ツリー走査は負荷時に 5 秒を超える（testIsolation.test.ts と同じ 30 秒）。
describe('account:ctr-17-a: 失効の後始末の本体は 1 つ', { timeout: 30_000 }, () => {
  test('account:ctr-17-a — 音声を消さない後始末の呼出は 1 件で、その関数の呼び手は resolveSession と expire', () => {
    // 呼出先の名前が本文に無いファイルは、構文木を作るまでもなく該当しない。
    const hits = listScanFiles()
      .filter((file) => /\bcleanup\b/.test(readSource(file)))
      .flatMap((file) => expiryCleanupOwners(file, readSource(file)).map((owner) => ({ file, owner })))

    expect(hits.map((hit) => hit.file)).toStrictEqual([ACCOUNT_SESSION])
    const owner = hits[0].owner
    expect(owner).toBeDefined()
    expect(callersOf(ACCOUNT_SESSION, readSource(ACCOUNT_SESSION), owner ?? '')).toStrictEqual([
      'expire',
      'resolveSession',
    ])
  })

  // 正の対照: 後始末の写し cleanupAfterExpire を足して expire がそれを呼ぶ形を、3 通りの書き方で作る。
  test.each([
    {
      style: '1 行で局所名だけ違う',
      body: ['const old = lastSubject', 'if (old !== null) await cleanup(old, { audio: false })'],
    },
    {
      style: '呼出が複数行に改行されている',
      body: [
        'const previous = lastSubject',
        'if (previous !== null) {',
        '  await cleanup(',
        '    previous,',
        '    {',
        '      audio: false,',
        '    },',
        '  )',
        '}',
      ],
    },
    {
      style: 'options を変数に入れて渡す',
      body: [
        'const previous = lastSubject',
        'const options = { audio: false }',
        'if (previous !== null) await cleanup(previous, options)',
      ],
    },
  ])('account:ctr-17-a — 正の対照: $style 写しがあると、呼出は 2 件になる', ({ body }) => {
    const copy = ['const cleanupAfterExpire = async (): Promise<void> => {', ...body, '}'].join('\n')
    const original = readSource(ACCOUNT_SESSION)
    const withCopy = original.replace('  const resolveSession = async', `${copy}\n  const resolveSession = async`)
    const split = withCopy.replace('void cleanupAfterExpiry()', 'void cleanupAfterExpire()')
    expect(withCopy).not.toBe(original)
    expect(split).not.toBe(withCopy)

    expect(expiryCleanupOwners(ACCOUNT_SESSION, split).sort()).toStrictEqual(['cleanupAfterExpire', 'cleanupAfterExpiry'])
    expect(callersOf(ACCOUNT_SESSION, split, 'cleanupAfterExpiry')).toStrictEqual(['resolveSession'])
  })

  // 正の対照: 走査が解く書き方を 1 件ずつ。
  test.each([
    ['引用符つきのキー', "const f = () => cleanup(p, { 'audio': false })", 'f'],
    ['Object.freeze で包んだ options', 'const f = () => cleanup(p, Object.freeze({ audio: false }))', 'f'],
    ['省略記法の { audio }', 'const audio = false\nconst f = () => cleanup(p, { audio })', 'f'],
    ['括弧で包んだ options', 'const f = () => cleanup(p, ({ audio: false }))', 'f'],
    ['as const の options', 'const f = () => cleanup(p, { audio: false } as const)', 'f'],
    ['satisfies の options', 'const f = () => cleanup(p, { audio: false } satisfies Options)', 'f'],
    ['関数宣言の中の呼出', 'function f() { void cleanup(p, { audio: false }) }', 'f'],
    ['関数式の中の呼出', 'const g = function () { void cleanup(p, { audio: false }) }', 'g'],
  ])('account:ctr-17-a — 正の対照: %s は数える', (_style, source, owner) => {
    expect(expiryCleanupOwners(ACCOUNT_SESSION, source)).toStrictEqual([owner])
  })

  test.each([
    ['audio が true', 'void cleanup(previous, { audio: true })'],
    ['コメントの中', '// await cleanup(previous, { audio: false })'],
    ['audio が true の変数渡し', 'const options = { audio: true }\nvoid cleanup(previous, options)'],
  ])('account:ctr-17-a — 負の対照: %s は数えない', (_style, source) => {
    expect(expiryCleanupOwners(ACCOUNT_SESSION, source)).toStrictEqual([])
  })
})
