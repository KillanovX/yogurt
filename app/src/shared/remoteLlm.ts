/**
 * Remote LLM offload configuration, Colab presets, and status types shared between
 * main, preload, and renderer.
 *
 * Compatible with any OpenAI-compatible endpoint (such as Ollama + Cloudflare Tunnel
 * provisioned by colab-chat-ui) as well as managed Google Colab sessions orchestrated
 * via the local colab-chat-ui harness (127.0.0.1:3456).
 */

export type RemoteLlmMode = 'openai' | 'colab'
export type ColabGpu = 'T4' | 'L4' | 'A100' | 'G4'

export type ColabPreset = {
  id: string
  label: string
  recommendedGpu: ColabGpu
  contextSize: number
  note: string
}

export const COLAB_GPUS: readonly ColabGpu[] = ['T4', 'L4', 'A100', 'G4']

export const COLAB_PRESETS: readonly ColabPreset[] = [
  {
    id: 'qwen3-14b-abliterated',
    label: 'Qwen3-14B (Q5_K_M · 16k)',
    recommendedGpu: 'T4',
    contextSize: 16_384,
    note: '100% VRAM on T4 (15 GB) · ~1.15 CU/h',
  },
  {
    id: 'qwen35-35b-a3b-abliterated',
    label: 'Qwen3.5-35B-A3B MoE (Q4_K_M · 32k)',
    recommendedGpu: 'L4',
    contextSize: 32_768,
    note: 'Fits L4 (24 GB) · ~1.94 CU/h',
  },
  {
    id: 'qwen3-32b-abliterated',
    label: 'Qwen3-32B (Q4_K_M · 32k)',
    recommendedGpu: 'A100',
    contextSize: 32_768,
    note: 'Best on A100 / G4 · ~5.37+ CU/h',
  },
]

export const DEFAULT_REMOTE_CONTEXT = 16_384
export const MIN_REMOTE_CONTEXT = 4096
export const MAX_REMOTE_CONTEXT = 131_072
export const DEFAULT_COLAB_HARNESS_URL = 'http://127.0.0.1:3456'

export type RemoteLlmConfig = {
  enabled: boolean
  mode: RemoteLlmMode
  /** OpenAI-compatible base URL (e.g. https://<tunnel>.trycloudflare.com/v1). */
  baseUrl: string
  /** Remote model identifier passed in /v1/chat/completions. */
  model: string
  /** Remote context window in tokens (num_ctx). */
  contextSize: number
  /** Fall back to the local llama.cpp model when the remote endpoint is unavailable. */
  fallbackToLocal: boolean
  /** Local colab-chat-ui harness URL (loopback only). */
  colabHarnessUrl: string
  /** Account ID inside colab-chat-ui (e.g. "default"). */
  colabAccountId: string
  /** GPU tier requested when allocating a dedicated Colab session. */
  colabGpu: ColabGpu
  /** Model preset requested when allocating a dedicated Colab session. */
  colabPreset: string
  /** Allocate (or attach to) a dedicated Colab session when Yogurt starts. */
  allocateOnStart: boolean
  /** Check health and automatically re-allocate if Colab expired between spaced meetings. */
  reconnectOnMeeting: boolean
  /** Stop the Yogurt-managed Colab session cleanly when Yogurt quits. */
  stopOnQuit: boolean
}

export type RemoteLlmPublicConfig = RemoteLlmConfig & {
  hasApiKey: boolean
}

export type RemoteLlmUpdate = Partial<RemoteLlmConfig> & {
  /** Non-empty string sets a new sealed key; null clears it; undefined leaves it unchanged. */
  apiKey?: string | null
}

export type ColabInstanceSummary = {
  sessionName: string
  gpu?: string
  model?: string
  preset?: string
  state: string
  phase?: string
  baseUrl?: string
  contextSize?: number
  startedAt?: string
  managedByYogurt?: boolean
}

export type ColabAccountSummary = {
  id: string
  name: string
  loggedIn?: boolean
  computeUnits?: number | null
  instances: ColabInstanceSummary[]
}

export type RemoteLlmPhase = 'disabled' | 'idle' | 'provisioning' | 'ready' | 'fallback' | 'error'

export type RemoteLlmStatus = {
  phase: RemoteLlmPhase
  mode: RemoteLlmMode
  activeBackend: 'local' | 'remote'
  baseUrl?: string
  model?: string
  contextSize?: number
  accountId?: string
  sessionName?: string
  gpu?: string
  managedSession?: boolean
  latencyMs?: number
  lastCheckedAt?: number
  lastFallbackAt?: number
  error?: string
  notice?: string
}

export type RemoteLlmTestResult = {
  ok: boolean
  latencyMs?: number
  models?: string[]
  error?: string
}

export const DEFAULT_REMOTE_LLM_CONFIG: RemoteLlmConfig = {
  enabled: false,
  mode: 'colab',
  baseUrl: '',
  model: 'qwen3-14b-abliterated',
  contextSize: DEFAULT_REMOTE_CONTEXT,
  fallbackToLocal: true,
  colabHarnessUrl: DEFAULT_COLAB_HARNESS_URL,
  colabAccountId: 'default',
  colabGpu: 'T4',
  colabPreset: 'qwen3-14b-abliterated',
  allocateOnStart: true,
  reconnectOnMeeting: true,
  stopOnQuit: true,
}

export function isColabGpu(value: unknown): value is ColabGpu {
  return typeof value === 'string' && (COLAB_GPUS as readonly string[]).includes(value)
}

export function clampContextSize(value: unknown, fallback = DEFAULT_REMOTE_CONTEXT): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  if (!Number.isFinite(n)) return fallback
  return Math.max(MIN_REMOTE_CONTEXT, Math.min(MAX_REMOTE_CONTEXT, Math.round(n)))
}

/** Trim and validate an http(s) base URL without a trailing slash; returns '' when invalid or empty. */
export function normalizeBaseUrl(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.toString().replace(/\/+$/, '')
  } catch {
    return ''
  }
}

/** True only for http(s) URLs targeting loopback (127.0.0.1, localhost, [::1]). */
export function isLoopbackUrl(raw: unknown): boolean {
  const normalized = normalizeBaseUrl(raw)
  if (!normalized) return false
  try {
    const { hostname } = new URL(normalized)
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
  } catch {
    return false
  }
}

export function normalizeRemoteLlmConfig(raw?: Partial<RemoteLlmConfig> | null): RemoteLlmConfig {
  const src = raw ?? {}
  const harness = normalizeBaseUrl(src.colabHarnessUrl)
  return {
    enabled: src.enabled === true,
    mode: src.mode === 'openai' ? 'openai' : 'colab',
    baseUrl: normalizeBaseUrl(src.baseUrl),
    model: typeof src.model === 'string' && src.model.trim() ? src.model.trim().slice(0, 200) : DEFAULT_REMOTE_LLM_CONFIG.model,
    contextSize: clampContextSize(src.contextSize, DEFAULT_REMOTE_CONTEXT),
    fallbackToLocal: src.fallbackToLocal !== false,
    colabHarnessUrl: harness && isLoopbackUrl(harness) ? harness : DEFAULT_COLAB_HARNESS_URL,
    colabAccountId: typeof src.colabAccountId === 'string' && src.colabAccountId.trim() ? src.colabAccountId.trim().slice(0, 80) : 'default',
    colabGpu: isColabGpu(src.colabGpu) ? src.colabGpu : 'T4',
    colabPreset: typeof src.colabPreset === 'string' && src.colabPreset.trim() ? src.colabPreset.trim().slice(0, 120) : DEFAULT_REMOTE_LLM_CONFIG.colabPreset,
    allocateOnStart: src.allocateOnStart !== false,
    reconnectOnMeeting: src.reconnectOnMeeting !== false,
    stopOnQuit: src.stopOnQuit !== false,
  }
}

/** Whether a network or proxy error indicates a dropped Colab/Cloudflare tunnel or dead remote server. */
export function isUnreachableRemoteError(message: string): boolean {
  return /getaddrinfo|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EHOSTUNREACH|fetch failed|network|socket|HTTP (502|503|504|520|521|522|524|530)\b|error code:\s*1033|cloudflare|timed out/i.test(message)
}
