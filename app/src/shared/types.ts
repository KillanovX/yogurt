import type { AppIcon } from './appIcon'
import type { MeetingReminders, PreCallState } from './preCall'
import type { ModelInventory, RemoveModelResult } from './models'
export type TranscriptionTiming = 'live' | 'after-call' | 'manual'
export type SummaryTiming = 'after-call' | 'manual'
import type { CompanionStatus } from './companion'
import type { MeterPacket } from './speechWave'
import type { AudioUploadFile, AudioUploadStatus } from './audioUpload'
import type { RendererError } from './rendererError'
import type { WidgetLayout, WidgetSurface } from './widgetMorph'
import type { ContextChip, ContextTarget } from './askContext'
import type { FolderAppearance } from './folderAppearance'
import type { LiveWord } from './liveWords'
import type { Meeting, MeetingCard as StoredMeetingCard, Person, Segment, SnippetPart, Folder } from '../main/store'
import type { CalEvent, CalendarSource, CalendarStatus } from '../main/calendar'
/** a connected calendar link, as the window sees it: never its address */
export type CalendarLinkInfo = { id: string; name: string; host: string }
import type { Access, PermissionKind, PermissionStatus } from '../main/permissions'
import type { Capabilities } from './platform'
export type { Access, PermissionKind, PermissionStatus }
/** one first-run question: a permission, or open at login last */
export type OnboardingStep = { kind: PermissionKind; status: Access }
/** the first run: the intro screens (once), then one step per permission still open */
export type OnboardingPlan = { granola?: boolean; intro: boolean; steps: OnboardingStep[] }
/** a permission still off after the first run, for home's Finish setup */
export type MissingPermission = { kind: PermissionKind; status: Access; essential: boolean }
export type DeleteRecordingResult = 'deleted' | 'missing' | 'recording' | 'not-transcribed' | 'kept' | 'failed'

export type Theme = 'light' | 'dark' | 'system'
export type RecordingIndicator = 'pill' | 'notch' | 'off'
export const isRecordingIndicator = (value: unknown): value is RecordingIndicator => value === 'pill' || value === 'notch' || value === 'off'
export type AppVisibility = 'both' | 'menu-bar' | 'dock' | 'none'
/** The capture has stopped, but its final database state may still need an explicit retry. */
export type MeetingView = Meeting & { stopSavePending?: true; paused?: true }
export type FolderMeetingChoice = Pick<Meeting, 'id' | 'title' | 'startedAt'> & { inFolder: boolean }
export type MeetingCard = StoredMeetingCard & { paused?: true; summaryStatus?: NoteStatus | 'transcribing' }

/** What the window sees of the app: window.yogurt (the preload bridge, contextIsolation on) */
export type YogurtApi = {
  reportRendererError(report: RendererError): void
  platform: NodeJS.Platform
  /** the computer the screens are for: the real one, or in fake mode the one YOGURT_FAKE_PLATFORM pretends to be (shortcut keys follow it) */
  os: string
  /** what this computer can do (shared/platform.ts): Windows and Linux hide the calendar and names from calls */
  capabilities: Capabilities
  /** test mode: stand-ins for models, audio and calendars */
  fake: boolean
  /** whether to show iPhone pairing in Settings */
  phone: boolean
  models: {
    list(): Promise<ModelInventory>
    remove(id: string): Promise<RemoveModelResult>
  }
  setup: {
    state(): Promise<SetupState>
    /** called with each change; returns the way to stop listening */
    onState(cb: (s: SetupState) => void): () => void
    retry(): Promise<void>
    skipUpgrade(): Promise<void>
    downloadUpgrade(): Promise<void>
    removeUpgrade(): Promise<void>
  }
  voiceModel: {
    state(): Promise<import('./beta').VoiceModelState>
    onState(cb: (state: import('./beta').VoiceModelState) => void): () => void
    retry(): Promise<void>
  }
  /** the reminder, "Take notes?" and "Stop recording?" card */
  prompt: {
    state(): Promise<PromptView | null>
    onState(cb: (view: PromptView) => void): () => void
    act(action: PromptAction): void
  }
  /** the small recording widget */
  widget: {
    state(): Promise<WidgetView | null>
    onState(cb: (v: WidgetView | null) => void): () => void
    /** sound levels 0..1, about 10 a second */
    onLevel(cb: (lv: MeterPacket) => void): () => void
    open(): void
    stop(): void
    layout(): Promise<WidgetLayout | null>
    onLayout(cb: (layout: WidgetLayout) => void): () => void
    onPointer(cb: (point: { x: number; y: number }) => void): () => void
    onReset(cb: () => void): () => void
    surface(rect: WidgetSurface): void
    pressed(value: boolean): void
    /** moves the widget by screen-space deltas during a pointer drag */
    drag(dx: number, dy: number): void
    /** commits the clamped position after the pointer is released or cancelled */
    endDrag(): void
    /** the resting pill size, keeping its right edge fixed */
    size(w: number, h: number): void
  }
  meetings: {
    /** consumes the initial recording reminder once, never on Resume */
    takeRecordingReminder(): Promise<string | null>
    get(id: string): Promise<MeetingView | undefined>
    /** past and current meetings for home, newest first, a page at a time (before: the last card already shown) */
    cards(o: { before?: { at: number; id: string }; limit: number; /** only the meetings in this folder */ folder?: string }): Promise<MeetingCard[]>
    /** creates a written note without starting the microphone */
    createFolderNote(folderId?: string): Promise<string>
    /** starts notes or opens the event's existing note with a guarded resume request */
    start(eventId: string | null, folderId?: string): Promise<StartResult>
    /** opens the note for this occurrence, creating a prepared note if needed; never records */
    prepare(eventId: string, day: number): Promise<StartResult>
    /** records into an existing prepared note, keeping its title, people and typed notes */
    startPrepared(id: string): Promise<StartResult>
    /** adds a new recording session to a finished note without replacing prior audio or transcript */
    resume(id: string): Promise<StartResult>
    /** stops the meeting recording now (the same as the widget's Stop) */
    stop(id: string): void
    /** pauses or resumes this active recording without finishing the note */
    setPaused(id: string, paused: boolean): Promise<boolean>
    setMicMuted(id: string, muted: boolean): Promise<boolean>
    /** retries saving the original stop time without stopping or finalizing the capture again */
    retryStopSave(id: string): Promise<boolean>
    /** the person's own title (tidied; blank keeps the old one) */
    rename(id: string, title: string): Promise<void>
    /** gone for good, audio too; refused while it records */
    delete(id: string): Promise<'deleted' | 'recording' | 'save-pending' | 'missing' | 'failed'>
    /** Delete in a list or a note: to the Trash, out of every list, search and chat until restored; refused while it records */
    trash(id: string): Promise<'trashed' | 'recording' | 'save-pending' | 'missing' | 'failed'>
    /** back from the Trash, in its folders as before */
    restore(id: string): Promise<void>
    /** what is in the Trash, the last moved there first (trashedAt set on each) */
    trashed(): Promise<MeetingCard[]>
    /** every meeting in the Trash deleted for good; failed: ones that couldn't go now */
    emptyTrash(): Promise<{ deleted: number; failed: number }>
    /** who was there, set by hand; unedited notes are written again with them */
    renameAttendee(id: string, index: number, name: string, expected: Person, email?: string | null): Promise<boolean>
    changeAttendee(id: string, action: 'add' | 'remove', person: Person, index?: number): Promise<boolean>
    setAttendees(id: string, people: Person[]): Promise<void>
    /** link: copies this calendar event's title and people; null: unlinks without changing either or rewriting notes */
    linkEvent(id: string, eventId: string | null, day?: number): Promise<void>
    /** called when any meeting starts, stops or changes; returns the way to stop listening */
    onChange(cb: () => void): () => void
  }
  /** the words heard in a meeting, live */
  transcript: {
    draft(meetingId:string):Promise<Segment[]>
    onDraft(cb:(meetingId:string)=>void):()=>void
    onReplaced(cb:(meetingId:string)=>void):()=>void
    canReread(meetingId:string):Promise<boolean>
    run(meetingId:string,again:boolean,spoken?:import('./spoken').Spoken):Promise<boolean>
    stop(meetingId:string):Promise<void>
    /** the meeting's lines; hidden: the echo lines hidden after the meeting too (each marked hidden); last: only the latest lines */
    get(meetingId: string, o?: { hidden?: boolean; last?: number }): Promise<Segment[]>
    /** brings hidden lines back: the ones given, or all of the meeting's */
    restore(meetingId: string, ids?: number[]): Promise<void>
    /** each line as it is saved (a me line a couple of seconds after it was said); returns the way to stop listening */
    onSegment(cb: (s: Omit<Segment, 'id'>) => void): () => void
    /** the meeting's saved lines changed (names from the call after it, echo lines shown again): read them again with get */
    onSpeakers(cb: (meetingId: string) => void): () => void
    /** current unfinished words are replayed on subscribe, then updated live (text empty: the partial is over) */
    onPartial(cb: (p: TranscriptPartial) => void): () => void
  }
  /** the person's own notes and the enhanced notes written after the meeting (Markdown) */
  notes: {
    get(meetingId: string): Promise<NoteView>
    /** saves what the person typed (sent without waiting, so a closing window still gets it out) */
    setMine(meetingId: string, md: string, revision: number): Promise<NoteSaveResult>
    /** saves the person's changes to the enhanced notes */
    setEnhanced(meetingId: string, md: string, revision: number): Promise<NoteSaveResult>
    /** final handoff before a renderer closes/reloads; failed text stays in main for retry */
    flushSync(meetingId: string, side: NoteSide, md: string, revision: number): NoteSaveResult
    /** graceful quit asks the live editor to flush its last debounced edit */
    onFlushRequest(cb: (closing: boolean) => Promise<boolean>): () => void
    /** the open note kept its unsaved edits over notes written again for new people */
    keptEdits(meetingId: string): void
    dismissPeopleChange(meetingId: string, membership: string): Promise<void>
    /** writes the enhanced notes again */
    writeAgain(meetingId: string, note?: string): Promise<void>
    stop(meetingId: string): Promise<void>
    /** status, the draft as it is written, and the saved notes; returns the way to stop listening */
    onChange(cb: (v: NoteView) => void): () => void
  }
  share: {
    get(meetingId: string): Promise<import('./sharing').ShareView>
    list(): Promise<import('./sharing').SharedLink[]>
    create(meetingId: string, options: import('./sharing').ShareOptions): Promise<import('./sharing').ShareView>
    update(meetingId: string, options?: import('./sharing').ShareUpdate): Promise<import('./sharing').ShareView>
    stop(meetingId: string): Promise<import('./sharing').ShareView>
    copyLink(meetingId: string): Promise<import('./sharing').ShareView>
    retry(meetingId: string): Promise<import('./sharing').ShareView>
    onProgress(cb: (id: string, phase: 'encrypting' | 'uploading') => void): () => void
    onChange(cb: () => void): () => void
    /** opens the Mac share menu for the public Yogurt website, anchored in renderer CSS pixels */
    appLink(x: number, y: number): Promise<boolean>
    /** puts the notes or the transcript on the clipboard as text and HTML; nothing: there was nothing to copy */
    copy(meetingId: string, what: 'notes' | 'transcript', side: 'mine' | 'enhanced'): Promise<'copied' | 'nothing' | 'failed'>
    /** asks where to save a Markdown file, then writes it */
    save(meetingId: string, side: 'mine' | 'enhanced'): Promise<'saved' | 'cancelled' | 'failed'>
  }
  /** every meeting in one file and back (Settings): import adds the ones that are not here, never changes one that is */
  /** AI apps on this Mac reading meetings through MCP (Settings) */
  recordingShortcut: {
    settings(): Promise<import('./dictation').RecordingShortcutSettings>
    set(shortcut: string): Promise<import('./dictation').RecordingShortcutSettings>
    pick(start: boolean): void
    onSettings(fn: () => void): () => void
  }
  /** Settings: a global shortcut that brings the main window forward */
  openShortcut: {
    settings(): Promise<import('./dictation').RecordingShortcutSettings>
    set(shortcut: string): Promise<import('./dictation').RecordingShortcutSettings>
    pick(start: boolean): void
    onSettings(fn: () => void): () => void
  }
  micShortcut: {
    settings(): Promise<MicShortcutSettings>
    set(patch: { shortcut: string }): Promise<MicShortcutSettings>
    pick(start: boolean): void
    onSettings(fn: () => void): () => void
  }
  /** Settings → Dictation and its pill (shared/dictation.ts) */
  dictation: {
    offer(): Promise<{ shortcut: string } | null>
    dismiss(): Promise<void>
    settings(): Promise<import('./dictation').DictationSettings>
    pick(start: boolean): void
    fnSystemAction(): Promise<boolean | null>
    onFnPicked(cb: (valid: boolean) => void): () => void
    set(patch: { on?: boolean; shortcut?: string; playSounds?: boolean; pasteAutomatically?: boolean; restoreClipboard?: boolean; muteOthers?: boolean }): Promise<import('./dictation').DictationSettings>
    history(): Promise<import('./dictation').Dictation[]>
    copy(id: string): Promise<boolean>
    remove(id: string): Promise<import('./dictation').Dictation[]>
    clear(): Promise<import('./dictation').Dictation[]>
    /** Mac: asks for Accessibility so Yogurt can press paste; true once it may */
    allowPaste(): Promise<boolean>
    pasteExplanation(show: boolean): Promise<import('./dictation').DictationSettings>
    onSettings(fn: () => void): () => void
    audio(samples: Float32Array, startedAt: number): void
    micError(blocked: boolean): void
    size(problem: import('./dictation').DictationProblem, width: number, height: number): void
    onView(fn: (v: import('./dictation').DictationView) => void): () => void
    onLevel(cb: (packet: MeterPacket) => void): () => void
    onListen(fn: (on: boolean) => void): () => void
    onHistory(fn: () => void): () => void
  }
  mcp: {
    status(): Promise<McpStatus>
    set(on: boolean): Promise<McpStatus>
    setChanges(on: boolean): Promise<McpStatus>
    onClients(fn: (clients: string[]) => void): () => void
  }
  /** Settings → iPhone: pairing the iPhone app with this computer over the local network; null when it isn't running */
  companion: {
    openNetworkSettings(): Promise<void>
    status(): Promise<CompanionStatus | null>
    /** ok: false when it couldn't (the status says why when it knows: keychain, listen) */
    startPairing(): Promise<{ ok: boolean; status: CompanionStatus | null }>
    cancelPairing(): Promise<CompanionStatus | null>
    unpair(): Promise<CompanionStatus | null>
    onStatus(fn: (s: CompanionStatus) => void): () => void
  }
  updates: {
    status(): Promise<UpdateStatus>
    set(on: boolean): Promise<UpdateStatus>
    /** the result arrives through onStatus */
    check(): Promise<void>
    /** quits, installs the downloaded version and reopens; false while recording or with nothing downloaded */
    restart(): Promise<boolean>
    /** hides this version in the title bar until the app restarts; installation is unchanged */
    later(): Promise<void>
    onStatus(fn: (s: UpdateStatus) => void): () => void
  }
  /** Settings → Backup: a copy of each meeting in a folder */
  autoExport: {
    get(): Promise<AutoExportState>
    /** on without a folder asks for one; cancelled stays off */
    set(on: boolean): Promise<AutoExportState>
    choose(): Promise<AutoExportState>
    /** the recordings too, next to each Markdown file */
    audio(on: boolean): Promise<AutoExportState>
    open(): Promise<void>
    /** answers "Save earlier meetings": true saves them now */
    earlier(save: boolean): Promise<{ saved: number; failed: boolean }>
    onState(fn: (s: AutoExportState) => void): () => void
    onProgress(fn: (p: { done: number; total: number }) => void): () => void
  }
  granola: {
    connect(importAfterSignIn?: boolean): Promise<void>
    disconnect(): Promise<void>
    importConnected(): Promise<void>
    cancelConnect(): Promise<void>
    cancel(): Promise<void>
    offer(): Promise<boolean>
    dismiss(): Promise<void>
    status(): Promise<import('./granola').GranolaStatus>
    list(key?: string): Promise<void>
    remove(): Promise<void>
    importApi(): Promise<void>
    importCsv(text: string): Promise<void>
    onChange(cb: () => void): () => void
  }
  backup: {
    /** import waits while a meeting records */
    status(): Promise<{ recording: boolean }>
    /** asks where to save, then writes the zip */
    export(): Promise<{ ok: true; meetings: number } | { ok: false; error: 'cancelled' | 'failed' } | { ok: false; error: 'unsaved'; meetingId: string }>
    /** asks for a backup, then adds what is new in it */
    import(): Promise<{ ok: true; added: number; skipped: number } | { ok: false; error: 'cancelled' | 'recording' | 'newer' | 'invalid' | 'failed' }>
    /** the file just exported, in Finder */
    show(): void
  }
  /** a meeting's recording, played at yogurt-audio://<meetingId>/<track> */
  audioUpload: {
    pick(): Promise<AudioUploadFile | null>
    inspect(token: string): Promise<number>
    start(token: string, title: string, at: number): Promise<void>
    cancel(token: string): Promise<void>
    onStatus(cb: (token: string, status: AudioUploadStatus) => void): () => void
  }
  audio: {
    delete(id: string): Promise<DeleteRecordingResult>
    onDeleted(cb: (id: string) => void): () => void
    /** the tracks there are to play, once the recording is finished (none while it records) */
    tracks(meetingId: string): Promise<Array<'me' | 'them'>>
    /** every microphone, the one chosen (null: Auto) and the one in use; while recording, what the recorder uses */
    mics(): Promise<MicsView>
    /** records with this mic from now on (null: Auto), the meeting being recorded too; remembered for the next one */
    setMic(id: string | null): Promise<boolean>
    /** the mic in use changed while recording; fellBack: the chosen one went away and Auto took over */
    onMics(fn: (e: { fellBack: boolean }) => void): () => void
  }
  /** questions about one meeting, answered by the notes model from its transcript and notes */
  chat: {
    get(meetingId: string): Promise<ChatView>
    /** asks; the answer streams in through onChange */
    ask(meetingId: string, question: string): Promise<void>
    /** stops the answer being written, keeping what is there */
    stop(meetingId: string): void
    /** forgets the meeting's chat */
    clear(meetingId: string): Promise<void>
    onChange(cb: (v: ChatView) => void): () => void
  }
  /** questions across every meeting, in saved conversations (the Chat page) */
  conversations: {
    waitsForMeeting(): Promise<boolean>
    onRecordingWait(cb: (waiting: boolean) => void): () => void
    /** newest first */
    list(): Promise<ConversationSummary[]>
    current(chips: ContextChip[], fresh?: boolean): Promise<string>
    context(id: string, chips: ContextChip[]): Promise<void>
    removeContext(id: string, chip: ContextChip): Promise<void>
    draft(id: string, text: string): Promise<void>
    targets(query: string): Promise<ContextTarget[]>
    get(id: string): Promise<ConversationView | null>
    /** id null starts a new conversation; resolves to its id once the question is saved (null for an invalid request), or the active recording wait. The answer streams in through onChange */
    ask(id: string | null, question: string): Promise<string | null | { waitsForMeeting: true } | { waitsForTranscript: true }>
    /** a conversation about one meeting opened: its meeting is read into the model ahead of a question */
    warm(id: string): void
    regenerate(id: string, turnId: number): Promise<string | { waitsForMeeting: true } | { waitsForTranscript: true } | null>
    stop(id: string): void
    rename(id: string, title: string): Promise<void>
    delete(id: string): Promise<void>
    onChange(cb: (v: ConversationView) => void): () => void
    onList(cb: (l: ConversationSummary[]) => void): () => void
  }
  /** the Mac's calendar: what is still to come today and tomorrow */
  calendar: {
    /** status: any calendar at all; systemStatus: the Mac's own calendars, apart from calendar links. link: a calendar link (removable) */
    list(): Promise<{ status: CalendarStatus; systemStatus?: CalendarStatus; calendars: (CalendarSource & { enabled: boolean; link?: boolean })[]; hideEventsWithoutCallLink: boolean }>
    setEnabled(id: string, enabled: boolean): Promise<boolean>
    setHideWithoutLink(hide: boolean): Promise<boolean>
    onChange(cb: () => void): () => void
    /** Background event updates: refresh in place without clearing the current view. */
    onEventsChange(cb: () => void): () => void
    comingUp(): Promise<{ status: CalendarStatus; events: CalEvent[] }>
    /** not asked yet: asks; turned off: opens the Mac's settings */
    connect(): Promise<CalendarStatus>
    /** the events on the day of this time, earliest first (none without Calendar access) */
    day(at: number, purpose?: 'link-event'): Promise<{ status: CalendarStatus; events: AgendaEvent[]; unavailable?: string[] }>
    /** Windows and Linux: the calendar links connected (never their addresses) */
    links(): Promise<CalendarLinkInfo[]>
    /** connect a private calendar address; why not when it can't be */
    addLink(url: string): Promise<{ ok: true; id: string; name: string } | { ok: false; error: 'bad-url' | 'unreachable' | 'not-calendar' | 'public-address' | 'too-big' }>
    removeLink(id: string): Promise<boolean>
  }
  /** what Yogurt may use: read it, ask for it (the Mac's own prompt), or open its pane of System Settings */
  permissions: {
    status(): Promise<PermissionStatus>
    request(kind: PermissionKind): Promise<Access>
    open(kind: PermissionKind): Promise<void>
    /** quit and open Yogurt again, for a permission the Mac applies only then; false while recording */
    relaunch(): Promise<boolean>
  }
  /** first run: the intro and the questions still to ask (none once answered or put off); home's Finish setup after */
  onboarding: {
    plan(): Promise<OnboardingPlan>
    /** the intro was read or skipped: never shown again */
    introSeen(): Promise<void>
    done(): Promise<void>
    /** what home's Finish setup lists now (empty: nothing missing, or put away) */
    nudge(): Promise<MissingPermission[]>
    /** put Finish setup away until something else goes missing */
    dismissNudge(): Promise<void>
    restoreNudge(): Promise<void>
  }
  preCall: {
    state(): Promise<PreCallState | null>
    cancel(meetingId: string): Promise<void>
    onChange(cb: (state: PreCallState | null) => void): () => void
  }
  settings: {
    /** myName: what the person is called in meetings (their Mac's full name, macName, when they never changed it) */
    setMeetingReminders(value: MeetingReminders): Promise<void>
    setDetectMeetingsAutomatically(on: boolean): Promise<void>
    get(): Promise<{ meetingReminders: MeetingReminders; detectMeetingsAutomatically: boolean; theme: Theme; openAtLogin: boolean; showInMenuBar: boolean; showNextMeeting: boolean; tellSpeakersApart: boolean; hideWhenSharing: boolean; recordingIndicator: RecordingIndicator; notchAvailable: boolean; appVisibility: AppVisibility; appIcon: AppIcon; /** the language picked; '' follows the Mac */ language: string; /** the language in use */ locale: string; /** the Mac's language, among Yogurt's */ systemLocale: string; myName: string; macName: string; /** a recording stops by itself when its call ends (off: ask first) */ stopWhenCallEnds: boolean; recordingReminder: boolean; liveTranscript: boolean; transcriptionTiming: TranscriptionTiming; summaryTiming: SummaryTiming; includeRecordingCredit: boolean; /** Settings → Beta: which of the things still being worked on are switched on */ beta: Record<import('./beta').BetaKey, boolean>; keepRecordings: boolean; /** personal jargon, spelled as typed */ jargon: string[]; dictionary: import('./dictionary').DictionaryEntry[]; /** the language people speak in meetings */ spoken: import('./spoken').Spoken; /** default summary language; '' follows the meeting */ summaryLanguage: string }>
    /** blank goes back to the Mac's full name */
    setName(name: string): Promise<void>
    setTheme(v: Theme): Promise<void>
    setOpenAtLogin(on: boolean): Promise<void>
    setShowInMenuBar(on: boolean): Promise<void>
    setShowNextMeeting(on: boolean): Promise<void>
    setHideWhenSharing(on: boolean): Promise<void>
    setRecordingIndicator(value: RecordingIndicator): Promise<void>
    onNotchAvailable(cb: (available: boolean) => void): () => void
    setAppIcon(value: AppIcon): Promise<void>
    setAppVisibility(choice: AppVisibility): Promise<void>
    setStopWhenCallEnds(on: boolean): Promise<void>
    setLiveTranscript(on: boolean): Promise<void>
    setTranscriptionTiming(value: TranscriptionTiming): Promise<void>
    setSummaryTiming(value: SummaryTiming): Promise<void>
    setRecordingReminder(on: boolean): Promise<void>
    setIncludeRecordingCredit(on: boolean): Promise<void>
    /** switches a beta feature on or off (shared/beta.ts) */
    setBeta(key: import('./beta').BetaKey, on: boolean): Promise<void>
    /** Tell speakers apart, in Settings → General */
    setSpeakersApart(on: boolean): Promise<void>
    setKeepRecordings(on: boolean): Promise<void>
    /** saves the whole list; gives back what was kept */
    setDictionary(entries: import('./dictionary').DictionaryEntry[]): Promise<{ entries: import('./dictionary').DictionaryEntry[]; error?: never } | { error: import('./dictionary').DictionaryProblem; entries?: never }>
    onDictionary(cb: (entries: import('./dictionary').DictionaryEntry[]) => void): () => void
    setJargon(terms: string[]): Promise<string[]>
    onJargon(cb: (terms: string[]) => void): () => void
    /** the interface language ('' follows the Mac); gives back the one now in use */
    setLanguage(id: string): Promise<string>
    setSummaryLanguage(id: string): Promise<void>
    /** every window hears the language change, wherever it was picked */
    onLanguage(cb: (locale: string) => void): () => void
    /** English only or Multi-language: the meeting being recorded and the next ones */
    setSpoken(v: import('./spoken').Spoken): Promise<void>
  }
  /** Remote LLM / Google Colab offload configuration and session lifecycle */
  remoteLlm?: {
    get(): Promise<import('./remoteLlm').RemoteLlmPublicConfig>
    set(patch: import('./remoteLlm').RemoteLlmUpdate): Promise<import('./remoteLlm').RemoteLlmPublicConfig>
    status(): Promise<import('./remoteLlm').RemoteLlmStatus>
    onStatus(cb: (status: import('./remoteLlm').RemoteLlmStatus) => void): () => void
    test(override?: { baseUrl?: string; apiKey?: string | null }): Promise<import('./remoteLlm').RemoteLlmTestResult>
    listColabAccounts(): Promise<{ ok: boolean; accounts: import('./remoteLlm').ColabAccountSummary[]; error?: string }>
    allocateColab(forceNew?: boolean): Promise<{ ok: boolean; status: import('./remoteLlm').RemoteLlmStatus; error?: string }>
    stopColab(opts?: { accountId?: string; sessionName?: string }): Promise<{ stopOk: boolean; message?: string }>
  }
  /** finds meetings by date, title, attendees, folders, transcript and notes; nothing typed: the latest. folder: only the meetings in it */
  search: {
    query(q: string, folder?: string, people?: Person[]): Promise<SearchResult[]>
    page(request: MeetingSearch): Promise<MeetingSearchPage>
    people(): Promise<Person[]>
    peopleWithCounts(): Promise<SearchPerson[]>
    companies(): Promise<{ domain: string; count: number }[]>
  }
  /** named folders of meetings; a meeting can be in several, and deleting a folder keeps its meetings */
  folders: {
    suggestion(meetingId: string): Promise<Folder | null>
    dismissSuggestion(meetingId: string): Promise<void>
    list(): Promise<Folder[]>
    /** All folder IDs in sidebar order. Rejects incomplete or stale lists. */
    reorder(ids: string[]): Promise<boolean>
    /** the folders this meeting is in */
    of(meetingId: string): Promise<Folder[]>
    /** undefined for a blank name */
    create(name: string, appearance?: FolderAppearance): Promise<Folder | undefined>
    appearance(id: string, appearance: FolderAppearance): Promise<boolean>
    rename(id: string, name: string): Promise<void>
    delete(id: string): Promise<void>
    meetingChoices(id: string): Promise<FolderMeetingChoice[]>
    addMany(id: string, meetingIds: string[]): Promise<boolean>
    add(id: string, meetingId: string): Promise<void>
    remove(id: string, meetingId: string): Promise<void>
    onChange(cb: () => void): () => void
  }
  sidebar: {
    /** null while the main window is not ready for workspace actions */
    setOpen(open: boolean | null): void
    onToggle(cb: () => void): () => void
  }
  pageUndo: {
    setActive(active: boolean): void
    onCommand(cb: (direction: 'undo' | 'redo') => void): () => void
    native(direction: 'undo' | 'redo'): void
  }
  nav: {
    takeAsk(): Promise<boolean>
    onAsk(cb: () => void): () => void
    /** shows a page in this window: '' for home, /note/<id> */
    go(route: string): void
    /** the page the app was last told to show, e.g. /note/<id>; empty for home */
    current(): Promise<string>
    onGo(cb: (route: string, resumeRequested?: boolean) => void): () => void
  }
}

/** First-run setup: the models this Mac needs. Ready (recording works) once the speech model is in place; the notes models keep downloading after. */
export type SetupState = {
  phase: 'checking' | 'downloading' | 'ready' | 'error'
  /** 0 to 1 over what ready waits for */
  fraction: number
  message?: string
  /** Speech is ready, but the first notes-model download failed. Recording and transcription still work. */
  notesError?: string
  /** First notes-model progress (0 to 1), retained on failure until retry or completion. */
  notesFraction?: number
  /** Size of the first notes model; ETA is absent until the downloader has an estimate. */
  notesTotalBytes?: number
  notesEtaSec?: number
  /** The first notes model is still downloading after ready, on every system. */
  notesDownloading?: boolean
  /** The better notes model downloads separately while the first one remains usable. */
  notesUpgradeDownloading?: boolean
  notesUpgradeFraction?: number
  notesUpgradeTotalBytes?: number
  notesUpgradeEtaSec?: number
  notesUpgradeError?: string
  /** Catalog size, present only on computers with a separate better model. */
  notesUpgradeBytes?: number
  /** The first model is ready; the embedding download is finishing before the upgrade starts. */
  notesUpgradePending?: boolean
  notesUpgradeSkipped?: boolean
  notesUpgradeInstalled?: boolean
  notesUpgradeChanging?: boolean
  /** Restoring the smaller model before removal; the better model remains usable. */
  notesRestoreFraction?: number
  notesRestoreTotalBytes?: number
  notesRestoreEtaSec?: number
}

export type { Meeting, Person, Segment, SnippetPart, Folder } from '../main/store'
export type { CalEvent, CalendarSource, CalendarStatus } from '../main/calendar'
/** Calendar occurrence with its saved note, if one exists. No inferred or sample meetings. */
export type AgendaEvent = CalEvent & { note?: { id: string; state: Meeting['state']; source?: string } }
/** Start notes: the meeting's id, or why it didn't start (gone: the event left the calendar) */
export type StartResult = { id: string; alreadyRecording?: true; resumeRequested?: true } | { error: 'gone' | 'failed' }
/** one meeting found: parts is a piece of its notes or transcript, hit on the words matched */
export type SearchPerson = Person & { count: number }
export type SearchField = 'title' | 'mine' | 'summary' | 'transcript'
export type MeetingSearch = {
  text: string; people?: Person[]; folders?: string[]; companies?: string[]; date?: import('./searchQuery').SearchDate
  field?: SearchField; newest?: boolean; offset?: number
}
export type MeetingSearchPage = { results: SearchResult[]; total: number }
export type SearchResult = {
  meetingId: string; title: string; startedAt: number; attendees: Person[]; folder?: Pick<Folder, 'id' | 'name' | 'color'> & Partial<Pick<Folder, 'icon'>>
  preview: string; parts: SnippetPart[]; confident?: boolean; snippetField?: Exclude<SearchField, 'title'>
}

/**
 * Where a meeting's enhanced notes are: idle (none yet, the meeting may still be on), waiting (for the transcript or
 * the model), writing (draft streaming in), done (enhanced saved), failed, or empty (nothing was said or typed)
 */
/** failed: the folder couldn't be written last time (tried again on the next change); audio: recordings are saved there too */
export type AutoExportState = { on: boolean; folder: string | null; failed: boolean; offerEarlier: boolean; audio: boolean }
export type NoteStatus = 'idle' | 'waiting' | 'writing' | 'done' | 'failed' | 'empty' | 'stopped'
export type NoteSide = 'mine' | 'enhanced'
export type NoteSaveResult = { revision: number; status: 'saved' | 'failed'; retained?: boolean; reason?: 'too-long' }
export type NoteView = {
  meetingId: string; mine: string; enhanced: string | null; edited: boolean; status: NoteStatus; draft: string
  /** a long meeting is read in parts before the notes are written: which one */
  part?: { part: number; of: number }
  /**
   * What a waiting note waits for. loading: Windows and Linux, the notes model loads (it can take a while there).
   * transcribing: after Stop, until the summary is queued: the transcript is finished and the speakers told apart.
   */
  step?: 'loading' | 'transcribing'
  /** Show the notice for a changed attendee list until this membership is dismissed. */
  peopleChanged: boolean
  /** the notes were just written again (for new people): what they replaced, so an open editor with no edits since takes them */
  rewrittenFrom?: string
  /** My notes were just changed from the iPhone: what they replaced, so an open editor with no edits since takes them */
  mineFrom?: string
  /** Another app replaced this side; an open editor accepts it only if it still shows the replaced text. */
  replaced?: { side: NoteSide; from: string }
  /** latest acknowledged edit revision on each side; failed text is retained in main and overlaid above */
  saves?: Partial<Record<NoteSide, NoteSaveResult>>
}

/** The words of a chunk still being spoken, read quickly: shown at once in a lighter style, replaced by the final line */
/**
 * What one side said that is not in a final line yet (one per track, replaced each time; text empty: nothing).
 * words: the same on meeting time, so a final line that arrives can take its own words away at once.
 */
export type TranscriptPartial = { meetingId: string; track: 'me' | 'them'; startMs: number; text: string; words?: LiveWord[] }

/** What the small card at the top right of the screen shows */
export type PromptView =
  | { kind: 'reminder'; key: string; title: string; start: number; end: number }
  | { kind: 'start'; key: string; app: string | null; /** the event's title; empty when there is none */ title: string }
  | { kind: 'stop'; meetingId: string; title: string }
export type PromptAction = 'join-record' | 'take-notes' | 'close' | 'stop' | 'keep-going'

/** A microphone on this Mac: its Core Audio UID, its name, and whether the Mac uses it now (Auto records with that one) */
export type MicDevice = { id: string; name: string; isDefault: boolean }
/** The mic picker: the mics, the chosen one (null: Auto), the name in use, and the default's name for Auto */
export type MicsView = { devices: MicDevice[]; choice: string | null; using: string | null; defaultName: string | null }

export type MicShortcutSettings = { shortcut: string; taken: boolean; available: boolean }
/** What the recording widget shows: recording (time, hints) or the card after stopping */
export type MicState = 'on' | 'muting' | 'off' | 'unmuting' | 'still-off' | 'unconfirmed' | 'restoring-off'
export const micIsOff = (state?: MicState) => state === 'off' || state === 'still-off' || state === 'unmuting' || state === 'restoring-off'
export const micPendingAction = (state?: MicState) => state === 'restoring-off' ? 'muting' : state === 'muting' || state === 'unmuting' ? state : undefined

export type WidgetView = {
  transcriptionManual?: boolean; transcriptionDeferred?: boolean
  micState?: MicState
  kind: 'recording' | 'captured'
  paused?: true
  meetingId: string
  title: string
  /** time recorded as of `at` (main's clock); the page counts on from there while recording */
  elapsedMs: number
  at: number
  note: { tone: 'hint' | 'hiccup'; text: string; /** which warning a hint is for */ code?: 'no-mic' | 'no-system-audio'; missingAudio?: ('mic' | 'systemAudio')[]; /** it has been shown long enough: the recorder may close, and shows it again when pointed at */ passed?: true } | null
  /** the recording stopped because the audio helper kept failing */
  crashed: boolean
  /** the recording stopped by itself because the call ended */
  callEnded?: true
}

/** One question about a meeting and its answer: waiting (for the model), answering (streaming), done, stopped (by the person), failed */
export type ChatTurn = { id: number; question: string; answer: string; status: 'waiting' | 'answering' | 'done' | 'stopped' | 'failed' }
export type ChatView = {
  meetingId: string; turns: ChatTurn[]
  /** a Mac with little memory is recording: answers wait for the meeting to end */
  waitsForMeeting: boolean
  /** the first run is still downloading the notes model: answers wait for it */
  waitsForModel: boolean
}

/** [n] in the answer. atMs is the transcript position (null: notes); older saved sources have no excerpt. */
export type LibrarySource = {
  n: number; meetingId: string; title: string; startedAt: number; atMs: number | null; excerpt?: string
  /** Actual chunk segments and the note's stable speaker order; absent on older saved answers. */
  transcript?: { lines: Array<{ text: string; track: 'me' | 'them'; speaker: string | null; startMs: number }>; speakers: string[] }
}

/** One question across meetings and its answer as it is written; sources: what [1], [2]… in the answer point to */
/** what an answer is doing before its first words: the model loading, searching meetings, or reading what it found */
export type AskStep = { kind: 'loading' | 'searching' | 'reading' | 'thinking'; title?: string; meetings?: number }
export type ConversationTurn = { id: number; question: string; answer: string; scope?: ContextTarget[]; status: ChatTurn['status']; sources: LibrarySource[]; step?: AskStep; askBeta?: boolean; startedAt?: number; steps?: import('./askAgent').AgentStep[] }
export type ConversationView = {
  askBeta?: boolean
  waitsForTranscript?: boolean
  id: string; title: string; chips: ContextTarget[]; draft: string; draftChips: ContextTarget[]; firstChips: ContextTarget[] | null; turns: ConversationTurn[]
  /** a Mac with little memory is recording: answers wait for the meeting to end */
  waitsForMeeting: boolean
  /** the first run is still downloading the notes model: answers wait for it */
  waitsForModel: boolean
}
/** a saved conversation in the Chat page's list */
export type ConversationSummary = { id: string; title: string; updatedAt: number; chips: ContextTarget[]; draft: string }

/** enabled: in Settings. clients: apps connected now. command: the program to give an AI app */
/** changes: AI apps may also change meetings, notes and a few settings (off unless turned on) */
export type McpStatus = { enabled: boolean; changes: boolean; clients: string[]; command: string }
/** Settings → Updates. available: this build updates itself (not in development or a preview); next: the version found */
export type UpdateStatus = { version: string; available: boolean; on: boolean; state: 'idle' | 'checking' | 'latest' | 'downloading' | 'ready' | 'error'; next?: string; dismissed?: boolean }
