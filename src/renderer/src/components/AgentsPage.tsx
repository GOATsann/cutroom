import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, CircleAlert, Copy, Ellipsis, Eye, EyeOff, KeyRound, Pencil, RefreshCw, Shield, SlidersHorizontal, Sparkle, Trash2 } from 'lucide-react';
import type { AgentKeyList, AgentKeyRow } from '../../../shared/api';
import type { ChatModel } from '../../../shared/settings';
import { modelOptions, useChatModels } from '../chatModels';
import { CLIENT_DOCS, CLIENT_LABEL, MASK, UNVERIFIED, agentSnippet, cursorStdioSnippet, snippetHint, type SnippetClient } from '../../../shared/agentSnippets';
import { Button, Dialog, Kbd, Menu, Select, useMenu } from './ui';
import { AGENTS, CLAUDE_KEY } from '../strings';
import { setupStateLine, useChatSetup } from './ApiKeyField';

interface Props {
  model: ChatModel;
  onModel(model: ChatModel): void;
  onClose(): void;
  onNotice(text: string): void;
  /** Opens Settings > Agents at the Anthropic API key. */
  onOpenKey?(): void;
}

const CLIENTS: SnippetClient[] = ['claude-code', 'codex', 'cursor', 'other'];

function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  return ((words[0]?.[0] ?? '?') + (words[1]?.[0] ?? words[0]?.[1] ?? '')).toUpperCase();
}

function ago(ms: number | null | undefined): string {
  if (!ms) return 'Not used yet';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'Used just now';
  if (s < 3600) return `Used ${Math.round(s / 60)} min ago`;
  if (s < 86400) return `Used ${Math.round(s / 3600)} h ago`;
  return `Used ${new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' })}`;
}

/**
 * The Agents page: the built-in chat's checklist, the agents connected
 * from outside with their own keys, and steps to connect another one. It opens in the
 * editor area, so the chat stays visible for a test message.
 */
export function AgentsPage(p: Props) {
  const models = useChatModels();
  const [list, setList] = useState<AgentKeyList>({ url: null, keys: [] });
  const { setup, check } = useChatSetup();
  const [client, setClient] = useState<SnippetClient>('claude-code');
  const [name, setName] = useState('Claude Code');
  /** The key just made for each app (kept while you switch tabs), and which one's key is shown. */
  const [madeFor, setMadeFor] = useState<Partial<Record<SnippetClient, AgentKeyRow>>>({});
  const made = madeFor[client] ?? null;
  const setMade = (k: AgentKeyRow | null) => setMadeFor((m) => ({ ...m, [client]: k ?? undefined }));
  const [shownFor, setShownFor] = useState<{ client: SnippetClient; key: string } | null>(null);
  const shown = shownFor?.client === client ? shownFor.key : null;
  const setShown = (key: string | null) => setShownFor(key ? { client, key } : null);
  const [copied, setCopied] = useState(false);
  const [copiedLocal, setCopiedLocal] = useState(false);
  const [revoking, setRevoking] = useState<AgentKeyRow | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const menu = useMenu();
  const [menuFor, setMenuFor] = useState<AgentKeyRow | null>(null);

  const refresh = useCallback(() => void window.cutroom.agentsList().then(setList).catch(() => undefined), []);
  useEffect(() => {
    refresh();
    // Live status (connected, last used) while the page is open.
    const t = window.setInterval(refresh, 1000);
    return () => window.clearInterval(t);
  }, [refresh]);
  // Escape goes back to the editor (unless a menu or dialog is open: they close first).
  const closeRef = useRef(p.onClose);
  closeRef.current = p.onClose;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // Escape in a text field cancels that field's edit (the field handles it), not the page.
      const t = e.target as HTMLElement | null;
      if (t?.closest('input, textarea')) return;
      if (e.key === 'Escape' && !document.querySelector('.menu, .dialog-backdrop, .select-list')) closeRef.current();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  const ready = setup !== null && setup.state !== 'none';
  const madeNow = made ? list.keys.find((k) => k.id === made.id) : undefined;
  const others = list.keys;
  const url = list.url ?? 'http://127.0.0.1:…/mcp';

  return (
    <section className="pane agents-page" aria-label="Agents" data-testid="agents-page">
      <div className="agents-head">
        <Button icon={ArrowLeft} size="sm" onClick={p.onClose} testId="agents-back" label="Back to the editor" shortcut="Esc">
          Editor
        </Button>
        <span className="vsep" />
        <h1 className="agents-title" tabIndex={-1} data-testid="agents-title">
          Agents
        </h1>
        <span className="grow" />
        <span className="fg3">{AGENTS.address}</span>
        <span className="mono" data-testid="agents-url">
          {list.url ? list.url.replace(/^http:\/\//, '') : list.error ?? 'not running'}
        </span>
      </div>
      <div className="agents-cols">
        <div className="agents-col">
          <h2>{AGENTS.chatTitle}</h2>
          <p className="fg2">{AGENTS.chatIntro}</p>
          <p className="fg2" data-testid="chat-claude-only">{AGENTS.claudeOnly}</p>
          <div className="agents-box" data-testid="chat-setup">
            <div className="agent-row">
              <span className="av agent agent-av" aria-hidden>
                <Sparkle size={14} fill="currentColor" strokeWidth={0} />
              </span>
              <div className="agent-main">
                <b>Claude</b>
                <span className="fg3">Built-in chat</span>
              </div>
              <span className={`agent-state${ready ? ' ok' : ''}`} data-testid="chat-setup-state">
                {ready ? (
                  <>
                    <Check size={14} strokeWidth={2} aria-hidden /> {CLAUDE_KEY.ready}
                  </>
                ) : (
                  CLAUDE_KEY.needsSetup
                )}
              </span>
            </div>
            <div className="check-row" data-testid="setup-key" data-state={setup?.state ?? ''}>
              {ready ? <Check size={14} strokeWidth={2} className="ok" aria-hidden /> : <CircleAlert size={14} strokeWidth={2} className="warn" aria-hidden />}
              <span className="grow" data-testid="setup-key-state">
                {setupStateLine(setup)}
              </span>
              <Button size="sm" icon={KeyRound} onClick={() => p.onOpenKey?.()} testId="setup-key-open">
                {setup?.key.saved ? CLAUDE_KEY.change : CLAUDE_KEY.add}
              </Button>
              <Button size="sm" icon={RefreshCw} onClick={check} testId="setup-check-again">
                {CLAUDE_KEY.checkAgain}
              </Button>
            </div>
            <div className="check-row">
              <SlidersHorizontal size={14} strokeWidth={1.75} className="fg3" aria-hidden />
              <span className="grow">{AGENTS.model}</span>
              <Select<ChatModel> label="Model" testId="agents-model" value={p.model} onChange={p.onModel} options={modelOptions(models, p.model).map((m) => ({ value: m.id, label: m.label, ...(m.description ? { hint: m.description } : {}) }))} />
            </div>
          </div>

          <h2>Connected agents</h2>
          <p className="fg2">{AGENTS.connectedIntro}</p>
          <div className="agents-box" data-testid="agents-list">
            {others.length === 0 && <div className="check-row fg3">No outside agents yet. Connect one on the right.</div>}
            {others.map((k) => (
              <div key={k.id} className="agent-row" data-testid="agent-key" data-key-id={k.id} data-connected={k.connected ? 'true' : 'false'}>
                <span className="av agent-letters" aria-hidden>
                  {k.client === 'legacy' ? 'EV' : initials(k.name)}
                </span>
                <div className="agent-main">
                  {renaming === k.id ? (
                    <input
                      className="input"
                      autoFocus
                      defaultValue={k.name}
                      aria-label="Agent name"
                      data-testid="agent-rename-input"
                      onBlur={(e) => {
                        setRenaming(null);
                        void window.cutroom.agentsRename(k.id, e.target.value).then(setList).catch(() => undefined);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                        if (e.key === 'Escape') setRenaming(null);
                      }}
                    />
                  ) : (
                    <b data-testid="agent-key-name">{k.name}</b>
                  )}
                  <span className="fg3">
                    {k.client === 'legacy'
                      ? 'The single key an earlier version of Cutroom gave every agent. Agents set up with it keep working until you remove its access.'
                      : `${CLIENT_LABEL[k.client]} · its own key, made ${new Date(k.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}`}
                  </span>
                </div>
                <div className="agent-status">
                  <span className={`status-dot-row${k.connected ? ' on' : ''}`} data-testid="agent-key-status">
                    <span className="dot" aria-hidden />
                    {k.connected ? 'Connected' : 'Not connected now'}
                  </span>
                  <span className="fg3">{ago(k.lastUsed)}</span>
                </div>
                <Button
                  icon={Ellipsis}
                  size="sm"
                  label={`${k.name}: actions`}
                  testId="agent-key-menu"
                  onClick={(e) => {
                    setMenuFor(k);
                    menu.open(e.currentTarget);
                  }}
                />
              </div>
            ))}
          </div>
          <p className="agents-note">
            <Shield size={14} strokeWidth={1.75} aria-hidden /> Connected agents can read the whole project, including the full paths of your media files. Removing an agent's access stops its key at once; the others keep working. Chat attachments never reach outside agents.
          </p>
        </div>

        <div className="agents-col">
          <h2>Connect another agent</h2>
          <p className="fg2">Pick the app you use. Cutroom makes a key just for it.</p>
          <div className="seg agents-tabs" role="tablist" aria-label="App">
            {CLIENTS.map((c) => (
              <button
                key={c}
                type="button"
                role="tab"
                aria-selected={client === c}
                className={`btn${client === c ? ' on' : ''}`}
                data-testid={`connect-tab-${c}`}
                onClick={() => {
                  setClient(c);
                  setName(madeFor[c]?.name ?? CLIENT_LABEL[c]);
                }}
              >
                {CLIENT_LABEL[c]}
              </button>
            ))}
          </div>
          <ol className="agents-steps">
            <li className={made ? 'done' : ''}>
              <b>Name it</b>
              <div className="field-row">
                <input
                  className="input grow"
                  value={made ? made.name : name}
                  maxLength={40}
                  aria-label="Agent name"
                  data-testid="connect-name"
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    // Escape puts the name back and leaves the field.
                    if (e.key === 'Escape') {
                      setName(CLIENT_LABEL[client]);
                      (e.target as HTMLInputElement).blur();
                    }
                  }}
                  disabled={Boolean(made)}
                />
                {!made && (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!name.trim()}
                    testId="connect-make-key"
                    onClick={() =>
                      void window.cutroom
                        .agentsCreate(name, client)
                        .then((k) => {
                          setMade(k);
                          refresh();
                        })
                        .catch((e) => p.onNotice(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']*': (Error: )?/, '') : String(e)))
                    }
                  >
                    Make a key
                  </Button>
                )}
              </div>
            </li>
            <li className={made ? '' : 'later'}>
              <b>Add Cutroom to {CLIENT_LABEL[client]}</b>
              <p className="fg2">{snippetHint(client)}</p>
              {UNVERIFIED.has(client) && (
                <p className="agents-warn" data-testid="connect-unverified">
                  We could not check this format against {CLIENT_LABEL[client]}'s current docs.{' '}
                  <button type="button" className="link" onClick={() => void window.cutroom.openExternal(CLIENT_DOCS[client])}>
                    Check {CLIENT_LABEL[client]}'s MCP docs
                  </button>{' '}
                  for the exact format.
                </p>
              )}
              <div className="snippet">
                <div className="snippet-actions">
                  <Button
                    size="sm"
                    icon={shown ? EyeOff : Eye}
                    disabled={!made}
                    testId="connect-show"
                    onClick={() => (shown ? setShown(null) : made && void window.cutroom.agentsReveal(made.id).then(setShown))}
                  >
                    {shown ? 'Hide' : 'Show'}
                  </Button>
                  <Button
                    size="sm"
                    icon={copied ? Check : Copy}
                    disabled={!made}
                    testId="connect-copy"
                    onClick={() =>
                      made &&
                      void window.cutroom.agentsCopy(made.id, client, 'snippet').then((ok) => {
                        if (!ok) return;
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 1500);
                      })
                    }
                  >
                    {copied ? 'Copied' : 'Copy'}
                  </Button>
                </div>
                <pre data-testid="connect-snippet">{agentSnippet(client, url, shown ?? MASK)}</pre>
              </div>
              {client === 'cursor' && (
                // Cursor can also start Cutroom's tools itself for this project (works with Cutroom closed).
                <div className="agents-alt" data-testid="connect-stdio">
                  <p className="fg2">{list.stdio ? AGENTS.cursorLocal : AGENTS.cursorLocalSave}</p>
                  {list.stdio && (
                    <div className="snippet">
                      <div className="snippet-actions">
                        <Button
                          size="sm"
                          icon={copiedLocal ? Check : Copy}
                          testId="connect-stdio-copy"
                          onClick={() =>
                            void window.cutroom.agentsCopy(made?.id ?? '', 'cursor', 'stdio').then((ok) => {
                              if (!ok) return;
                              setCopiedLocal(true);
                              window.setTimeout(() => setCopiedLocal(false), 1500);
                            })
                          }
                        >
                          {copiedLocal ? 'Copied' : 'Copy'}
                        </Button>
                      </div>
                      <pre data-testid="connect-stdio-snippet">{cursorStdioSnippet(list.stdio)}</pre>
                    </div>
                  )}
                </div>
              )}
            </li>
            <li className={made ? '' : 'later'}>
              <b>Ask it for an edit</b>
              <p className="fg2">For example: “Using the cutroom tools, add a caption that says Hello at the start.”</p>
              {made && (
                <p className={`connect-status${madeNow?.connected || madeNow?.lastUsed ? ' ok' : ''}`} data-testid="connect-status">
                  {madeNow?.connected || madeNow?.lastUsed ? (
                    <>
                      <Check size={14} strokeWidth={2} aria-hidden /> Connected
                    </>
                  ) : (
                    <>
                      <span className="spinner" aria-hidden /> Waiting for {made.name} to connect…
                    </>
                  )}
                </p>
              )}
            </li>
          </ol>
          <p className="fg3 agents-foot">
            <Kbd combo="Mod+Shift+K" /> opens this page.
          </p>
        </div>
      </div>
      {menu.anchor && menuFor && (
        <Menu
          label={`${menuFor.name}: actions`}
          anchor={menu.anchor}
          onClose={menu.close}
          items={[
            ...(menuFor.client === 'legacy' ? [] : [{ label: 'Rename', icon: Pencil, testId: 'agent-key-rename', onSelect: () => setRenaming(menuFor.id) }]),
            { label: AGENTS.revoke, icon: Trash2, danger: true, testId: 'agent-key-revoke', onSelect: () => setRevoking(menuFor) },
          ]}
        />
      )}
      {revoking && (
        <Dialog
          title={AGENTS.revokeTitle(revoking.name)}
          onClose={() => setRevoking(null)}
          testId="revoke-dialog"
          actions={
            <>
              <Button variant="secondary" onClick={() => setRevoking(null)}>
                Keep it
              </Button>
              <Button
                variant="danger"
                className="filled"
                icon={Trash2}
                testId="revoke-confirm"
                onClick={() => {
                  const k = revoking;
                  setRevoking(null);
                  void window.cutroom.agentsRevoke(k.id).then((l) => {
                    setList(l);
                    setMadeFor((m) => Object.fromEntries(Object.entries(m).filter(([, v]) => v?.id !== k.id)));
                    p.onNotice(k.client === 'legacy' ? AGENTS.revokedOld : AGENTS.revoked(k.name));
                  });
                }}
              >
                {AGENTS.revoke}
              </Button>
            </>
          }
        >
          <p className="dialog-text">{AGENTS.revokeBody}</p>
        </Dialog>
      )}
    </section>
  );
}
