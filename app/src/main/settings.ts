import type { AppIcon } from '../shared/appIcon'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isLocale } from '../shared/i18n'
import { spokenOf, type Spoken } from '../shared/spoken'
import { isRecordingIndicator, type RecordingIndicator, type TranscriptionTiming, type SummaryTiming } from '../shared/types'
import type { MeetingReminders } from '../shared/preCall'
import { normalizeRemoteLlmConfig, type RemoteLlmConfig, type RemoteLlmPublicConfig } from '../shared/remoteLlm'

export type StoredRemoteLlm = Partial<RemoteLlmConfig> & {
  /** API key sealed via Electron safeStorage (never returned to the renderer). */
  apiKeySealed?: string
}

/** theme: light or dark regardless of the system; follows the system when left out. language: the interface's, the computer's when left out */
export type Settings = { theme?: 'light' | 'dark'; language?: string; /** what the person is called in their meetings; their Mac's full name when left out */ myName?: string
  /** the first-run questions were shown (answered or put off): never asked again */
  welcomed?: boolean
  /** Only a new profile gets this marker; it survives permission restarts until onboarding finishes or a reminder choice is made. */
  reminderOnboarding?: 'pending' | 'notifications'
  /** Windows and Linux: private calendar addresses (iCal), sealed with the system's keychain where it has one (calendarLink) */
  calendarLinks?: Array<{ id: string; name: string; host: string; url: string }>
  granolaPromptHidden?: boolean
  /** Set once dictation has been enabled, onboarding has offered it, or its announcement has been dismissed. */
  dictationPromptHidden?: boolean
  /** Ciphertext from Electron safeStorage. Never returned to the renderer. */
  granolaKey?: string
  granolaConnection?: string
  /** An unfinished connected import. Zero means it can resume immediately. */
  granolaResumeAt?: number
  /** the intro screens were read or skipped (kept apart, so a restart halfway through goes on with the permissions) */
  introSeen?: boolean
  /** The optional bigger notes model stays off until explicitly downloaded again. */
  notesUpgradeSkipped?: boolean
  /** no screen sets this: "whisper" turns Parakeet off and transcribes as before it existed (also YOGURT_ASR=whisper) */
  asr?: string
  /** a meeting was in a language Parakeet doesn't cover: the bigger whisper for this computer is kept (and fetched where it is missing) */
  asrWhisperWanted?: boolean
  /** meetings the small whisper read while the bigger one was still downloading: read again from their recordings once it is in (asr/reread.ts) */
  asrReread?: string[]
  /** Windows and Linux: the notes engine found the graphics card with Vulkan, not its default (CUDA) build (#32) */
  notesGpuBackend?: 'vulkan'
  /** Windows and Linux: the most layers this notes model may put on the graphics card, after it ran out of memory with more (#165); 0: the processor */
  notesGpuLayers?: { model: string; layers: number }
  /** home's Finish setup was put away while these were missing; it comes back only when something else is */
  setupDismissed?: import('./permissions').PermissionKind[]
  /** opens when the Mac starts; off unless the person said yes */
  openAtLogin?: boolean
  /** the native menu bar icon; on unless turned off */
  showInMenuBar?: boolean
  /** Show a meeting title beside the icon or in its tooltip. Defaults on. */
  showNextMeeting?: boolean
  /** Request capture protection for every window; off unless enabled. */
  hideWhenSharing?: boolean
  recordingIndicator?: RecordingIndicator
  /** The switch saved by earlier versions. */
  showRecordingPill?: boolean
  /** the Dock icon; on unless turned off */
  showInDock?: boolean
  /** The running Mac Dock icon; Dynamic follows the system appearance. */
  appIcon?: AppIcon
  /** Legacy notification registration fields; current access is read from macOS. */
  notificationsAsked?: boolean
  notificationsAskedFor?: string[]
  /** Accessibility was asked for once (the Mac's prompt shows only the first time; after it, only System Settings) */
  axAsked?: boolean
  /** AI apps on this Mac (Claude, Cursor, …) may read meetings through MCP; off unless the person turned it on */
  aiApps?: boolean
  /** those AI apps may also change meetings, notes and a few settings (never delete for good); off unless turned on */
  aiAppChanges?: boolean
  /** a recording stops by itself when its call ends; on unless turned off (false: ask first) */
  stopWhenCallEnds?: boolean
  detectMeetingsAutomatically?: boolean
  meetingReminders?: MeetingReminders
  /** a quiet reminder to ask everyone before recording; on unless turned off */
  recordingReminder?: boolean
  liveTranscript?: boolean
  transcriptionTiming?: TranscriptionTiming
  summaryTiming?: SummaryTiming
  /** beta (shared/beta.ts): after a meeting the speakers are told apart by voice (voices/); off unless turned on */
  tellSpeakersApart?: boolean
  /** Beta Ask, off unless enabled in Settings. */
  /** Credit on copied summaries and saved Markdown; on unless turned off. */
  includeRecordingCredit?: boolean
  /** keep audio after its transcript and summary are saved; on unless turned off */
  keepRecordings?: boolean
  /** Only meetings ending after this opt-out may lose their audio automatically. */
  recordingsOffAt?: number
  /** the mic to record with (its Core Audio UID); Auto, the Mac's own input, when left out or not plugged in */
  mic?: string
  micShortcut?: string
  /** An optional global start/stop binding; absent means off. */
  recordingShortcut?: string
  /** An optional global binding that brings the main window forward; absent means off. */
  openShortcut?: string
  /** Calendars excluded from Yogurt's agenda and meeting detection. Others stay visible. */
  hiddenCalendarIds?: string[]
  /** Hide events without a call link; off unless enabled. */
  hideEventsWithoutCallLink?: boolean
  /** names, products and acronyms to spell right in transcripts and notes (shared/jargon.ts) */
  jargon?: string[]
  heardAs?: Array<{ from: string; to: string }>
  /** Settings → Dictation: off until turned on; the shortcut as an Electron accelerator (shared/dictation.ts) */
  dictation?: { on?: boolean; shortcut?: string; pasteDeferred?: boolean; playSounds?: boolean; pasteAutomatically?: boolean; restoreClipboard?: boolean; muteOthers?: boolean }
  /** the language people speak in meetings: English only unless 'multi' or another language's code (shared/spoken.ts) */
  spoken?: Spoken
  /** the default for newly written summaries; the meeting's language when left out */
  summaryLanguage?: string
  /** a copy of each meeting goes to autoExportFolder as Markdown (autoExport.ts); off unless turned on */
  autoExport?: boolean
  autoExportFolder?: string
  /** the folder whose "Save earlier meetings" was answered: asked again only for a new folder */
  autoExportAsked?: string
  /** each meeting's recording goes to the folder too, next to its Markdown; off unless turned on */
  autoExportAudio?: boolean
  /** new versions download by themselves; on unless turned off */
  autoUpdate?: boolean
  /** when the updater last fetched latest*.yml (ms): checks happen about once a day (updates.ts) */
  lastUpdateCheck?: number
  /** Remote OpenAI-compatible / Google Colab LLM offload settings (API key sealed via safeStorage) */
  remoteLlm?: StoredRemoteLlm }

export const remoteLlmSetting = (s: Settings): RemoteLlmConfig => normalizeRemoteLlmConfig(s.remoteLlm)
export const remoteLlmPublicSetting = (s: Settings): RemoteLlmPublicConfig => ({
  ...remoteLlmSetting(s),
  hasApiKey: !!s.remoteLlm?.apiKeySealed,
})

/** A missing welcome flag is not a fresh install; a profile with either settings or notes is already in use. */
export function beginReminderOnboarding(file: string): void {
  if (!existsSync(file) && !existsSync(join(dirname(file), 'yogurt.db'))) updateSettings(file, { reminderOnboarding: 'pending', tellSpeakersApart: true })
}

/** "English only" unless Multi-language or another language was picked */
export const spokenSetting = (s: Settings): Spoken => spokenOf(s.spoken)

export const transcriptionTimingSetting = (s: Settings): TranscriptionTiming =>
  s.transcriptionTiming === 'manual' || s.transcriptionTiming === 'after-call' || s.transcriptionTiming === 'live' ? s.transcriptionTiming : s.liveTranscript === false ? 'after-call' : 'live'
export const summaryTimingSetting = (s: Settings): SummaryTiming => s.summaryTiming === 'manual' ? 'manual' : 'after-call'

export const summaryLanguageSetting = (s: Settings): string => isLocale(s.summaryLanguage) ? s.summaryLanguage : ''

/** "Stop recording when the call ends": on by default */
export const stopsWhenCallEnds = (s: Settings): boolean => s.stopWhenCallEnds !== false
export const meetingRemindersSetting = (s: Settings): MeetingReminders =>
  s.meetingReminders === 'off' || s.meetingReminders === 'on-call' || s.meetingReminders === 'before-calendar'
    ? s.meetingReminders : s.detectMeetingsAutomatically === false ? 'off' : 'on-call'
export const detectsMeetings = (s: Settings): boolean => meetingRemindersSetting(s) !== 'off'
export const includesRecordingCredit = (s: Settings): boolean => s.includeRecordingCredit !== false
/** "Tell speakers apart", in Settings → General: on when stored on. A new profile starts with it on
 * (beginReminderOnboarding); a profile from before it left Beta keeps what it had, off unless turned on. */
export const tellsSpeakersApart = (s: Settings): boolean => s.tellSpeakersApart === true
export const recordingReminderOn = (s: Settings): boolean => s.recordingReminder !== false
/** Old recordings stay, even if their summaries are saved or rewritten after opting out. */
export const keepsRecording = (s: Settings, endedAt: number | null): boolean =>
  s.keepRecordings !== false || typeof s.recordingsOffAt !== 'number' || !Number.isFinite(s.recordingsOffAt) || endedAt == null || endedAt <= s.recordingsOffAt

export const autoUpdateOn = (s: Settings): boolean => s.autoUpdate !== false

/** The Dock icon and the menu bar icon, as the person sees them. A Mac may hide both: opening Yogurt again (Spotlight,
 * Applications) brings its window back. */
export type Visibility = { showInMenuBar: boolean; showInDock: boolean; recordingIndicator: RecordingIndicator }
export function visibilityOf(s: Settings, os: string = process.platform): Visibility {
  const showInMenuBar = s.showInMenuBar !== false
  const choice = isRecordingIndicator(s.recordingIndicator) ? s.recordingIndicator : s.showRecordingPill === false ? 'off' : 'pill'
  return { showInMenuBar, showInDock: s.showInDock !== false, recordingIndicator: choice === 'notch' && os !== 'darwin' ? 'pill' : choice }
}

/** Upgrade the old switch and repair a conflicting indicator in one atomic write. */
export function migrateVisibility(file: string, s: Settings, os: string): Visibility {
  const visible = visibilityOf(s, os)
  if (s.showRecordingPill !== undefined || (s.recordingIndicator && s.recordingIndicator !== visible.recordingIndicator)) {
    updateSettings(file, { showRecordingPill: undefined, recordingIndicator: visible.recordingIndicator === 'pill' ? undefined : visible.recordingIndicator })
  }
  return visible
}

export function loadSettings(path: string): Settings {
  try { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {} } catch { return {} }
}
export function saveSettings(path: string, s: Settings) {
  // write-then-rename so a crash mid-save never leaves a half-written file
  writeFileSync(path + '.tmp', JSON.stringify(s, null, 2))
  renameSync(path + '.tmp', path)
}

/** Merge a patch into the saved settings; undefined values remove a key. */
export function updateSettings(path: string, patch: Partial<Settings>): Settings {
  const next = { ...loadSettings(path), ...patch }
  saveSettings(path, next)
  return next
}

/** The language picked in Settings; the computer's when none (or one Yogurt no longer has) */
export const localeOf = (s: Settings, system: string): string => (isLocale(s.language) ? s.language : system)
