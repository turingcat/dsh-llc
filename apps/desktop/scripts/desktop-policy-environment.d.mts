/** Required deployment-selected metadata for mandatory-update policy requests. */
export interface DesktopPolicyEnvironment {
  origin: string
  allowedPageOrigins: string[]
  allowedAuthOrigins?: string[]
  authentication: 'anonymous' | 'feishu-test'
  [key: string]: unknown
}

/**
 * Resolve policy settings before artifact preparation or signing.
 * @param environment File-owned release settings; only the selected origin is required.
 * @returns Policy metadata with deployment-selected origin and authentication.
 */
export function resolveDesktopPolicyEnvironment(environment: NodeJS.ProcessEnv): DesktopPolicyEnvironment

/**
 * Validate resolved policy metadata inside packaging hooks without importing unbuilt workspace modules.
 * @param input Policy metadata produced by `resolveDesktopPolicyEnvironment`.
 * @param allowLoopback Whether to permit HTTP 127.0.0.1 for anonymous local testing.
 * @returns Normalized policy config, or undefined when unconfigured.
 */
export function validateDesktopPolicyConfig(input: unknown, allowLoopback?: boolean): Record<string, unknown> | undefined
