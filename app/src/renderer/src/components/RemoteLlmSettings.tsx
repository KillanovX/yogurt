import { useCallback, useEffect, useState } from 'react'
import { language } from '../../../shared/i18n'
import {
  COLAB_GPUS,
  COLAB_PRESETS,
  clampContextSize,
  type ColabAccountSummary,
  type ColabGpu,
  type RemoteLlmMode,
  type RemoteLlmPublicConfig,
  type RemoteLlmStatus,
  type RemoteLlmTestResult,
  type RemoteLlmUpdate,
} from '../../../shared/remoteLlm'
import { SettingsActions, SettingsInfo, SettingsLabel, SettingsSelect, SettingsStatus } from './SettingsKit'
import { SettingsToggle } from './SettingsToggle'

const isPt = () => language().toLowerCase().startsWith('pt')
const tr = (en: string, pt: string) => (isPt() ? pt : en)

export function RemoteLlmSettings() {
  const api = window.yogurt.remoteLlm
  const [cfg, setCfg] = useState<RemoteLlmPublicConfig>()
  const [status, setStatus] = useState<RemoteLlmStatus>()
  const [accounts, setAccounts] = useState<ColabAccountSummary[]>([])
  const [accountsError, setAccountsError] = useState<string>()
  const [apiKeyDraft, setApiKeyDraft] = useState('')
  const [baseUrlDraft, setBaseUrlDraft] = useState('')
  const [modelDraft, setModelDraft] = useState('')
  const [contextDraft, setContextDraft] = useState('16384')
  const [harnessDraft, setHarnessDraft] = useState('http://127.0.0.1:3456')
  const [busy, setBusy] = useState<'save' | 'test' | 'accounts' | 'allocate' | 'stop' | null>(null)
  const [testResult, setTestResult] = useState<RemoteLlmTestResult>()
  const [feedback, setFeedback] = useState<{ kind: 'info' | 'error'; text: string }>()

  const syncDrafts = useCallback((next: RemoteLlmPublicConfig) => {
    setCfg(next)
    setBaseUrlDraft(next.baseUrl)
    setModelDraft(next.model)
    setContextDraft(String(next.contextSize))
    setHarnessDraft(next.colabHarnessUrl)
  }, [])

  const loadAccounts = useCallback(async () => {
    if (!api) return
    setBusy('accounts')
    setAccountsError(undefined)
    try {
      const res = await api.listColabAccounts()
      if (res.ok) setAccounts(res.accounts)
      else setAccountsError(res.error || tr('Could not reach colab-chat-ui.', 'Não foi possível conectar ao colab-chat-ui.'))
    } catch {
      setAccountsError(tr('Could not reach colab-chat-ui.', 'Não foi possível conectar ao colab-chat-ui.'))
    } finally {
      setBusy(null)
    }
  }, [api])

  useEffect(() => {
    if (!api) return
    let mounted = true
    void api.get().then((c) => {
      if (!mounted) return
      syncDrafts(c)
      if (c.enabled && c.mode === 'colab') void loadAccounts()
    })
    void api.status().then((s) => { if (mounted) setStatus(s) })
    const off = api.onStatus((s) => { if (mounted) setStatus(s) })
    return () => { mounted = false; off() }
  }, [api, loadAccounts, syncDrafts])

  if (!api || !cfg) return null

  const save = async (patch: RemoteLlmUpdate) => {
    setBusy('save')
    setFeedback(undefined)
    try {
      const next = await api.set(patch)
      syncDrafts(next)
      const nextStatus = await api.status()
      setStatus(nextStatus)
      if (patch.apiKey !== undefined) setApiKeyDraft('')
      if (next.enabled && next.mode === 'colab' && accounts.length === 0) void loadAccounts()
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : tr('Could not save settings.', 'Não foi possível salvar.') })
    } finally {
      setBusy(null)
    }
  }

  const runTest = async () => {
    setBusy('test')
    setTestResult(undefined)
    setFeedback(undefined)
    try {
      const result = await api.test(
        cfg.mode === 'openai'
          ? {
              baseUrl: baseUrlDraft.trim() || cfg.baseUrl,
              ...(apiKeyDraft.trim() ? { apiKey: apiKeyDraft.trim() } : {}),
            }
          : undefined,
      )
      setTestResult(result)
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(null)
    }
  }

  const allocate = async (forceNew = false) => {
    setBusy('allocate')
    setFeedback(undefined)
    try {
      const res = await api.allocateColab(forceNew)
      setStatus(res.status)
      if (res.ok) {
        setFeedback({ kind: 'info', text: tr('Colab instance is ready.', 'Instância do Colab pronta para uso.') })
        void loadAccounts()
      } else {
        setFeedback({ kind: 'error', text: res.error || tr('Could not allocate Colab instance.', 'Não foi possível alocar a instância do Colab.') })
      }
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(null)
    }
  }

  const stopInstance = async () => {
    setBusy('stop')
    setFeedback(undefined)
    try {
      const res = await api.stopColab()
      if (res.stopOk) {
        setFeedback({ kind: 'info', text: res.message || tr('Colab instance stopped and confirmed.', 'Instância do Colab encerrada e confirmada.') })
        void loadAccounts()
      } else {
        setFeedback({ kind: 'error', text: res.message || tr('Shutdown NOT confirmed: check colab sessions to avoid burning Compute Units.', 'Encerramento NÃO confirmado: confira no colab-chat-ui para evitar consumo de CUs.') })
      }
      setStatus(await api.status())
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(null)
    }
  }

  const presetItems = COLAB_PRESETS.map((p) => ({ value: p.id, label: p.label }))
  if (!presetItems.some((p) => p.value === cfg.colabPreset)) {
    presetItems.push({ value: cfg.colabPreset, label: cfg.colabPreset })
  }

  const accountItems = accounts.length
    ? accounts.map((a) => ({
        value: a.id,
        label: a.computeUnits != null ? `${a.name} (${a.computeUnits.toFixed(1)} CU)` : a.name,
      }))
    : [{ value: cfg.colabAccountId || 'default', label: cfg.colabAccountId || 'default' }]
  if (!accountItems.some((a) => a.value === cfg.colabAccountId)) {
    accountItems.push({ value: cfg.colabAccountId, label: cfg.colabAccountId })
  }

  const statusSummary = (() => {
    if (!cfg.enabled || !status || status.phase === 'disabled') {
      return tr('Off · Running LLM locally', 'Desativado · LLM rodando localmente')
    }
    if (status.phase === 'provisioning') {
      return status.notice || tr('Provisioning Google Colab GPU…', 'Provisionando GPU no Google Colab…')
    }
    if (status.phase === 'ready') {
      const parts = [
        tr('Connected (remote)', 'Conectado (remoto)'),
        status.gpu,
        status.model,
        status.latencyMs ? `${status.latencyMs} ms` : undefined,
      ].filter(Boolean)
      return parts.join(' · ')
    }
    if (status.phase === 'fallback') {
      return tr(
        `Local fallback active (${status.error || 'remote unavailable'})`,
        `Fallback local ativo (${status.error || 'servidor remoto indisponível'})`,
      )
    }
    if (status.phase === 'error') {
      return tr(`Remote error: ${status.error || 'unreachable'}`, `Erro remoto: ${status.error || 'inacessível'}`)
    }
    return tr('Idle · Ready to connect on next summary or Ask', 'Aguardando · Conecta automaticamente no próximo resumo ou Ask')
  })()

  return (
    <section aria-labelledby="remote-llm-heading" data-testid="settings-remote-llm" className="mt-7">
      <h2 id="remote-llm-heading" className="settings-section-heading" data-settings-keywords="Google Colab OpenAI GPU offload remote LLM colab-chat-ui">
        {tr('Google Colab / Remote LLM Offload', 'Offload de LLM (Google Colab / OpenAI)')}
      </h2>
      <div className="settings-group">
        <div className="settings-row">
          <div className="settings-row-copy">
            <SettingsLabel htmlFor="remote-llm-enabled" className="settings-label">
              {tr('Offload summaries and Ask to remote GPU', 'Enviar resumos e Ask para GPU remota')}
            </SettingsLabel>
            <SettingsInfo id="remote-llm-enabled-description">
              {tr(
                'Runs summaries, rewrites, and Ask on Google Colab or any OpenAI-compatible server while keeping transcription and embeddings local.',
                'Executa resumos, reescrita e Ask no Google Colab ou em qualquer endpoint OpenAI-compatible, mantendo transcrição e embeddings locais.',
              )}
            </SettingsInfo>
            <SettingsStatus role={status?.phase === 'error' ? 'alert' : 'status'}>
              {statusSummary}
            </SettingsStatus>
          </div>
          <SettingsToggle
            id="remote-llm-enabled"
            data-testid="remote-llm-enabled-toggle"
            role="switch"
            aria-checked={cfg.enabled}
            aria-describedby="remote-llm-enabled-description"
            disabled={busy === 'save'}
            className="settings-toggle"
            onClick={() => void save({ enabled: !cfg.enabled })}
          >
            <span className="settings-toggle-knob" />
          </SettingsToggle>
        </div>

        {cfg.enabled && (
          <>
            <div className="settings-row">
              <div className="settings-row-copy">
                <SettingsLabel htmlFor="remote-llm-mode" className="settings-label">
                  {tr('Connection mode', 'Modo de conexão')}
                </SettingsLabel>
                <SettingsInfo id="remote-llm-mode-description">
                  {tr(
                    'Use colab-chat-ui (127.0.0.1:3456) to auto-allocate dedicated Colab GPUs, or enter an OpenAI-compatible endpoint directly.',
                    'Use o colab-chat-ui local (127.0.0.1:3456) para alocar GPUs dedicadas no Colab automaticamente, ou informe um endpoint OpenAI-compatible manual.',
                  )}
                </SettingsInfo>
              </div>
              <SettingsSelect
                id="remote-llm-mode"
                data-testid="remote-llm-mode"
                aria-describedby="remote-llm-mode-description"
                value={cfg.mode}
                disabled={busy === 'save'}
                onValueChange={(v) => void save({ mode: v as RemoteLlmMode })}
                items={[
                  { value: 'colab', label: tr('Google Colab (colab-chat-ui)', 'Google Colab (colab-chat-ui)') },
                  { value: 'openai', label: tr('OpenAI-compatible endpoint', 'Endpoint OpenAI-compatible') },
                ]}
              />
            </div>

            {cfg.mode === 'colab' ? (
              <>
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-harness-url" className="settings-label">
                      {tr('colab-chat-ui local URL', 'URL local do colab-chat-ui')}
                    </SettingsLabel>
                    <SettingsInfo id="remote-llm-harness-url-desc">
                      {tr('Loopback address of your local colab-chat-ui server.', 'Endereço local (loopback) do servidor colab-chat-ui.')}
                    </SettingsInfo>
                  </div>
                  <input
                    id="remote-llm-harness-url"
                    data-testid="remote-llm-harness-url"
                    className="settings-name-field"
                    value={harnessDraft}
                    spellCheck={false}
                    onChange={(e) => setHarnessDraft(e.target.value)}
                    onBlur={() => {
                      if (harnessDraft.trim() !== cfg.colabHarnessUrl) void save({ colabHarnessUrl: harnessDraft.trim() })
                    }}
                    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                  />
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-account" className="settings-label">
                      {tr('Colab account', 'Conta Colab')}
                    </SettingsLabel>
                    {accountsError && <SettingsStatus role="alert">{accountsError}</SettingsStatus>}
                  </div>
                  <SettingsSelect
                    id="remote-llm-account"
                    data-testid="remote-llm-account"
                    value={cfg.colabAccountId}
                    disabled={busy === 'save'}
                    onValueChange={(v) => void save({ colabAccountId: v })}
                    items={accountItems}
                  />
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-gpu" className="settings-label">
                      {tr('GPU tier', 'GPU do Colab')}
                    </SettingsLabel>
                  </div>
                  <SettingsSelect
                    id="remote-llm-gpu"
                    data-testid="remote-llm-gpu"
                    value={cfg.colabGpu}
                    disabled={busy === 'save'}
                    onValueChange={(v) => {
                      const gpu = v as ColabGpu
                      const matched = COLAB_PRESETS.find((p) => p.recommendedGpu === gpu)
                      void save({
                        colabGpu: gpu,
                        ...(matched ? { colabPreset: matched.id, contextSize: matched.contextSize } : {}),
                      })
                    }}
                    items={COLAB_GPUS.map((g) => ({ value: g, label: g }))}
                  />
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-preset" className="settings-label">
                      {tr('Model preset', 'Preset de modelo')}
                    </SettingsLabel>
                    <SettingsInfo id="remote-llm-preset-desc">
                      {COLAB_PRESETS.find((p) => p.id === cfg.colabPreset)?.note
                        ?? tr('Preset configured in scripts/colab_bootstrap.py.', 'Preset configurado no scripts/colab_bootstrap.py.')}
                    </SettingsInfo>
                  </div>
                  <SettingsSelect
                    id="remote-llm-preset"
                    data-testid="remote-llm-preset"
                    aria-describedby="remote-llm-preset-desc"
                    value={cfg.colabPreset}
                    disabled={busy === 'save'}
                    onValueChange={(v) => {
                      const preset = COLAB_PRESETS.find((p) => p.id === v)
                      void save({ colabPreset: v, ...(preset ? { contextSize: preset.contextSize } : {}) })
                    }}
                    items={presetItems}
                  />
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-start-alloc" className="settings-label">
                      {tr('Allocate dedicated instance on startup', 'Alocar instância dedicada ao iniciar o app')}
                    </SettingsLabel>
                    <SettingsInfo id="remote-llm-start-alloc-desc">
                      {tr(
                        'Automatically attaches to an active instance or provisions a new Colab VM when Yogurt launches.',
                        'Conecta a uma instância pronta ou provisiona uma nova VM no Colab automaticamente ao abrir o Yogurt.',
                      )}
                    </SettingsInfo>
                  </div>
                  <SettingsToggle
                    id="remote-llm-start-alloc"
                    data-testid="remote-llm-start-alloc-toggle"
                    role="switch"
                    aria-checked={cfg.allocateOnStart}
                    aria-describedby="remote-llm-start-alloc-desc"
                    disabled={busy === 'save'}
                    className="settings-toggle"
                    onClick={() => void save({ allocateOnStart: !cfg.allocateOnStart })}
                  >
                    <span className="settings-toggle-knob" />
                  </SettingsToggle>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-reconnect" className="settings-label">
                      {tr('Auto-reconnect when a meeting starts', 'Reconectar automaticamente ao iniciar reunião')}
                    </SettingsLabel>
                    <SettingsInfo id="remote-llm-reconnect-desc">
                      {tr(
                        'Checks tunnel health when a call begins and re-provisions if Colab expired between spaced meetings — saving Compute Units without artificial keep-alive traffic.',
                        'Verifica o túnel quando uma reunião começa e re-provisiona se o Colab tiver expirado no intervalo entre reuniões — economiza CUs sem tráfego artificial de keep-alive.',
                      )}
                    </SettingsInfo>
                  </div>
                  <SettingsToggle
                    id="remote-llm-reconnect"
                    data-testid="remote-llm-reconnect-toggle"
                    role="switch"
                    aria-checked={cfg.reconnectOnMeeting}
                    aria-describedby="remote-llm-reconnect-desc"
                    disabled={busy === 'save'}
                    className="settings-toggle"
                    onClick={() => void save({ reconnectOnMeeting: !cfg.reconnectOnMeeting })}
                  >
                    <span className="settings-toggle-knob" />
                  </SettingsToggle>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-stop-quit" className="settings-label">
                      {tr('Stop Colab instance when quitting Yogurt', 'Encerrar instância do Colab ao fechar o Yogurt')}
                    </SettingsLabel>
                    <SettingsInfo id="remote-llm-stop-quit-desc">
                      {tr(
                        'Stops the session allocated by Yogurt on exit so idle GPUs do not keep burning Compute Units.',
                        'Encerra a sessão alocada pelo Yogurt ao sair para não continuar consumindo Compute Units.',
                      )}
                    </SettingsInfo>
                  </div>
                  <SettingsToggle
                    id="remote-llm-stop-quit"
                    data-testid="remote-llm-stop-quit-toggle"
                    role="switch"
                    aria-checked={cfg.stopOnQuit}
                    aria-describedby="remote-llm-stop-quit-desc"
                    disabled={busy === 'save'}
                    className="settings-toggle"
                    onClick={() => void save({ stopOnQuit: !cfg.stopOnQuit })}
                  >
                    <span className="settings-toggle-knob" />
                  </SettingsToggle>
                </div>
              </>
            ) : (
              <>
                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-base-url" className="settings-label">
                      {tr('Base URL', 'Base URL (OpenAI-compatible)')}
                    </SettingsLabel>
                    <SettingsInfo id="remote-llm-base-url-desc">
                      {tr(
                        'Example: https://xxxx.trycloudflare.com/v1 or http://127.0.0.1:11434/v1',
                        'Exemplo: https://xxxx.trycloudflare.com/v1 ou http://127.0.0.1:11434/v1',
                      )}
                    </SettingsInfo>
                  </div>
                  <input
                    id="remote-llm-base-url"
                    data-testid="remote-llm-base-url"
                    className="settings-name-field"
                    placeholder="https://…/v1"
                    value={baseUrlDraft}
                    spellCheck={false}
                    onChange={(e) => setBaseUrlDraft(e.target.value)}
                    onBlur={() => {
                      if (baseUrlDraft.trim() !== cfg.baseUrl) void save({ baseUrl: baseUrlDraft.trim() })
                    }}
                    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                  />
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-api-key" className="settings-label">
                      {tr('API Key', 'API Key')}
                    </SettingsLabel>
                    <SettingsInfo id="remote-llm-api-key-desc">
                      {cfg.hasApiKey
                        ? tr('Stored securely in the system keychain. Enter a new key to replace it.', 'Salva com criptografia no keychain do sistema. Digite outra para substituir.')
                        : tr('Bearer token generated by your Colab proxy (optional for local Ollama).', 'Bearer token gerado pelo proxy do Colab (opcional para Ollama local).')}
                    </SettingsInfo>
                  </div>
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginInlineStart: 'auto' }}>
                    <input
                      id="remote-llm-api-key"
                      data-testid="remote-llm-api-key"
                      type="password"
                      className="settings-name-field"
                      placeholder={cfg.hasApiKey ? '••••••••••••' : tr('Optional bearer token', 'Token opcional')}
                      value={apiKeyDraft}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => setApiKeyDraft(e.target.value)}
                      onBlur={() => {
                        if (apiKeyDraft.trim()) void save({ apiKey: apiKeyDraft.trim() })
                      }}
                      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                    />
                    {cfg.hasApiKey && (
                      <button
                        type="button"
                        className="workspace-button settings-action"
                        disabled={busy !== null}
                        onClick={() => void save({ apiKey: null })}
                      >
                        {tr('Clear', 'Limpar')}
                      </button>
                    )}
                  </div>
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-model" className="settings-label">
                      {tr('Model ID', 'Modelo')}
                    </SettingsLabel>
                  </div>
                  <input
                    id="remote-llm-model"
                    data-testid="remote-llm-model"
                    className="settings-name-field"
                    value={modelDraft}
                    spellCheck={false}
                    onChange={(e) => setModelDraft(e.target.value)}
                    onBlur={() => {
                      if (modelDraft.trim() && modelDraft.trim() !== cfg.model) void save({ model: modelDraft.trim() })
                    }}
                    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                  />
                </div>

                <div className="settings-row">
                  <div className="settings-row-copy">
                    <SettingsLabel htmlFor="remote-llm-context" className="settings-label">
                      {tr('Context size (tokens)', 'Janela de contexto (tokens)')}
                    </SettingsLabel>
                  </div>
                  <input
                    id="remote-llm-context"
                    data-testid="remote-llm-context"
                    type="number"
                    min={4096}
                    max={131072}
                    step={1024}
                    className="settings-name-field"
                    value={contextDraft}
                    onChange={(e) => setContextDraft(e.target.value)}
                    onBlur={() => {
                      const next = clampContextSize(contextDraft, cfg.contextSize)
                      setContextDraft(String(next))
                      if (next !== cfg.contextSize) void save({ contextSize: next })
                    }}
                    onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                  />
                </div>
              </>
            )}

            <div className="settings-row">
              <div className="settings-row-copy">
                <SettingsLabel htmlFor="remote-llm-fallback" className="settings-label">
                  {tr('Fall back to local model if remote fails', 'Cair para modelo local se o remoto falhar')}
                </SettingsLabel>
                <SettingsInfo id="remote-llm-fallback-desc">
                  {tr(
                    'Uses a locally downloaded model automatically if Colab is offline, without forcing a local download while offload is enabled.',
                    'Usa o modelo local automaticamente se o Colab cair, sem forçar download de modelo local enquanto o modo remoto estiver ativo.',
                  )}
                </SettingsInfo>
              </div>
              <SettingsToggle
                id="remote-llm-fallback"
                data-testid="remote-llm-fallback-toggle"
                role="switch"
                aria-checked={cfg.fallbackToLocal}
                aria-describedby="remote-llm-fallback-desc"
                disabled={busy === 'save'}
                className="settings-toggle"
                onClick={() => void save({ fallbackToLocal: !cfg.fallbackToLocal })}
              >
                <span className="settings-toggle-knob" />
              </SettingsToggle>
            </div>

            <div className="settings-row" style={{ flexDirection: 'column', alignItems: 'flex-start' }}>
              <SettingsActions style={{ marginTop: 0 }}>
                <button
                  type="button"
                  data-testid="remote-llm-test"
                  className="workspace-button"
                  disabled={busy !== null}
                  onClick={() => void runTest()}
                >
                  {busy === 'test' ? tr('Testing…', 'Testando…') : tr('Test connection', 'Testar conexão')}
                </button>
                {cfg.mode === 'colab' && (
                  <>
                    <button
                      type="button"
                      data-testid="remote-llm-refresh-accounts"
                      className="workspace-button"
                      disabled={busy !== null}
                      onClick={() => void loadAccounts()}
                    >
                      {busy === 'accounts' ? tr('Refreshing…', 'Atualizando…') : tr('Refresh accounts', 'Atualizar contas')}
                    </button>
                    <button
                      type="button"
                      data-testid="remote-llm-allocate"
                      className="workspace-button"
                      disabled={busy !== null}
                      onClick={() => void allocate(false)}
                    >
                      {busy === 'allocate' ? tr('Allocating…', 'Alocando…') : tr('Allocate / Reconnect', 'Alocar / Reconectar')}
                    </button>
                    <button
                      type="button"
                      data-testid="remote-llm-stop"
                      className="workspace-button"
                      disabled={busy !== null}
                      onClick={() => void stopInstance()}
                    >
                      {busy === 'stop' ? tr('Stopping…', 'Encerrando…') : tr('Stop instance', 'Encerrar instância')}
                    </button>
                  </>
                )}
              </SettingsActions>

              {testResult && (
                <SettingsStatus role={testResult.ok ? 'status' : 'alert'}>
                  {testResult.ok
                    ? tr(
                        `Reachable (${testResult.latencyMs ?? 0} ms)${testResult.models?.length ? ` · Models: ${testResult.models.slice(0, 4).join(', ')}` : ''}`,
                        `Conectado (${testResult.latencyMs ?? 0} ms)${testResult.models?.length ? ` · Modelos: ${testResult.models.slice(0, 4).join(', ')}` : ''}`,
                      )
                    : tr(`Connection failed: ${testResult.error}`, `Falha na conexão: ${testResult.error}`)}
                </SettingsStatus>
              )}

              {feedback && (
                <SettingsStatus role={feedback.kind === 'error' ? 'alert' : 'status'}>
                  {feedback.text}
                </SettingsStatus>
              )}
            </div>
          </>
        )}
      </div>
    </section>
  )
}
