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
  const [code, setCode] = useState<string>()
  const missingCredentials = loginName.trim() === '' || password === ''
  const missingCode = code !== undefined && code.trim() === ''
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
  const finish = useCallback(() => {
    busyRef.current = false
    setBusy(false)
    setSucceeded(true)
    setCode(undefined)
    setError('')
  }, [])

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
      if (state.status === 'credential-stored' && mounted.current) finish()
    })
    return () => { mounted.current = false; busyRef.current = false; stop() }
  }, [api, m.welcomeTitle, finish])

  useEffect(() => {
    if (locked || missingCredentials || error === '') return
    const target = code === undefined ? passwordInput : codeInput
    target.current?.focus()
  }, [locked, missingCredentials, error, code])

  const submit = async (event: SubmitEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (busyRef.current || succeeded || missingCode) return
    if (missingCredentials) {
      setError(m.welcomeLoginBlank)
      input.current?.focus()
      return
    }
    busyRef.current = true
    setBusy(true)
    setError('')
    const args: Parameters<WelcomeApi['signIn']> = [loginName.trim(), password]
    if (code !== undefined) {
      args.push(code.trim())
      setCode('')
    }
    try {
      const result = await api.signIn(...args)
      if (!busyRef.current) return
      if (result.ok) finish()
      else {
        setCode(result.requiresCode ? '' : undefined)
        setError(result.message.trim() || m.welcomeLoginUnavailable)
      }
    } catch (_closedChannel) {
      if (busyRef.current) setError(m.welcomeLoginUnavailable)
    } finally {
      if (busyRef.current) {
        busyRef.current = false
        setBusy(false)
      }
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
            onChange={(event) => { setLoginName(event.target.value); setCode(undefined); setError('') }} />
        </div>
        <div className="key-field">
          <label className="visually-hidden" htmlFor="login-password">{m.welcomeLoginPassword}</label>
          <input ref={passwordInput} id="login-password" type="password" autoComplete="current-password" required
            aria-describedby="login-error" placeholder={m.welcomeLoginPassword} value={password} disabled={locked}
            maxLength={WELCOME_LOGIN_LIMITS.credential}
            onChange={(event) => { setPassword(event.target.value); setCode(undefined); setError('') }} />
        </div>
        {code !== undefined && <div className="key-field">
          <label className="visually-hidden" htmlFor="login-code">{m.welcomeLoginCode}</label>
          <input ref={codeInput} id="login-code" required autoComplete="one-time-code" spellCheck={false} aria-describedby="login-error"
            placeholder={m.welcomeLoginCode} value={code} disabled={locked} maxLength={WELCOME_LOGIN_LIMITS.code}
            onChange={(event) => { setCode(event.target.value); setError('') }} />
        </div>}
        <p id="login-error" className="key-error" role="alert" hidden={error === ''}>{error}</p>
      </form>
      <div className="actions">
        <button id="sign-in" className="primary" type="submit" form="login-form"
          disabled={locked || missingCode || missingCredentials}
          aria-label={busy ? m.welcomeLoginSubmitting : undefined}>
          {succeeded ? m.welcomeLoginSuccess : busy ? m.welcomeLoginSubmitting : m.welcomeLoginSubmit}
        </button>
      </div>
    </main>
  </>
}
