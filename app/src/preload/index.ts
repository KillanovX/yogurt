import type { PreCallState } from '../shared/preCall'
import type { MeterPacket } from '../shared/speechWave'
import type { VoiceModelState } from '../shared/beta'
import { audioUpload } from './audioUpload'
import type { DictationView } from '../shared/dictation'
import type { WidgetLayout } from '../shared/widgetMorph'
import { contextBridge, ipcRenderer } from 'electron'
import { capabilities, platformOf } from '../shared/platform'
import { phoneCompanionOn, type CompanionStatus } from '../shared/companion'
import type { AutoExportState, ChatView, ConversationSummary, ConversationView, NoteView, PromptAction, PromptView, SetupState, UpdateStatus, WidgetView, YogurtApi } from '../shared/types'

function onLevel(channel: 'widget:level' | 'dictation:level', cb: (packet: MeterPacket) => void) {
  const on = (_event: unknown, packet: MeterPacket) => cb(packet)
  ipcRenderer.on(channel, on)
  return () => { ipcRenderer.off(channel, on) }
}

const api: YogurtApi = {
  reportRendererError: report => ipcRenderer.send('renderer:error', report),
  platform: process.platform,
  os: platformOf(process.platform, process.env),
  capabilities: capabilities(platformOf(process.platform, process.env)),
  fake: process.env.YOGURT_FAKE === '1',
  phone: phoneCompanionOn(process.env),
  models: {
    list: () => ipcRenderer.invoke('models:list'),
    remove: id => ipcRenderer.invoke('models:remove', id),
  },
  setup: {
    state: () => ipcRenderer.invoke('setup:state'),
    onState: (cb) => {
      const on = (_e: unknown, s: SetupState) => cb(s)
      ipcRenderer.on('setup:state', on)
      return () => { ipcRenderer.removeListener('setup:state', on) }
    },
    retry: () => ipcRenderer.invoke('setup:retry'),
    skipUpgrade: () => ipcRenderer.invoke('setup:skip-upgrade'),
    downloadUpgrade: () => ipcRenderer.invoke('setup:download-upgrade'),
    removeUpgrade: () => ipcRenderer.invoke('setup:remove-upgrade'),
  },
  voiceModel: {
    state: () => ipcRenderer.invoke('voices:state'),
    onState: (cb) => {
      const on = (_e: unknown, state: VoiceModelState) => cb(state)
      ipcRenderer.on('voices:state', on)
      return () => { ipcRenderer.removeListener('voices:state', on) }
    },
    retry: () => ipcRenderer.invoke('voices:retry'),
  },
  prompt: {
    state: () => ipcRenderer.invoke('prompt:state'),
    onState: cb => {
      const on = (_e: unknown, view: PromptView) => cb(view)
      ipcRenderer.on('prompt:state', on)
      return () => { ipcRenderer.removeListener('prompt:state', on) }
    },
    act: (a: PromptAction) => { void ipcRenderer.invoke('prompt:act', a) },
  },
  widget: {
    state: () => ipcRenderer.invoke('widget:state'),
    onState: (cb) => {
      const on = (_e: unknown, v: WidgetView | null) => cb(v)
      ipcRenderer.on('widget:state', on)
      return () => { ipcRenderer.removeListener('widget:state', on) }
    },
    onLevel: (cb) => onLevel('widget:level', cb),
    open: () => { ipcRenderer.send('widget:open') },
    stop: () => { ipcRenderer.send('widget:stop') },
    layout: () => ipcRenderer.invoke('widget:layout'),
    onLayout: (cb) => {
      const on = (_e: unknown, layout: WidgetLayout) => cb(layout)
      ipcRenderer.on('widget:layout', on)
      return () => { ipcRenderer.removeListener('widget:layout', on) }
    },
    onPointer: (cb) => {
      const on = (_e: unknown, point: { x: number; y: number }) => cb(point)
      ipcRenderer.on('widget:pointer', on)
      return () => { ipcRenderer.removeListener('widget:pointer', on) }
    },
    onReset: (cb) => {
      ipcRenderer.on('widget:reset', cb)
      return () => { ipcRenderer.removeListener('widget:reset', cb) }
    },
    surface: (rect) => { ipcRenderer.send('widget:surface', rect) },
    pressed: (value) => { ipcRenderer.send('widget:pressed', value) },
    drag: (dx, dy) => { ipcRenderer.send('widget:drag', dx, dy) },
    endDrag: () => { ipcRenderer.send('widget:drag-end') },
    size: (w, h) => { ipcRenderer.send('widget:size', w, h) },
  },
  meetings: {
    takeRecordingReminder: () => ipcRenderer.invoke('meetings:take-recording-reminder'),
    get: (id) => ipcRenderer.invoke('meetings:get', id),
    cards: (o) => ipcRenderer.invoke('meetings:cards', o),
    start: (eventId, folderId) => ipcRenderer.invoke('meetings:start', eventId, folderId),
    createFolderNote: folderId => ipcRenderer.invoke('meetings:folder-note', folderId),
    prepare: (eventId, day) => ipcRenderer.invoke('meetings:prepare', eventId, day),
    startPrepared: (id) => ipcRenderer.invoke('meetings:start-prepared', id),
    resume: (id) => ipcRenderer.invoke('meetings:resume', id),
    stop: (id) => { ipcRenderer.send('meetings:stop', id) },
    setMicMuted: (id, muted) => ipcRenderer.invoke('meetings:set-mic-muted', id, muted),
    setPaused: (id, paused) => ipcRenderer.invoke('meetings:set-paused', id, paused),
    retryStopSave: (id) => ipcRenderer.invoke('meetings:retry-stop-save', id),
    rename: (id, title) => ipcRenderer.invoke('meetings:rename', id, title),
    delete: (id) => ipcRenderer.invoke('meetings:delete', id),
    trash: (id) => ipcRenderer.invoke('meetings:trash', id),
    restore: (id) => ipcRenderer.invoke('meetings:restore', id),
    trashed: () => ipcRenderer.invoke('meetings:trashed'),
    emptyTrash: () => ipcRenderer.invoke('meetings:empty-trash'),
    renameAttendee: (id, index, name, expected, email) => ipcRenderer.invoke('meetings:rename-attendee', id, index, name, expected, email),
    changeAttendee: (id, action, person, index) => ipcRenderer.invoke('meetings:change-attendee', id, action, person, index),
    setAttendees: (id, people) => ipcRenderer.invoke('meetings:set-attendees', id, people),
    linkEvent: (id, eventId, day) => ipcRenderer.invoke('meetings:link-event', id, eventId, day),
    onChange: (cb) => {
      const on = () => cb()
      ipcRenderer.on('meetings:changed', on)
      return () => { ipcRenderer.removeListener('meetings:changed', on) }
    },
  },
  transcript: {
    draft:id=>ipcRenderer.invoke('transcript:draft',id),
    onDraft:cb=>{const listener=(_e:unknown,id:string)=>cb(id);ipcRenderer.on('transcript:draft',listener);return()=>ipcRenderer.removeListener('transcript:draft',listener)},
    onReplaced: cb => {const listener=(_e:unknown,id:string)=>cb(id);ipcRenderer.on('transcript:replaced',listener);return()=>ipcRenderer.removeListener('transcript:replaced',listener)},
    canReread: id => ipcRenderer.invoke('transcript:can-reread',id),
    run: (id,again,spoken) => ipcRenderer.invoke('transcript:run',id,again,spoken),
    stop: id => ipcRenderer.invoke('transcript:stop',id),
    get: (id, o) => ipcRenderer.invoke('transcript:get', id, o),
    restore: (id, ids) => ipcRenderer.invoke('transcript:restore', id, ids),
    onSegment: (cb) => {
      const on = (_e: unknown, seg: Parameters<typeof cb>[0]) => cb(seg)
      ipcRenderer.on('transcript:segment', on)
      return () => { ipcRenderer.removeListener('transcript:segment', on) }
    },
    onSpeakers: (cb) => {
      const on = (_e: unknown, id: string) => cb(id)
      ipcRenderer.on('transcript:speakers', on)
      return () => { ipcRenderer.removeListener('transcript:speakers', on) }
    },
    onPartial: (cb) => {
      const on = (_e: unknown, p: Parameters<typeof cb>[0]) => cb(p)
      ipcRenderer.on('transcript:partial', on)
      ipcRenderer.send('transcript:subscribe')
      return () => { ipcRenderer.removeListener('transcript:partial', on) }
    },
  },
  notes: {
    get: (id) => ipcRenderer.invoke('notes:get', id),
    setMine: (id, md, revision) => ipcRenderer.invoke('notes:set-mine', id, md, revision),
    setEnhanced: (id, md, revision) => ipcRenderer.invoke('notes:set-enhanced', id, md, revision),
    flushSync: (id, side, md, revision) => ipcRenderer.sendSync('notes:flush-sync', id, side, md, revision),
    onFlushRequest: (cb) => {
      const run = (_e: unknown, token: number | null) => {
        void cb(token !== null).then((saved) => { if (token !== null) ipcRenderer.send('notes:flushed', token, saved) }, () => { if (token !== null) ipcRenderer.send('notes:flushed', token, false) })
      }
      ipcRenderer.on('notes:flush-request', run)
      return () => { ipcRenderer.removeListener('notes:flush-request', run) }
    },
    keptEdits: (id) => { ipcRenderer.send('notes:kept-edits', id) },
    dismissPeopleChange: (id, membership) => ipcRenderer.invoke('notes:dismiss-people-change', id, membership),
    writeAgain: (id, note) => ipcRenderer.invoke('notes:write-again', id, note),
    stop: (id) => ipcRenderer.invoke('notes:stop', id),
    onChange: (cb) => {
      const on = (_e: unknown, v: NoteView) => cb(v)
      ipcRenderer.on('notes:changed', on)
      return () => { ipcRenderer.removeListener('notes:changed', on) }
    },
  },
  share: {
    onProgress: cb => {
      const on = (_e: unknown, id: string, phase: 'encrypting' | 'uploading') => cb(id, phase)
      ipcRenderer.on('sharing:progress', on)
      return () => { ipcRenderer.removeListener('sharing:progress', on) }
    },
    get: id => ipcRenderer.invoke('sharing:get', id),
    list: () => ipcRenderer.invoke('sharing:list'),
    create: (id, options) => ipcRenderer.invoke('sharing:create', id, options),
    update: (id, options) => ipcRenderer.invoke('sharing:update', id, options),
    stop: id => ipcRenderer.invoke('sharing:stop', id),
    copyLink: id => ipcRenderer.invoke('sharing:copy', id),
    retry: id => ipcRenderer.invoke('sharing:retry', id),
    onChange: cb => {
      const on = () => cb()
      ipcRenderer.on('sharing:changed', on)
      return () => { ipcRenderer.removeListener('sharing:changed', on) }
    },
    appLink: (x, y) => ipcRenderer.invoke('share:app-link', x, y),
    copy: (id, what, side) => ipcRenderer.invoke('share:copy', id, what, side),
    save: (id, side) => ipcRenderer.invoke('share:save', id, side),
  },
  audioUpload,
  audio: {
    delete: (id) => ipcRenderer.invoke('audio:delete', id),
    onDeleted: (cb) => {
      const on = (_e: Electron.IpcRendererEvent, id: string) => cb(id)
      ipcRenderer.on('audio:deleted', on)
      return () => { ipcRenderer.removeListener('audio:deleted', on) }
    },
    tracks: (id) => ipcRenderer.invoke('audio:tracks', id),
    mics: () => ipcRenderer.invoke('audio:mics'),
    setMic: (id) => ipcRenderer.invoke('audio:set-mic', id),
    onMics: (fn) => {
      const on = (_e: unknown, v: { fellBack: boolean }) => fn(v)
      ipcRenderer.on('audio:mics-changed', on)
      return () => { ipcRenderer.removeListener('audio:mics-changed', on) }
    },
  },
  chat: {
    get: (id) => ipcRenderer.invoke('chat:get', id),
    ask: (id, q) => ipcRenderer.invoke('chat:ask', id, q),
    stop: (id) => { ipcRenderer.send('chat:stop', id) },
    clear: (id) => ipcRenderer.invoke('chat:clear', id),
    onChange: (cb) => {
      const on = (_e: unknown, v: ChatView) => cb(v)
      ipcRenderer.on('chat:changed', on)
      return () => { ipcRenderer.removeListener('chat:changed', on) }
    },
  },
  conversations: {
    waitsForMeeting: () => ipcRenderer.invoke('conversations:waits-for-meeting'),
    onRecordingWait: cb => {
      const on = (_e: unknown, waiting: boolean) => cb(waiting)
      ipcRenderer.on('conversations:recording-wait', on)
      return () => { ipcRenderer.removeListener('conversations:recording-wait', on) }
    },
    current: (chips, fresh) => ipcRenderer.invoke('conversations:current', chips, fresh),
    context: (id, chips) => ipcRenderer.invoke('conversations:context', id, chips),
    removeContext: (id, chip) => ipcRenderer.invoke('conversations:remove-context', id, chip),
    draft: (id, text) => ipcRenderer.invoke('conversations:draft', id, text),
    targets: (query) => ipcRenderer.invoke('conversations:targets', query),
    list: () => ipcRenderer.invoke('conversations:list'),
    get: (id) => ipcRenderer.invoke('conversations:get', id),
    ask: (id, q) => ipcRenderer.invoke('conversations:ask', id, q),
    regenerate: (id, turnId) => ipcRenderer.invoke('conversations:regenerate', id, turnId),
    stop: (id) => { ipcRenderer.send('conversations:stop', id) },
    warm: (id) => { ipcRenderer.send('conversations:warm', id) },
    rename: (id, title) => ipcRenderer.invoke('conversations:rename', id, title),
    delete: (id) => ipcRenderer.invoke('conversations:delete', id),
    onChange: (cb) => {
      const on = (_e: unknown, v: ConversationView) => cb(v)
      ipcRenderer.on('conversations:changed', on)
      return () => { ipcRenderer.removeListener('conversations:changed', on) }
    },
    onList: (cb) => {
      const on = (_e: unknown, l: ConversationSummary[]) => cb(l)
      ipcRenderer.on('conversations:list', on)
      return () => { ipcRenderer.removeListener('conversations:list', on) }
    },
  },
  calendar: {
    list: () => ipcRenderer.invoke('calendar:list'),
    setEnabled: (id, enabled) => ipcRenderer.invoke('calendar:set-enabled', id, enabled),
    setHideWithoutLink: (hide) => ipcRenderer.invoke('calendar:set-hide-without-link', hide),
    onChange: (cb) => { ipcRenderer.on('calendar:changed', cb); return () => { ipcRenderer.off('calendar:changed', cb) } },
    onEventsChange: (cb) => { ipcRenderer.on('calendar:events-changed', cb); return () => { ipcRenderer.off('calendar:events-changed', cb) } },
    comingUp: () => ipcRenderer.invoke('calendar:coming-up'),
    connect: () => ipcRenderer.invoke('calendar:connect'),
    day: (at, purpose) => ipcRenderer.invoke('calendar:day', at, purpose),
    links: () => ipcRenderer.invoke('calendar:links'),
    addLink: (url) => ipcRenderer.invoke('calendar:add-link', url),
    removeLink: (id) => ipcRenderer.invoke('calendar:remove-link', id),
  },
  permissions: {
    status: () => ipcRenderer.invoke('permissions:status'),
    request: (k) => ipcRenderer.invoke('permissions:request', k),
    open: (k) => ipcRenderer.invoke('permissions:open', k),
    relaunch: () => ipcRenderer.invoke('permissions:relaunch'),
  },
  onboarding: {
    plan: () => ipcRenderer.invoke('onboarding:plan'),
    introSeen: () => ipcRenderer.invoke('onboarding:intro-seen'),
    done: () => ipcRenderer.invoke('onboarding:done'),
    nudge: () => ipcRenderer.invoke('onboarding:nudge'),
    dismissNudge: () => ipcRenderer.invoke('onboarding:dismiss-nudge'),
    restoreNudge: () => ipcRenderer.invoke('onboarding:restore-nudge'),
  },
  recordingShortcut: {
    settings: () => ipcRenderer.invoke('recording-shortcut:settings'),
    set: shortcut => ipcRenderer.invoke('recording-shortcut:set', shortcut),
    pick: start => ipcRenderer.send('recording-shortcut:pick', start),
    onSettings: fn => { const changed = () => fn(); ipcRenderer.on('recording-shortcut:settings-changed', changed); return () => { ipcRenderer.off('recording-shortcut:settings-changed', changed) } },
  },
  openShortcut: {
    settings: () => ipcRenderer.invoke('open-shortcut:settings'),
    set: shortcut => ipcRenderer.invoke('open-shortcut:set', shortcut),
    pick: start => ipcRenderer.send('open-shortcut:pick', start),
    onSettings: fn => { const changed = () => fn(); ipcRenderer.on('open-shortcut:settings-changed', changed); return () => { ipcRenderer.off('open-shortcut:settings-changed', changed) } },
  },
  micShortcut: {
    settings: () => ipcRenderer.invoke('mic-shortcut:settings'),
    set: patch => ipcRenderer.invoke('mic-shortcut:set', patch),
    pick: start => ipcRenderer.send('mic-shortcut:pick', start),
    onSettings: fn => { const changed = () => fn(); ipcRenderer.on('mic-shortcut:settings-changed', changed); return () => { ipcRenderer.off('mic-shortcut:settings-changed', changed) } },
  },
  dictation: {
    offer: () => ipcRenderer.invoke('dictation:offer'),
    dismiss: () => ipcRenderer.invoke('dictation:dismiss'),
    settings: () => ipcRenderer.invoke('dictation:settings'),
    pick: (start) => ipcRenderer.send('dictation:pick', start),
    fnSystemAction: () => ipcRenderer.invoke('dictation:fn-system-action'),
    onFnPicked: (cb) => { const f = (_e: unknown, valid: boolean) => cb(valid); ipcRenderer.on('dictation:fn-picked', f); return () => { ipcRenderer.off('dictation:fn-picked', f) } },
    set: (patch) => ipcRenderer.invoke('dictation:set', patch),
    history: () => ipcRenderer.invoke('dictation:history'),
    copy: (id) => ipcRenderer.invoke('dictation:copy', id),
    remove: (id) => ipcRenderer.invoke('dictation:remove', id),
    clear: () => ipcRenderer.invoke('dictation:clear'),
    allowPaste: () => ipcRenderer.invoke('dictation:allow-paste'),
    pasteExplanation: (show) => ipcRenderer.invoke('dictation:paste-explanation', show),
    onSettings: (fn) => { const f = () => fn(); ipcRenderer.on('dictation:settings-changed', f); return () => { ipcRenderer.off('dictation:settings-changed', f) } },
    audio: (samples, startedAt) => ipcRenderer.send('dictation:audio', samples, startedAt),
    micError: (blocked) => ipcRenderer.send('dictation:mic-error', blocked),
    size: (problem, w, h) => ipcRenderer.send('dictation:size', problem, w, h),
    onView: (fn) => { const f = (_e: unknown, v: DictationView) => fn(v); ipcRenderer.on('dictation:view', f); return () => { ipcRenderer.off('dictation:view', f) } },
    onLevel: (cb) => onLevel('dictation:level', cb),
    onListen: (fn) => { const on = () => fn(true), off = () => fn(false); ipcRenderer.on('dictation:listen', on); ipcRenderer.on('dictation:stop-listening', off); ipcRenderer.send('dictation:ready'); return () => { ipcRenderer.off('dictation:listen', on); ipcRenderer.off('dictation:stop-listening', off) } },
    onHistory: (fn) => { const f = () => fn(); ipcRenderer.on('dictation:history-changed', f); return () => { ipcRenderer.off('dictation:history-changed', f) } },
  },
  mcp: {
    status: () => ipcRenderer.invoke('mcp:status'),
    set: (on) => ipcRenderer.invoke('mcp:set', on),
    setChanges: (on) => ipcRenderer.invoke('mcp:set-changes', on),
    onClients: (fn) => { const f = (_e: unknown, c: string[]) => fn(c); ipcRenderer.on('mcp:clients', f); return () => { ipcRenderer.off('mcp:clients', f) } },
  },
  companion: {
    openNetworkSettings: () => ipcRenderer.invoke('companion:open-network-settings'),
    status: () => ipcRenderer.invoke('companion:status'),
    startPairing: () => ipcRenderer.invoke('companion:start-pairing'),
    cancelPairing: () => ipcRenderer.invoke('companion:cancel-pairing'),
    unpair: () => ipcRenderer.invoke('companion:unpair'),
    onStatus: (fn) => { const f = (_e: unknown, s: CompanionStatus) => fn(s); ipcRenderer.on('companion:status', f); return () => { ipcRenderer.off('companion:status', f) } },
  },
  updates: {
    status: () => ipcRenderer.invoke('updates:status'),
    set: (on) => ipcRenderer.invoke('updates:set', on),
    check: () => ipcRenderer.invoke('updates:check'),
    restart: () => ipcRenderer.invoke('updates:restart'),
    later: () => ipcRenderer.invoke('updates:later'),
    onStatus: (fn) => { const f = (_e: unknown, s: UpdateStatus) => fn(s); ipcRenderer.on('updates:status', f); return () => { ipcRenderer.off('updates:status', f) } },
  },
  autoExport: {
    get: () => ipcRenderer.invoke('auto-export:get'),
    set: (on) => ipcRenderer.invoke('auto-export:set', on),
    choose: () => ipcRenderer.invoke('auto-export:choose'),
    audio: (on) => ipcRenderer.invoke('auto-export:audio', on),
    open: () => ipcRenderer.invoke('auto-export:open'),
    earlier: (save) => ipcRenderer.invoke('auto-export:earlier', save),
    onState: (fn) => { const f = (_e: unknown, s: AutoExportState) => fn(s); ipcRenderer.on('auto-export:state', f); return () => { ipcRenderer.off('auto-export:state', f) } },
    onProgress: (fn) => { const f = (_e: unknown, p: { done: number; total: number }) => fn(p); ipcRenderer.on('auto-export:progress', f); return () => { ipcRenderer.off('auto-export:progress', f) } },
  },
  granola: {
    connect: importAfterSignIn => ipcRenderer.invoke('granola:connect', importAfterSignIn),
    disconnect: () => ipcRenderer.invoke('granola:disconnect'),
    importConnected: () => ipcRenderer.invoke('granola:import-connected'),
    cancelConnect: () => ipcRenderer.invoke('granola:cancel-connect'),
    cancel: () => ipcRenderer.invoke('granola:cancel'),
    offer: () => ipcRenderer.invoke('granola:offer'),
    dismiss: () => ipcRenderer.invoke('granola:dismiss'),
    status: () => ipcRenderer.invoke('granola:status'),
    list: key => ipcRenderer.invoke('granola:list', key),
    remove: () => ipcRenderer.invoke('granola:remove'),
    importApi: () => ipcRenderer.invoke('granola:api'),
    importCsv: text => ipcRenderer.invoke('granola:csv', text),
    onChange: cb => { ipcRenderer.on('granola:changed', cb); return () => { ipcRenderer.off('granola:changed', cb) } },
  },
  backup: {
    status: () => ipcRenderer.invoke('backup:status'),
    export: () => ipcRenderer.invoke('backup:export'),
    import: () => ipcRenderer.invoke('backup:import'),
    show: () => { ipcRenderer.send('backup:show') },
  },
  preCall: {
    state: () => ipcRenderer.invoke('pre-call:state'),
    cancel: id => ipcRenderer.invoke('pre-call:cancel', id),
    onChange: cb => {
      const on = (_e: unknown, state: PreCallState | null) => cb(state)
      ipcRenderer.on('pre-call:changed', on)
      return () => { ipcRenderer.removeListener('pre-call:changed', on) }
    },
  },
  settings: {
    setMeetingReminders: value => ipcRenderer.invoke('settings:meeting-reminders', value),
    get: () => ipcRenderer.invoke('settings:get'),
    setTheme: (v) => ipcRenderer.invoke('settings:theme', v),
    setShowInMenuBar: (on) => ipcRenderer.invoke('settings:menu-bar', on),
    setShowNextMeeting: (on) => ipcRenderer.invoke('settings:next-meeting', on),
    setHideWhenSharing: (on) => ipcRenderer.invoke('settings:hide-when-sharing', on),
    setRecordingIndicator: (value) => ipcRenderer.invoke('settings:recording-indicator', value),
    onNotchAvailable: (cb) => {
      const on = (_e: unknown, available: boolean) => cb(available)
      ipcRenderer.on('settings:notch-available', on)
      return () => { ipcRenderer.off('settings:notch-available', on) }
    },
    setAppIcon: value => ipcRenderer.invoke('settings:app-icon', value),
    setAppVisibility: (choice) => ipcRenderer.invoke('settings:visibility', choice),
    setOpenAtLogin: (on) => ipcRenderer.invoke('settings:login', on),
    setName: (name) => ipcRenderer.invoke('settings:name', name),
    setDetectMeetingsAutomatically: on => ipcRenderer.invoke('settings:detect-meetings', on),
    setStopWhenCallEnds: (on) => ipcRenderer.invoke('settings:auto-stop', on),
    setIncludeRecordingCredit: (on) => ipcRenderer.invoke('settings:recording-credit', on),
    setBeta: (key, on) => ipcRenderer.invoke('settings:beta', key, on),
    setSpeakersApart: (on) => ipcRenderer.invoke('settings:speakers-apart', on),
    setLiveTranscript: on => ipcRenderer.invoke('settings:live-transcript', on),
    setTranscriptionTiming: value => ipcRenderer.invoke('settings:transcription-timing', value),
    setSummaryTiming: value => ipcRenderer.invoke('settings:summary-timing', value),
    setRecordingReminder: (on) => ipcRenderer.invoke('settings:recording-reminder', on),
    setKeepRecordings: (on) => ipcRenderer.invoke('settings:keep-recordings', on),
    setDictionary: entries => ipcRenderer.invoke('settings:dictionary', entries),
    onDictionary: cb => { const f = (_e: unknown, entries: import('../shared/dictionary').DictionaryEntry[]) => cb(entries); ipcRenderer.on('settings:dictionary-changed', f); return () => { ipcRenderer.off('settings:dictionary-changed', f) } },
    setJargon: (terms) => ipcRenderer.invoke('settings:jargon', terms),
    onJargon: (cb) => { const f = (_e: unknown, terms: string[]) => cb(terms); ipcRenderer.on('settings:jargon-changed', f); return () => { ipcRenderer.off('settings:jargon-changed', f) } },
    setLanguage: (id) => ipcRenderer.invoke('settings:language', id),
    setSummaryLanguage: (id) => ipcRenderer.invoke('settings:summary-language', id),
    onLanguage: (cb) => { const f = (_e: unknown, locale: string) => cb(locale); ipcRenderer.on('settings:language', f); return () => { ipcRenderer.off('settings:language', f) } },
    setSpoken: (v) => ipcRenderer.invoke('settings:spoken', v),
  },
  search: {
    query: (q, folder, people) => ipcRenderer.invoke('search:query', q, folder, people),
    page: request => ipcRenderer.invoke('search:page', request),
    people: () => ipcRenderer.invoke('search:people'),
    peopleWithCounts: () => ipcRenderer.invoke('search:people-with-counts'),
    companies: () => ipcRenderer.invoke('search:companies'),
  },
  folders: {
    suggestion: (id) => ipcRenderer.invoke('folders:suggestion', id),
    dismissSuggestion: (id) => ipcRenderer.invoke('folders:dismiss-suggestion', id),
    list: () => ipcRenderer.invoke('folders:list'),
    reorder: (ids) => ipcRenderer.invoke('folders:reorder', ids),
    of: (meetingId) => ipcRenderer.invoke('folders:of', meetingId),
    create: (name, appearance) => ipcRenderer.invoke('folders:create', name, appearance),
    appearance: (id, appearance) => ipcRenderer.invoke('folders:appearance', id, appearance),
    rename: (id, name) => ipcRenderer.invoke('folders:rename', id, name),
    delete: (id) => ipcRenderer.invoke('folders:delete', id),
    meetingChoices: id => ipcRenderer.invoke('folders:meeting-choices', id),
    addMany: (id, ids) => ipcRenderer.invoke('folders:add-many', id, ids),
    add: (id, meetingId) => ipcRenderer.invoke('folders:add', id, meetingId),
    remove: (id, meetingId) => ipcRenderer.invoke('folders:remove', id, meetingId),
    onChange: (cb) => {
      const on = () => cb()
      ipcRenderer.on('folders:changed', on)
      return () => { ipcRenderer.removeListener('folders:changed', on) }
    },
  },
  sidebar: {
    setOpen: (open) => { ipcRenderer.send('sidebar:state', open) },
    onToggle: (cb) => {
      const on = () => cb()
      ipcRenderer.on('sidebar:toggle', on)
      return () => { ipcRenderer.removeListener('sidebar:toggle', on) }
    },
  },
  pageUndo: {
    setActive: active => { ipcRenderer.send('page-undo:active', active) },
    onCommand: cb => {
      const on = (_event: unknown, direction: 'undo' | 'redo') => cb(direction)
      ipcRenderer.on('page-undo:command', on)
      return () => { ipcRenderer.removeListener('page-undo:command', on) }
    },
    native: direction => { ipcRenderer.send('page-undo:native', direction) },
  },
  nav: {
    takeAsk: () => ipcRenderer.invoke('nav:take-ask'),
    onAsk: (cb) => { const fn = () => cb(); ipcRenderer.on('nav:ask', fn); return () => { ipcRenderer.off('nav:ask', fn) } },
    go: (r) => { ipcRenderer.send('nav:go', r) },
    current: () => ipcRenderer.invoke('nav:current'),
    onGo: (cb) => {
      const on = (_e: unknown, r: string, resumeRequested?: boolean) => cb(r, resumeRequested)
      ipcRenderer.on('nav:go', on)
      return () => { ipcRenderer.removeListener('nav:go', on) }
    },
  },
  remoteLlm: {
    get: () => ipcRenderer.invoke('remote-llm:get'),
    set: (patch) => ipcRenderer.invoke('remote-llm:set', patch),
    status: () => ipcRenderer.invoke('remote-llm:status'),
    onStatus: (cb) => {
      const on = (_e: unknown, status: import('../shared/remoteLlm').RemoteLlmStatus) => cb(status)
      ipcRenderer.on('remote-llm:status', on)
      return () => { ipcRenderer.removeListener('remote-llm:status', on) }
    },
    test: (override) => ipcRenderer.invoke('remote-llm:test', override),
    listColabAccounts: () => ipcRenderer.invoke('remote-llm:colab-accounts'),
    allocateColab: (forceNew) => ipcRenderer.invoke('remote-llm:colab-allocate', forceNew),
    stopColab: (opts) => ipcRenderer.invoke('remote-llm:colab-stop', opts),
  },
}
ipcRenderer.on('window:fullscreen', (_event, fullscreen: boolean) => {
  document.documentElement.toggleAttribute('data-fullscreen', fullscreen === true)
})
// A renderer reload drops its page history even when React cannot run effect cleanup.
ipcRenderer.send('page-undo:active', false)
contextBridge.exposeInMainWorld('yogurt', api)
