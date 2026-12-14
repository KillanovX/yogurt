import { asrCandidates, parakeetKeepsUp, pick, pickAsr, pickBySpeed, speedKey, type Catalog, type CatalogAsr, type Choice, type Hardware } from '@yogurt/picker'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ChecksumError, DiskSpaceError, ensureFile, fileNameFor, isVerified, partialDownloadGB, type DownloadDeps } from './downloader'
import type { SetupState } from '../shared/types'
import { t } from '../shared/i18n'
import { tooSlow, tooWeak } from './localCheck'
import type { Spoken } from '../shared/spoken'

/** What the speed check found on one computer (speedKey): the model kept (null: none keeps up) and each one's time over the clip's length */
export type SpeedResult = { key: string; model: string | null; rtf: Record<string, number | null>; at: number; /** whisper had to leave the graphics card while it was timed */ gpuOff?: boolean
  /** times on the processor alone, for models too slow on the graphics */ cpuRtf?: Record<string, number | null>
  /** the model kept up on the processor, not the graphics: whisper stays there */ cpu?: boolean
  /** none keeps up live: meetings are transcribed from the recording after they end */ afterMeeting?: boolean
  /** the model kept is weak outside English: this better one reads meetings in other languages after they end (#107) */ multi?: { model: string; cpu?: boolean }
  /** Parakeet's time on the processor (null: out of time); not there: not timed yet */ parakeet?: number | null
  /** false: Parakeet keeps up, so the whisper models were not timed (model is the small one that hears languages); they are once a bigger whisper is wanted */ whisperTimed?: boolean }
/** Windows and Linux: time a speech model on this computer (null: it ran out of time), and keep what was found */
export type SpeedDeps = {
  /** cpu: on the processor alone, never the graphics */
  measure(modelPath: string, o?: { cpu?: boolean }): Promise<{ rtf: number | null; gpuOff?: boolean }>
  load(): SpeedResult | undefined
  save(r: SpeedResult): void
}

export type SetupDeps = {
  getHardware(): Promise<Hardware>
  /** the catalog in this build; never waits on the network */
  getCatalog(): Promise<Catalog>
  /** speech and notes models live in folders inside this one */
  modelsDir: string
  download: DownloadDeps
  /** fake mode only: treat every file as having this hash */
  sha256Override?: string
  /** waits between download retries; one retry per entry */
  retryDelaysMs?: number[]
  /** the first notes model downloads after ready: the waits between tries when it fails (the last one repeats) */
  notesRetryMs?: number[]
  upgradePreference?: { load(): boolean; save(skipped: boolean): void }
  /** Windows and Linux: the speed check picks the speech model (a Mac never has it: turbo, as always) */
  speed?: SpeedDeps
  /** Parakeet for the languages it covers (asr/parakeet.ts); left out: whisper only, as before it existed */
  parakeet?: ParakeetDeps
  /** Remote LLM offload is active: skip forcing a multi-GB local LLM download (still uses one already on disk for fallback). */
  skipLocalLlm?: () => boolean
}

export type ParakeetDeps = {
  /** why Parakeet may not be used here (the kill switch, no parakeet-server in this build), for the log; null: it may */
  off(): string | null
  /**
   * Parakeet tried on the bundled clip the way meetings will run it (the processor on Windows and Linux, Metal on a
   * Mac): its time over the clip's length, null when it ran out of time or heard no words. It may throw (the helper
   * won't start): that is "not usable now", never a setup error. Left out: adopted untried.
   */
  measure?(modelPath: string): Promise<number | null>
  /** a bigger whisper is wanted too: a language Parakeet doesn't cover was heard in a meeting, or is the computer's own */
  wantsWhisper(): boolean
  /** nothing is being recorded or transcribed: timing a model now disturbs no meeting (left out: always) */
  quiet?(): boolean
  /** how often to look again while waiting for quiet (tests: at once) */
  quietPollMs?: number
}

/** Where the models ended up, for the parts of the app that use them; llm once the first notes model is in (after ready) */
export type Installed = { asr: string; /** whisper runs on the processor: it kept up there and not on the graphics */ asrCpu?: true; /** whisper can't keep up live here: meetings are transcribed after they end */ asrAfterMeeting?: true; /** asr is weak outside English: meetings in other languages are read with this one after they end (#107) */ asrMulti?: string; /** asrMulti runs on the processor */ asrMultiCpu?: true; /** smaller speech models already on disk, best first: one takes over when the processor is too slow for asr (#156) */ smallerAsr?: string[]
  /** Parakeet's model, once it is downloaded, checked and (Windows and Linux) fast enough: it reads the languages it covers, asr the rest */ parakeet?: string
  /** with parakeet: the small whisper that hears which language a track is in (asr itself until a bigger one is there) */ lid?: string
  llm?: string; recommendedLlm?: string; /** meaning search across meetings; word search works without it */ embed?: string }

/**
 * The speech model for a meeting in this spoken language: English only reads with asr as always; Multi-language with
 * asrMulti where there is one, from the recording after the meeting (#107: base kept up live, but is poor outside English).
 */
export function asrFor(i: Installed, spoken: Spoken): { path: string; cpu: boolean; afterMeeting: boolean } {
  if (spoken !== 'en' && i.asrMulti) return { path: i.asrMulti, cpu: !!i.asrMultiCpu, afterMeeting: true }
  return { path: i.asr, cpu: !!i.asrCpu, afterMeeting: !!i.asrAfterMeeting }
}

/** the first notes model keeps being tried after ready: a minute, five, then every ten (a download picks up where it stopped) */
const NOTES_RETRY_MS = [60_000, 5 * 60_000, 10 * 60_000]

const DISK_HEADROOM_GB = 10

/** Plain-English message for anything that can go wrong during setup. */
export function friendly(err: unknown): string {
  if (err instanceof DiskSpaceError) return t('The download needs {gb} GB more free space.', { gb: err.needGB })
  if (err instanceof ChecksumError) return t('The downloaded file is damaged.')
  const msg = err instanceof Error ? err.message : String(err)
  // refused, not dropped: a firewall, proxy, VPN or country block. Trying again never helps (#233)
  if (/HTTP (401|403|407)\b/.test(msg)) return t('Your network is blocking the download. Try another Wi-Fi, or turn off your VPN or proxy.')
  if (/fetch failed|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|net::ERR|network|socket|HTTP \d|receiving data/i.test(msg)) {
    return t('Download interrupted. Check your connection.')
  }
  return t("Setup didn't finish.")
}

/** One file to fetch: where it goes inside the models folder, and how big it is (for the progress bar) */
type Item = { url: string; sha256: string; bytes: number; dir: string; fileName: string }

const llmItem = (dir: string, c: Choice): Item => ({ url: c.build.url, sha256: c.build.sha256, bytes: c.build.sizeGB * 1e9, dir, fileName: fileNameFor(c.build.url) })

export class SetupController {
  private _state: SetupState = { phase: 'checking', fraction: 0 }
  private listeners = new Set<(s: SetupState) => void>()
  private busy = false
  private downloads = new Map<string, number>()
  private background: Promise<void> | undefined
  private backgroundItem: Item | undefined
  private firstItem: Item | undefined
  private upgradeAbort: AbortController | undefined
  private upgradeDownload: Promise<void> | undefined
  private upgradeChange: Promise<void> | undefined
  private backgroundFailed = false
  private retryNotes: (() => void) | undefined
  private paths: Installed | undefined
  private notesListeners = new Set<() => void>()
  private embedListeners = new Set<() => void>()
  /** the embedding model's download, while it keeps being tried after a failure */
  private embedding: Promise<void> | undefined
  /** Try again after an error: time the speech models again instead of trusting what was stored */
  private recheck = false
  /** Parakeet arriving on a computer that already transcribes with whisper, and a bigger whisper fetched later: after ready */
  private speech: Promise<void> | undefined
  /** fetches (and on Windows and Linux picks by speed) the bigger whisper; set at ready when one may still be wanted */
  private whisperLater: (() => Promise<void>) | undefined
  private whisperAsked = false
  private whisperListeners = new Set<() => void>()

  constructor(private deps: SetupDeps) {}

  get state() { return this._state }
  onState(cb: (s: SetupState) => void) { this.listeners.add(cb); return () => this.listeners.delete(cb) }
  private set(s: SetupState) {
    // the bar only moves forward, and only speaks up when a whole percent changes
    const prev = this._state
    if (s.phase === prev.phase && s.phase === 'downloading') {
      s = { ...s, fraction: Math.max(s.fraction, prev.fraction) }
      if (Math.floor(s.fraction * 100) === Math.floor(prev.fraction * 100)) { this._state = s; return }
    }
    this._state = s
    for (const l of this.listeners) l(s)
  }

  /** Where the models are, once setup is ready. The notes models show up when their downloads finish. */
  installed(): Installed | undefined { return this.paths }

  modelActivity() {
    return { downloads: this.downloads, busy: this.busy || !!this.speech || !!this.upgradeChange }
  }

  private trackSpeech(work: Promise<void>) {
    const pending = work.finally(() => { if (this.speech === pending) this.speech = undefined })
    this.speech = pending
  }

  notesPath() { return this.paths?.recommendedLlm ?? this.paths?.llm }

  /** The engine has disposed the old model and successfully loaded this one, inside the serial job queue. */
  notesModelLoaded(path: string) {
    const first = this.paths?.llm
    if (!first || first === path || path !== this.paths?.recommendedLlm || this.upgradeChange) return
    try {
      this.removeFiles(first)
      this.paths = { ...this.paths!, llm: undefined }
    } catch (err) { console.warn('could not remove the first notes model', err) }
  }

  private removeFiles(path: string) {
    for (const suffix of ['.ok', '.part', '']) rmSync(path + suffix, { force: true })
  }

  downloadUpgrade() {
    if (!this.backgroundItem || this.upgradeChange || this.upgradeAbort || this.paths?.recommendedLlm) return
    this.deps.upgradePreference?.save(false)
    this.set({ ...this._state, notesUpgradeSkipped: false, notesUpgradePending: true, notesUpgradeError: undefined })
    if (this.notesPath()) void this.startBackground(this.backgroundItem)
  }

  skipUpgrade(): Promise<void> {
    if (this.upgradeChange) return this.upgradeChange
    if (!this.backgroundItem || this.paths?.recommendedLlm) return Promise.resolve()
    this.deps.upgradePreference?.save(true)
    this.upgradeAbort?.abort()
    this.set({ ...this._state, notesUpgradeSkipped: true, notesUpgradePending: undefined })
    return this.changeUpgrade(async () => {
      await this.upgradeDownload
      this.removeFiles(join(this.backgroundItem!.dir, this.backgroundItem!.fileName))
      this.backgroundFailed = false
      this.set({ ...this._state, notesUpgradeDownloading: undefined, notesUpgradeFraction: undefined, notesUpgradeTotalBytes: undefined, notesUpgradeEtaSec: undefined, notesUpgradeError: undefined })
    })
  }

  /** Restore the first model before scheduling removal between jobs, after a confirmed engine unload. */
  removeUpgrade(retire: (remove: () => void) => Promise<void>): Promise<void> {
    if (this.upgradeChange) return this.upgradeChange
    const path = this.paths?.recommendedLlm
    if (!path || !this.firstItem) return Promise.resolve()
    return this.changeUpgrade(async () => {
      const item = this.firstItem!
      let shown = 0
      if (!isVerified(item.dir, item.fileName, this.sha(item))) this.set({ ...this._state, notesRestoreFraction: 0, notesRestoreTotalBytes: item.bytes })
      const first = await this.fetch(item, p => {
        const pct = Math.floor(p.fraction * 100)
        if (pct !== shown) {
          shown = pct
          this.set({ ...this._state, notesRestoreFraction: p.fraction, notesRestoreTotalBytes: item.bytes, notesRestoreEtaSec: p.etaSec > 0 && Number.isFinite(p.etaSec) ? p.etaSec : undefined })
        }
      }).finally(() => {
        this.set({ ...this._state, notesRestoreFraction: undefined, notesRestoreTotalBytes: undefined, notesRestoreEtaSec: undefined })
      })
      this.paths = { ...this.paths!, llm: first }
      await retire(() => {
        this.deps.upgradePreference?.save(true)
        this.removeFiles(path)
        this.paths = { ...this.paths!, recommendedLlm: undefined }
        this.set({ ...this._state, notesUpgradeInstalled: false, notesUpgradeSkipped: true })
      })
    })
  }

  private changeUpgrade(run: () => Promise<void>): Promise<void> {
    this.set({ ...this._state, notesUpgradeChanging: true })
    this.upgradeChange = Promise.resolve().then(run).finally(() => {
      this.upgradeChange = undefined
      this.set({ ...this._state, notesUpgradeChanging: undefined })
    })
    return this.upgradeChange
  }

  /** called once the first notes model is on the Mac (at ready when it already was) */
  onNotesModel(cb: () => void) { this.notesListeners.add(cb); return () => this.notesListeners.delete(cb) }

  /** called once the embedding model is on the Mac (at ready when it already was) */
  onEmbedModel(cb: () => void) { this.embedListeners.add(cb); return () => this.embedListeners.delete(cb) }

  /** Resolves when the notes and embedding models have finished downloading (or the bigger one gave up). Ready never waits for them. */
  async idle(): Promise<void> {
    await this.speech
    await this.background
    await this.upgradeDownload
    await this.embedding
  }

  /**
   * A language Parakeet doesn't cover was heard: the bigger whisper (the one this computer got before Parakeet) is
   * fetched in the background, once. Until it is in, the small whisper reads those meetings.
   */
  wantWhisper() {
    if (this.whisperAsked || !this.whisperLater) return
    this.whisperAsked = true
    const run = this.whisperLater
    this.trackSpeech((this.speech ?? Promise.resolve()).then(run).catch((err) => { this.whisperAsked = false; console.warn('ASR', 'the bigger whisper model did not download; it is tried again at the next start', err) }))
  }

  /** called when the bigger whisper is in next to Parakeet (meetings the small one had to read can be read again) */
  onWhisper(cb: () => void) { this.whisperListeners.add(cb); return () => this.whisperListeners.delete(cb) }
  private whisperLanded() { for (const l of this.whisperListeners) { try { l() } catch (e) { console.error('bigger whisper listener failed', e) } } }

  /** a Mac has no speed check's store: a file beside the model says Parakeet passed its try on this computer */
  private tested(i: Item): boolean { try { return readFileSync(join(i.dir, i.fileName + '.tested'), 'utf8') === this.sha(i) } catch { return false } }
  private markTested(i: Item) { try { writeFileSync(join(i.dir, i.fileName + '.tested'), this.sha(i)) } catch (e) { console.warn('ASR', "could not note that Parakeet passed its try", e) } }

  /**
   * Parakeet tried on this computer: its time, null (too slow, or no words heard), or 'failed' when it would not run
   * at all, which is logged and never thrown. background: only while no meeting runs, and a time taken while one
   * started is thrown away and taken again.
   */
  private async tryParakeet(pk: ParakeetDeps, model: string, background = false): Promise<number | null | 'failed'> {
    try {
      return background ? await this.quietly(() => pk.measure!(model)) : await pk.measure!(model)
    } catch (err) {
      console.warn('ASR', `Parakeet could not be tried on this computer (${err instanceof Error ? err.message : String(err)}): whisper reads every language, and it is tried again at the next start`)
      return 'failed'
    }
  }

  /** Runs a timing while no meeting is on; one that a meeting started during is skewed, so it is run again after */
  private async quietly<T>(run: () => Promise<T>): Promise<T> {
    const pk = this.deps.parakeet
    for (;;) {
      await this.whenQuiet()
      const r = await run()
      if (!pk?.quiet || pk.quiet()) return r
      console.info('ASR', 'a meeting started while a speech model was being timed: that time is thrown away, and it is timed again after')
    }
  }

  /** resolves once no meeting is being recorded or transcribed */
  private async whenQuiet() {
    const pk = this.deps.parakeet
    while (pk?.quiet && !pk.quiet()) await delay(pk.quietPollMs ?? 15_000)
  }

  async start() {
    if (this.busy) return
    this.busy = true
    try { await this.run() } finally { this.busy = false }
  }

  /** Retry setup, wake the existing first-model wait, or retry the failed bigger model. */
  async retry() {
    if (this._state.phase === 'error') { this.recheck = true; return this.start() }
    if (this.retryNotes) { this.retryNotes(); return }
    if (this._state.phase === 'ready' && this.backgroundFailed) this.downloadUpgrade()
  }

  private async run() {
    this.set({ phase: 'checking', fraction: 0 })
    try {
      const [hw, catalog] = await Promise.all([this.deps.getHardware(), this.deps.getCatalog()])
      const skipLocal = this.deps.skipLocalLlm?.() === true
      const llm = pick(hw, catalog.models)
      const weak = tooWeak(hw, !!llm.recommended)
      if (!skipLocal && (!llm.recommended || weak)) return this.set({ phase: 'error', fraction: 0, message: weak ?? '' })

      // The first notes model is the starter when it downloads faster than the pick; otherwise the pick itself.
      const starter = llm.recommended
        ? (llm.starter && llm.starter.build.sizeGB < llm.recommended.build.sizeGB ? llm.starter : llm.recommended)
        : undefined
      const later = starter && starter !== llm.recommended ? llm.recommended : undefined
      if (starter) console.info('NOTES', `notes models for this computer: ${starter.model.id}${later ? `, then ${later.model.id}` : ''} (graphics ${hw.gpu.kind}${hw.gpu.name ? ` ${hw.gpu.name}` : ''}, ${hw.totalRamGB} GB)`)
      else console.info('NOTES', `remote LLM offload active; skipping local notes model selection (graphics ${hw.gpu.kind}${hw.gpu.name ? ` ${hw.gpu.name}` : ''}, ${hw.totalRamGB} GB)`)
      const dirs = { asr: join(this.deps.modelsDir, 'asr'), llm: join(this.deps.modelsDir, 'llm'), embed: join(this.deps.modelsDir, 'embed') }

      // Speech first: ready (recording works) once it is in. The notes models come after.
      let asr = pickAsr(hw, catalog)
      const asrItem = (m: CatalogAsr): Item => ({ url: m.url, sha256: m.sha256, bytes: m.bytes, dir: dirs.asr, fileName: fileNameFor(m.url) })
      const here = (i: Item) => isVerified(i.dir, i.fileName, this.sha(i))
      const pathOf = (i: Item) => join(i.dir, i.fileName)
      // Parakeet for the languages it covers, with the small whisper that hears which language a track is in
      const lidModel = catalog.parakeet && catalog.asr.find((a) => a.id === catalog.parakeet!.languageId)
      const off = !this.deps.parakeet ? 'off' : !catalog.parakeet || !lidModel ? 'it is not in this catalog' : this.deps.parakeet.off()
      if (this.deps.parakeet && off) console.info('ASR', `Parakeet is not used, whisper reads every language: ${off}`)
      const pk = off || !catalog.parakeet || !lidModel ? undefined : { deps: this.deps.parakeet!, item: asrItem(catalog.parakeet), lid: asrItem(lidModel), lidId: lidModel.id }
      this.whisperLater = undefined
      this.whisperAsked = false
      // whisper-server is built into the app (catalog.whisperServer.bundled), so only the speech model is downloaded for it.
      const starterItem = starter ? llmItem(dirs.llm, starter) : undefined
      this.firstItem = starterItem
      this.backgroundItem = later ? llmItem(dirs.llm, later) : undefined
      const bigger = this.backgroundItem
      const hasUpgrade = !!bigger && isVerified(bigger.dir, bigger.fileName, this.sha(bigger))
      const skipped = this.deps.upgradePreference?.load() ?? false
      const e = catalog.embedding
      const embedItem: Item = { url: e.url, sha256: e.sha256, bytes: e.bytes, dir: dirs.embed, fileName: fileNameFor(e.url) }

      // Windows and Linux: the speed check's stored pick for this computer, or the models it will time, best first
      const speed = hw.os === 'darwin' ? undefined : this.deps.speed
      const key = speedKey(hw)
      const saved = speed && !this.recheck ? speed.load() : undefined
      this.recheck = false
      // a computer an earlier version stored as too slow (model null) is timed again: there is always a model now
      const known = saved?.key === key && saved.model ? saved : undefined
      const candidates = speed ? asrCandidates(hw, catalog) : []
      if (speed && !candidates.length) return this.set({ phase: 'error', fraction: 0, message: tooSlow(hw.os) })
      // whisperTimed false: an earlier start kept Parakeet and timed no whisper; the model named is only the small one beside it
      const keep = known && known.whisperTimed !== false ? candidates.find((a) => a.id === known.model) : undefined
      // a whisper model this computer already transcribes with: Parakeet then arrives in the background, after ready
      const macHas = !speed && pk ? [asr.model, ...(asr.fallback ? [asr.fallback] : [])].map(asrItem).find(here) : undefined
      const existing = speed ? !!keep && here(asrItem(keep)) : !!macHas
      // nothing here yet: Parakeet and the small whisper are the first download, and (Windows and Linux) Parakeet is timed
      const pkFirst = !!pk && !existing
      let how: Pick<Installed, 'asrCpu' | 'asrAfterMeeting'> = keep ? { ...(known?.cpu ? { asrCpu: true } : {}), ...(known?.afterMeeting ? { asrAfterMeeting: true } : {}) } : {}
      const keepMulti = keep && known?.multi && candidates.find((a) => a.id === known.multi!.model)
      let multi: Pick<Installed, 'asrMulti' | 'asrMultiCpu'> = {}

      const waitFor: Item[] = pkFirst ? [pk.item, pk.lid] : [macHas ?? asrItem(speed ? keep ?? candidates[0] : asr.model), ...(keepMulti ? [asrItem(keepMulti)] : [])]
      const total = waitFor.reduce((n, i) => n + i.bytes, 0)
      // room for the first notes model too, so it never runs out of disk after ready (skipped when offloading LLM remotely)
      await this.checkDisk([...waitFor, ...(!skipLocal && starterItem && !hasUpgrade ? [starterItem] : []), embedItem])

      let done = 0
      const report = (item: Item, fraction: number) => this.set({ phase: 'downloading', fraction: Math.min(1, (done + item.bytes * fraction) / total) })
      const get = async (item: Item) => {
        // already on disk: no progress to show, so a finished install goes straight to ready
        if (!isVerified(item.dir, item.fileName, this.sha(item))) report(item, 0)
        const path = await this.fetch(item, (p) => report(item, p.fraction))
        done += item.bytes
        return path
      }

      // speech: if the first choice downloads corrupted twice, the smaller one takes its place
      const tried: string[] = []
      let asrPath: string | undefined
      /** Parakeet's model and the small whisper, once both are in and Parakeet may read live here */
      let parakeet: Pick<Installed, 'parakeet' | 'lid'> = {}
      /** this start's finding about Parakeet's speed (Windows and Linux), kept with the whisper models' */
      let pkRtf: number | null | undefined = known?.parakeet
      let whisperTimed = known?.whisperTimed
      if (pkFirst) {
        try {
          const [model, lid] = [await get(pk.item), await get(pk.lid)]
          let ok = true
          if (pk.deps.measure) {
            // "Preparing the transcription model" while it is tried
            this.set({ phase: 'downloading', fraction: 1 })
            // tried on this computer before: not again
            let r: number | null | 'failed' | undefined = speed ? pkRtf : this.tested(pk.item) ? 0 : undefined
            if (r === undefined) {
              r = await this.tryParakeet(pk.deps, model)
              if (r !== 'failed') console.log(`speed check: ${catalog.parakeet!.id} took ${r === null ? 'too long, or heard no words' : `${r.toFixed(2)} x the clip's length`}`)
            }
            // would not run: nothing is noted, its file stays, and the next start tries again
            if (r === 'failed') ok = false
            else {
              if (speed) pkRtf = r
              ok = parakeetKeepsUp(r)
              if (ok && !speed) this.markTested(pk.item)
              if (!ok) {
                console.warn('ASR', speed ? "Parakeet does not keep up live on this computer's processor: whisper is picked as before" : 'Parakeet did not read the test clip on this computer: whisper is picked as before')
                // too slow here for good (the speed check remembers); a Mac tries again at the next start
                if (speed) this.removeFiles(model)
              }
            }
          }
          if (ok) {
            parakeet = { parakeet: model, lid }
            asrPath = lid
            // the whisper models are not timed (or fetched) until a language Parakeet doesn't cover turns up
            if (speed) { whisperTimed = false; speed.save({ key, model: pk.lidId, rtf: {}, ...(pkRtf !== undefined ? { parakeet: pkRtf } : {}), whisperTimed, at: Date.now() }) }
          }
        } catch (err) {
          // never without a speech model over this: whisper as before
          if (!(err instanceof ChecksumError)) throw err
          console.warn('ASR', 'Parakeet downloaded damaged twice: whisper is picked as before')
        }
      }
      if (asrPath) { /* Parakeet and the small whisper */ }
      else if (macHas) asrPath = await get(macHas)
      else if (speed && keep) {
        asrPath = await get(asrItem(keep))
        if (keepMulti) multi = { asrMulti: await get(asrItem(keepMulti)), ...(known?.multi?.cpu ? { asrMultiCpu: true } : {}) }
      } else if (speed) {
        const r = await this.timeSpeech(speed, candidates, get, asrItem, hw.gpu.kind !== 'none')
        speed.save({ key, ...r.result, ...(pkRtf !== undefined ? { parakeet: pkRtf } : {}), at: Date.now() })
        // every model downloaded corrupted: nothing to transcribe with
        if (!r.path) return this.set({ phase: 'error', fraction: this._state.fraction, message: tooSlow(hw.os) })
        asrPath = r.path
        how = { ...(r.result.cpu ? { asrCpu: true } : {}), ...(r.result.afterMeeting ? { asrAfterMeeting: true } : {}) }
        if (r.result.afterMeeting) console.warn(`speed check: no speech model keeps up live here; ${r.result.model} transcribes meetings after they end`)
        if (r.multiPath) {
          multi = { asrMulti: r.multiPath, ...(r.result.multi?.cpu ? { asrMultiCpu: true } : {}) }
          console.warn(`speed check: ${r.result.model} is weak outside English; ${r.result.multi!.model} transcribes meetings in other languages after they end`)
        }
      }
      while (!asrPath) {
        try { asrPath = await get(asrItem(asr.model)) } catch (err) {
          if (!(err instanceof ChecksumError) || !asr.fallback) throw err
          tried.push(asr.model.id)
          asr = pickAsr(hw, catalog, { exclude: tried })
        }
      }
      // never downloaded for this: only what is already there (a model the speed check or an earlier pick left)
      const picked = catalog.asr.findIndex((a) => join(dirs.asr, fileNameFor(a.url)) === asrPath)
      const smallerAsr = picked < 0 ? [] : catalog.asr.slice(picked + 1).map(asrItem).filter((i) => isVerified(i.dir, i.fileName, this.sha(i))).map((i) => join(i.dir, i.fileName))
      // an earlier start already fetched (and timed) Parakeet next to the whisper this computer had
      if (pk && existing && !parakeet.parakeet && here(pk.item) && here(pk.lid) && (!pk.deps.measure || (speed ? parakeetKeepsUp(pkRtf) : this.tested(pk.item)))) parakeet = { parakeet: pathOf(pk.item), lid: pathOf(pk.lid) }
      this.paths = { asr: asrPath, ...how, ...multi, ...(smallerAsr.length ? { smallerAsr } : {}), ...parakeet }
      console.info('ASR', parakeet.parakeet ? `Parakeet reads the languages it covers, whisper (${basename(asrPath)}) the rest` : `whisper (${basename(asrPath)}) reads every language`)
      if (hasUpgrade) {
        this.paths.recommendedLlm = join(bigger!.dir, bigger!.fileName)
        if (starterItem && isVerified(starterItem.dir, starterItem.fileName, this.sha(starterItem))) this.paths.llm = join(starterItem.dir, starterItem.fileName)
      }
      this.set({ phase: 'ready', fraction: 1, notesUpgradeBytes: bigger?.bytes, notesUpgradeSkipped: skipped, notesUpgradeInstalled: hasUpgrade })
      this.startNotes(starterItem, embedItem)
      if (pk) this.startSpeech({ pk, existing, speed, key, pkRtf, whisperTimed, candidates, asrItem, hw, big: asrItem(asr.model) })
    } catch (err) {
      console.error('setup failed', err)
      this.set({ phase: 'error', fraction: this._state.fraction, message: friendly(err) })
    }
  }

  /**
   * Windows and Linux: download each speech model in turn and time it on a short clip, until one reads two voices as fast
   * as they talk. The ones that were too slow are deleted again. A model that downloads corrupted is skipped.
   */
  private async timeSpeech(speed: SpeedDeps, candidates: CatalogAsr[], get: (i: Item) => Promise<string>, asrItem: (m: CatalogAsr) => Item, graphics: boolean, o: { /** after ready: nothing is shown */ quiet?: boolean; /** a file to leave alone whichever model is kept (the small whisper Parakeet needs) */ keep?: string } = {}) {
    const paths = new Map<string, string>()
    let gpuOff = false
    /** models whose graphics run fell back to the processor: timing them there again would measure the same */
    const ranOnCpu = new Set<string>()
    const corrupt = new Set<string>()
    const r = await pickBySpeed(candidates, async (m, onCpu) => {
      if (corrupt.has(m.id)) return null
      if (!paths.has(m.id)) {
        try { paths.set(m.id, await get(asrItem(m))) } catch (err) {
          if (err instanceof ChecksumError) { console.warn(`speed check: ${m.id} downloaded corrupted, trying the next one`); corrupt.add(m.id); return null }
          throw err
        }
      }
      // "Preparing the transcription model" while it is timed
      if (!o.quiet) this.set({ phase: 'downloading', fraction: 1 })
      const t = await speed.measure(paths.get(m.id)!, onCpu ? { cpu: true } : undefined)
      if (t.gpuOff && !onCpu) { gpuOff = true; ranOnCpu.add(m.id) }
      console.log(`speed check: ${m.id}${onCpu ? ' on the processor' : ''} took ${t.rtf === null ? 'too long' : `${t.rtf.toFixed(2)} x`} the clip's length`)
      return t.rtf
    // small may lag a little behind live: base and tiny are very weak outside English (#107). With graphics, a model too
    // slow there is timed on the processor too (turbo never: 4 to 9 times too slow there); a built-in Radeon can be slower
    // base and tiny (last resort) are weak outside English: a better one that reads recordings after the meeting is kept too
    }, { lagsOk: (m) => m.id.startsWith('whisper-small'), cpuToo: (m) => graphics && !m.gpuOnly && !ranOnCpu.has(m.id) && !corrupt.has(m.id), weak: (m) => !!m.lastResort })
    // the smallest fallback may be one that downloaded corrupted: then the smallest that did not
    const model = r.model && !corrupt.has(r.model.id) ? r.model : [...candidates].reverse().find((c) => paths.has(c.id) && !corrupt.has(c.id)) ?? null
    const multi = model === r.model && r.multi && paths.has(r.multi.model.id) ? r.multi : undefined
    for (const [id, p] of paths) if (id !== model?.id && id !== multi?.model.id && p !== o.keep) rmSync(p, { force: true })
    return { path: model && paths.get(model.id), multiPath: multi && paths.get(multi.model.id), result: { model: model?.id ?? null, rtf: r.rtf, ...(r.cpuRtf ? { cpuRtf: r.cpuRtf } : {}), ...(gpuOff ? { gpuOff } : {}), ...(r.cpu && model === r.model ? { cpu: true } : {}), ...(r.afterMeeting || model !== r.model ? { afterMeeting: true } : {}), ...(multi ? { multi: { model: multi.model.id, ...(multi.cpu ? { cpu: true } : {}) } } : {}) } }
  }

  /**
   * After ready, without holding anything up. A computer that already transcribes with whisper gets Parakeet and the
   * small whisper now, checked (and on Windows and Linux timed, while no meeting runs) before the next meeting uses
   * them; until then, and if any of it fails, whisper keeps reading everything. And where Parakeet is the reader, the
   * bigger whisper is fetched once a language it doesn't cover is wanted.
   */
  private startSpeech(a: { pk: { deps: ParakeetDeps; item: Item; lid: Item; lidId: string }; existing: boolean; speed: SpeedDeps | undefined; key: string; pkRtf: number | null | undefined; whisperTimed: boolean | undefined; candidates: CatalogAsr[]; asrItem: (m: CatalogAsr) => Item; hw: Hardware; big: Item }) {
    const { pk, speed } = a
    const here = (i: Item) => isVerified(i.dir, i.fileName, this.sha(i))
    const arrive = async () => {
      if (!a.existing || this.paths?.parakeet) return
      // timed before and too slow here: it is not fetched again
      if (speed && pk.deps.measure && a.pkRtf !== undefined && !parakeetKeepsUp(a.pkRtf)) return
      if (!here(pk.item)) console.info('ASR', `downloading Parakeet (${(pk.item.bytes / 1e6).toFixed(0)} MB) in the background; whisper keeps reading every language until it is in`)
      const [model, lid] = [await this.fetch(pk.item), await this.fetch(pk.lid)]
      if (pk.deps.measure && (speed ? a.pkRtf === undefined : !this.tested(pk.item))) {
        const r = await this.tryParakeet(pk.deps, model, true)
        if (r === 'failed') return
        console.log(`speed check: Parakeet took ${r === null ? 'too long, or heard no words' : `${r.toFixed(2)} x the clip's length`}`)
        if (speed) { const saved = speed.load(); if (saved?.key === a.key) speed.save({ ...saved, parakeet: r }) }
        if (!parakeetKeepsUp(r)) {
          console.warn('ASR', speed ? "Parakeet does not keep up live on this computer's processor: whisper keeps reading every language" : 'Parakeet did not read the test clip on this computer: whisper keeps reading every language')
          if (speed) this.removeFiles(model)
          return
        }
        if (!speed) this.markTested(pk.item)
      }
      if (!this.paths) return
      this.paths = { ...this.paths, parakeet: model, lid }
      console.info('ASR', 'Parakeet is in and checked: from the next meeting it reads the languages it covers')
    }
    // a bigger whisper for the languages Parakeet doesn't cover, where the small one is all there is
    if (!a.existing) this.whisperLater = async () => {
      if (!this.paths?.parakeet || this.paths.asr !== this.paths.lid) return
      if (!speed) {
        if (!here(a.big)) console.info('ASR', `downloading ${a.big.fileName} in the background for the languages Parakeet does not cover`)
        const path = await this.fetch(a.big)
        if (this.paths) this.paths = { ...this.paths, asr: path }
        console.info('ASR', `${a.big.fileName} is in: it reads the languages Parakeet does not cover`)
        this.whisperLanded()
        return
      }
      // the first one downloads at once, also while a meeting runs; only the timing waits for it to end
      if (a.candidates[0]) await this.fetch(a.asrItem(a.candidates[0])).catch((err) => { if (!(err instanceof ChecksumError)) throw err })
      await this.whenQuiet()
      console.info('ASR', 'timing the whisper models in the background for the languages Parakeet does not cover')
      const calm: SpeedDeps = { ...speed, measure: (path, o) => this.quietly(() => speed.measure(path, o)) }
      const r = await this.timeSpeech(calm, a.candidates, (i) => this.fetch(i), a.asrItem, a.hw.gpu.kind !== 'none', { quiet: true, keep: this.paths.lid })
      if (!r.path || !this.paths) return
      speed.save({ key: a.key, ...r.result, parakeet: a.pkRtf ?? speed.load()?.parakeet, whisperTimed: true, at: Date.now() })
      this.paths = { ...this.paths, asr: r.path, asrCpu: r.result.cpu ? true : undefined, asrAfterMeeting: r.result.afterMeeting ? true : undefined, asrMulti: r.multiPath, asrMultiCpu: r.result.multi?.cpu ? true : undefined }
      console.info('ASR', `${r.result.model} reads the languages Parakeet does not cover${r.result.afterMeeting ? ', after the meeting' : ''}`)
      if (this.paths.asr !== this.paths.lid) this.whisperLanded()
    }
    this.trackSpeech(arrive().catch((err) => console.warn('ASR', 'Parakeet did not download yet; whisper keeps reading every language, and it is tried again at the next start', err)))
    if (pk.deps.wantsWhisper()) this.wantWhisper()
  }

  /** Starts downloading the local notes model on demand (e.g. after disabling remote LLM offload). */
  ensureLocalNotesModel() {
    if (!this.firstItem || this.paths?.llm || this.paths?.recommendedLlm || this._state.notesDownloading) return
    if (this._state.phase !== 'ready') return
    void this.downloadFirstNotesModel(this.firstItem).then(() => {
      if (this.backgroundItem && !this.deps.skipLocalLlm?.()) return this.startBackground(this.backgroundItem)
    })
  }

  private async downloadFirstNotesModel(first: Item) {
    const waits = this.deps.notesRetryMs ?? NOTES_RETRY_MS
    // Waiting notes show whole percents; every 10% goes in the log.
    let shown = -1, logged = -1
    const progress = (p: { fraction: number; etaSec: number }) => {
      const pct = Math.floor(p.fraction * 100)
      if (Math.floor(pct / 10) > logged) { logged = Math.floor(pct / 10); console.info('NOTES', `notes model download ${pct}%`) }
      if (pct !== shown) { shown = pct; this.set({ ...this._state, notesFraction: p.fraction, notesEtaSec: p.etaSec > 0 && Number.isFinite(p.etaSec) ? p.etaSec : undefined }) }
    }
    const already = isVerified(first.dir, first.fileName, this.sha(first))
    if (!already && !this.paths?.recommendedLlm) console.info('NOTES', `downloading the notes model ${first.fileName}`)
    for (let i = 0; !this.paths?.recommendedLlm; i++) {
      shown = -1
      this.set({ ...this._state, notesError: undefined, ...(already ? {} : { notesDownloading: true, notesFraction: 0, notesTotalBytes: first.bytes, notesEtaSec: undefined }) })
      try {
        const path = await this.fetch(first, already ? undefined : progress)
        if (this.paths) this.paths = { ...this.paths, llm: path }
        if (!already) console.info('NOTES', 'the notes model is in')
        this.set({ ...this._state, notesFraction: undefined, notesDownloading: undefined, notesTotalBytes: undefined, notesEtaSec: undefined, notesUpgradePending: !!this.backgroundItem && !this._state.notesUpgradeSkipped })
        break
      } catch (err) {
        console.warn('the notes model did not download yet, trying again', err)
        await new Promise<void>((resolve) => {
          const wake = () => { clearTimeout(timer); this.retryNotes = undefined; resolve() }
          const timer = setTimeout(wake, waits[Math.min(i, waits.length - 1)])
          this.retryNotes = wake
          this.set({ ...this._state, notesError: friendly(err), notesDownloading: undefined, notesEtaSec: undefined })
        })
      }
    }
    for (const l of this.notesListeners) { try { l() } catch (e) { console.error('notes model listener failed', e) } }
  }

  /**
   * The first notes model downloads while Yogurt already records: it is tried until it lands (meetings recorded
   * meanwhile get their notes then). The bigger one follows. When remote LLM offload is active, any local model
   * already on disk is kept for fallback, but no multi-GB download is forced.
   */
  private startNotes(first: Item | undefined, embed: Item) {
    this.background = (async () => {
      const skipLocal = this.deps.skipLocalLlm?.() === true
      if (!first) {
        for (const l of this.notesListeners) { try { l() } catch (e) { console.error('notes model listener failed', e) } }
        return
      }
      const already = isVerified(first.dir, first.fileName, this.sha(first))
      if (skipLocal && !already && !this.paths?.recommendedLlm) {
        console.info('NOTES', 'remote LLM offload is active; skipping local notes model download')
        for (const l of this.notesListeners) { try { l() } catch (e) { console.error('notes model listener failed', e) } }
        return
      }
      await this.downloadFirstNotesModel(first)
    })()
    this.background = this.background.then(() => this.startEmbedding(embed))
    this.background = this.background.then(() => { if (this.backgroundItem && !this.deps.skipLocalLlm?.()) return this.startBackground(this.backgroundItem) })
  }

  /**
   * The embedding model (meaning search across meetings), small, after the first notes model. One try first, so the
   * bigger notes model never waits on it; failing, it keeps being tried meanwhile. Chat works on words until it lands.
   */
  private async startEmbedding(item: Item) {
    const landed = (path: string) => {
      if (this.paths) this.paths = { ...this.paths, embed: path }
      for (const l of this.embedListeners) { try { l() } catch (e) { console.error('embedding model listener failed', e) } }
    }
    try { landed(await this.fetch(item)); return } catch (err) { console.warn('the embedding model did not download yet, trying again', err) }
    const waits = this.deps.notesRetryMs ?? NOTES_RETRY_MS
    this.embedding = (async () => {
      for (let i = 0; ; i++) {
        await new Promise((r) => setTimeout(r, waits[Math.min(i, waits.length - 1)]))
        try { landed(await this.fetch(item)); return } catch (err) { console.warn('the embedding model did not download yet, trying again', err) }
      }
    })()
  }

  /** The bigger notes model downloads while Yogurt is already usable. Failing here is not an error screen. */
  private startBackground(item: Item): Promise<void> {
    if (this._state.notesUpgradeSkipped || this.upgradeChange || this.paths?.recommendedLlm) return Promise.resolve()
    if (this.upgradeAbort) return this.upgradeDownload!
    const abort = new AbortController()
    this.upgradeAbort = abort
    this.backgroundFailed = false
    const already = isVerified(item.dir, item.fileName, this.sha(item))
    if (!already) console.info('NOTES', `downloading the bigger notes model ${item.fileName} (${(item.bytes / 1e9).toFixed(1)} GB)`)
    let shown = -1
    const progress = (p: { fraction: number; etaSec: number }) => {
      if (abort.signal.aborted) return
      const pct = Math.floor(p.fraction * 100)
      if (pct !== shown) {
        shown = pct
        this.set({ ...this._state, notesUpgradeFraction: p.fraction, notesUpgradeEtaSec: p.etaSec > 0 && Number.isFinite(p.etaSec) ? p.etaSec : undefined })
      }
    }
    if (!already) this.set({ ...this._state, notesUpgradePending: undefined, notesUpgradeDownloading: true, notesUpgradeFraction: 0, notesUpgradeTotalBytes: item.bytes, notesUpgradeEtaSec: undefined, notesUpgradeError: undefined })
    this.upgradeDownload = this.fetch(item, already ? undefined : progress, abort.signal).then((path) => {
      abort.signal.throwIfAborted()
      if (!already) console.info('NOTES', 'the bigger notes model is in')
      if (this.paths) this.paths = { ...this.paths, recommendedLlm: path }
      this.set({ ...this._state, notesUpgradeInstalled: true, notesUpgradePending: undefined, notesUpgradeDownloading: undefined, notesUpgradeFraction: undefined, notesUpgradeTotalBytes: undefined, notesUpgradeEtaSec: undefined, notesUpgradeError: undefined })
    }).catch((err) => {
      if (abort.signal.aborted) return
      this.backgroundFailed = true
      console.warn('the bigger notes model did not download', err)
      this.set({ ...this._state, notesUpgradeDownloading: undefined, notesUpgradeEtaSec: undefined, notesUpgradeError: friendly(err) })
    }).finally(() => { this.upgradeAbort = undefined })
    return this.upgradeDownload
  }

  private async checkDisk(items: Item[]) {
    const missing = items.filter((i) => !isVerified(i.dir, i.fileName, this.sha(i)))
    if (!missing.length) return
    const need = missing.reduce((n, i) => n + i.bytes / 1e9 - partialDownloadGB(i.dir, i.fileName), 0) + DISK_HEADROOM_GB - (await this.deps.download.freeDiskGB(this.deps.modelsDir))
    if (need > 0) throw new DiskSpaceError(Math.ceil(need))
  }

  private sha(i: Item) { return this.deps.sha256Override ?? i.sha256 }

  /** Download (or reuse) a verified file, retrying transient failures. */
  private async fetch(i: Item, onProgress?: (p: { fraction: number; etaSec: number }) => void, signal?: AbortSignal): Promise<string> {
    const path = join(i.dir, i.fileName)
    this.downloads.set(path, 0)
    const progress = (p: { fraction: number; etaSec: number }) => {
      this.downloads.set(path, p.fraction)
      onProgress?.(p)
    }
    try {
      const delays = this.deps.retryDelaysMs ?? [2000, 8000]
      for (let attempt = 0; ; attempt++) {
        try {
          signal?.throwIfAborted()
          return await ensureFile({ url: i.url, sha256: this.sha(i), sizeGB: i.bytes / 1e9, dir: i.dir, fileName: i.fileName, onProgress: progress, signal }, this.deps.download)
        } catch (err) {
          signal?.throwIfAborted()
          if (err instanceof DiskSpaceError || err instanceof ChecksumError || attempt >= delays.length) throw err
          await delay(delays[attempt], undefined, { signal })
        }
      }
    } finally { this.downloads.delete(path) }
  }
}
