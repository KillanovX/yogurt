import {
  DEFAULT_REMOTE_CONTEXT,
  isLoopbackUrl,
  normalizeBaseUrl,
  type ColabAccountSummary,
  type ColabInstanceSummary,
  type RemoteLlmConfig,
  type RemoteLlmTestResult,
} from '../shared/remoteLlm'

export type ResolvedRemoteEndpoint = {
  baseUrl: string
  apiKey: string
  model: string
  contextSize: number
  accountId?: string
  sessionName?: string
  gpu?: string
  managedByYogurt?: boolean
}

export type ColabSessionEvent =
  | { phase: 'idle' }
  | { phase: 'provisioning'; accountId: string; gpu: string; preset: string; sessionName?: string; notice?: string }
  | { phase: 'ready'; endpoint: ResolvedRemoteEndpoint; latencyMs?: number }
  | { phase: 'error'; error: string; accountId?: string; sessionName?: string }

type FetchLike = typeof fetch

type RawInstance = {
  session_name?: string
  sessionName?: string
  name?: string
  gpu?: string
  model?: string
  preset?: string
  state?: string
  status?: string
  phase?: string
  base_url?: string
  baseUrl?: string
  api_key?: string
  apiKey?: string
  num_ctx?: number
  context_size?: number
  contextSize?: number
  started_at?: string
  startedAt?: string
  error?: string
}

type RawAccount = {
  id?: string
  account_id?: string
  name?: string
  logged_in?: boolean
  loggedIn?: boolean
  compute_units?: number | null
  computeUnits?: number | null
  instances?: RawInstance[] | Record<string, RawInstance>
}

export type ColabSessionDeps = {
  getConfig: () => RemoteLlmConfig
  testEndpoint: (endpoint: { baseUrl: string; apiKey: string; timeoutMs?: number }) => Promise<RemoteLlmTestResult>
  fetchImpl?: FetchLike
  pollIntervalMs?: number
  provisionTimeoutMs?: number
  onEvent?: (event: ColabSessionEvent) => void
  log?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
}

const DEFAULT_POLL_MS = 3000
const DEFAULT_PROVISION_TIMEOUT_MS = 8 * 60_000

function normalizeInstances(raw?: RawInstance[] | Record<string, RawInstance>): RawInstance[] {
  if (!raw) return []
  if (Array.isArray(raw)) return raw
  return Object.entries(raw).map(([key, value]) => ({
    ...value,
    session_name: value.session_name ?? value.sessionName ?? value.name ?? key,
  }))
}

function toInstanceSummary(raw: RawInstance, managedName?: string): ColabInstanceSummary {
  const sessionName = raw.session_name ?? raw.sessionName ?? raw.name ?? ''
  return {
    sessionName,
    ...(raw.gpu ? { gpu: raw.gpu } : {}),
    ...(raw.model ? { model: raw.model } : {}),
    ...(raw.preset ? { preset: raw.preset } : {}),
    state: raw.state ?? raw.status ?? 'unknown',
    ...(raw.phase ? { phase: raw.phase } : {}),
    ...(raw.base_url || raw.baseUrl ? { baseUrl: normalizeBaseUrl(raw.base_url ?? raw.baseUrl) } : {}),
    ...(typeof (raw.num_ctx ?? raw.context_size ?? raw.contextSize) === 'number'
      ? { contextSize: raw.num_ctx ?? raw.context_size ?? raw.contextSize }
      : {}),
    ...(raw.started_at || raw.startedAt ? { startedAt: raw.started_at ?? raw.startedAt } : {}),
    ...(managedName && sessionName === managedName ? { managedByYogurt: true } : {}),
  }
}

function toResolvedEndpoint(
  raw: RawInstance,
  accountId: string,
  fallbackContext: number,
  managedByYogurt: boolean,
): ResolvedRemoteEndpoint | undefined {
  const baseUrl = normalizeBaseUrl(raw.base_url ?? raw.baseUrl)
  const model = (raw.model ?? raw.preset ?? '').trim()
  if (!baseUrl || !model) return undefined
  const ctx = raw.num_ctx ?? raw.context_size ?? raw.contextSize
  return {
    baseUrl,
    apiKey: raw.api_key ?? raw.apiKey ?? '',
    model,
    contextSize: typeof ctx === 'number' && Number.isFinite(ctx) && ctx >= 4096 ? Math.round(ctx) : fallbackContext,
    accountId,
    sessionName: raw.session_name ?? raw.sessionName ?? raw.name,
    gpu: raw.gpu,
    managedByYogurt,
  }
}

function extractAccountsPayload(payload: unknown): RawAccount[] {
  if (Array.isArray(payload)) return payload as RawAccount[]
  if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>
    if (Array.isArray(obj.accounts)) return obj.accounts as RawAccount[]
    if (obj.accounts && typeof obj.accounts === 'object') {
      return Object.entries(obj.accounts as Record<string, RawAccount>).map(([id, acc]) => ({
        ...acc,
        id: acc.id ?? acc.account_id ?? id,
      }))
    }
  }
  return []
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('Aborted'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Orchestrates dedicated Google Colab LLM instances through the local colab-chat-ui harness
 * (http://127.0.0.1:3456). Handles startup allocation, meeting-start health verification and
 * automatic re-allocation when Colab expires between spaced meetings, and confirmed shutdown
 * on quit to protect Compute Units against billing lag.
 */
export class ColabSessionManager {
  private fetchImpl: FetchLike
  private pollIntervalMs: number
  private provisionTimeoutMs: number
  private current: ResolvedRemoteEndpoint | undefined
  private managedSessionName: string | undefined
  private inflight: Promise<ResolvedRemoteEndpoint> | undefined
  private log: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }

  constructor(private deps: ColabSessionDeps) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_MS
    this.provisionTimeoutMs = deps.provisionTimeoutMs ?? DEFAULT_PROVISION_TIMEOUT_MS
    this.log = deps.log ?? console
  }

  activeEndpoint(): ResolvedRemoteEndpoint | undefined {
    return this.current
  }

  private harnessUrl(): string {
    const url = normalizeBaseUrl(this.deps.getConfig().colabHarnessUrl)
    if (!url || !isLoopbackUrl(url)) {
      throw new Error('Colab harness URL must be a local loopback address (e.g. http://127.0.0.1:3456)')
    }
    return url
  }

  private async requestJson<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
    const base = this.harnessUrl()
    const controller = new AbortController()
    const timeoutMs = init?.timeoutMs ?? 20_000
    const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs)
    const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
    try {
      const res = await this.fetchImpl(`${base}${path}`, {
        ...init,
        signal,
        headers: {
          Accept: 'application/json',
          ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init?.headers ?? {}),
        },
      })
      const text = await res.text()
      let data: unknown = null
      if (text) {
        try { data = JSON.parse(text) } catch { data = { detail: text } }
      }
      if (!res.ok) {
        const detail = data && typeof data === 'object'
          ? String((data as Record<string, unknown>).detail ?? (data as Record<string, unknown>).error ?? res.statusText)
          : res.statusText
        throw new Error(`colab-chat-ui HTTP ${res.status}: ${detail || 'request failed'}`)
      }
      return data as T
    } finally {
      clearTimeout(timer)
    }
  }

  async listAccounts(signal?: AbortSignal): Promise<ColabAccountSummary[]> {
    const raw = await this.requestJson<unknown>('/api/colab/accounts', { method: 'GET', signal })
    return extractAccountsPayload(raw).map((acc) => {
      const id = acc.id ?? acc.account_id ?? 'default'
      const instances = normalizeInstances(acc.instances).map((inst) => toInstanceSummary(inst, this.managedSessionName))
      return {
        id,
        name: acc.name ?? id,
        ...(typeof (acc.logged_in ?? acc.loggedIn) === 'boolean' ? { loggedIn: acc.logged_in ?? acc.loggedIn } : {}),
        ...(acc.compute_units !== undefined || acc.computeUnits !== undefined
          ? { computeUnits: acc.compute_units ?? acc.computeUnits ?? null }
          : {}),
        instances,
      }
    })
  }

  async auditAccount(accountId?: string, signal?: AbortSignal): Promise<unknown> {
    const id = encodeURIComponent(accountId ?? this.deps.getConfig().colabAccountId)
    return this.requestJson<unknown>(`/api/colab/accounts/${id}/audit`, { method: 'GET', signal, timeoutMs: 45_000 })
  }

  /**
   * Returns a live remote endpoint, reusing a healthy active instance when possible or
   * allocating a new dedicated instance via colab-chat-ui. Concurrent callers share one
   * in-flight allocation so Yogurt never spawns duplicate GPU VMs.
   */
  async ensureSession(opts: { forceNew?: boolean; signal?: AbortSignal } = {}): Promise<ResolvedRemoteEndpoint> {
    if (this.inflight) return this.inflight
    const work = this.ensureSessionInner(opts).finally(() => {
      if (this.inflight === work) this.inflight = undefined
    })
    this.inflight = work
    return work
  }

  private async ensureSessionInner(opts: { forceNew?: boolean; signal?: AbortSignal }): Promise<ResolvedRemoteEndpoint> {
    const cfg = this.deps.getConfig()
    const accountId = cfg.colabAccountId || 'default'

    // 1. Check current cached endpoint first.
    if (!opts.forceNew && this.current) {
      const probe = await this.deps.testEndpoint({
        baseUrl: this.current.baseUrl,
        apiKey: this.current.apiKey,
        timeoutMs: 8_000,
      })
      if (probe.ok) {
        this.deps.onEvent?.({ phase: 'ready', endpoint: this.current, latencyMs: probe.latencyMs })
        return this.current
      }
      this.log.warn('REMOTE_LLM', `cached Colab instance ${this.current.sessionName ?? this.current.baseUrl} unreachable (${probe.error ?? 'unknown'}); auditing account`)
      await this.auditAccount(this.current.accountId ?? accountId, opts.signal).catch(() => {})
      this.current = undefined
    }

    // 2. Inspect colab-chat-ui for an already-ready instance on the selected account.
    const rawAccounts = extractAccountsPayload(await this.requestJson<unknown>('/api/colab/accounts', { method: 'GET', signal: opts.signal }))
    const account = rawAccounts.find((a) => (a.id ?? a.account_id) === accountId) ?? rawAccounts[0]
    const resolvedAccountId = account?.id ?? account?.account_id ?? accountId

    if (!opts.forceNew && account) {
      const readyCandidates = normalizeInstances(account.instances).filter((inst) => (inst.state ?? inst.status) === 'ready')
      for (const candidate of readyCandidates) {
        const endpoint = toResolvedEndpoint(
          candidate,
          resolvedAccountId,
          cfg.contextSize || DEFAULT_REMOTE_CONTEXT,
          !!this.managedSessionName && (candidate.session_name ?? candidate.sessionName ?? candidate.name) === this.managedSessionName,
        )
        if (!endpoint) continue
        const probe = await this.deps.testEndpoint({ baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, timeoutMs: 8_000 })
        if (probe.ok) {
          this.current = endpoint
          this.deps.onEvent?.({ phase: 'ready', endpoint, latencyMs: probe.latencyMs })
          return endpoint
        }
      }
    }

    // 3. Provision a dedicated instance on Colab via colab-chat-ui.
    this.deps.onEvent?.({
      phase: 'provisioning',
      accountId: resolvedAccountId,
      gpu: cfg.colabGpu,
      preset: cfg.colabPreset,
      notice: `Provisioning ${cfg.colabGpu} (${cfg.colabPreset}) on Google Colab…`,
    })
    this.log.info('REMOTE_LLM', `allocating dedicated Colab instance on account ${resolvedAccountId} (${cfg.colabGpu}, ${cfg.colabPreset})`)

    const createPayload = await this.requestJson<Record<string, unknown>>(
      `/api/colab/accounts/${encodeURIComponent(resolvedAccountId)}/instances`,
      {
        method: 'POST',
        signal: opts.signal,
        timeoutMs: 60_000,
        body: JSON.stringify({
          gpu: cfg.colabGpu,
          preset: cfg.colabPreset,
          model: cfg.colabPreset,
        }),
      },
    )

    const immediateInstance = (createPayload?.instance && typeof createPayload.instance === 'object'
      ? createPayload.instance
      : createPayload) as RawInstance
    const targetSession = immediateInstance?.session_name ?? immediateInstance?.sessionName ?? immediateInstance?.name

    if (targetSession) this.managedSessionName = targetSession

    if ((immediateInstance?.state ?? immediateInstance?.status) === 'ready') {
      const endpoint = toResolvedEndpoint(immediateInstance, resolvedAccountId, cfg.contextSize, true)
      if (endpoint) {
        const probe = await this.deps.testEndpoint({ baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, timeoutMs: 10_000 })
        if (probe.ok) {
          this.current = endpoint
          this.deps.onEvent?.({ phase: 'ready', endpoint, latencyMs: probe.latencyMs })
          return endpoint
        }
      }
    }

    // 4. Poll until colab_bootstrap finishes and the instance becomes ready.
    const deadline = Date.now() + this.provisionTimeoutMs
    while (Date.now() < deadline) {
      await sleep(this.pollIntervalMs, opts.signal)
      const polledAccounts = extractAccountsPayload(await this.requestJson<unknown>('/api/colab/accounts', { method: 'GET', signal: opts.signal }))
      const acc = polledAccounts.find((a) => (a.id ?? a.account_id) === resolvedAccountId)
      const instances = normalizeInstances(acc?.instances)
      const inst = targetSession
        ? instances.find((i) => (i.session_name ?? i.sessionName ?? i.name) === targetSession)
        : instances.find((i) => (i.state ?? i.status) === 'ready') ?? instances.at(-1)
      if (!inst) continue

      const state = inst.state ?? inst.status ?? ''
      const sessionName = inst.session_name ?? inst.sessionName ?? inst.name ?? targetSession
      if (state === 'ready') {
        const endpoint = toResolvedEndpoint(inst, resolvedAccountId, cfg.contextSize, true)
        if (!endpoint) throw new Error('Colab instance reported ready without base_url or model')
        if (sessionName) this.managedSessionName = sessionName
        const probe = await this.deps.testEndpoint({ baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey, timeoutMs: 10_000 })
        if (!probe.ok) throw new Error(`Colab tunnel did not respond: ${probe.error ?? 'unreachable'}`)
        this.current = endpoint
        this.deps.onEvent?.({ phase: 'ready', endpoint, latencyMs: probe.latencyMs })
        return endpoint
      }
      if (state === 'error' || state === 'failed' || state === 'stopped') {
        const detail = inst.error || inst.phase || `instance entered state "${state}"`
        this.deps.onEvent?.({ phase: 'error', error: detail, accountId: resolvedAccountId, sessionName })
        throw new Error(`Colab provisioning failed: ${detail}`)
      }
      this.deps.onEvent?.({
        phase: 'provisioning',
        accountId: resolvedAccountId,
        gpu: inst.gpu ?? cfg.colabGpu,
        preset: inst.preset ?? cfg.colabPreset,
        sessionName,
        notice: inst.phase || `Provisioning ${inst.gpu ?? cfg.colabGpu}…`,
      })
    }

    const timeoutMsg = `Timed out waiting for Colab instance ${targetSession ?? cfg.colabGpu} to become ready`
    this.deps.onEvent?.({ phase: 'error', error: timeoutMsg, accountId: resolvedAccountId, sessionName: targetSession })
    throw new Error(timeoutMsg)
  }

  /**
   * Called when an inference request hits DNS/tunnel failure. Audits the Colab account
   * to clear stale ready state and reports accurate status.
   */
  async handleUnreachable(reason: string): Promise<void> {
    const prev = this.current
    this.current = undefined
    const accountId = prev?.accountId ?? this.deps.getConfig().colabAccountId
    this.log.warn('REMOTE_LLM', `remote endpoint unreachable (${reason}); auditing Colab account ${accountId}`)
    await this.auditAccount(accountId).catch((err) => {
      this.log.warn('REMOTE_LLM', 'Colab audit after failure did not finish', err)
    })
    this.deps.onEvent?.({
      phase: 'error',
      error: reason,
      accountId,
      sessionName: prev?.sessionName,
    })
  }

  /**
   * Stops the active (or specified) Colab session through colab-chat-ui and verifies stop_ok
   * so billing-lag never masks a VM that is still consuming Compute Units.
   */
  async stopSession(opts: { accountId?: string; sessionName?: string } = {}): Promise<{ stopOk: boolean; message?: string }> {
    const accountId = opts.accountId ?? this.current?.accountId ?? this.deps.getConfig().colabAccountId
    const sessionName = opts.sessionName ?? this.current?.sessionName ?? this.managedSessionName
    if (!sessionName) {
      this.current = undefined
      this.deps.onEvent?.({ phase: 'idle' })
      return { stopOk: true, message: 'No active Colab session to stop' }
    }
    const res = await this.requestJson<Record<string, unknown>>(
      `/api/colab/accounts/${encodeURIComponent(accountId)}/instances/${encodeURIComponent(sessionName)}/stop`,
      { method: 'POST', timeoutMs: 45_000 },
    )
    const stopOk = res?.stop_ok !== false && res?.stopOk !== false
    if (stopOk) {
      if (this.current?.sessionName === sessionName) this.current = undefined
      if (this.managedSessionName === sessionName) this.managedSessionName = undefined
      this.deps.onEvent?.({ phase: 'idle' })
      return { stopOk: true }
    }
    const message = String(res?.detail ?? res?.error ?? res?.phase ?? 'Colab stop was NOT confirmed; VM may still consume Compute Units')
    this.deps.onEvent?.({ phase: 'error', error: message, accountId, sessionName })
    return { stopOk: false, message }
  }

  /** Non-blocking startup hook: allocates/attaches a dedicated session when configured. */
  startOnLaunch(): void {
    const cfg = this.deps.getConfig()
    if (!cfg.enabled || cfg.mode !== 'colab' || !cfg.allocateOnStart) return
    void this.ensureSession().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      this.log.warn('REMOTE_LLM', `startup Colab allocation skipped/failed: ${msg}`)
      this.deps.onEvent?.({ phase: 'error', error: msg, accountId: cfg.colabAccountId })
    })
  }

  /**
   * Safe alternative to artificial keep-alive: when a meeting begins after an idle gap,
   * verifies the tunnel and transparently re-allocates a fresh Colab instance while the
   * meeting is being recorded so the GPU is ready by the time the call finishes.
   */
  warmForMeeting(): void {
    const cfg = this.deps.getConfig()
    if (!cfg.enabled || cfg.mode !== 'colab' || !cfg.reconnectOnMeeting) return
    void this.ensureSession().catch((err) => {
      const msg = err instanceof Error ? err.message : String(err)
      this.log.warn('REMOTE_LLM', `meeting-start Colab warm-up failed (will retry or fall back to local): ${msg}`)
      this.deps.onEvent?.({ phase: 'error', error: msg, accountId: cfg.colabAccountId })
    })
  }

  /** Stops the Yogurt-managed Colab VM on app exit when stopOnQuit is enabled. */
  async stopOnQuit(): Promise<void> {
    const cfg = this.deps.getConfig()
    if (!cfg.enabled || cfg.mode !== 'colab' || !cfg.stopOnQuit) return
    if (!this.managedSessionName) return
    try {
      const result = await this.stopSession({ sessionName: this.managedSessionName })
      if (!result.stopOk) this.log.warn('REMOTE_LLM', `stop-on-quit not confirmed: ${result.message}`)
    } catch (err) {
      this.log.warn('REMOTE_LLM', 'stop-on-quit failed', err)
    }
  }
}
