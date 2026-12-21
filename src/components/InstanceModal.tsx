import * as Dialog from '@radix-ui/react-dialog'
import { Trash2, X } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { BackendApiKind, BackendInstance, BackendInstanceInput } from '../types'
import { Button, IconButton, Input, Select } from './Ui'
import { useTranslation } from '../i18n'

const empty: Omit<BackendInstanceInput, 'id'> = {
  label: '',
  kind: 'mihomo',
  api: 'clashapi',
  protocol: 'http',
  host: '',
  port: '',
  basePath: '',
  token: '',
  clearToken: false,
  description: '',
}

export function InstanceModal({
  initial,
  onClose,
  onSave,
  onDelete,
}: {
  initial?: BackendInstance | null
  onClose: () => void
  onSave: (value: BackendInstanceInput) => Promise<void> | void
  onDelete?: (id: string) => Promise<void> | void
}) {
  const { t } = useTranslation()
  const [form, setForm] = useState(empty)
  const [validationError, setValidationError] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  useEffect(() => {
    setValidationError('')
    setConfirmingDelete(false)
    if (initial) {
      setForm({
        label: initial.label,
        kind: initial.kind,
        api: initial.api ?? 'clashapi',
        protocol: initial.protocol,
        host: initial.host,
        port: initial.port,
        basePath: initial.basePath,
        token: '',
        clearToken: false,
        description: initial.description ?? '',
      })
    } else {
      setForm(empty)
    }
  }, [initial])

  const save = async () => {
    if (!form.host.trim()) {
      setValidationError(t('Host is required.'))
      return
    }
    const trimmedPort = form.port.trim()
    if (trimmedPort && !/^\d{1,5}$/.test(trimmedPort)) {
      setValidationError(t('Port must be a number between 1 and 65535.'))
      return
    }
    if (trimmedPort && (Number(trimmedPort) < 1 || Number(trimmedPort) > 65535)) {
      setValidationError(t('Port must be a number between 1 and 65535.'))
      return
    }
    setValidationError('')
    setSubmitting(true)
    try {
      await onSave({
        ...(initial?.id ? { id: initial.id } : {}),
        ...form,
        host: form.host.trim(),
        port: trimmedPort,
        basePath: form.basePath.trim(),
        token: form.clearToken ? '' : (form.token ?? '').trim(),
        clearToken: Boolean(form.clearToken),
      })
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async () => {
    if (!initial?.id || !onDelete) return
    if (!confirmingDelete) {
      setConfirmingDelete(true)
      return
    }
    setValidationError('')
    setSubmitting(true)
    try {
      await onDelete(initial.id)
    } catch (err) {
      setValidationError(err instanceof Error ? err.message : String(err))
      setConfirmingDelete(false)
    } finally {
      setSubmitting(false)
    }
  }

  const title = useMemo(() => t(initial ? 'Edit instance' : 'New instance'), [initial, t])
  const hasSavedToken = Boolean(initial?.hasToken)

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !submitting) onClose() }}>
      <Dialog.Portal>
        <div className="modal-layer">
          <Dialog.Overlay className="modal-backdrop" />
          <Dialog.Content className="modal">
            <header className="panel__head">
              <Dialog.Title asChild><h2>{title}</h2></Dialog.Title>
              <Dialog.Close asChild><IconButton label={t('Close instance editor')} icon={<X size={16} />} onClick={onClose} disabled={submitting} /></Dialog.Close>
            </header>
            <div className="modal__body">
              <Input label={t('Label')} value={form.label} onChange={(value) => setForm((current) => ({ ...current, label: value }))} disabled={submitting} />
              <Select
                label={t('API')}
                value={form.api ?? 'clashapi'}
                onChange={(value) => setForm((current) => ({
                  ...current,
                  api: value as BackendApiKind,
                  kind: value === 'singbox' ? 'singbox' : 'mihomo',
                }))}
                options={[
                  { value: 'clashapi', label: t('Clash API') },
                  { value: 'singbox', label: t('sing-box API') },
                ]}
              />
              <Select
                label={t('Protocol')}
                value={form.protocol}
                onChange={(value) => setForm((current) => ({ ...current, protocol: value as 'http' | 'https' }))}
                options={[
                  { value: 'http', label: 'http' },
                  { value: 'https', label: 'https' },
                ]}
              />
              <Input label={t('Host')} value={form.host} onChange={(value) => setForm((current) => ({ ...current, host: value }))} disabled={submitting} />
              <Input label={t('Port')} value={form.port} onChange={(value) => setForm((current) => ({ ...current, port: value }))} disabled={submitting} />
              <Input label={t('Base path')} value={form.basePath} onChange={(value) => setForm((current) => ({ ...current, basePath: value }))} placeholder="/ui" disabled={submitting} />
              <Input
                label={t('Token')}
                type="password"
                value={form.token ?? ''}
                onChange={(value) => setForm((current) => ({ ...current, token: value, clearToken: false }))}
                placeholder={hasSavedToken ? t('Token saved on server (leave empty to keep)') : ''}
                autoComplete="new-password"
                disabled={submitting || Boolean(form.clearToken)}
              />
              {hasSavedToken ? (
                <label className="token-clear-row">
                  <input
                    type="checkbox"
                    checked={Boolean(form.clearToken)}
                    onChange={(event) => setForm((current) => ({
                      ...current,
                      clearToken: event.target.checked,
                      token: event.target.checked ? '' : current.token,
                    }))}
                    disabled={submitting}
                  />
                  <span>{t('Clear saved token')}</span>
                </label>
              ) : null}
              <Input label={t('Note')} value={form.description ?? ''} onChange={(value) => setForm((current) => ({ ...current, description: value }))} disabled={submitting} />
              {validationError ? <p className="form-error" role="alert">{validationError}</p> : null}
            </div>
            <footer className="modal__foot modal__foot--split">
              <div>
                {initial?.id && onDelete ? (
                  <Button
                    tone="danger"
                    icon={<Trash2 size={14} />}
                    onClick={() => void handleDelete()}
                    disabled={submitting}
                  >
                    {confirmingDelete ? t('Confirm delete') : t('Delete')}
                  </Button>
                ) : null}
              </div>
              <div className="modal__foot-actions">
                <Dialog.Close asChild><Button tone="neutral" onClick={onClose} disabled={submitting}>{t('Cancel')}</Button></Dialog.Close>
                <Button
                  tone="primary"
                  onClick={() => void save()}
                  disabled={submitting}
                >
                  {submitting ? t('Saving...') : t('Save')}
                </Button>
              </div>
            </footer>
          </Dialog.Content>
        </div>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
