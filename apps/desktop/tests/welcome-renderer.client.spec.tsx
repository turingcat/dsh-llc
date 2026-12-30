// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Welcome } from '../src/client/WelcomePage.tsx'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveDesktopLocale } from '../src/locale.ts'
import type { AccountView } from '@deepseek-ai/dsh-deepseek-account/types'
import type { WelcomeNotice, WelcomeSignInResult } from '../src/welcome-api.ts'

const html = readFileSync(join(import.meta.dirname, '../renderer/welcome.html'), 'utf8')
const stylesheet = readFileSync(join(import.meta.dirname, '../renderer/welcome.css'), 'utf8')
afterEach(cleanup)

const signedOut = (): AccountView => ({ links: { usageUrl: 'http://localhost/usage', topUpUrl: 'http://localhost/top_up' }, status: 'signed-out', attempt: null })
const stored = (): AccountView => ({ ...signedOut(), status: 'credential-stored' })

function mount(language = 'zh-CN', takeNotice = vi.fn<() => Promise<WelcomeNotice | undefined>>().mockResolvedValue(undefined)) {
  cleanup()
  const stopAccount = vi.fn()
  const api = {
    onAccountState: vi.fn((_listener: (state: AccountView) => void) => stopAccount),
    signIn: vi.fn(async (): Promise<WelcomeSignInResult> => ({ ok: true, provisioned: true })),
    analytics: vi.fn(async (_event: string, _attributes: object) => {}),
    analyticsEnabled: vi.fn(async () => true),
    takeNotice,
    ...resolveDesktopLocale(language),
  }
  const mounted = render(<Welcome api={api} />)
  const form = document.querySelector('form')!
  const input = (id: string) => document.querySelector<HTMLInputElement>(id)!
  const button = (id: string) => document.querySelector<HTMLButtonElement>(id)!
  const copy = () => [
    document.title,
    document.querySelector('img')!.alt,
    document.querySelector('#login-title')!.textContent,
    document.querySelector('#login-description')!.textContent,
    ...Array.from(form.querySelectorAll('input'), field => `${field.placeholder} [${field.type}]`),
    ...[...document.querySelectorAll('button')].filter(item => item.closest('[hidden]') === null)
      .map(item => `${item.textContent || item.getAttribute('aria-label')}${item.disabled ? ' [disabled]' : ''}`),
    '',
  ].join('\n')
  return { document, api, form, input, button, copy, unmount: mounted.unmount, stopAccount }
}

describe('desktop welcome presentation', () => {
  it.each(['zh-CN', 'en'])('renders the %s login form', async (language) => {
    const view = mount(language)
    expect(view.document.documentElement.lang).toBe(language)
    expect(view.document.forms).toHaveLength(1)
    expect(view.document.querySelector('img')!.getAttribute('src')).toBe('assets/logo.png')
    await expect(view.copy()).toMatchFileSnapshot(`./expected/welcome/${language}.expected.txt`)
    expect(view.input('#login-name').type).toBe('text')
    expect(view.input('#login-password').type).toBe('password')
    expect(view.document.activeElement).toBe(view.input('#login-name'))
  })

  it('requires both fields before submission can leave the renderer', () => {
    const view = mount()
    expect(view.button('#sign-in').disabled).toBe(true)
    fireEvent.change(view.input('#login-name'), { target: { value: 'user1' } })
    expect(view.button('#sign-in').disabled).toBe(true)
    fireEvent.change(view.input('#login-password'), { target: { value: 'pass' } })
    expect(view.button('#sign-in').disabled).toBe(false)
    fireEvent.change(view.input('#login-name'), { target: { value: '' } })
    expect(view.button('#sign-in').disabled).toBe(true)
  })

  it('keeps visible copy in the shell dictionaries and denies network access', () => {
    expect([...html.matchAll(/>([^<]*\p{L}[^<]*)</gu)]).toEqual([])
    expect(html).toContain("default-src 'none'")
    expect(html).toContain("form-action 'none'")
  })

  it('uses a light palette regardless of dark-theme attributes', () => {
    expect(stylesheet).toContain('color-scheme: light;')
    expect(stylesheet).toContain('body[data-ds-dark-theme]')
    expect(stylesheet).toContain('--welcome-tint: #ffffff;')
    expect(stylesheet).toContain('--dsw-alias-label-primary: #0f1115;')
    expect(stylesheet).not.toContain('#17181c')
  })
})

it('submits the trimmed login name with the password exactly once per submission', async () => {
  const view = mount()
  fireEvent.change(view.input('#login-name'), { target: { value: '  user1 ' } })
  fireEvent.change(view.input('#login-password'), { target: { value: 'p@ss' } })
  const pending = Promise.withResolvers<WelcomeSignInResult>()
  view.api.signIn.mockReturnValueOnce(pending.promise)
  await act(async () => { fireEvent.submit(view.form) })
  fireEvent.submit(view.form)
  expect(view.api.signIn).toHaveBeenCalledExactlyOnceWith('user1', 'p@ss')
  expect(view.button('#sign-in').disabled).toBe(true)
  await act(async () => { pending.resolve({ ok: true, provisioned: true }); await pending.promise })
  expect(view.form.querySelectorAll('input:disabled')).toHaveLength(2)
  fireEvent.submit(view.form)
  expect(view.api.signIn).toHaveBeenCalledOnce()
})

it.each([
  ['zh-CN', '#login-password'],
  ['en', '#login-password'],
])('restores keyboard focus after a blank refusal in %s from %s', async (language, field) => {
  const view = mount(language)
  const target = view.input(field)
  fireEvent.change(view.input('#login-name'), { target: { value: 'user1' } })
  fireEvent.change(view.input('#login-password'), { target: { value: 'pass' } })
  target.focus()
  const pending = Promise.withResolvers<WelcomeSignInResult>()
  view.api.signIn.mockReturnValueOnce(pending.promise)
  fireEvent.submit(view.form)
  expect(view.form.querySelectorAll('input:disabled')).toHaveLength(2)
  // Chromium drops focus on disabled controls. jsdom needs an explicit blur.
  target.blur()
  await act(async () => { pending.resolve({ ok: false, message: '  \t  ' }); await pending.promise })
  expect(screen.getByRole('alert').textContent).toBe(view.api.messages.welcomeLoginUnavailable)
  expect(target.disabled).toBe(false)
  expect(document.activeElement).toBe(target)
  expect(view.api.signIn).toHaveBeenCalledExactlyOnceWith('user1', 'pass')
})

it('waits for another explicit submission after a challenge and clears each submitted code', async () => {
  const view = mount()
  expect(view.input('#login-code')).toBeNull()
  expect(view.input('#login-name').maxLength).toBe(512)
  fireEvent.change(view.input('#login-name'), { target: { value: ' user1 ' } })
  fireEvent.change(view.input('#login-password'), { target: { value: ' pass ' } })
  view.api.signIn.mockResolvedValueOnce({ ok: false, message: '请填写双重验证码', requiresCode: true })
  await act(async () => { fireEvent.submit(view.form) })
  expect(screen.getByRole('alert').textContent).toBe('请填写双重验证码')
  expect(view.api.signIn).toHaveBeenCalledExactlyOnceWith('user1', ' pass ')
  const code = screen.getByLabelText<HTMLInputElement>('双重验证码')
  expect(code.autocomplete).toBe('one-time-code')
  expect(code.maxLength).toBe(64)
  expect(code.required).toBe(true)
  expect(document.activeElement).toBe(code)
  fireEvent.change(code, { target: { value: '  ' } })
  expect(view.button('#sign-in').disabled).toBe(true)
  fireEvent.submit(view.form)
  fireEvent.change(code, { target: { value: ' 012345 ' } })
  expect(view.api.signIn).toHaveBeenCalledOnce()
  view.api.signIn.mockResolvedValueOnce({ ok: false, message: '验证码错误', requiresCode: true })
  await act(async () => { fireEvent.submit(view.form) })
  expect(view.api.signIn).toHaveBeenNthCalledWith(2, 'user1', ' pass ', '012345')
  expect(screen.getByRole('alert').textContent).toBe('验证码错误')
  expect(code.value).toBe('')
  expect(document.activeElement).toBe(code)
  fireEvent.change(code, { target: { value: '123456' } })
  view.api.signIn.mockResolvedValueOnce({ ok: true, provisioned: false })
  await act(async () => { fireEvent.submit(view.form) })
  expect(view.api.signIn).toHaveBeenCalledTimes(3)
  expect(view.api.signIn).toHaveBeenLastCalledWith('user1', ' pass ', '123456')
  expect(view.button('#sign-in').textContent).toBe(view.api.messages.welcomeLoginSuccess)
  expect(view.api.analytics).not.toHaveBeenCalled()
})

it.each(['#login-name', '#login-password'])('discards an expired challenge after editing %s', async (field) => {
  const view = mount()
  fireEvent.change(view.input('#login-name'), { target: { value: 'user1' } })
  fireEvent.change(view.input('#login-password'), { target: { value: 'pass' } })
  view.api.signIn.mockResolvedValueOnce({ ok: false, message: 'Enter code', requiresCode: true })
  await act(async () => { fireEvent.submit(view.form) })
  fireEvent.change(view.input('#login-code'), { target: { value: '123456' } })
  view.api.signIn.mockResolvedValueOnce({ ok: false, message: 'Expired', requiresCode: true })
  await act(async () => { fireEvent.submit(view.form) })
  expect(view.input('#login-code').value).toBe('')
  expect(document.activeElement).toBe(view.input('#login-code'))
  fireEvent.change(view.input('#login-code'), { target: { value: '654321' } })
  fireEvent.change(view.input(field), { target: { value: 'changed' } })
  expect(view.input('#login-code')).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  await act(async () => { fireEvent.submit(view.form) })
  expect(view.api.signIn.mock.calls[2]).toHaveLength(2)
})

it.each(['stored', 'reopened'])('ignores a late challenge after the credential is stored or Welcome reopens (%s)', async (action) => {
  const view = mount()
  fireEvent.change(view.input('#login-name'), { target: { value: 'user1' } })
  fireEvent.change(view.input('#login-password'), { target: { value: 'pass' } })
  const pending = Promise.withResolvers<WelcomeSignInResult>()
  view.api.signIn.mockReturnValueOnce(pending.promise)
  fireEvent.submit(view.form)
  if (action === 'stored') act(() => { view.api.onAccountState.mock.calls[0]![0](stored()) })
  else mount()
  await act(async () => { pending.resolve({ ok: false, message: 'Enter code', requiresCode: true }) })
  expect(screen.queryByRole('alert')).toBeNull()
  expect(view.input('#login-code')).toBeNull()
})

it.each(['账号或密码错误', '账号已锁定', '请使用通行密钥', '登录超时'])('shows %s without retrying', async (message) => {
  const view = mount()
  fireEvent.change(view.input('#login-name'), { target: { value: 'user1' } })
  fireEvent.change(view.input('#login-password'), { target: { value: 'wrong' } })
  view.api.signIn.mockResolvedValueOnce({ ok: false, message })
  await act(async () => { fireEvent.submit(view.form) })
  expect(view.api.signIn).toHaveBeenCalledExactlyOnceWith('user1', 'wrong')
  expect(screen.getByRole('alert').textContent).toBe(message)
  expect(view.input('#login-code')).toBeNull()
  expect(view.input('#login-name').value).toBe('user1')
  expect(view.button('#sign-in').disabled).toBe(false)
})

it('shows a localized failure for transport errors and empty refusals', async () => {
  const view = mount()
  fireEvent.change(view.input('#login-name'), { target: { value: 'user1' } })
  fireEvent.change(view.input('#login-password'), { target: { value: 'pass' } })
  view.api.signIn.mockRejectedValueOnce(new Error('transport gone'))
  await act(async () => { fireEvent.submit(view.form) })
  expect(screen.getByRole('alert').textContent).toBe(view.api.messages.welcomeLoginUnavailable)
  expect(view.api.signIn).toHaveBeenCalledOnce()
  view.api.signIn.mockResolvedValueOnce({ ok: false, message: '' })
  await act(async () => { fireEvent.submit(view.form) })
  expect(screen.getByRole('alert').textContent).toBe(view.api.messages.welcomeLoginUnavailable)
})

it('shows the success state once the account stream reports the stored credential', async () => {
  const view = mount('en')
  const messages = view.api.messages
  const receive = (state: AccountView) => { act(() => { view.api.onAccountState.mock.calls[0]![0](state) }) }
  receive(stored())
  expect(view.button('#sign-in').textContent).toBe(messages.welcomeLoginSuccess)
  expect(view.button('#sign-in').disabled).toBe(true)
  expect(view.form.querySelectorAll('input:disabled')).toHaveLength(2)
  view.unmount()
  expect(view.stopAccount).toHaveBeenCalledOnce()
})

it('blocks a submission with a blank field at the renderer without contacting the host', async () => {
  const view = mount()
  const messages = view.api.messages
  fireEvent.change(view.input('#login-name'), { target: { value: 'user1' } })
  await act(async () => { fireEvent.submit(view.form) })
  expect(view.document.querySelector('#login-error')!.textContent).toBe(messages.welcomeLoginBlank)
  expect(view.api.signIn).not.toHaveBeenCalled()
  expect(view.document.activeElement).toBe(view.input('#login-name'))
})

it.each(['zh-CN', 'en'])('keeps the expiry notice visible after returning to Welcome: %s', async (language) => {
  vi.useFakeTimers()
  try {
    const takeNotice = vi.fn<() => Promise<WelcomeNotice | undefined>>().mockResolvedValue(undefined).mockResolvedValueOnce('session-expired')
    const view = mount(language, takeNotice)
    await act(async () => {})
    const publish = view.api.onAccountState.mock.calls[0]![0]
    await act(async () => { publish(signedOut()) })
    const notice = screen.getByRole('alert')
    expect(notice.textContent).toBe(view.api.messages.welcomeSessionExpired)
    await expect(`${notice.textContent}\n`).toMatchFileSnapshot(`./expected/welcome/${language}-expired.expected.txt`)
    expect(view.button('#sign-in').closest('[hidden]')).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(4000) })
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => { publish(signedOut()) })
    expect(screen.queryByRole('alert')).toBeNull()
    view.unmount()
    mount(language, takeNotice)
    await act(async () => {})
    expect(screen.queryByRole('alert')).toBeNull()
  } finally { cleanup(); vi.useRealTimers() }
})

it.each(['zh-CN', 'en'])('says once that a startup recovery reset the credentials: %s', async (language) => {
  const takeNotice = vi.fn<() => Promise<WelcomeNotice | undefined>>().mockResolvedValue(undefined).mockResolvedValueOnce('credentials-reset')
  const view = mount(language, takeNotice)
  await act(async () => {})
  const notice = screen.getByRole('alert')
  expect(notice.textContent).toBe(view.api.messages.welcomeCredentialsReset)
  await expect(`${notice.textContent}\n`).toMatchFileSnapshot(`./expected/welcome/${language}-credentials-reset.expected.txt`)
  expect(view.button('#sign-in').closest('[hidden]')).toBeNull()
  view.unmount()
  mount(language, takeNotice)
  await act(async () => {})
  expect(screen.queryByRole('alert')).toBeNull()
})

it('does not infer a notification from a retained expired account snapshot', async () => {
  const view = mount()
  await act(async () => {
    view.api.onAccountState.mock.calls[0]![0](signedOut())
  })
  expect(screen.queryByRole('alert')).toBeNull()
})

it('keeps the entry usable when notification IPC fails', async () => {
  const view = mount('en', vi.fn<() => Promise<WelcomeNotice | undefined>>().mockRejectedValue(new Error('closed')))
  await act(async () => {})
  expect(screen.queryByRole('alert')).toBeNull()
  expect(view.button('#sign-in').closest('[hidden]')).toBeNull()
})

it('ignores a notification received after its renderer unmounts', async () => {
  const pending = Promise.withResolvers<WelcomeNotice | undefined>()
  const view = mount('en', vi.fn<() => Promise<WelcomeNotice | undefined>>().mockReturnValue(pending.promise))
  view.unmount()
  mount('en')
  await act(async () => { pending.resolve('session-expired') })
  expect(screen.queryByRole('alert')).toBeNull()
})
