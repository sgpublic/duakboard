import { Lock, ShieldCheck, User } from 'lucide-react'
import { useState } from 'react'
import type { FormEvent } from 'react'
import { Button, Input } from '../components/Ui'
import { useTranslation } from '../i18n'
import { useAuth } from '../state/auth'

export function AuthPage() {
  const { t } = useTranslation()
  const { status, error: initError, setup, signIn } = useAuth()
  const isSetup = status === 'setup'

  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const cleanUsername = username.trim()
    if (!cleanUsername) {
      setError(t('Username is required.'))
      return
    }
    if (!password) {
      setError(t('Password is required.'))
      return
    }
    if (isSetup) {
      if (!/^[a-zA-Z0-9._-]{3,32}$/.test(cleanUsername)) {
        setError(t('Username must be 3-32 characters (letters, numbers, ., _, -).'))
        return
      }
      if (password.length < 8) {
        setError(t('Password must be at least 8 characters.'))
        return
      }
      if (password !== confirmPassword) {
        setError(t('Passwords do not match.'))
        return
      }
    }

    setSubmitting(true)
    setError('')
    try {
      if (isSetup) {
        await setup(cleanUsername, password)
      } else {
        await signIn(cleanUsername, password)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="auth-shell">
      <form className="auth-card" onSubmit={handleSubmit}>
        <div className="auth-card__head">
          <span className="auth-card__icon" aria-hidden="true">
            {isSetup ? <ShieldCheck size={18} /> : <Lock size={18} />}
          </span>
          <div>
            <h1>{t(isSetup ? 'Initialize admin account' : 'Sign in')}</h1>
            <p>
              {t(
                isSetup
                  ? 'Create the single administrator account for this server. Registration will be locked afterwards.'
                  : 'Authenticate with your administrator credentials to manage backend instances.',
              )}
            </p>
          </div>
        </div>

        <div className="auth-card__body">
          <Input
            label={t('Username')}
            value={username}
            onChange={setUsername}
            placeholder="admin"
            autoComplete="username"
          />
          <Input
            label={t('Password')}
            type="password"
            value={password}
            onChange={setPassword}
            placeholder={isSetup ? t('At least 8 characters') : ''}
            autoComplete={isSetup ? 'new-password' : 'current-password'}
          />
          {isSetup ? (
            <Input
              label={t('Confirm password')}
              type="password"
              value={confirmPassword}
              onChange={setConfirmPassword}
              autoComplete="new-password"
            />
          ) : null}

          {error || initError ? (
            <p className="form-error" role="alert">
              {error || initError}
            </p>
          ) : null}
        </div>

        <div className="auth-card__foot">
          <Button
            type="submit"
            tone="primary"
            icon={isSetup ? <ShieldCheck size={15} /> : <User size={15} />}
            disabled={submitting}
          >
            {submitting
              ? t(isSetup ? 'Creating account...' : 'Signing in...')
              : t(isSetup ? 'Create admin account' : 'Sign in')}
          </Button>
        </div>
      </form>
    </div>
  )
}
