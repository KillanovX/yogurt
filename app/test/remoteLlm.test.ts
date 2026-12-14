import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Catalog, Hardware } from '@yogurt/picker'
import bundled from '../../catalog/catalog.json'
import { SetupController } from '../src/main/setup'
import { fakeDownloadDeps } from '../src/main/fake'
import {
  DEFAULT_REMOTE_LLM_CONFIG,
  isLoopbackUrl,
  isUnreachableRemoteError,
  normalizeBaseUrl,
  normalizeRemoteLlmConfig,
  type RemoteLlmConfig,
  type RemoteLlmStatus,
} from '../src/shared/remoteLlm'
import {
  OffloadEngine,
  createThinkFilter,
  estimateTokens,
  parseInlineToolCalls,
  testOpenAiEndpoint,
} from '../src/main/remoteLlm'
import { ColabSessionManager } from '../src/main/colabSession'
import type { Engine } from '../src/main/engine'

function sseResponse(events: string[], status = 200): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ev of events) controller.enqueue(encoder.encode(ev))
      controller.close()
    },
  })
  return new Response(stream, {
    status,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

function makeFakeLocalEngine(overrides: Partial<Engine> = {}): Engine {
  const exits: Array<() => void> = []
  return {
    load: vi.fn(async () => ({ contextSize: 8192 })),
    unload: vi.fn(async () => {}),
    count: vi.fn(async (texts: string[]) => texts.map((t) => t.length)),
    chat: vi.fn(async (_req, onToken) => {
      onToken('local-reply')
      return 'local-reply'
    }),
    agent: vi.fn(async (req, onToken) => {
      onToken('local-agent')
      return { text: 'local-agent', history: req.history, calls: [], read: 10, written: 5 }
    }),
    preload: vi.fn(async () => 42),
    embed: vi.fn(async (_path, texts) => texts.map(() => [0.1, 0.2, 0.3])),
    unloadEmbed: vi.fn(async () => {}),
    onExit: (cb) => { exits.push(cb) },
    dispose: vi.fn(),
    ...overrides,
  }
}

describe('shared/remoteLlm helpers', () => {
  it('validates and normalizes URLs and enforces loopback for colabHarnessUrl', () => {
    expect(normalizeBaseUrl(' https://abc.trycloudflare.com/v1/// ')).toBe('https://abc.trycloudflare.com/v1')
    expect(normalizeBaseUrl('ftp://example.com')).toBe('')
    expect(isLoopbackUrl('http://127.0.0.1:3456')).toBe(true)
    expect(isLoopbackUrl('http://localhost:3456')).toBe(true)
    expect(isLoopbackUrl('https://evil.example.com:3456')).toBe(false)

    const cfg = normalizeRemoteLlmConfig({
      enabled: true,
      colabHarnessUrl: 'https://evil.example.com',
      contextSize: 999_999,
    })
    expect(cfg.colabHarnessUrl).toBe('http://127.0.0.1:3456')
    expect(cfg.contextSize).toBe(131_072)
  })

  it('recognizes dead Colab/Cloudflare tunnel errors', () => {
    expect(isUnreachableRemoteError('[Errno 11001] getaddrinfo failed')).toBe(true)
    expect(isUnreachableRemoteError('Remote LLM HTTP 530: error code: 1033')).toBe(true)
    expect(isUnreachableRemoteError('fetch failed: ECONNREFUSED')).toBe(true)
    expect(isUnreachableRemoteError('HTTP 401: Unauthorized')).toBe(false)
  })
})

describe('remoteLlm streaming filters and parsers', () => {
  it('strips <think> blocks even when split across chunk boundaries', () => {
    const filter = createThinkFilter()
    const chunks = ['<thi', 'nk>internal reasoning', '</th', 'ink>\n\nHello ', 'world!']
    const out = chunks.map((c) => filter.push(c)).join('') + filter.end()
    expect(out).toBe('Hello world!')
  })

  it('parses Qwen3 inline <tool_call> fallback blocks cleanly', () => {
    const raw = 'Checking notes...\n<tool_call>{"name":"search_words","arguments":{"words":"budget"}}</tool_call>'
    const parsed = parseInlineToolCalls(raw)
    expect(parsed.cleanText).toBe('Checking notes...')
    expect(parsed.calls).toEqual([{ name: 'search_words', args: { words: 'budget' } }])
  })

  it('tests OpenAI-compatible /models endpoint and reports latency and models', async () => {
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe('https://demo.trycloudflare.com/v1/models')
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer secret-123')
      return new Response(JSON.stringify({ data: [{ id: 'qwen3-14b-abliterated' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })
    const res = await testOpenAiEndpoint({
      baseUrl: 'https://demo.trycloudflare.com/v1/',
      apiKey: 'secret-123',
      fetchImpl: fetchMock as typeof fetch,
    })
    expect(res.ok).toBe(true)
    expect(res.models).toEqual(['qwen3-14b-abliterated'])
    expect(res.latencyMs).toBeGreaterThan(0)
  })
})

describe('OffloadEngine', () => {
  it('streams chat completions from remote OpenAI endpoint while keeping embeddings local', async () => {
    const local = makeFakeLocalEngine()
    const fetchMock = vi.fn(async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"<think>draft"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"ing</think>\\nSummary: "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"All good."},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    )
    const cfg: RemoteLlmConfig = {
      ...DEFAULT_REMOTE_LLM_CONFIG,
      enabled: true,
      mode: 'openai',
      baseUrl: 'https://colab.trycloudflare.com/v1',
      model: 'qwen3-14b-abliterated',
      contextSize: 16_384,
    }
    const statuses: RemoteLlmStatus[] = []
    const engine = new OffloadEngine({
      local,
      getConfig: () => cfg,
      getApiKey: () => 'tok-xyz',
      localModelPath: () => '/models/local.gguf',
      fetchImpl: fetchMock as typeof fetch,
      onStatus: (s) => statuses.push(s),
    })

    const loaded = await engine.load('remote:openai:qwen3-14b-abliterated', 32_768, 8192)
    expect(loaded.contextSize).toBe(16_384)
    expect(local.load).not.toHaveBeenCalled()

    const tokens: string[] = []
    const reply = await engine.chat(
      { messages: [{ role: 'user', content: 'Summarize' }] },
      (t) => tokens.push(t),
    )
    expect(reply).toBe('Summary: All good.')
    expect(tokens.join('')).toBe('Summary: All good.')
    expect(await engine.count(['hello world'])).toEqual([estimateTokens('hello world')])
    expect(await engine.preload([{ role: 'user', content: 'abc' }])).toBe(0)

    // Embeddings MUST remain strictly on local engine.
    const vecs = await engine.embed('/models/embed.gguf', ['chunk'])
    expect(vecs).toEqual([[0.1, 0.2, 0.3]])
    expect(local.embed).toHaveBeenCalledWith('/models/embed.gguf', ['chunk'])
    expect(statuses.at(-1)?.phase).toBe('ready')
  })

  it('supports OpenAI tool calling for Ask agent turns', async () => {
    const local = makeFakeLocalEngine()
    const fetchMock = vi.fn(async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"search_words","arguments":"{\\"words\\":"}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"roadmap\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    )
    const cfg: RemoteLlmConfig = {
      ...DEFAULT_REMOTE_LLM_CONFIG,
      enabled: true,
      mode: 'openai',
      baseUrl: 'https://colab.trycloudflare.com/v1',
      model: 'qwen3-14b-abliterated',
    }
    const engine = new OffloadEngine({
      local,
      getConfig: () => cfg,
      getApiKey: () => 'tok',
      localModelPath: () => undefined,
      fetchImpl: fetchMock as typeof fetch,
    })

    await engine.load('remote:openai:qwen3-14b-abliterated', 16_384, 8192)
    const result = await engine.agent(
      {
        history: [
          { type: 'system', text: 'System prompt' },
          { type: 'user', text: 'What did we decide on roadmap?' },
          { type: 'model', response: [] },
        ],
        tools: {
          search_words: { description: 'Search meeting transcripts', params: { type: 'object', properties: { words: { type: 'string' } } } },
        },
        requireSearch: true,
        maxTokens: 512,
      },
      () => {},
    )
    expect(result.calls).toEqual([{ name: 'search_words', args: { words: 'roadmap' } }])
    expect(result.history.at(-1)?.type).toBe('model')
  })

  it('falls back automatically to local engine when Colab tunnel drops with Cloudflare 530', async () => {
    const local = makeFakeLocalEngine()
    const fetchMock = vi.fn(async () => new Response('error code: 1033', { status: 530 }))
    const handleUnreachable = vi.fn(async () => {})
    const colab = {
      ensureSession: vi.fn(async () => ({
        baseUrl: 'https://dead.trycloudflare.com/v1',
        apiKey: 'k',
        model: 'qwen3-14b-abliterated',
        contextSize: 16_384,
        accountId: 'default',
        sessionName: 't4-1',
        gpu: 'T4',
      })),
      handleUnreachable,
    } as unknown as ColabSessionManager

    const cfg: RemoteLlmConfig = {
      ...DEFAULT_REMOTE_LLM_CONFIG,
      enabled: true,
      mode: 'colab',
      fallbackToLocal: true,
    }
    const statuses: RemoteLlmStatus[] = []
    const engine = new OffloadEngine({
      local,
      getConfig: () => cfg,
      getApiKey: () => '',
      localModelPath: () => '/models/local.gguf',
      colab,
      fetchImpl: fetchMock as typeof fetch,
      onStatus: (s) => statuses.push(s),
    })

    await engine.load('remote:colab:qwen3-14b-abliterated', 16_384, 8192)
    const tokens: string[] = []
    const reply = await engine.chat(
      { messages: [{ role: 'user', content: 'Summarize meeting' }] },
      (t) => tokens.push(t),
    )

    expect(handleUnreachable).toHaveBeenCalledTimes(1)
    expect(local.load).toHaveBeenCalledWith('/models/local.gguf', expect.any(Number), expect.any(Number), undefined)
    expect(reply).toBe('local-reply')
    expect(statuses.at(-1)?.phase).toBe('fallback')
    expect(statuses.at(-1)?.activeBackend).toBe('local')
  })

  it('reports a clear error when remote fails and no local model is downloaded', async () => {
    const local = makeFakeLocalEngine()
    const cfg: RemoteLlmConfig = {
      ...DEFAULT_REMOTE_LLM_CONFIG,
      enabled: true,
      mode: 'openai',
      baseUrl: '',
      fallbackToLocal: true,
    }
    const engine = new OffloadEngine({
      local,
      getConfig: () => cfg,
      getApiKey: () => '',
      localModelPath: () => undefined,
    })

    await expect(engine.load('remote:openai:qwen3', 16_384, 8192)).rejects.toThrow(/no local model is downloaded/i)
  })
})

describe('ColabSessionManager', () => {
  it('reuses a healthy ready instance without spawning a duplicate VM', async () => {
    const cfg: RemoteLlmConfig = { ...DEFAULT_REMOTE_LLM_CONFIG, enabled: true, mode: 'colab' }
    const fetchMock = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe('http://127.0.0.1:3456/api/colab/accounts')
      return new Response(JSON.stringify({
        accounts: [{
          id: 'default',
          name: 'Conta Principal',
          logged_in: true,
          compute_units: 199.4,
          instances: [{
            session_name: 't4-1',
            gpu: 'T4',
            model: 'qwen3-14b-abliterated',
            state: 'ready',
            base_url: 'https://live.trycloudflare.com/v1',
            api_key: 'live-key',
            num_ctx: 16384,
          }],
        }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const testEndpoint = vi.fn(async () => ({ ok: true, latencyMs: 120, models: ['qwen3-14b-abliterated'] }))
    const mgr = new ColabSessionManager({
      getConfig: () => cfg,
      testEndpoint,
      fetchImpl: fetchMock as typeof fetch,
      pollIntervalMs: 5,
    })

    const ep = await mgr.ensureSession()
    expect(ep.baseUrl).toBe('https://live.trycloudflare.com/v1')
    expect(ep.sessionName).toBe('t4-1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('allocates a dedicated instance, deduplicates concurrent callers, and confirms stop_ok', async () => {
    const cfg: RemoteLlmConfig = {
      ...DEFAULT_REMOTE_LLM_CONFIG,
      enabled: true,
      mode: 'colab',
      colabAccountId: 'default',
      colabGpu: 'T4',
      colabPreset: 'qwen3-14b-abliterated',
    }
    let pollCount = 0
    let postCount = 0
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url)
      if (u.endsWith('/api/colab/accounts') && init?.method === 'GET') {
        pollCount++
        const instances = pollCount <= 1
          ? []
          : pollCount === 2
            ? [{ session_name: 't4-2', gpu: 'T4', preset: 'qwen3-14b-abliterated', state: 'provisioning', phase: 'Installing Ollama…' }]
            : [{ session_name: 't4-2', gpu: 'T4', model: 'qwen3-14b-abliterated', state: 'ready', base_url: 'https://fresh.trycloudflare.com/v1', api_key: 'fresh-key', num_ctx: 16384 }]
        return new Response(JSON.stringify({ accounts: [{ id: 'default', name: 'Main', instances }] }), { status: 200 })
      }
      if (u.endsWith('/api/colab/accounts/default/instances') && init?.method === 'POST') {
        postCount++
        return new Response(JSON.stringify({ session_name: 't4-2', state: 'provisioning' }), { status: 200 })
      }
      if (u.endsWith('/api/colab/accounts/default/instances/t4-2/stop') && init?.method === 'POST') {
        return new Response(JSON.stringify({ stop_ok: true }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    })
    const testEndpoint = vi.fn(async () => ({ ok: true, latencyMs: 85 }))
    const mgr = new ColabSessionManager({
      getConfig: () => cfg,
      testEndpoint,
      fetchImpl: fetchMock as typeof fetch,
      pollIntervalMs: 5,
    })

    // Two concurrent requests share a single allocation (no duplicate GPU VMs).
    const [a, b] = await Promise.all([mgr.ensureSession(), mgr.ensureSession()])
    expect(a.baseUrl).toBe('https://fresh.trycloudflare.com/v1')
    expect(b.baseUrl).toBe('https://fresh.trycloudflare.com/v1')
    expect(postCount).toBe(1)

    const stopRes = await mgr.stopSession()
    expect(stopRes.stopOk).toBe(true)
    expect(mgr.activeEndpoint()).toBeUndefined()
  })

  it('surfaces unconfirmed stop_ok=false to prevent silent Compute Unit drain', async () => {
    const cfg: RemoteLlmConfig = { ...DEFAULT_REMOTE_LLM_CONFIG, enabled: true, mode: 'colab' }
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ stop_ok: false, detail: 'CLI failed to terminate VM' }), { status: 200 }),
    )
    const mgr = new ColabSessionManager({
      getConfig: () => cfg,
      testEndpoint: async () => ({ ok: true }),
      fetchImpl: fetchMock as typeof fetch,
    })
    const res = await mgr.stopSession({ accountId: 'default', sessionName: 't4-9' })
    expect(res.stopOk).toBe(false)
    expect(res.message).toContain('CLI failed to terminate VM')
  })
})

describe('SetupController with remote LLM offload', () => {
  it('skips downloading local LLM while keeping ASR and embedding setup working, and downloads on demand when disabled', async () => {
    const catalog = bundled as unknown as Catalog
    const hw: Hardware = {
      os: 'darwin',
      arch: 'arm64',
      cpuModel: 'Apple M1 Max',
      totalRamGB: 32,
      freeDiskGB: 500,
      gpu: { kind: 'unified', name: 'Apple M1 Max', vramGB: 24 },
    }
    const root = mkdtempSync(join(tmpdir(), 'yogurt-remote-setup-'))
    const asked: string[] = []
    const inner = fakeDownloadDeps({ stepMs: 0 })
    let offloadEnabled = true

    const ctrl = new SetupController({
      getHardware: async () => hw,
      getCatalog: async () => catalog,
      modelsDir: root,
      sha256Override: 'FAKE',
      retryDelaysMs: [0],
      skipLocalLlm: () => offloadEnabled,
      download: {
        ...inner,
        download: async (url, dir, file, onProgress, signal) => {
          asked.push(url)
          return inner.download(url, dir, file, onProgress, signal)
        },
      },
    })

    await ctrl.start()
    await ctrl.idle()

    expect(ctrl.state.phase).toBe('ready')
    expect(ctrl.installed()?.asr).toBeTruthy()
    expect(ctrl.installed()?.embed).toBeTruthy()
    expect(ctrl.notesPath()).toBeUndefined()
    // No LLM weights were forced to download while remote offload is enabled.
    const llmUrls = new Set(catalog.models.flatMap((m) => m.builds.map((b) => b.url)))
    expect(asked.some((u) => llmUrls.has(u))).toBe(false)

    // Turning offload off triggers on-demand local LLM download cleanly.
    offloadEnabled = false
    ctrl.ensureLocalNotesModel()
    await vi.waitFor(() => expect(ctrl.notesPath()).toBeTruthy())
    expect(asked.some((u) => llmUrls.has(u))).toBe(true)
  })
})

