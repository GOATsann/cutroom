import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { AgentRequest, CutroomBridge, MenuAction } from '../shared/api';
import type { ExportProgress } from '../shared/export';
import type { ChatEvent } from '../shared/chat';

const bridge: CutroomBridge = {
  platform: process.platform,
  importViaDialog: () => ipcRenderer.invoke('media:importDialog'),
  importDropped: (files) => {
    // Only files that really came from the desktop have a path; anything built in the page gets ''.
    const paths: string[] = [];
    for (const f of Array.from(files ?? []).slice(0, 500)) {
      try {
        const p = webUtils.getPathForFile(f);
        if (typeof p === 'string' && p.length > 0) paths.push(p);
      } catch {
        // Not a File object: ignore.
      }
    }
    return ipcRenderer.invoke('media:importDropped', paths);
  },
  waveform: (path) => ipcRenderer.invoke('media:waveform', String(path).slice(0, 4096)),
  audioKit: {
    speech: (path) => ipcRenderer.invoke('audio:speech', String(path).slice(0, 4096)),
    beats: (path) => ipcRenderer.invoke('audio:beats', String(path).slice(0, 4096)),
    soundStarts: (paths) => ipcRenderer.invoke('audio:soundStarts', (Array.isArray(paths) ? paths : []).slice(0, 64).map((p) => String(p).slice(0, 4096))),
    enhanced: (path) => ipcRenderer.invoke('audio:enhanced', String(path).slice(0, 4096)),
    sfxFile: (name) => ipcRenderer.invoke('audio:sfxFile', String(name).slice(0, 64)),
    addSoundEffect: (name) => ipcRenderer.invoke('audio:addSoundEffect', String(name).slice(0, 64)),
  },
  reverseProxy: (path, inFrame, outFrame, fps) => ipcRenderer.invoke('media:reverseProxy', String(path).slice(0, 4096), inFrame, outFrame, fps),
  releaseReverseProxy: (path, inFrame, outFrame, fps) => ipcRenderer.invoke('media:releaseReverseProxy', String(path).slice(0, 4096), inFrame, outFrame, fps),
  retimeProxy: (path, timing, fps, sound, picture, soundPath) => ipcRenderer.invoke('media:retimeProxy', String(path).slice(0, 4096), timing, fps, sound, picture, soundPath ? String(soundPath).slice(0, 4096) : null),
  releaseRetimeProxy: (path, timing, fps, sound, picture, soundPath) => ipcRenderer.invoke('media:releaseRetimeProxy', String(path).slice(0, 4096), timing, fps, sound, picture, soundPath ? String(soundPath).slice(0, 4096) : null),
  sdrPreviews: (paths) => ipcRenderer.invoke('media:sdrPreviews', (Array.isArray(paths) ? paths : []).slice(0, 512).map((p) => String(p).slice(0, 4096))),
  retrySdrPreviews: () => ipcRenderer.invoke('media:retrySdrPreviews'),
  onSdrPreviews: (listener) => {
    const handler = (_event: unknown, u: unknown) => listener(u as Parameters<typeof listener>[0]);
    ipcRenderer.on('media:sdrPreviews', handler);
    return () => ipcRenderer.removeListener('media:sdrPreviews', handler);
  },
  saveProject: (token, file) => ipcRenderer.invoke('project:save', String(token).slice(0, 100), file),
  saveCopy: (file) => ipcRenderer.invoke('project:saveCopy', file),
  saveElsewhere: (token, file) => ipcRenderer.invoke('project:saveElsewhere', String(token).slice(0, 100), file),
  freeProjectName: (name) => ipcRenderer.invoke('project:freeName', String(name).slice(0, 400)),
  saveDraft: (token, draft) => ipcRenderer.invoke('project:draft', String(token).slice(0, 100), draft ? { clipId: String(draft.clipId).slice(0, 100), text: String(draft.text).slice(0, 20_000), ...(draft.timeline ? { timeline: String(draft.timeline).slice(0, 128) } : {}) } : null),
  pickProject: (pending) => ipcRenderer.invoke('project:pick', pending === true),
  openProject: (ticket) => ipcRenderer.invoke('project:open', String(ticket).slice(0, 100)),
  switchProject: (id) => ipcRenderer.invoke('project:switch', String(id).slice(0, 100)),
  cancelOpen: (id) => ipcRenderer.invoke('project:cancelOpen', String(id).slice(0, 100)),
  cancelPendingOpen: () => ipcRenderer.send('project:cancelPending'),
  newProject: () => ipcRenderer.invoke('project:new'),
  startProject: () => ipcRenderer.invoke('project:start'),
  // Home: rows are named by the ids the list gave; the page never sends a path.
  home: {
    list: () => ipcRenderer.invoke('home:list'),
    thumb: (id) => ipcRenderer.invoke('home:thumb', String(id).slice(0, 64)),
    open: (id) => ipcRenderer.invoke('home:open', String(id).slice(0, 64)),
    rename: (id, name) => ipcRenderer.invoke('home:rename', String(id).slice(0, 64), String(name).slice(0, 400)),
    duplicate: (id) => ipcRenderer.invoke('home:duplicate', String(id).slice(0, 64)),
    reveal: (id) => ipcRenderer.invoke('home:reveal', String(id).slice(0, 64)),
    trash: (id) => ipcRenderer.invoke('home:trash', String(id).slice(0, 64)),
    untrash: (token) => ipcRenderer.invoke('home:untrash', String(token).slice(0, 64)),
    leave: () => ipcRenderer.invoke('home:leave'),
  },
  setTitle: (title) => ipcRenderer.send('window:title', String(title).slice(0, 300)),
  setDirty: (dirty) => ipcRenderer.send('window:dirty', dirty === true),
  closeWindow: () => ipcRenderer.send('window:close'),
  closeUnsaved: (reason) => ipcRenderer.invoke('window:closeUnsaved', String(reason).slice(0, 2000)),
  copyText: (text) => ipcRenderer.send('clipboard:writeText', String(text).slice(0, 20)),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  changeSettings: (change) => ipcRenderer.invoke('settings:change', change),
  onSettingsChanged: (listener) => {
    const handler = () => listener();
    ipcRenderer.on('settings:changed', handler);
    return () => ipcRenderer.removeListener('settings:changed', handler);
  },
  templates: {
    list: () => ipcRenderer.invoke('templates:list'),
    newProject: (id) => ipcRenderer.invoke('templates:newProject', String(id).slice(0, 200)),
    make: (projectPath) => ipcRenderer.invoke('templates:make', String(projectPath).slice(0, 4096)),
    open: (id) => ipcRenderer.invoke('templates:open', String(id).slice(0, 200)),
    rename: (id, name) => ipcRenderer.invoke('templates:rename', String(id).slice(0, 200), String(name).slice(0, 200)),
    remove: (id) => ipcRenderer.invoke('templates:remove', String(id).slice(0, 200)),
    exportFile: (id) => ipcRenderer.invoke('templates:export', String(id).slice(0, 200)),
    importFile: () => ipcRenderer.invoke('templates:import'),
  },
  importFontFile: () => ipcRenderer.invoke('settings:importFont'),
  fontData: (id) => ipcRenderer.invoke('settings:fontData', id),
  projectsFolder: () => ipcRenderer.invoke('settings:projectsFolder'),
  chooseProjectsFolder: () => ipcRenderer.invoke('settings:chooseProjectsFolder'),
  resetProjectsFolder: () => ipcRenderer.invoke('settings:resetProjectsFolder'),
  trustCount: () => ipcRenderer.invoke('trust:count'),
  forgetTrust: () => ipcRenderer.invoke('trust:forget'),
  exportVideo: (file, options, texts, target) => ipcRenderer.invoke('export:start', file, options, texts, target),
  chooseExportFolder: () => ipcRenderer.invoke('export:chooseFolder'),
  cancelExport: (id) => ipcRenderer.invoke('export:cancel', id),
  tasks: () => ipcRenderer.invoke('tasks:list'),
  onTasks: (listener) => {
    const handler = (_event: unknown, list: unknown) => listener(Array.isArray(list) ? (list as Parameters<typeof listener>[0]) : []);
    ipcRenderer.on('tasks:update', handler);
    return () => ipcRenderer.removeListener('tasks:update', handler);
  },
  openLicenses: () => ipcRenderer.invoke('app:openLicenses'),
  // The update check: the page answers the notice; the main process holds the links.
  updates: {
    get: () => ipcRenderer.invoke('updates:get'),
    checkNow: () => ipcRenderer.invoke('updates:checkNow'),
    skip: () => ipcRenderer.invoke('updates:skip'),
    seen: () => ipcRenderer.invoke('updates:seen'),
    open: (kind) => ipcRenderer.invoke('updates:open', kind === 'download' ? 'download' : 'notes'),
    onView: (listener) => {
      const handler = (_event: unknown, view: unknown) => listener(view as Parameters<typeof listener>[0]);
      ipcRenderer.on('updates:view', handler);
      return () => ipcRenderer.removeListener('updates:view', handler);
    },
  },
  wantCutouts: (asks) => ipcRenderer.invoke('cutout:want', Array.isArray(asks) ? asks.slice(0, 500).map((a) => ({ path: String(a.path).slice(0, 4096), from: a.from, to: a.to, fps: a.fps, ...(a.still ? { still: true } : {}) })) : []),
  onCutoutStates: (listener) => {
    const handler = (_event: unknown, list: unknown) => listener(Array.isArray(list) ? (list as Parameters<typeof listener>[0]) : []);
    ipcRenderer.on('cutout:states', handler);
    return () => ipcRenderer.removeListener('cutout:states', handler);
  },
  subjectFaces: (asks, waitMs) =>
    ipcRenderer.invoke('subject:faces', Array.isArray(asks) ? asks.slice(0, 24).map((a) => ({ key: String(a.key).slice(0, 5000), path: String(a.path).slice(0, 4096), still: a.still === true, seconds: Number(a.seconds), width: Number(a.width), height: Number(a.height) })) : [], Number(waitMs) || 0),
  cutSound: (asks, waitMs) =>
    ipcRenderer.invoke('media:cutSound', Array.isArray(asks) ? asks.slice(0, 64).map((a) => ({ key: String(a.key).slice(0, 5000), path: String(a.path).slice(0, 4096), from: Number(a.from), seconds: Number(a.seconds) })) : [], Number(waitMs) || 0),
  cancelTask: (id) => ipcRenderer.invoke('tasks:cancel', String(id).slice(0, 64)),
  retryTask: (id) => ipcRenderer.invoke('tasks:retry', String(id).slice(0, 64)),
  dismissTask: (id) => ipcRenderer.invoke('tasks:dismiss', String(id).slice(0, 64)),
  renderAnimation: (id) => ipcRenderer.invoke('animation:render', String(id).slice(0, 128)),
  cancelAnimation: (id) => ipcRenderer.invoke('animation:cancel', String(id).slice(0, 128)),
  renderAnimationOn: (id, machine) => ipcRenderer.invoke('animation:renderOn', String(id).slice(0, 128), machine === null ? null : String(machine).slice(0, 64)),
  machines: {
    get: () => ipcRenderer.invoke('machines:get'),
    refresh: () => ipcRenderer.invoke('machines:refresh'),
    add: (form) => ipcRenderer.invoke('machines:add', { name: String(form?.name ?? '').slice(0, 200), host: String(form?.host ?? '').slice(0, 300), user: String(form?.user ?? '').slice(0, 100), port: Number(form?.port ?? 22), preRun: String(form?.preRun ?? '').slice(0, 600) }),
    remove: (id) => ipcRenderer.invoke('machines:remove', String(id).slice(0, 64)),
    test: (id) => ipcRenderer.invoke('machines:test', String(id).slice(0, 64)),
    setOrder: (type, ids) => ipcRenderer.invoke('machines:order', String(type).slice(0, 32), (Array.isArray(ids) ? ids : []).slice(0, 32).map((x) => String(x).slice(0, 64))),
    setSkipBusy: (on) => ipcRenderer.invoke('machines:skipBusy', on === true),
    setPreRun: (id, cmd) => ipcRenderer.invoke('machines:preRun', String(id).slice(0, 64), String(cmd).slice(0, 600)),
    setLocalPreRun: (cmd) => ipcRenderer.invoke('machines:localPreRun', String(cmd).slice(0, 600)),
    setPreRunFor: (id, type, cmd) => ipcRenderer.invoke('machines:preRunFor', String(id).slice(0, 64), String(type).slice(0, 32), String(cmd).slice(0, 600)),
    acceptOffer: (id) => ipcRenderer.invoke('machines:acceptOffer', String(id).slice(0, 64)),
    dismissOffer: () => ipcRenderer.invoke('machines:dismissOffer'),
    onChanged: (listener) => {
      const handler = (_event: unknown, v: unknown) => listener(v as Parameters<typeof listener>[0]);
      ipcRenderer.on('machines:changed', handler);
      return () => ipcRenderer.removeListener('machines:changed', handler);
    },
  },
  currentExport: () => ipcRenderer.invoke('export:current'),
  openExport: (path, how) => ipcRenderer.invoke('export:open', String(path).slice(0, 4096), how === 'reveal' ? 'reveal' : 'open'),
  onExportProgress: (listener) => {
    const handler = (_event: unknown, p: ExportProgress) => listener(p);
    ipcRenderer.on('export:progress', handler);
    return () => ipcRenderer.removeListener('export:progress', handler);
  },
  onAgentRequest: (listener) => {
    const handler = (_event: unknown, r: AgentRequest) => listener(r);
    ipcRenderer.on('agent:request', handler);
    return () => ipcRenderer.removeListener('agent:request', handler);
  },
  replyAgent: (id, reply) => ipcRenderer.invoke('agent:reply', id, reply),
  agentConnection: () => ipcRenderer.invoke('agent:connection'),
  agentCopy: (what) => ipcRenderer.invoke('agent:copy', what === 'url' || what === 'command' ? what : 'token'),
  agentNewToken: () => ipcRenderer.invoke('agent:newToken'),
  agentsList: () => ipcRenderer.invoke('agents:list'),
  skillsList: () => ipcRenderer.invoke('skills:list'),
  agentsCreate: (name, client) => ipcRenderer.invoke('agents:create', String(name).slice(0, 200), String(client).slice(0, 20)),
  agentsRename: (id, name) => ipcRenderer.invoke('agents:rename', String(id).slice(0, 40), String(name).slice(0, 200)),
  agentsRevoke: (id) => ipcRenderer.invoke('agents:revoke', String(id).slice(0, 40)),
  agentsReveal: (id) => ipcRenderer.invoke('agents:reveal', String(id).slice(0, 40)),
  agentsCopy: (id, client, what) => ipcRenderer.invoke('agents:copy', String(id).slice(0, 40), String(client).slice(0, 20), what === 'key' ? 'key' : what === 'stdio' ? 'stdio' : 'snippet'),
  chatSetup: () => ipcRenderer.invoke('chat:setup'),
  chatKeySave: (key) => ipcRenderer.invoke('chat:keySave', String(key).slice(0, 600)),
  chatKeyRemove: () => ipcRenderer.invoke('chat:keyRemove'),
  chatSend: (text, mode, attachments) => ipcRenderer.invoke('chat:send', String(text).slice(0, 20_000), mode === 'plan' ? 'plan' : 'normal', Array.isArray(attachments) ? attachments.slice(0, 5).map((a) => String(a).slice(0, 40)) : []),
  attachPick: () => ipcRenderer.invoke('attach:pick'),
  attachDropped: (files) => {
    // Only files that really came from the desktop have a path; anything built in the page gets ''.
    const paths: string[] = [];
    for (const f of Array.from(files ?? []).slice(0, 5)) {
      try {
        const p = webUtils.getPathForFile(f);
        if (typeof p === 'string' && p.length > 0) paths.push(p);
      } catch {
        // Not a File object: ignore.
      }
    }
    return ipcRenderer.invoke('attach:dropped', paths);
  },
  attachMedia: (path, name) => ipcRenderer.invoke('attach:media', String(path).slice(0, 4096), String(name).slice(0, 200)),
  attachPaste: (bytes) => ipcRenderer.invoke('attach:paste', bytes instanceof Uint8Array ? bytes.slice(0, 20 * 1024 * 1024 + 1) : null),
  attachRemove: (id) => ipcRenderer.invoke('attach:remove', String(id).slice(0, 40)),
  chatStop: () => ipcRenderer.invoke('chat:stop'),
  chatNew: () => ipcRenderer.invoke('chat:new'),
  chatSessions: () => ipcRenderer.invoke('chat:sessions'),
  chatResume: (id) => ipcRenderer.invoke('chat:resume', String(id).slice(0, 100)),
  chatRename: (id, name) => ipcRenderer.invoke('chat:rename', String(id).slice(0, 100), String(name).slice(0, 200)),
  chatCopyResume: () => ipcRenderer.invoke('chat:copyResume'),
  chatMode: () => ipcRenderer.invoke('chat:mode'),
  chatSetMode: (mode) => ipcRenderer.invoke('chat:setMode', String(mode).slice(0, 40)),
  chatApprove: (id, choice) => ipcRenderer.invoke('chat:approve', String(id).slice(0, 40), choice === 'once' || choice === 'always' ? choice : 'deny'),
  chatSetAccess: (level) => ipcRenderer.invoke('chat:setAccess', level === 'full' ? 'full' : 'web'),
  chatSetDefaultMode: (mode) => ipcRenderer.invoke('chat:setDefaultMode', String(mode).slice(0, 40)),
  chatModels: () => ipcRenderer.invoke('chat:models'),
  mediaCredits: () => ipcRenderer.invoke('media:credits'),
  onChatEvent: (listener) => {
    const handler = (_event: unknown, e: ChatEvent) => listener(e);
    ipcRenderer.on('chat:event', handler);
    return () => ipcRenderer.removeListener('chat:event', handler);
  },
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', String(url).slice(0, 4096)),
  feedbackOpen: (report) => ipcRenderer.invoke('feedback:open', report),
  feedbackCopy: (report) => ipcRenderer.invoke('feedback:copy', report),
  thumbnails: (path, interval) => ipcRenderer.invoke('media:thumbnails', String(path).slice(0, 4096), Number(interval)),
  releaseThumbnails: (path, interval) => ipcRenderer.invoke('media:releaseThumbnails', String(path).slice(0, 4096), Number(interval)),
  sttStatus: () => ipcRenderer.invoke('stt:status'),
  sttPrepare: () => ipcRenderer.invoke('stt:prepare'),
  onSttStatus: (listener) => {
    const handler = (_event: unknown, s: Parameters<typeof listener>[0]) => listener(s);
    ipcRenderer.on('stt:status', handler);
    return () => ipcRenderer.removeListener('stt:status', handler);
  },
  sttTranscribe: (job, path, from, to, language, keywords) => ipcRenderer.invoke('stt:transcribe', String(job).slice(0, 64), String(path).slice(0, 4096), Number(from), Number(to), String(language).slice(0, 16), String(keywords).slice(0, 400)),
  sttCancel: (job) => ipcRenderer.invoke('stt:cancel', String(job).slice(0, 64)),
  onSttProgress: (listener) => {
    const handler = (_event: unknown, p: Parameters<typeof listener>[0]) => listener(p);
    ipcRenderer.on('stt:progress', handler);
    return () => ipcRenderer.removeListener('stt:progress', handler);
  },
  captionAi: (words, rules, language) => ipcRenderer.invoke('captions:ai', Array.isArray(words) ? words.slice(0, 300_000).map((w) => String(w).slice(0, 120)) : [], { latin: rules?.latin === true, acronyms: rules?.acronyms === true }, String(language).slice(0, 16)),
  onMenu: (listener) => {
    const handler = (_event: unknown, action: MenuAction) => listener(action);
    ipcRenderer.on('menu', handler);
    // The page listens now: the main process may hand it a project opened by double-click.
    ipcRenderer.send('menu:ready');
    return () => ipcRenderer.removeListener('menu', handler);
  },
  setVideoFullScreen: (on) => ipcRenderer.invoke('window:videoFullScreen', Boolean(on)),
  onWindowState: (listener) => {
    const handler = (_event: unknown, state: { fullScreen: boolean; colorSpace?: string }) => listener({ fullScreen: Boolean(state?.fullScreen), colorSpace: String(state?.colorSpace ?? '').slice(0, 400) });
    ipcRenderer.on('window-state', handler);
    ipcRenderer.send('window-state:ready');
    return () => ipcRenderer.removeListener('window-state', handler);
  },
};

contextBridge.exposeInMainWorld('cutroom', bridge);
