/** Desktop welcome form backed by the isolated account API. */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { SubmitEvent } from 'react'
import { Toast } from '@deepseek-ai/dsh-client-ui-primitives/src/client/Toast.tsx'
import { WELCOME_LOGIN_LIMITS, type WelcomeApi, type WelcomeNotice } from '../welcome-api.ts'

/**
 * Render the standalone welcome flow using shell-owned operations and localized copy.
 * @param props.api - isolated preload API; the sign-in action performs the whole login.
 * @returns the welcome window page with fixed bottom actions.
 */
export function Welcome({ api }: { api: WelcomeApi }) {
  const { messages: m } = api
  const [loginName, setLoginName] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [notice, setNotice] = useState<WelcomeNotice>()
  const dismissExpiry = useCallback(() => { setNotice(undefined) }, [])
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [succeeded, setSucceeded] = useState(false)
  const locked = busy || succeeded
  const busyRef = useRef(false)
  const mounted = useRef(true)
  const input = useRef<HTMLInputElement>(null)
  const passwordInput = useRef<HTMLInputElement>(null)
  const codeInput = useRef<HTMLInputElement>(null)
  const retryInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    mounted.current = true
    document.documentElement.lang = api.id
    document.title = m.welcomeTitle
    const takeNotice = (): void => {
      void api.takeNotice().then((notice) => {
        if (mounted.current && notice !== undefined) setNotice(notice)
      }).catch((_closedChannel: unknown) => {
        // A closed Welcome IPC channel must not interrupt the sign-in page.
      })
    }
    takeNotice()
    input.current?.focus()
    const stop = api.onAccountState((state) => {
      takeNotice()
      // The workspace entry closes this window; the success line covers the close race.
      if (state.status === 'credential-stored' && mounted.current) setSucceeded(true)
    })
    return () => { mounted.current = false; stop() }
  }, [api, m.welcomeTitle])

  useEffect(() => {
    if (locked || error === '') return
    retryInput.current?.focus()
    retryInput.current = null
  }, [locked, error])

  const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busyRef.current || succeeded) return
    const name = loginName.trim()
    if (name === '' || password === '') {
      setError(m.welcomeLoginBlank)
      input.current?.focus()
      return
    }
    busyRef.current = true
    setBusy(true)
    setError('')
    const verificationCode = code.trim()
    const retryCode = verificationCode !== '' || document.activeElement === codeInput.current
    retryInput.current = retryCode ? codeInput.current : passwordInput.current
    const args: Parameters<WelcomeApi['signIn']> = [name, password]
    if (verificationCode !== '') args.push(verificationCode)
    setCode('')
    try {
      const result = await api.signIn(...args)
      if (!mounted.current) return
      if (result.ok) setSucceeded(true)
      else setError(result.message.trim() || m.welcomeLoginUnavailable)
    } catch (_closedChannel) {
      if (mounted.current) setError(m.welcomeLoginUnavailable)
    } finally {
      busyRef.current = false
      if (mounted.current) setBusy(false)
    }
  }

  return <>
    {notice && <Toast text={notice === 'session-expired' ? m.welcomeSessionExpired : m.welcomeCredentialsReset} onDone={dismissExpiry} />}
    <div className="titlebar" aria-hidden="true" />
    <main className="welcome" aria-labelledby="login-title">
      <img className="brand" src="assets/logo.png" alt={m.welcomeBrand} width="44" height="44" />
      <form id="login-form" className="key-form" noValidate onSubmit={(event) => { void submit(event) }} aria-busy={busy}>
        <header className="key-heading">
          <h1 id="login-title">{m.welcomeLoginTitle}</h1>
          <p id="login-description">{m.welcomeLoginDescription}</p>
        </header>
        <div className="key-field">
          <label className="visually-hidden" htmlFor="login-name">{m.welcomeLoginName}</label>
          <input ref={input} id="login-name" autoComplete="username" spellCheck={false} required
            maxLength={WELCOME_LOGIN_LIMITS.credential}
            aria-describedby="login-description login-error" aria-invalid={error !== ''}
            placeholder={m.welcomeLoginName} value={loginName} disabled={locked}
            onChange={(event) => { setLoginName(event.target.value); setCode(''); setError('') }} />
        </div>
        <div className="key-field">
          <label className="visually-hidden" htmlFor="login-password">{m.welcomeLoginPassword}</label>
          <input ref={passwordInput} id="login-password" type="password" autoComplete="current-password" required
            aria-describedby="login-error" placeholder={m.welcomeLoginPassword} value={password} disabled={locked}
            maxLength={WELCOME_LOGIN_LIMITS.credential}
            onChange={(event) => { setPassword(event.target.value); setError('') }} />
        </div>
        <div className="key-field">
          <label className="visually-hidden" htmlFor="login-code">{m.welcomeLoginCode}</label>
          <input ref={codeInput} id="login-code" autoComplete="one-time-code" spellCheck={false} aria-describedby="login-error"
            placeholder={m.welcomeLoginCode} value={code} disabled={locked} maxLength={WELCOME_LOGIN_LIMITS.code}
            onChange={(event) => { setCode(event.target.value); setError('') }} />
          <p id="login-error" className="key-error" role="alert" hidden={error === ''}>{error}</p>
        </div>
      </form>
      <div className="actions">
        <button id="sign-in" className="primary" type="submit" form="login-form"
          disabled={locked || loginName.trim() === '' || password === ''}
          aria-label={busy ? m.welcomeLoginSubmitting : undefined}>
          {succeeded ? m.welcomeLoginSuccess : busy ? m.welcomeLoginSubmitting : m.welcomeLoginSubmit}
        </button>
      </div>
    </main>
  </>
}
