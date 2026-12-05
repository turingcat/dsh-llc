import { describe, expect, it } from 'vitest'
import {
  DESKTOP_BUILD_VERSION_ENV,
  DESKTOP_BUILD_VERSION_SOURCE_ENV,
  DESKTOP_BUILD_VERSION_SOURCE_TAG,
  desktopBuildVersionPrefix,
  resolveDesktopBuildVersion,
  validateDesktopBuildVersion,
  validateDesktopTagVersion,
} from '../scripts/desktop-build-version.mjs'

const PRERELEASE = '0.1.6-alpha.2'
const STABLE = '0.1.6'

describe('desktop build version', () => {
  it('publishes the product version when no build version is present', () => {
    expect(resolveDesktopBuildVersion({}, PRERELEASE)).toBe(PRERELEASE)
    expect(resolveDesktopBuildVersion({ [DESKTOP_BUILD_VERSION_ENV]: '   ' }, PRERELEASE)).toBe(PRERELEASE)
  })

  it.each(['0.1.6-alpha.2.20260921.1', '0.1.6-alpha.2.20260921.12'])(
    'accepts %s, which outranks the prerelease base it extends', (buildVersion) => {
      expect(resolveDesktopBuildVersion({ [DESKTOP_BUILD_VERSION_ENV]: buildVersion }, PRERELEASE)).toBe(buildVersion)
      expect(validateDesktopBuildVersion(buildVersion, PRERELEASE)).toBe(buildVersion)
    })

  it('accepts the documented test form on a stable base', () => {
    // 0.1.6-test.x ranks below 0.1.6, which is why this form only ever reaches a test feed.
    expect(validateDesktopBuildVersion('0.1.6-test.20260921.1', STABLE)).toBe('0.1.6-test.20260921.1')
  })

  it.each([PRERELEASE, STABLE])('accepts %s, the product version itself', (productVersion) => {
    expect(validateDesktopBuildVersion(productVersion, productVersion)).toBe(productVersion)
  })

  it.each(['', 'nightly', '0.1.6-alpha.2.'])(
    'rejects %j as a version', (buildVersion) => {
      expect(() => validateDesktopBuildVersion(buildVersion, PRERELEASE)).toThrow(/is not a version/u)
    })

  it('normalizes what the artifacts carry, so validation and publication agree', () => {
    expect(validateDesktopBuildVersion('v0.1.6-alpha.2.1', PRERELEASE)).toBe('0.1.6-alpha.2.1')
  })

  it('rejects build metadata, which does not affect updater precedence', () => {
    expect(() => validateDesktopBuildVersion('0.1.6-alpha.2.1+build', PRERELEASE)).toThrow(/build metadata/u)
  })

  it.each(['0.1.7-alpha.2.20260921.1', '0.2.6-alpha.2.20260921.1'])(
    'rejects %s because it leaves the product release numbers', (buildVersion) => {
      expect(() => validateDesktopBuildVersion(buildVersion, PRERELEASE)).toThrow(/must extend product version/u)
    })

  it.each(['0.1.6-beta.2.20260921.1', '0.1.6-alpha.3', '0.1.6'])(
    'rejects %s because it does not extend the product prerelease', (buildVersion) => {
      expect(() => validateDesktopBuildVersion(buildVersion, PRERELEASE)).toThrow(/must extend 0\.1\.6-alpha\.2 as/u)
    })

  it.each(['0.1.6-20260921.1', '0.1.6-nightly.20260921.1'])(
    'rejects %s on a stable base, which the test form has to open', (buildVersion) => {
      expect(() => validateDesktopBuildVersion(buildVersion, STABLE)).toThrow(/must extend 0\.1\.6 as 0\.1\.6-test\./u)
    })

  it.each([[PRERELEASE, '0.1.6-alpha.2.'], [STABLE, '0.1.6-test.']])(
    'opens %s build versions with %s', (productVersion, prefix) => {
      expect(desktopBuildVersionPrefix(productVersion)).toBe(prefix)
    })
})

describe('desktop build version from a git tag', () => {
  it('accepts a tag version that leaves the product version', () => {
    // tag 是对外发布版本本身，允许与 manifests 声明的产品版本不同支。
    expect(validateDesktopTagVersion('1.0.9')).toBe('1.0.9')
    expect(validateDesktopTagVersion('1.1.0-rc.1')).toBe('1.1.0-rc.1')
  })

  it('validates a tag version without extending the product version', () => {
    expect(resolveDesktopBuildVersion(
      { [DESKTOP_BUILD_VERSION_ENV]: '1.0.9', [DESKTOP_BUILD_VERSION_SOURCE_ENV]: DESKTOP_BUILD_VERSION_SOURCE_TAG },
      PRERELEASE,
    )).toBe('1.0.9')
  })

  it.each(['', '1.0', 'nightly'])('rejects %j as a tag version', (buildVersion) => {
    expect(() => validateDesktopTagVersion(buildVersion)).toThrow(/is not a version/u)
  })

  it('rejects build metadata on a tag version', () => {
    expect(() => validateDesktopTagVersion('1.0.9+build')).toThrow(/build metadata/u)
  })

  it('keeps requiring the product-version extension without the tag source', () => {
    // 没有来源标记时维持旧校验：显式 --build-version 不能借道 tag 来源
    // 绕过"必须扩展产品版本"的约束。
    expect(() => resolveDesktopBuildVersion({ [DESKTOP_BUILD_VERSION_ENV]: '1.0.9' }, PRERELEASE))
      .toThrow(/must extend product version/u)
  })
})
