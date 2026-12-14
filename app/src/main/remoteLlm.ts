import type { ChatHistoryItem, ChatModelFunctions } from 'node-llama-cpp'
import type { EngineMessage } from '../shared/engine-protocol'
import { CONTEXT, MIN_CONTEXT } from '../shared/engine-protocol'
import {
  DEFAULT_REMOTE_CONTEXT,
  isUnreachableRemoteError,
  normalizeBaseUrl,
  type RemoteLlmConfig,
  type RemoteLlmStatus,
  type RemoteLlmTestResult,
} from '../shared/remoteLlm'
import type { ChatRequest, Engine } from './engine'
import type { AgentCall, AgentRequest, AgentResponse } from './library/agent'
import type { ColabSessionManager, ResolvedRemoteEndpoint } from './colabSession'

type FetchLike = typeof fetch

const OPEN_THINK = '<think>'
const CLOSE_THINK = '</think>'

/**
 * Stateful streaming filter that removes <think>...</think> reasoning blocks even when
 * tags are split across SSE token chunks.
 */
export function createThinkFilter() {
  let inThink = false
  let buf = ''
  let trimLeading = false

  const emitVisible = (text: string): string => {
    if (!text) return ''
    if (!trimLeading) return text
    const trimmed = text.replace(/^\s+/, '')
    if (trimmed) trimLeading = false
    return trimmed
  }

  const push = (chunk: string): string => {
    if (!chunk) return ''
    buf += chunk
    let out = ''
    while (buf.length > 0) {
      if (inThink) {
        const end = buf.indexOf(CLOSE_THINK)
        if (end >= 0) {
          buf = buf.slice(end + CLOSE_THINK.length)
          inThink = false
          trimLeading = true
          continue
        }
        // Keep only the suffix that could be the start of </think>
        const keep = Math.min(buf.length, CLOSE_THINK.length - 1)
        buf = buf.slice(buf.length - keep)
        break
      }
      const start = buf.indexOf(OPEN_THINK)
      if (start >= 0) {
        out += emitVisible(buf.slice(0, start))
        buf = buf.slice(start + OPEN_THINK.length)
        inThink = true
        continue
      }
      // Hold back a trailing prefix that might match <think>
      let hold = 0
      const maxCheck = Math.min(buf.length, OPEN_THINK.length - 1)
      for (let len = maxCheck; len >= 1; len--) {
        if (OPEN_THINK.startsWith(buf.slice(buf.length - len))) {
          hold = len
          break
        }
      }
      const safe = buf.slice(0, buf.length - hold)
      out += emitVisible(safe)
      buf = buf.slice(buf.length - hold)
      break
    }
    return out
  }

  const end = (): string => {
    if (inThink) {
      buf = ''
      inThink = false
      return ''
    }
    const rest = emitVisible(buf)
    buf = ''
    return rest
  }

  return { push, end }
}

/**
 * Conservative local token estimator for remote OpenAI-compatible endpoints so Yogurt's
 * chunking and context budgeting work without loading a local GGUF tokenizer.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  return Math.max(1, Math.ceil(text.length / 3.5))
}

/**
 * Fallback parser for Qwen3-style inline <tool_call>{...}</tool_call> blocks emitted
 * in message content instead of OpenAI delta.tool_calls.
 */
export function parseInlineToolCalls(text: string): { cleanText: string; calls: AgentCall[] } {
  const calls: AgentCall[] = []
  const cleanText = text.replace(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi, (_match, body: string) => {
    try {
      const parsed = JSON.parse(body) as { name?: unknown; arguments?: unknown; parameters?: unknown }
      if (typeof parsed?.name === 'string' && parsed.name.trim()) {
        const rawArgs = parsed.arguments ?? parsed.parameters ?? {}
        const args = typeof rawArgs === 'string' ? safeJsonParse(rawArgs) : rawArgs
        calls.push({ name: parsed.name.trim(), args })
        return ''
      }
    } catch {
      // Leave malformed text untouched if it wasn't valid JSON
    }
    return _match
  }).trim()
  return { cleanText, calls }
}

function safeJsonParse(raw: string): unknown {
  if (!raw.trim()) return {}
  try { return JSON.parse(raw) } catch { return { raw } }
}

export async function testOpenAiEndpoint(opts: {
  baseUrl: string
  apiKey?: string
  timeoutMs?: number
  fetchImpl?: FetchLike
  signal?: AbortSignal
}): Promise<RemoteLlmTestResult> {
  const baseUrl = normalizeBaseUrl(opts.baseUrl)
  if (!baseUrl) return { ok: false, error: 'Invalid or empty Base URL' }
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis)
  const controller = new AbortController()
  const timeoutMs = opts.timeoutMs ?? 12_000
  const timer = setTimeout(() => controller.abort(new Error(`Connection timed out after ${Math.round(timeoutMs / 1000)}s`)), timeoutMs)
  const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal
  const started = performance.now()
  try {
    const res = await fetchImpl(`${baseUrl}/models`, {
      method: 'GET',
      signal,
      headers: {
        Accept: 'application/json',
        ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
      },
    })
    const latencyMs = Math.max(1, Math.round(performance.now() - started))
    const text = await res.text()
    if (!res.ok) {
      return { ok: false, latencyMs, error: `HTTP ${res.status}: ${text.slice(0, 240) || res.statusText}` }
    }
    let models: string[] = []
    try {
      const json = JSON.parse(text) as { data?: Array<{ id?: string }>; models?: Array<{ name?: string; id?: string }> }
      if (Array.isArray(json.data)) models = json.data.map((m) => m.id).filter((id): id is string => typeof id === 'string')
      else if (Array.isArray(json.models)) models = json.models.map((m) => m.id ?? m.name).filter((id): id is string => typeof id === 'string')
    } catch {
      // Non-JSON /models body is still treated as reachable if HTTP 200
    }
    return { ok: true, latencyMs, models }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, error: msg }
  } finally {
    clearTimeout(timer)
  }
}

type OpenAiMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string }

type OpenAiTool = {
  type: 'function'
  function: {
    name: string
    description?: string
    parameters?: Record<string, unknown>
  }
}

function toOpenAiTools(tools?: ChatModelFunctions): OpenAiTool[] | undefined {
  if (!tools) return undefined
  const entries = Object.entries(tools)
  if (!entries.length) return undefined
  return entries.map(([name, fn]) => ({
    type: 'function' as const,
    function: {
      name,
      ...(fn.description ? { description: fn.description } : {}),
      ...(fn.params ? { parameters: fn.params as unknown as Record<string, unknown> } : { parameters: { type: 'object', properties: {} } }),
    },
  }))
}

function historyToOpenAiMessages(history: ChatHistoryItem[]): OpenAiMessage[] {
  const out: OpenAiMessage[] = []
  let callSeq = 0
  for (const item of history) {
    if (item.type === 'system') {
      const text = typeof item.text === 'string' ? item.text : String(item.text)
      if (text) out.push({ role: 'system', content: text })
      continue
    }
    if (item.type === 'user') {
      if (item.text) out.push({ role: 'user', content: item.text })
      continue
    }
    if (item.type === 'model') {
      const textParts: string[] = []
      const toolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = []
      const toolResults: Array<{ id: string; content: string }> = []
      for (const part of item.response) {
        if (typeof part === 'string') {
          textParts.push(part)
        } else if (part.type === 'functionCall') {
          const id = `call_${++callSeq}`
          toolCalls.push({
            id,
            type: 'function',
            function: { name: part.name, arguments: JSON.stringify(part.params ?? {}) },
          })
          const serialized = typeof part.result === 'string' ? part.result : JSON.stringify(part.result ?? null)
          toolResults.push({ id, content: serialized })
        }
      }
      const joined = textParts.join('')
      if (toolCalls.length) {
        out.push({ role: 'assistant', content: joined || null, tool_calls: toolCalls })
        for (const tr of toolResults) out.push({ role: 'tool', tool_call_id: tr.id, content: tr.content })
      } else if (joined) {
        out.push({ role: 'assistant', content: joined })
      }
    }
  }
  return out
}

type StreamCompletionResult = {
  text: string
  toolCalls: AgentCall[]
  finishReason?: string
  promptTokens?: number
  completionTokens?: number
}

async function streamOpenAiCompletion(opts: {
  endpoint: Pick<ResolvedRemoteEndpoint, 'baseUrl' | 'apiKey' | 'model'>
  messages: OpenAiMessage[]
  maxTokens?: number
  temperature?: number
  tools?: OpenAiTool[]
  toolChoice?: 'auto' | 'required'
  onToken?: (text: string) => void
  signal?: AbortSignal
  fetchImpl: FetchLike
  firstTokenTimeoutMs?: number
}): Promise<StreamCompletionResult> {
  const baseUrl = normalizeBaseUrl(opts.endpoint.baseUrl)
  if (!baseUrl) throw new Error('Remote LLM Base URL is not configured')

  const timeoutController = new AbortController()
  const firstTokenMs = opts.firstTokenTimeoutMs ?? 120_000
  let firstTokenTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () => timeoutController.abort(new Error(`Remote LLM timed out waiting for first token (${Math.round(firstTokenMs / 1000)}s)`)),
    firstTokenMs,
  )
  const clearFirstTokenTimer = () => {
    if (firstTokenTimer) {
      clearTimeout(firstTokenTimer)
      firstTokenTimer = undefined
    }
  }
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutController.signal]) : timeoutController.signal

  const body: Record<string, unknown> = {
    model: opts.endpoint.model,
    messages: opts.messages,
    stream: true,
    ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
    ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    ...(opts.tools?.length ? { tools: opts.tools, ...(opts.toolChoice ? { tool_choice: opts.toolChoice } : {}) } : {}),
  }

  try {
    const res = await opts.fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream, application/json',
        ...(opts.endpoint.apiKey ? { Authorization: `Bearer ${opts.endpoint.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
    })

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`Remote LLM HTTP ${res.status}: ${errText.slice(0, 300) || res.statusText}`)
    }

    const contentType = res.headers.get('content-type') ?? ''
    if (!contentType.includes('text/event-stream') && contentType.includes('application/json')) {
      clearFirstTokenTimer()
      const data = await res.json() as {
        choices?: Array<{
          message?: {
            content?: string | null
            tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>
          }
          finish_reason?: string
        }>
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }
      const choice = data.choices?.[0]
      const rawContent = choice?.message?.content ?? ''
      const think = createThinkFilter()
      const visible = think.push(rawContent) + think.end()
      const nativeCalls: AgentCall[] = (choice?.message?.tool_calls ?? [])
        .filter((tc) => !!tc.function?.name)
        .map((tc) => ({ name: tc.function!.name!, args: safeJsonParse(tc.function!.arguments ?? '{}') }))
      const parsed = nativeCalls.length ? { cleanText: visible, calls: nativeCalls } : parseInlineToolCalls(visible)
      if (parsed.cleanText && !parsed.calls.length) opts.onToken?.(parsed.cleanText)
      return {
        text: parsed.cleanText,
        toolCalls: parsed.calls,
        finishReason: choice?.finish_reason,
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens,
      }
    }

    if (!res.body) throw new Error('Remote LLM returned an empty response body')

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const think = createThinkFilter()
    let lineBuf = ''
    let fullText = ''
    let finishReason: string | undefined
    let promptTokens: number | undefined
    let completionTokens: number | undefined
    const pendingCalls = new Map<number, { name: string; args: string }>()

    const processDataLine = (payload: string) => {
      const trimmed = payload.trim()
      if (!trimmed || trimmed === '[DONE]') return
      let json: {
        choices?: Array<{
          delta?: {
            content?: string | null
            reasoning_content?: string | null
            reasoning?: string | null
            tool_calls?: Array<{ index?: number; function?: { name?: string; arguments?: string } }>
          }
          finish_reason?: string | null
        }>
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }
      try { json = JSON.parse(trimmed) } catch { return }
      if (json.usage) {
        promptTokens = json.usage.prompt_tokens ?? promptTokens
        completionTokens = json.usage.completion_tokens ?? completionTokens
      }
      const choice = json.choices?.[0]
      if (!choice) return
      if (choice.finish_reason) finishReason = choice.finish_reason
      const delta = choice.delta
      if (!delta) return
      if (delta.reasoning_content || delta.reasoning) clearFirstTokenTimer()
      if (Array.isArray(delta.tool_calls)) {
        clearFirstTokenTimer()
        for (const tc of delta.tool_calls) {
          const idx = typeof tc.index === 'number' ? tc.index : 0
          const acc = pendingCalls.get(idx) ?? { name: '', args: '' }
          if (tc.function?.name) acc.name += tc.function.name
          if (tc.function?.arguments) acc.args += tc.function.arguments
          pendingCalls.set(idx, acc)
        }
      }
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        clearFirstTokenTimer()
        const visible = think.push(delta.content)
        if (visible) {
          fullText += visible
          // If tools are provided, avoid streaming raw <tool_call> tags to the user
          if (!opts.tools?.length || !fullText.includes('<tool_call>')) {
            opts.onToken?.(visible)
          }
        }
      }
    }

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        lineBuf += decoder.decode(value, { stream: true })
        let nl = lineBuf.indexOf('\n')
        while (nl >= 0) {
          const line = lineBuf.slice(0, nl).replace(/\r$/, '')
          lineBuf = lineBuf.slice(nl + 1)
          if (line.startsWith('data:')) processDataLine(line.slice(5))
          nl = lineBuf.indexOf('\n')
        }
      }
      lineBuf += decoder.decode()
      if (lineBuf.trim().startsWith('data:')) processDataLine(lineBuf.trim().slice(5))
      const tail = think.end()
      if (tail) {
        fullText += tail
        if (!opts.tools?.length || !fullText.includes('<tool_call>')) opts.onToken?.(tail)
      }
    } finally {
      reader.releaseLock()
    }

    const nativeCalls: AgentCall[] = [...pendingCalls.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([, c]) => !!c.name.trim())
      .map(([, c]) => ({ name: c.name.trim(), args: safeJsonParse(c.args) }))

    if (nativeCalls.length) {
      return { text: fullText, toolCalls: nativeCalls, finishReason, promptTokens, completionTokens }
    }
    if (opts.tools?.length) {
      const parsed = parseInlineToolCalls(fullText)
      return { text: parsed.cleanText, toolCalls: parsed.calls, finishReason, promptTokens, completionTokens }
    }
    return { text: fullText, toolCalls: [], finishReason, promptTokens, completionTokens }
  } finally {
    clearFirstTokenTimer()
  }
}

export type OffloadEngineDeps = {
  local: Engine
  getConfig: () => RemoteLlmConfig
  getApiKey: () => string
  localModelPath: () => string | undefined
  colab?: ColabSessionManager
  fetchImpl?: FetchLike
  onStatus?: (status: RemoteLlmStatus) => void
  log?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
}

/**
 * Hybrid Engine that offloads LLM inference (summaries, rewrites, Ask) to a remote
 * OpenAI-compatible or Google Colab endpoint while keeping embeddings strictly local
 * and falling back automatically to the local llama.cpp engine if the remote server drops.
 */
export class OffloadEngine implements Engine {
  private fetchImpl: FetchLike
  private log: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void }
  private activeBackend: 'local' | 'remote' = 'local'
  private remoteEndpoint: ResolvedRemoteEndpoint | undefined
  private localLoaded = false
  private exitListeners: Array<() => void> = []
  private lastStatus: RemoteLlmStatus

  constructor(private deps: OffloadEngineDeps) {
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.log = deps.log ?? console
    const cfg = deps.getConfig()
    this.lastStatus = {
      phase: cfg.enabled ? 'idle' : 'disabled',
      mode: cfg.mode,
      activeBackend: 'local',
      baseUrl: cfg.baseUrl || undefined,
      model: cfg.model,
      contextSize: cfg.contextSize,
    }
    this.deps.local.onExit(() => {
      this.localLoaded = false
      if (this.activeBackend === 'local') this.notifyExit()
    })
  }

  status(): RemoteLlmStatus {
    return this.lastStatus
  }

  /** Called when settings change so the next notes/Ask call reloads the active backend. */
  notifyConfigChanged(): void {
    const cfg = this.deps.getConfig()
    this.remoteEndpoint = undefined
    if (!cfg.enabled) {
      this.activeBackend = 'local'
      this.emitStatus({
        phase: 'disabled',
        mode: cfg.mode,
        activeBackend: 'local',
      })
    } else {
      this.emitStatus({
        phase: 'idle',
        mode: cfg.mode,
        activeBackend: 'local',
        baseUrl: cfg.mode === 'openai' ? cfg.baseUrl || undefined : this.deps.colab?.activeEndpoint()?.baseUrl,
        model: cfg.mode === 'openai' ? cfg.model : cfg.colabPreset,
        contextSize: cfg.contextSize,
        accountId: cfg.mode === 'colab' ? cfg.colabAccountId : undefined,
        gpu: cfg.mode === 'colab' ? cfg.colabGpu : undefined,
      })
    }
    this.notifyExit()
  }

  /** Syncs status updates originating from ColabSessionManager (provisioning, ready, error). */
  applyColabEvent(event: import('./colabSession').ColabSessionEvent): void {
    const cfg = this.deps.getConfig()
    if (!cfg.enabled || cfg.mode !== 'colab') return
    if (event.phase === 'provisioning') {
      this.emitStatus({
        phase: 'provisioning',
        mode: 'colab',
        activeBackend: this.activeBackend,
        accountId: event.accountId,
        sessionName: event.sessionName,
        gpu: event.gpu,
        model: event.preset,
        notice: event.notice,
      })
    } else if (event.phase === 'ready') {
      this.remoteEndpoint = event.endpoint
      this.emitStatus({
        phase: 'ready',
        mode: 'colab',
        activeBackend: 'remote',
        baseUrl: event.endpoint.baseUrl,
        model: event.endpoint.model,
        contextSize: event.endpoint.contextSize,
        accountId: event.endpoint.accountId,
        sessionName: event.endpoint.sessionName,
        gpu: event.endpoint.gpu,
        managedSession: event.endpoint.managedByYogurt,
        latencyMs: event.latencyMs,
        lastCheckedAt: Date.now(),
      })
    } else if (event.phase === 'error') {
      this.remoteEndpoint = undefined
      this.emitStatus({
        phase: this.activeBackend === 'local' && cfg.fallbackToLocal ? 'fallback' : 'error',
        mode: 'colab',
        activeBackend: this.activeBackend,
        accountId: event.accountId,
        sessionName: event.sessionName,
        error: event.error,
        lastCheckedAt: Date.now(),
      })
    } else {
      this.remoteEndpoint = undefined
      this.emitStatus({
        phase: 'idle',
        mode: 'colab',
        activeBackend: 'local',
        accountId: cfg.colabAccountId,
        gpu: cfg.colabGpu,
        model: cfg.colabPreset,
      })
    }
  }

  /** True when remote LLM offload is enabled and ready to be used (even without a local GGUF model). */
  isRemoteConfigured(): boolean {
    const cfg = this.deps.getConfig()
    if (!cfg.enabled) return false
    if (cfg.mode === 'openai') return !!normalizeBaseUrl(cfg.baseUrl) && !!cfg.model.trim()
    return !!this.deps.colab
  }

  /** True when the currently loaded notes backend is the remote LLM. */
  isUsingRemote(): boolean {
    return this.activeBackend === 'remote' && !!this.remoteEndpoint
  }

  onProcessor(): boolean {
    if (this.isUsingRemote()) return false
    const local = this.deps.local as Engine & { onProcessor?: () => boolean }
    return typeof local.onProcessor === 'function' ? local.onProcessor() : false
  }

  private emitStatus(next: RemoteLlmStatus): void {
    this.lastStatus = next
    this.deps.onStatus?.(next)
  }

  private notifyExit(): void {
    for (const cb of this.exitListeners) cb()
  }

  private async resolveRemoteEndpoint(signal?: AbortSignal): Promise<ResolvedRemoteEndpoint> {
    const cfg = this.deps.getConfig()
    if (cfg.mode === 'openai') {
      const baseUrl = normalizeBaseUrl(cfg.baseUrl)
      if (!baseUrl) throw new Error('Remote LLM Base URL is missing or invalid')
      if (!cfg.model.trim()) throw new Error('Remote LLM model name is missing')
      return {
        baseUrl,
        apiKey: this.deps.getApiKey(),
        model: cfg.model.trim(),
        contextSize: cfg.contextSize || DEFAULT_REMOTE_CONTEXT,
      }
    }
    if (!this.deps.colab) throw new Error('Google Colab session manager is not available')
    return this.deps.colab.ensureSession({ signal })
  }

  private async fallbackToLocalLoad(reason: string, contextSize: number, minContext: number, signal?: AbortSignal): Promise<{ contextSize: number }> {
    const cfg = this.deps.getConfig()
    const localPath = this.deps.localModelPath()
    if (!cfg.fallbackToLocal || !localPath) {
      this.activeBackend = 'local'
      this.remoteEndpoint = undefined
      this.emitStatus({
        phase: 'error',
        mode: cfg.mode,
        activeBackend: 'local',
        error: reason,
        lastCheckedAt: Date.now(),
      })
      throw new Error(localPath ? `Remote LLM failed: ${reason}` : `Remote LLM failed (${reason}) and no local model is downloaded`)
    }
    this.log.warn('REMOTE_LLM', `falling back to local notes model after remote failure: ${reason}`)
    this.activeBackend = 'local'
    this.remoteEndpoint = undefined
    const loaded = await this.deps.local.load(localPath, contextSize, minContext, signal)
    this.localLoaded = true
    this.emitStatus({
      phase: 'fallback',
      mode: cfg.mode,
      activeBackend: 'local',
      error: reason,
      notice: 'Using local model (remote LLM unavailable)',
      lastFallbackAt: Date.now(),
      lastCheckedAt: Date.now(),
    })
    return loaded
  }

  async load(modelPath: string, contextSize: number, minContext: number, signal?: AbortSignal): Promise<{ contextSize: number }> {
    const cfg = this.deps.getConfig()
    if (!cfg.enabled) {
      this.activeBackend = 'local'
      this.remoteEndpoint = undefined
      const loaded = await this.deps.local.load(modelPath, contextSize, minContext, signal)
      this.localLoaded = true
      return loaded
    }

    try {
      const endpoint = await this.resolveRemoteEndpoint(signal)
      this.remoteEndpoint = endpoint
      this.activeBackend = 'remote'
      if (this.localLoaded) {
        this.localLoaded = false
        await this.deps.local.unload().catch(() => {})
      }
      this.emitStatus({
        phase: 'ready',
        mode: cfg.mode,
        activeBackend: 'remote',
        baseUrl: endpoint.baseUrl,
        model: endpoint.model,
        contextSize: endpoint.contextSize,
        accountId: endpoint.accountId,
        sessionName: endpoint.sessionName,
        gpu: endpoint.gpu,
        managedSession: endpoint.managedByYogurt,
        lastCheckedAt: Date.now(),
      })
      return { contextSize: endpoint.contextSize }
    } catch (err) {
      if (signal?.aborted) throw err
      const reason = err instanceof Error ? err.message : String(err)
      return this.fallbackToLocalLoad(reason, contextSize, minContext, signal)
    }
  }

  async unload(): Promise<void> {
    if (this.localLoaded) {
      this.localLoaded = false
      await this.deps.local.unload()
    }
  }

  async count(texts: string[], signal?: AbortSignal): Promise<number[]> {
    if (this.activeBackend === 'remote') {
      signal?.throwIfAborted()
      return texts.map(estimateTokens)
    }
    return this.deps.local.count(texts, signal)
  }

  async preload(messages: EngineMessage[], signal?: AbortSignal): Promise<number> {
    if (this.activeBackend === 'remote') {
      signal?.throwIfAborted()
      return 0
    }
    return this.deps.local.preload(messages, signal)
  }

  async chat(req: ChatRequest, onToken: (text: string) => void, signal?: AbortSignal): Promise<string> {
    if (this.activeBackend !== 'remote' || !this.remoteEndpoint) {
      return this.deps.local.chat(req, onToken, signal)
    }

    let wrote = false
    const endpoint = this.remoteEndpoint
    try {
      const res = await streamOpenAiCompletion({
        endpoint,
        messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
        maxTokens: req.maxTokens,
        temperature: req.temperature,
        onToken: (text) => {
          wrote = true
          onToken(text)
        },
        signal,
        fetchImpl: this.fetchImpl,
      })
      return res.text
    } catch (err) {
      if (signal?.aborted || wrote) throw err
      const reason = err instanceof Error ? err.message : String(err)
      const cfg = this.deps.getConfig()
      if (cfg.mode === 'colab' && isUnreachableRemoteError(reason)) {
        await this.deps.colab?.handleUnreachable(reason)
      }
      await this.fallbackToLocalLoad(reason, CONTEXT, MIN_CONTEXT, signal)
      return this.deps.local.chat(req, onToken, signal)
    }
  }

  async agent(req: AgentRequest, onToken: (text: string) => void, signal?: AbortSignal): Promise<AgentResponse> {
    if (this.activeBackend !== 'remote' || !this.remoteEndpoint) {
      if (!this.deps.local.agent) throw new Error('Agent unavailable')
      return this.deps.local.agent(req, onToken, signal)
    }

    let wrote = false
    const endpoint = this.remoteEndpoint
    const messages = historyToOpenAiMessages(req.history)
    const tools = toOpenAiTools(req.tools)

    try {
      const res = await streamOpenAiCompletion({
        endpoint,
        messages,
        maxTokens: req.maxTokens,
        tools,
        toolChoice: req.requireSearch && tools?.length ? 'required' : tools?.length ? 'auto' : undefined,
        onToken: (text) => {
          wrote = true
          onToken(text)
        },
        signal,
        fetchImpl: this.fetchImpl,
      })

      const baseHistory = req.history.at(-1)?.type === 'model' ? req.history.slice(0, -1) : req.history
      const cleanHistory: ChatHistoryItem[] = [
        ...baseHistory,
        { type: 'model', response: res.text ? [res.text] : [] },
      ]
      // Yogurt's agent executes one tool call per round (maxParallelFunctionCalls: 1).
      const calls = res.toolCalls.slice(0, 1)
      const read = res.promptTokens ?? messages.reduce((sum, m) => sum + estimateTokens(typeof m.content === 'string' ? m.content : ''), 0)
      const written = res.completionTokens ?? estimateTokens(res.text)
      return {
        text: res.text,
        history: cleanHistory,
        calls,
        read,
        written,
        stopReason: res.finishReason,
      }
    } catch (err) {
      if (signal?.aborted || wrote) throw err
      const reason = err instanceof Error ? err.message : String(err)
      const cfg = this.deps.getConfig()
      if (cfg.mode === 'colab' && isUnreachableRemoteError(reason)) {
        await this.deps.colab?.handleUnreachable(reason)
      }
      await this.fallbackToLocalLoad(reason, CONTEXT, MIN_CONTEXT, signal)
      if (!this.deps.local.agent) throw new Error('Agent unavailable')
      return this.deps.local.agent(req, onToken, signal)
    }
  }

  /** Embeddings always stay on the local engine. */
  embed(modelPath: string, texts: string[]): Promise<number[][]> {
    return this.deps.local.embed(modelPath, texts)
  }

  unloadEmbed(): Promise<void> {
    return this.deps.local.unloadEmbed()
  }

  onExit(cb: () => void): void {
    this.exitListeners.push(cb)
  }

  dispose(): void {
    this.deps.local.dispose()
  }
}
