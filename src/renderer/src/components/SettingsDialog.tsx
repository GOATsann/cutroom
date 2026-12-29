/**
 * Settings: a window with a left list of sections, like the system's own settings.
 * Each section has a title, one line, then groups of rows: the label in a column of its own, the
 * control, and help under the control. Arrow keys move through the sections, a search box filters
 * every setting by name and jumps to it, and the last section stays open for the session. Other places
 * open it at a spot (a deep link: the chat's "Change access…" opens Agents at Access).
 */
import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { CHAT_MODES, type ChatMode } from '../../../shared/chat';
import { Bookmark, Captions, Check, FileText, FileUp, FolderOpen, Keyboard, Plug, Search, Server, ShieldCheck, ShieldOff, SlidersHorizontal, X } from 'lucide-react';
import { PresetsSection } from './Presets';
import { RenderMachinesSection } from './RenderMachines';
import { Group, Row } from './SettingsRows';
import type { AgentConnection, AgentKeyList, SttStatusMessage } from '../../../shared/api';
import type { SkillRow } from '../../../shared/skills';
import type { CaptionModel, Settings, ThemePref } from '../../../shared/settings';
import { isSafeFamily, type ChatModel } from '../../../shared/settings';
import { modelOptions, useChatModels } from '../chatModels';
import { Marked } from '../marks';
import { AUTO, CHAT_ACCESS, CLAUDE_KEY, LICENSES_TEXT, MACHINES, PROXIES, SETTINGS, SHORTCUTS_GUIDE, TEMPLATES, UPDATES, type SettingsSection, type SettingsTarget } from '../strings';
import { UpdatesSettingRow } from './Updates';
import { ApiKeyField } from './ApiKeyField';
import { setupLine } from './AutoCaptionsSheet';
import { Button, Segmented, Select, useDismiss, type Icon } from './ui';

interface Props {
  settings: Settings;
  onChange(change: { theme?: ThemePref; uiFont?: Settings['uiFont']; chat?: Settings['chat']; captions?: Settings['captions']; updates?: Settings['updates']; skills?: Settings['skills'] }): Promise<void>;
  onImportFont(): Promise<unknown>;
  /** Forget all remembered trust and stop the open project's media. */
  onForgetTrust(): Promise<void>;
  onClose(): void;
  /** Rename or delete saved presets. */
  onPresetChange?(change: Partial<Settings>): void;
  /** Open the Agents page (one key per agent, setup steps). */
  onOpenAgents?(): void;
  /** Open the read-only list of keyboard shortcuts. */
  onOpenShortcuts?(): void;
  /** The chat's access (All files and tools asks a native question first). */
  onAccess?(level: 'web' | 'full'): Promise<void>;
  /** The mode new chats start in (Bypass permissions asks its native warning first). */
  onDefaultMode?(mode: ChatMode): Promise<void>;
  /** Where to open (a deep link); left out: the section open last this session. */
  initial?: SettingsTarget;
}

/** The sections, in the order the list shows them. */
export const SETTINGS_SECTIONS: readonly SettingsSection[] = ['general', 'projects', 'captions', 'machines', 'agents', 'presets', 'privacy', 'licenses'];
const ICONS: Record<SettingsSection, Icon> = {
  general: SlidersHorizontal,
  projects: FolderOpen,
  captions: Captions,
  machines: Server,
  agents: Plug,
  presets: Bookmark,
  privacy: ShieldCheck,
  licenses: FileText,
};

/** What the search box finds: a row's name (and a few other words for it), and where it is. */
const SEARCH: { row: string; section: SettingsSection; label: string; also?: string }[] = [
  { row: 'theme', section: 'general', label: SETTINGS.theme, also: 'appearance dark light' },
  { row: 'font', section: 'general', label: SETTINGS.font, also: 'inter typeface' },
  { row: 'font-installed', section: 'general', label: SETTINGS.fontInstalled, also: 'interface font' },
  { row: 'font-file', section: 'general', label: SETTINGS.fontFile, also: 'interface font ttf otf woff' },
  { row: 'shortcuts', section: 'general', label: SHORTCUTS_GUIDE.open, also: 'keys keyboard' },
  { row: 'updates', section: 'general', label: UPDATES.row, also: 'new version release privacy' },
  { row: 'save-folder', section: 'projects', label: SETTINGS.saveFolder, also: 'new projects location folder' },
  { row: 'proxies', section: 'projects', label: PROXIES.label, also: 'hdr preview copies' },
  { row: 'speech-to-text', section: 'captions', label: AUTO.model, also: 'auto captions model small best transcribe' },
  { row: 'machines', section: 'machines', label: MACHINES.machines, also: 'add machine ssh gpu graphics card dev pc server remote test' },
  { row: 'machine-order', section: 'machines', label: MACHINES.order, also: 'animations remove background export auto captions first' },
  { row: 'skip-busy', section: 'machines', label: MACHINES.busy, also: 'skip' },
  { row: 'local-prerun', section: 'machines', label: MACHINES.localPreRunLabel, also: 'this computer command lock gpu' },
  { row: 'api-key', section: 'agents', label: CLAUDE_KEY.label, also: 'claude chat console set up setup' },
  { row: 'model', section: 'agents', label: CHAT_ACCESS.model, also: 'claude chat opus sonnet haiku fable' },
  { row: 'access', section: 'agents', label: CHAT_ACCESS.access, also: 'claude chat all files and tools' },
  { row: 'permission-mode', section: 'agents', label: SETTINGS.permissionMode, also: 'claude chat plan auto' },
  { row: 'connection', section: 'agents', label: SETTINGS.connection, also: 'outside agents address claude code codex cursor' },
  { row: 'keys', section: 'agents', label: SETTINGS.keys, also: 'outside agents page token' },
  { row: 'skills', section: 'agents', label: SETTINGS.skills, also: 'claude chat outside agents know-how guide' },
  { row: 'presets', section: 'presets', label: TEMPLATES.presetsTitle, also: 'text styles text animations export settings' },
  { row: 'trusted', section: 'privacy', label: SETTINGS.trusted, also: 'privacy trust' },
  { row: 'forget', section: 'privacy', label: SETTINGS.forget, also: 'privacy trust' },
  { row: 'licenses', section: 'licenses', label: LICENSES_TEXT.label, also: 'open source' },
];

/** The search's matches: every word typed is in the row's name, its section's name or its other words. */
export function searchSettings(query: string): typeof SEARCH {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return SEARCH.filter((e) => {
    const hay = `${e.label} ${SETTINGS.nav[e.section].label} ${e.also ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** The section open last, for this session (Settings opens there again). */
let lastSection: SettingsSection = 'general';

/**
 * Is a font installed? Text drawn in "Name, monospace" and "Name, serif" only
 * matches the plain fallbacks when the font is missing.
 */
export function isFontInstalled(family: string): boolean {
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return false;
  const sample = 'mmmmmmmmmmlli1WQ@#';
  return ['monospace', 'serif', 'sans-serif'].some((fallback) => {
    ctx.font = `72px ${fallback}`;
    const base = ctx.measureText(sample).width;
    ctx.font = `72px "${family}", ${fallback}`;
    return ctx.measureText(sample).width !== base;
  });
}

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']*': /, '').replace(/^(\w*Error): /, '');
}

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select, textarea, [tabindex]:not([tabindex="-1"])';

export function SettingsDialog({ settings, onChange, onImportFont, onForgetTrust, onClose, onOpenAgents, onOpenShortcuts, onPresetChange, onAccess, onDefaultMode, initial }: Props) {
  const [section, setSectionState] = useState<SettingsSection>(initial?.section ?? lastSection);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [confirmForget, setConfirmForget] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  /** A row to bring into view once its section shows (a deep link or a search pick). */
  const [jump, setJump] = useState<{ row: string; focus: boolean } | null>(initial?.row ? { row: initial.row, focus: true } : null);
  const ref = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const tabs = useRef<Partial<Record<SettingsSection, HTMLButtonElement | null>>>({});
  const results = useMemo(() => searchSettings(query), [query]);

  const setSection = (s: SettingsSection) => {
    lastSection = s;
    setSectionState(s);
    setConfirmForget(false);
  };
  useEffect(() => {
    lastSection = section;
  }, [section]);

  // Escape: a confirm step or a search goes back first, then Settings closes.
  useDismiss(ref, onClose, {
    outsideClick: false,
    back: () => {
      if (confirmForget) {
        setConfirmForget(false);
        return true;
      }
      if (query) {
        setQuery('');
        searchRef.current?.focus();
        return true;
      }
      return false;
    },
  });

  // Focus the open section's name when Settings opens (unless a deep link focuses its row), and give focus back on close.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    if (!initial?.row) tabs.current[section]?.focus();
    return () => {
      if (before && document.contains(before)) before.focus({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A new section starts at its top.
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    setScrolled(false);
  }, [section]);

  // Bring the picked row into view, flash it, and (for a deep link or a search pick) focus its first control.
  // A section that loads its rows a moment later (Render machines asks the main process first) is
  // watched until the row shows.
  useEffect(() => {
    const body = bodyRef.current;
    if (!jump || !body) return;
    const go = (): boolean => {
      const el = body.querySelector<HTMLElement>(`#set-row-${jump.row}`);
      if (!el) return false;
      el.scrollIntoView({ block: 'center' });
      el.classList.remove('flash');
      void el.offsetWidth;
      el.classList.add('flash');
      if (jump.focus) el.querySelector<HTMLElement>(`.set-control :is(${FOCUSABLE})`)?.focus({ preventScroll: true });
      setJump(null);
      return true;
    };
    if (go()) return;
    const watch = new MutationObserver(() => {
      if (go()) watch.disconnect();
    });
    watch.observe(body, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [jump, section]);

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const pick = (e: (typeof SEARCH)[number]) => {
    setQuery('');
    setSection(e.section);
    setJump({ row: e.row, focus: true });
  };

  const navKey = (e: React.KeyboardEvent) => {
    const i = SETTINGS_SECTIONS.indexOf(section);
    const to = e.key === 'ArrowDown' ? i + 1 : e.key === 'ArrowUp' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? SETTINGS_SECTIONS.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    e.stopPropagation();
    const next = SETTINGS_SECTIONS[(to + SETTINGS_SECTIONS.length) % SETTINGS_SECTIONS.length];
    setSection(next);
    tabs.current[next]?.focus();
  };

  const resultKey = (e: React.KeyboardEvent<HTMLElement>) => {
    const list = [...(ref.current?.querySelectorAll<HTMLElement>('.settings-result') ?? [])];
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const next = e.key === 'ArrowDown' ? i + 1 : i - 1;
      if (next < 0) searchRef.current?.focus();
      else list[Math.min(next, list.length - 1)]?.focus();
    }
  };

  // Tab stays inside Settings while it is open.
  const trapTab = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab' || !ref.current) return;
    const all = [...ref.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null);
    if (!all.length) return;
    const first = all[0];
    const last = all[all.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  const nav = SETTINGS.nav[section];
  return createPortal(
    <div className="dialog-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog settings-win" role="dialog" aria-modal="true" aria-labelledby="settings-title" ref={ref} tabIndex={-1} data-testid="settings-dialog" data-section={section} onKeyDown={trapTab}>
        <nav className="settings-nav" aria-label={SETTINGS.sections}>
          <h2 className="settings-title" id="settings-title">
            {SETTINGS.title}
          </h2>
          <div className="settings-search">
            <Search size={14} strokeWidth={1.75} aria-hidden />
            <input
              ref={searchRef}
              className="input"
              type="search"
              placeholder={SETTINGS.searchPlaceholder}
              aria-label={SETTINGS.search}
              aria-controls="settings-results"
              value={query}
              data-testid="settings-search"
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && results[0]) {
                  e.preventDefault();
                  pick(results[0]);
                } else if (e.key === 'ArrowDown' && results.length) {
                  e.preventDefault();
                  e.stopPropagation();
                  ref.current?.querySelector<HTMLElement>('.settings-result')?.focus();
                }
              }}
            />
          </div>
          {query ? (
            <div className="settings-results" id="settings-results" role="list" aria-label={SETTINGS.results} data-testid="settings-results">
              {results.length === 0 && <p className="settings-empty">{SETTINGS.noResults}</p>}
              {results.map((r) => (
                <div role="listitem" key={r.row}>
                  <button type="button" className="settings-result" data-testid="settings-result" data-row={r.row} onClick={() => pick(r)} onKeyDown={resultKey}>
                    <span className="ellipsis">{r.label}</span>
                    <span className="settings-result-where ellipsis">{SETTINGS.nav[r.section].label}</span>
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="settings-tabs" role="tablist" aria-orientation="vertical" aria-label={SETTINGS.sections} onKeyDown={navKey}>
              {SETTINGS_SECTIONS.map((s) => {
                const IconCmp = ICONS[s];
                const on = s === section;
                return (
                  <button
                    key={s}
                    ref={(el) => {
                      tabs.current[s] = el;
                    }}
                    type="button"
                    role="tab"
                    id={`settings-tab-${s}`}
                    aria-selected={on}
                    aria-controls="settings-panel"
                    tabIndex={on ? 0 : -1}
                    className="settings-tab"
                    data-testid={`settings-nav-${s}`}
                    onClick={() => setSection(s)}
                  >
                    <IconCmp size={16} strokeWidth={1.75} aria-hidden />
                    <span className="ellipsis">{SETTINGS.nav[s].label}</span>
                  </button>
                );
              })}
            </div>
          )}
        </nav>

        <div className="settings-main">
          <header className={`settings-head${scrolled ? ' scrolled' : ''}`}>
            <div className="grow">
              <h2 className="settings-section-title" data-testid="settings-section-title">
                {nav.label}
              </h2>
              <p className="settings-section-line">{nav.line}</p>
            </div>
            <Button icon={X} label={SETTINGS.close} shortcut="Escape" onClick={onClose} testId="settings-close" />
          </header>
          <div
            className="settings-body"
            id="settings-panel"
            role="tabpanel"
            aria-labelledby={`settings-tab-${section}`}
            ref={bodyRef}
            data-testid={`settings-panel-${section}`}
            onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
          >
            {section === 'general' && <GeneralSection settings={settings} run={run} onChange={onChange} onImportFont={onImportFont} onOpenShortcuts={onOpenShortcuts} error={error} />}
            {section === 'projects' && <ProjectsSection />}
            {section === 'captions' && <CaptionsSection model={settings.captions.model} onModel={(model) => void run(() => onChange({ captions: { model } }))} />}
            {section === 'machines' && <RenderMachinesSection />}
            {section === 'agents' && <AgentsSection settings={settings} run={run} onChange={onChange} onAccess={onAccess} onDefaultMode={onDefaultMode} onOpenAgents={onOpenAgents} error={error} />}
            {section === 'presets' && (onPresetChange ? <PresetsSection settings={settings} onChange={onPresetChange} /> : null)}
            {section === 'privacy' && <PrivacySection onForget={onForgetTrust} confirm={confirmForget} setConfirm={setConfirmForget} />}
            {section === 'licenses' && (
              <Group testId="licenses-section">
                <Row id="licenses" label={SETTINGS.licensesRow} help={LICENSES_TEXT.hint}>
                  <Button variant="secondary" icon={FileText} onClick={() => void window.cutroom?.openLicenses?.()} testId="settings-open-licenses">
                    {LICENSES_TEXT.open}
                  </Button>
                </Row>
              </Group>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

type Run = (fn: () => Promise<unknown>) => Promise<void>;

function GeneralSection({ settings, run, onChange, onImportFont, onOpenShortcuts, error }: { settings: Settings; run: Run; onChange: Props['onChange']; onImportFont: Props['onImportFont']; onOpenShortcuts?(): void; error: string | null }) {
  const [family, setFamily] = useState(settings.uiFont.kind === 'installed' ? settings.uiFont.family : '');
  const trimmed = family.trim();
  const valid = isSafeFamily(trimmed);
  const installed = valid && isFontInstalled(trimmed);
  const font = settings.uiFont;
  return (
    <>
      <Group title={SETTINGS.appearance}>
        <Row id="theme" label={SETTINGS.theme} help={SETTINGS.themeHelp}>
          <Segmented<ThemePref>
            label={SETTINGS.theme}
            value={settings.theme}
            onChange={(theme) => void run(() => onChange({ theme }))}
            options={[
              { value: 'system', label: SETTINGS.themeSystem, testId: 'theme-system' },
              { value: 'dark', label: SETTINGS.themeDark, testId: 'theme-dark' },
              { value: 'light', label: SETTINGS.themeLight, testId: 'theme-light' },
            ]}
          />
        </Row>
        <Row id="font" label={SETTINGS.font}>
          <div className="choice-list set-wide" role="radiogroup" aria-label={SETTINGS.font}>
            <button type="button" role="radio" aria-checked={font.kind === 'inter'} className="choice" data-testid="font-inter" onClick={() => void run(() => onChange({ uiFont: { kind: 'inter' } }))}>
              <span className="choice-check">{font.kind === 'inter' && <Check size={14} aria-hidden />}</span>
              <span className="grow">Inter</span>
              <span className="fg3">{SETTINGS.fontDefault}</span>
            </button>
            {settings.fontFiles.map((f) => (
              <button
                key={f.id}
                type="button"
                role="radio"
                aria-checked={font.kind === 'file' && font.id === f.id}
                className="choice"
                data-testid="font-file-choice"
                onClick={() => void run(() => onChange({ uiFont: { kind: 'file', id: f.id } }))}
              >
                <span className="choice-check">{font.kind === 'file' && font.id === f.id && <Check size={14} aria-hidden />}</span>
                <span className="grow">{f.family}</span>
                <span className="fg3 ellipsis">{f.fileName}</span>
              </button>
            ))}
          </div>
        </Row>
        <Row id="font-installed" label={SETTINGS.fontInstalled} help={fontStatus(trimmed, valid, installed, font.kind === 'installed' ? font.family : null)} helpTestId="font-installed-status">
          <div className="set-inline set-wide">
            <input
              className="input grow"
              placeholder={SETTINGS.fontInstalledPlaceholder}
              value={family}
              onChange={(e) => setFamily(e.target.value)}
              data-testid="font-installed-input"
              aria-label={SETTINGS.fontInstalledField}
            />
            <Button variant="secondary" disabled={!installed} onClick={() => void run(() => onChange({ uiFont: { kind: 'installed', family: trimmed } }))} testId="font-installed-apply">
              {SETTINGS.useFont}
            </Button>
          </div>
        </Row>
        <Row id="font-file" label={SETTINGS.fontFile} help={SETTINGS.fontFileHelp}>
          <Button variant="secondary" icon={FileUp} onClick={() => void run(onImportFont)} testId="font-load-file">
            {SETTINGS.loadFont}
          </Button>
          {error && (
            <div className="field-error" role="alert" data-testid="settings-error">
              {error}
            </div>
          )}
        </Row>
      </Group>
      <Group title={SETTINGS.keyboard} testId="shortcuts-section">
        <Row id="shortcuts" label={SHORTCUTS_GUIDE.open} help={SHORTCUTS_GUIDE.hint}>
          <Button variant="secondary" icon={Keyboard} onClick={() => onOpenShortcuts?.()} testId="settings-open-shortcuts">
            {SETTINGS.showShortcuts}
          </Button>
        </Row>
      </Group>
      <Group title={UPDATES.group} testId="updates-section">
        <UpdatesSettingRow check={settings.updates.check} onCheck={(check) => void run(() => onChange({ updates: { check } }))} />
      </Group>
    </>
  );
}

/**
 * The line under the font box always describes what is typed now; "Using X"
 * only when the typed name is the font in use.
 */
export function fontStatus(typed: string, valid: boolean, installed: boolean, inUse: string | null): string {
  if (!typed) return inUse ? `Using ${inUse}.` : 'Type the name of a font installed on this computer.';
  if (!valid) return 'Use letters, numbers, spaces, dots, dashes or underscores.';
  if (inUse && typed === inUse) return `Using ${inUse}.`;
  return installed ? `${typed} is installed.` : `${typed} is not installed on this computer.`;
}

/** Where new projects are saved (each in a folder of its own, with a media/ folder), and proxies. */
function ProjectsSection() {
  const [folder, setFolder] = useState<string | null>(null);
  useEffect(() => {
    void window.cutroom.projectsFolder().then(setFolder);
  }, []);
  const refresh = () => void window.cutroom.projectsFolder().then(setFolder);
  return (
    <Group>
      <Row id="save-folder" label={SETTINGS.saveFolder} help={SETTINGS.saveFolderHelp} testId="projects-section">
        <div className="set-inline set-wide">
          <span className="set-path mono ellipsis grow" title={folder ?? ''} data-testid="projects-folder">
            {folder ?? '…'}
          </span>
          <Button variant="secondary" onClick={() => void window.cutroom.chooseProjectsFolder().then(refresh)} testId="projects-choose">
            {SETTINGS.choose}
          </Button>
          <Button label={SETTINGS.defaultFolderTip} onClick={() => void window.cutroom.resetProjectsFolder().then(refresh)} testId="projects-default">
            {SETTINGS.defaultFolder}
          </Button>
        </div>
      </Row>
      <Row id="proxies" label={PROXIES.label} testId="proxies-section">
        <p className="set-text">
          <Marked text={PROXIES.hint} />
        </p>
      </Row>
    </Group>
  );
}

/** Auto captions: the speech-to-text model on this computer, and whether it is ready. */
function CaptionsSection({ model, onModel }: { model: CaptionModel; onModel(m: CaptionModel): void }) {
  const [st, setSt] = useState<SttStatusMessage | null>(null);
  useEffect(() => {
    let live = true;
    void window.cutroom?.sttStatus().then((s) => live && setSt(s)).catch(() => undefined);
    const off = window.cutroom?.onSttStatus((s) => setSt(s));
    return () => {
      live = false;
      off?.();
    };
  }, [model]);
  const status = !st ? '' : st.state === 'ready' ? AUTO.modelReady : st.state === 'preparing' ? setupLine(st) : st.state === 'failed' ? st.problem ?? '' : '';
  return (
    <Group testId="captions-settings">
      <Row id="speech-to-text" label={AUTO.model} help={SETTINGS.modelHelp}>
        <Segmented<CaptionModel>
          label={AUTO.model}
          value={model}
          onChange={onModel}
          options={[
            { value: 'small', label: AUTO.modelSmall, testId: 'stt-model-small', title: AUTO.modelSmallTip },
            { value: 'best', label: AUTO.modelBest, testId: 'stt-model-best', title: AUTO.modelBestTip },
          ]}
        />
      </Row>
      {status && (
        <Row id="stt-status" label={SETTINGS.modelStatus}>
          <p className={st?.state === 'failed' ? 'set-text field-error' : 'set-text'} data-testid="stt-model-status">
            {status}
          </p>
        </Row>
      )}
    </Group>
  );
}

/**
 * Agents: the built-in Claude (model, access, permission mode), then outside agents: the local
 * address, the keys (managed on the Agents page; keys never show here) and an older shared key.
 */
function AgentsSection({ settings, run, onChange, onAccess, onDefaultMode, onOpenAgents, error }: { settings: Settings; run: Run; onChange: Props['onChange']; onAccess?: Props['onAccess']; onDefaultMode?: Props['onDefaultMode']; onOpenAgents?(): void; error: string | null }) {
  const [conn, setConn] = useState<AgentConnection | null>(null);
  const [keys, setKeys] = useState<AgentKeyList | null>(null);
  const [skills, setSkills] = useState<SkillRow[] | null>(null);
  useEffect(() => {
    void window.cutroom.skillsList?.().then(setSkills).catch(() => undefined);
    void window.cutroom.agentConnection().then(setConn);
    void window.cutroom.agentsList?.().then(setKeys).catch(() => undefined);
  }, []);
  const models = useChatModels();
  const own = keys?.keys.filter((k) => k.client !== 'legacy') ?? [];
  const older = keys?.keys.find((k) => k.client === 'legacy');
  const off = settings.skills.off;
  const setSkill = (name: string, on: boolean) => void run(() => onChange({ skills: { off: on ? off.filter((n) => n !== name) : [...off, name] } }));
  return (
    <>
      <Group title={SETTINGS.builtIn} testId="chat-settings">
        {/* The chat's key: saved encrypted by the main process; the page only ever sees "ends in". */}
        <Row id="api-key" label={CLAUDE_KEY.label} help={CLAUDE_KEY.help} testId="api-key-row">
          <ApiKeyField />
        </Row>
        <Row id="model" label={CHAT_ACCESS.model}>
          <Select<ChatModel>
            className="set-select"
            label={CHAT_ACCESS.model}
            testId="chat-model"
            value={settings.chat.model}
            onChange={(model) => void run(() => onChange({ chat: { ...settings.chat, model } }))}
            options={modelOptions(models, settings.chat.model).map((m) => ({ value: m.id, label: m.label, ...(m.description ? { hint: m.description } : {}) }))}
          />
        </Row>
        {/* The access. Turning on All files and tools asks a native question first (main process). */}
        <Row id="access" label={CHAT_ACCESS.access} help={`${settings.chat.access === 'full' ? CHAT_ACCESS.fullHint : CHAT_ACCESS.webHint} ${CHAT_ACCESS.help}`} helpTestId="chat-access-hint">
          <Segmented<'web' | 'full'>
            label={CHAT_ACCESS.access}
            value={settings.chat.access}
            onChange={(level) => void run(async () => onAccess?.(level))}
            options={[
              { value: 'web', label: CHAT_ACCESS.web, title: CHAT_ACCESS.webTip, testId: 'chat-access-web' },
              { value: 'full', label: CHAT_ACCESS.full, title: CHAT_ACCESS.fullTip, testId: 'chat-access-full' },
            ]}
          />
          {error && (
            <div className="field-error" role="alert" data-testid="settings-error">
              {error}
            </div>
          )}
        </Row>
        {/* The mode new chats start in (each chat still switches in the composer). */}
        <Row id="permission-mode" label={SETTINGS.permissionMode} help={SETTINGS.permissionModeHelp} helpTestId="chat-default-mode-hint">
          <Select<ChatMode>
            className="set-select"
            label={SETTINGS.permissionMode}
            testId="chat-default-mode"
            value={settings.chat.defaultMode}
            onChange={(mode) => void run(async () => onDefaultMode?.(mode))}
            options={CHAT_MODES.map((m) => ({ value: m, label: CHAT_ACCESS.modes[m], hint: CHAT_ACCESS.modeTips[m] }))}
          />
        </Row>
      </Group>
      <Group title={SETTINGS.outside} testId="agents-section">
        <Row id="connection" label={SETTINGS.connection}>
          <p className="set-text" data-testid="agents-status">
            {!conn ? '…' : conn.url ? <Marked text={SETTINGS.agentsAt(conn.url)} /> : (conn.error ?? SETTINGS.agentsDown)}
          </p>
          {conn?.notice && (
            <div className="field-error" role="status" data-testid="agents-notice">
              {conn.notice}
            </div>
          )}
        </Row>
        <Row id="keys" label={SETTINGS.keys} help={SETTINGS.agentsHelp}>
          {keys && (
            <p className="set-text" data-testid="agents-keys">
              {SETTINGS.keyCount(own.length, own.filter((k) => k.connected).length)}
            </p>
          )}
          <Button variant="secondary" icon={Plug} onClick={() => onOpenAgents?.()} testId="settings-open-agents">
            {SETTINGS.openAgents}
          </Button>
        </Row>
        {older && (
          <Row id="older-key" label={SETTINGS.olderKey} help={SETTINGS.olderKeyHelp} testId="agents-older-key">
            <span className={`status-dot-row${older.connected ? ' on' : ''}`}>
              <span className="dot" aria-hidden />
              {older.connected ? SETTINGS.connected : SETTINGS.notConnected}
            </span>
          </Row>
        )}
      </Group>
      {/* Skills are for the chat and for outside agents alike: one that is off is not listed to them and cannot be opened. */}
      <Group title={SETTINGS.skills} testId="skills-section">
        <Row id="skills" label={SETTINGS.skillsRow} help={SETTINGS.skillsHelp}>
          {skills?.length === 0 && <p className="set-text set-empty">{SETTINGS.skillsNone}</p>}
          {skills && skills.length > 0 && (
            <div className="skill-list set-wide" role="group" aria-label={SETTINGS.skills}>
              {skills.map((s) => (
                <label key={s.name} className="skill-row" data-testid="skill-row" data-skill={s.name}>
                  <input type="checkbox" checked={!off.includes(s.name)} data-testid="skill-on" onChange={(e) => setSkill(s.name, e.target.checked)} />
                  <span className="skill-main">
                    <b>{s.title}</b>
                    <span className="fg3">{s.line}</span>
                  </span>
                </label>
              ))}
            </div>
          )}
        </Row>
      </Group>
    </>
  );
}

/** Media trust Cutroom remembers, and a way to forget it (it asks again next time), behind a confirm step. */
function PrivacySection({ onForget, confirm, setConfirm }: { onForget(): Promise<void>; confirm: boolean; setConfirm(on: boolean): void }) {
  const [count, setCount] = useState<number | null>(null);
  const [done, setDone] = useState(false);
  const forgetRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    void window.cutroom.trustCount().then(setCount);
  }, []);
  // The confirm step starts on Cancel (the safe answer); leaving it puts focus back on the button.
  useEffect(() => {
    if (confirm) forgetRef.current?.querySelector<HTMLElement>('[data-testid=trust-forget-cancel]')?.focus();
    else if (forgetRef.current?.contains(document.activeElement) || document.activeElement === document.body) forgetRef.current?.querySelector<HTMLElement>('[data-testid=trust-forget]')?.focus({ preventScroll: true });
  }, [confirm]);
  return (
    <>
      <Group title={SETTINGS.trusted}>
        <Row id="trusted" label={SETTINGS.remembered} help={SETTINGS.trustHelp}>
          <p className="set-text" data-testid="trust-count">
            {done ? SETTINGS.forgotten : count === null ? '…' : count === 0 ? SETTINGS.trustNone : SETTINGS.trustCount(count)}
          </p>
        </Row>
      </Group>
      <Group title={SETTINGS.danger} danger>
        <Row id="forget" label={SETTINGS.forget} help={confirm ? undefined : SETTINGS.forgetHelp}>
          <div ref={forgetRef} className="set-control-inner">
            {confirm ? (
              <div className="set-confirm" role="alertdialog" aria-labelledby="set-forget-ask" data-testid="trust-forget-ask">
                <p id="set-forget-ask" className="set-text">
                  {SETTINGS.forgetAsk(count ?? 0)} {SETTINGS.forgetHelp}
                </p>
                <div className="set-inline">
                  <Button variant="secondary" onClick={() => setConfirm(false)} testId="trust-forget-cancel">
                    {SETTINGS.cancel}
                  </Button>
                  <Button
                    variant="danger"
                    className="filled"
                    icon={ShieldOff}
                    testId="trust-forget-confirm"
                    onClick={() =>
                      void onForget().then(() => {
                        setCount(0);
                        setDone(true);
                        setConfirm(false);
                      })
                    }
                  >
                    {SETTINGS.forgetYes}
                  </Button>
                </div>
              </div>
            ) : (
              <Button variant="danger" icon={ShieldOff} disabled={!count} testId="trust-forget" onClick={() => setConfirm(true)}>
                {SETTINGS.forget}
              </Button>
            )}
          </div>
        </Row>
      </Group>
    </>
  );
}
