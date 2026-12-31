/** Synchronize baked client version literals when assembling a downstream build version over a prebuilt base bundle. */

import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

function versionLiterals(source: ts.SourceFile, base: string): ts.StringLiteralLike[] {
  const functions: ts.FunctionDeclaration[] = []
  function collect(node: ts.Node): void {
    if (ts.isFunctionDeclaration(node)) functions.push(node)
    ts.forEachChild(node, collect)
  }
  collect(source)
  const resolvers = functions.filter(fn => fn.name?.text === 'resolveCurrentVersion')
  const literals: ts.StringLiteralLike[] = []
  function record(node: ts.Node | undefined): void {
    if (node && ts.isStringLiteralLike(node) && node.text === base) literals.push(node)
  }
  if (resolvers.length > 0) {
    for (const statement of resolvers[0]?.body?.statements ?? []) {
      if (ts.isReturnStatement(statement)) record(statement.expression)
    }
    if (resolvers.length !== 1 || literals.length !== 1) {
      throw new Error('desktop package: expected exactly one resolveCurrentVersion fallback for ' + base)
    }
    return literals
  }

  // Legacy clients embed the two presentation literals directly in the components.
  for (const name of ['AboutDialog', 'CurrentVersionRow']) {
    const components = functions.filter(fn => fn.name?.text === name)
    const before = literals.length
    function visit(node: ts.Node): void {
      if (name === 'AboutDialog' && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'version') {
        record(node.initializer)
      }
      if (name === 'CurrentVersionRow' && ts.isCallExpression(node)) {
        const [key, values] = node.arguments
        if (key && ts.isStringLiteralLike(key) && key.text === 'general.currentVersion' && values && ts.isObjectLiteralExpression(values)) {
          for (const prop of values.properties) {
            if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && prop.name.text === 'version') record(prop.initializer)
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    const body = components[0]?.body
    if (body) visit(body)
    if (components.length !== 1 || literals.length !== before + 1) {
      throw new Error('desktop package: expected exactly one ' + name + ' version for ' + base)
    }
  }
  return literals
}

/**
 * Update baked `DSH_CLIENT_VERSION` literals in the materialized `@deepseek-ai/dsh-client-ui-settings-general`
 * client bundle when the Desktop build publishes a version different from the prebuilt base bundle version.
 *
 * New base bundles read `dshDesktop.appVersion` (`app.getVersion()`) at runtime and only keep the baked
 * literal as a fallback; older prebuilt base bundles rely directly on the baked literals in `CurrentVersionRow`
 * and `AboutDialog`. Updating only those targeted statements keeps changelog history intact and guarantees
 * the displayed version matches `--build-version` without rebuilding the base bundle.
 *
 * @param dshOutputRoot - Materialized Desktop runtime output directory (`DSH_OUTPUT_ROOT`).
 * @param baseVersion - Base product version baked into the prebuilt bundle (e.g. `0.2.0-rc.3`).
 * @param buildVersion - Target Desktop build version being packaged (e.g. `1.1.0-rc.1`).
 * @returns `true` if `client.js` was modified, `false` otherwise.
 */
export function syncPrebuiltSettingsClientVersion(
  dshOutputRoot: string,
  baseVersion: string,
  buildVersion: string,
): boolean {
  const normalizedBase = baseVersion.trim()
  const normalizedBuild = buildVersion.trim()
  if (normalizedBase === '' || normalizedBuild === '') throw new Error('desktop package: missing client version')
  if (normalizedBase === normalizedBuild) return false

  const clientBundlePath = join(
    dshOutputRoot,
    'node_modules',
    '@deepseek-ai',
    'dsh-client-ui-settings-general',
    'lib',
    'client.js',
  )

  const original = readFileSync(clientBundlePath, 'utf8')
  const source = ts.createSourceFile(clientBundlePath, original, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
  const literals = versionLiterals(source, normalizedBase)
  let updated = original
  for (const literal of literals.sort((a, b) => b.pos - a.pos)) {
    updated = updated.slice(0, literal.getStart(source) + 1) + normalizedBuild + updated.slice(literal.end - 1)
  }
  writeFileSync(clientBundlePath, updated, 'utf8')
  return true
}
