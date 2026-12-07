/** Synchronize baked client version literals when assembling a downstream build version over a prebuilt base bundle. */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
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
  if (normalizedBase === '' || normalizedBuild === '' || normalizedBase === normalizedBuild) {
    return false
  }

  const clientBundlePath = join(
    dshOutputRoot,
    'node_modules',
    '@deepseek-ai',
    'dsh-client-ui-settings-general',
    'lib',
    'client.js',
  )
  if (!existsSync(clientBundlePath)) return false

  const original = readFileSync(clientBundlePath, 'utf8')
  const baseLiteral = JSON.stringify(normalizedBase)
  const buildLiteral = JSON.stringify(normalizedBuild)
  const escapedBaseLiteral = escapeRegex(baseLiteral)

  let updated = original
  // Older prebuilt bundles: AboutDialog (`const version = "<base>";`)
  updated = updated.replace(
    new RegExp(`(const\\s+version\\s*=\\s*)${escapedBaseLiteral}(\\s*;)`, 'gu'),
    `$1${buildLiteral}$2`,
  )
  // Older prebuilt bundles: CurrentVersionRow (`t("general.currentVersion", { version: "<base>" })`)
  updated = updated.replace(
    new RegExp(`(t\\(\\s*["']general\\.currentVersion["']\\s*,\\s*\\{\\s*version\\s*:\\s*)${escapedBaseLiteral}(\\s*\\}\\s*\\))`, 'gu'),
    `$1${buildLiteral}$2`,
  )
  // Newer bundles: resolveCurrentVersion() fallback literal (`return "<base>";`)
  updated = updated.replace(
    new RegExp(`(function\\s+resolveCurrentVersion\\s*\\(\\s*\\)\\s*\\{[\\s\\S]*?return\\s+)${escapedBaseLiteral}(\\s*;\\s*\\})`, 'u'),
    `$1${buildLiteral}$2`,
  )

  if (updated === original) return false
  writeFileSync(clientBundlePath, updated, 'utf8')
  return true
}
