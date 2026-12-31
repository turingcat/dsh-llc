/** Channel-specific unlock, default, and failure policy over the shared shell settings document. */
import { appendFileSync } from 'node:fs'
import { DESKTOP_SETTINGS_VERSION, DesktopSettingsFile, DesktopSettingsFileError } from './settings-file.ts'
import { gatewayReleaseChannel, type GatewayReleaseChannel, type DesktopUpdateChannel } from './update-channel.ts'

/** Config generation reported on feed metadata requests; 0 denotes missing, unmigrated, or suspended settings. */
export type DesktopUpdateConfigVersion = '0' | typeof DESKTOP_SETTINGS_VERSION

/** Invalid explicit fields suspend ordinary updates; only an unlocked installation may select nightly. */
export type DesktopUpdateSettingsResult<T = DesktopUpdateChannel> =
  | {
    kind: 'ready'
    channel: T
    unlocked: boolean
    configVersion: DesktopUpdateConfigVersion
  }
  | { kind: 'error'; error: DesktopSettingsFileError }

/** No file watching; loading and explicit UI saves share shell storage and validation. */
export class DesktopUpdateSettings {
  private readonly file: DesktopSettingsFile
  readonly path: string

  /**
   * @param userData - Electron userData, independent of Host and DSH_HOME.
   * @param defaultChannel - Public channel used when the settings contain no selection.
   */
  constructor(userData: string, private readonly defaultChannel: 'stable' | 'develop' = 'stable') {
    this.file = new DesktopSettingsFile(userData)
    this.path = this.file.path
  }

  /** @returns Effective startup channel and unlock state, or an error requiring suspension; never creates a missing file. */
  async load(): Promise<DesktopUpdateSettingsResult> {
    const result = await this.file.read()
    if (result.kind === 'error') return result
    if (result.kind === 'missing') return { kind: 'ready', channel: this.defaultChannel, unlocked: false, configVersion: '0' }
    if (result.fields.channel.kind === 'invalid') return { kind: 'error', error: result.fields.channel.error }
    if (result.fields.channelUnlocked.kind === 'invalid') return { kind: 'error', error: result.fields.channelUnlocked.error }
    const configVersion: DesktopUpdateConfigVersion = result.document.version === DESKTOP_SETTINGS_VERSION
      ? DESKTOP_SETTINGS_VERSION : '0'
    const unlocked = configVersion === DESKTOP_SETTINGS_VERSION
      && result.fields.channelUnlocked.kind === 'valid'
      && result.fields.channelUnlocked.value
    const selected = result.fields.channel.kind === 'valid' ? result.fields.channel.value : this.defaultChannel
    const channel: DesktopUpdateChannel = selected === 'nightly' && !unlocked ? 'stable' : selected
    return { kind: 'ready', channel, unlocked, configVersion }
  }

  /**
   * Older gateway installations initialized updates.channel even though it was ignored.
   * @param version - Installed version, available offline before account sign-in.
   * @param packaged - Release channel embedded at packaging, absent in older versions.
   * @returns The explicit local preference or the installed package's release family.
   */
  async loadGateway(version: string, packaged: unknown): Promise<DesktopUpdateSettingsResult<GatewayReleaseChannel>> {
    const result = await this.file.read()
    if (result.kind === 'error') return result
    const choice = result.kind === 'ready' ? result.fields.gatewayChannel : undefined
    if (choice?.kind === 'invalid') return { kind: 'error', error: choice.error }
    const fallback = gatewayReleaseChannel(version)
    if (packaged !== undefined && packaged !== fallback) throw new Error('desktop update: gateway channel conflicts with package version')
    const channel = choice?.kind === 'valid' ? choice.value : fallback
    return { kind: 'ready', channel, unlocked: false, configVersion: result.kind === 'ready' ? '1' : '0' }
  }

  /**
   * Persist the selected channel and effective nightly unlock state while preserving other fields.
   * @param channel - Validated UI selection.
   * @param unlocked - Effective nightly eligibility, including an explicitly confirmed unlock.
   * @returns After a confirmed write, including logged lock-release failures.
   * Uncertain writes reject without retry; diagnostics are appended to settings.json.save.jsonl.
   */
  async save(channel: DesktopUpdateChannel, unlocked: boolean): Promise<void> {
    return this.write({ channel, channelUnlocked: unlocked })
  }

  /**
   * @param gatewayChannel - Explicit choice shared by all accounts on this installation.
   * @returns After the settings write commits.
   */
  async saveGateway(gatewayChannel: GatewayReleaseChannel): Promise<void> {
    return this.write({ gatewayChannel })
  }

  private async write(fields: Parameters<DesktopSettingsFile['saveUpdates']>[0]): Promise<void> {
    try { await this.file.saveUpdates(fields) } catch (error) {
      if (!(error instanceof DesktopSettingsFileError) || error.problem.kind !== 'write') throw error
      const entry = {
        time: new Date().toISOString(),
        event: 'settings-save-failed',
        effect: error.problem.effect,
        path: this.path,
        reason: error.cause instanceof Error ? error.cause.message : String(error.cause),
      }
      try { appendFileSync(`${this.path}.save.jsonl`, `${JSON.stringify(entry)}\n`, { mode: 0o600, flush: true }) } catch (logError) {
        console.error('desktop settings: could not persist save warning', entry, logError)
      }
      if (error.problem.effect !== 'written') throw error
    }
  }
}
