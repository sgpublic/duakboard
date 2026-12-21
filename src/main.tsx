import React from 'react'
import ReactDOM from 'react-dom/client'
import { App } from './App'
import { AuthPage } from './pages/AuthPage'
import { AuthProvider, useAuth } from './state/auth'
import { InstancesProvider } from './state/instances'
import { PreferencesProvider } from './state/preferences'
import { RuntimeProvider } from './state/runtime'
import { I18nProvider, useTranslation } from './i18n'
import './styles.css'

function AuthenticatedShell() {
  const { status } = useAuth()
  const { t } = useTranslation()

  if (status === 'loading') {
    return (
      <div className="auth-shell">
        <div className="auth-loading">{t('Loading...')}</div>
      </div>
    )
  }

  if (status !== 'authenticated') {
    return <AuthPage />
  }

  return (
    <InstancesProvider>
      <PreferencesProvider>
        <RuntimeProvider>
          <App />
        </RuntimeProvider>
      </PreferencesProvider>
    </InstancesProvider>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <I18nProvider>
      <AuthProvider>
        <AuthenticatedShell />
      </AuthProvider>
    </I18nProvider>
  </React.StrictMode>,
)
