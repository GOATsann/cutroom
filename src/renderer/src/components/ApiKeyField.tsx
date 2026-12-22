import { useCallback, useEffect, useState } from 'react';
import { ExternalLink, Trash2 } from 'lucide-react';
import { CLAUDE_CODE_SETUP_URL, CONSOLE_KEYS_URL, type ChatSetup } from '../../../shared/chatSetup';
import { CLAUDE_KEY } from '../strings';
import { Button } from './ui';

/** Sent on the window when the key was saved or removed, so every place that shows the setup reads it again. */
export const CHAT_SETUP_CHANGED = 'cutroom:chat-setup';

/** The setup's state line: a saved key (its last four characters only), this computer's own setup, or nothing. */
export function setupStateLine(setup: ChatSetup | null): string {
  if (!setup) return '…';
  if (setup.state === 'key') return CLAUDE_KEY.saved(setup.key.ending ?? '');
  return setup.state === 'computer' ? CLAUDE_KEY.computer : CLAUDE_KEY.none;
}

/** The chat's setup, read at start, when the window comes back, and when the key changes anywhere. */
export function useChatSetup(): { setup: ChatSetup | null; check(): void } {
  const [setup, setSetup] = useState<ChatSetup | null>(null);
  const check = useCallback(() => void window.cutroom?.chatSetup?.().then(setSetup).catch(() => undefined), []);
  useEffect(() => {
    check();
    window.addEventListener('focus', check);
    window.addEventListener(CHAT_SETUP_CHANGED, check);
    return () => {
      window.removeEventListener('focus', check);
      window.removeEventListener(CHAT_SETUP_CHANGED, check);
    };
  }, [check]);
  return { setup, check };
}

function plain(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']*': (\w*Error: )?/, '');
}

/** Where to get what the chat needs: a key from the Claude Console, or Anthropic's Claude Code guide. */
export function SetupLinks({ testId }: { testId: string }) {
  return (
    <div className="setup-links">
      <button type="button" className="link-btn api-key-get" title={CLAUDE_KEY.getKeyTip} data-testid={`${testId}-get`} onClick={() => void window.cutroom.openExternal(CONSOLE_KEYS_URL)}>
        {CLAUDE_KEY.getKey} <ExternalLink size={12} strokeWidth={1.75} aria-hidden />
      </button>
      <button type="button" className="link-btn api-key-get" title={CLAUDE_KEY.setUpCodeTip} data-testid={`${testId}-code`} onClick={() => void window.cutroom.openExternal(CLAUDE_CODE_SETUP_URL)}>
        {CLAUDE_KEY.setUpCode} <ExternalLink size={12} strokeWidth={1.75} aria-hidden />
      </button>
    </div>
  );
}

/**
 * Settings > Agents > Anthropic API key: a password field, Save, Remove, the setup links
 * and the state line. The typed key leaves the page once, to be saved, and the field is cleared; the
 * page never gets a saved key back, only "ends in".
 */
export function ApiKeyField() {
  const { setup } = useChatSetup();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const saved = setup?.key.saved === true;

  const done = () => window.dispatchEvent(new Event(CHAT_SETUP_CHANGED));
  const save = async () => {
    if (!typed.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await window.cutroom.chatKeySave(typed);
      setTyped('');
      done();
    } catch (e) {
      setError(plain(e));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await window.cutroom.chatKeyRemove();
      done();
    } catch (e) {
      setError(plain(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p className="set-text" role="status" data-testid="api-key-state" data-state={setup?.state ?? ''}>
        {setupStateLine(setup)}
      </p>
      {setup?.key.kept === 'session' && (
        <div className="field-error" role="status" data-testid="api-key-session-only">
          {CLAUDE_KEY.sessionOnly}
        </div>
      )}
      <div className="set-inline set-wide">
        <input
          className="input grow"
          type="password"
          autoComplete="off"
          spellCheck={false}
          placeholder={saved ? CLAUDE_KEY.replacePlaceholder : CLAUDE_KEY.placeholder}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
          }}
          data-testid="api-key-input"
          aria-label={CLAUDE_KEY.label}
        />
        <Button variant="secondary" disabled={!typed.trim() || busy} onClick={() => void save()} testId="api-key-save">
          {CLAUDE_KEY.save}
        </Button>
        {saved && (
          <Button variant="secondary" icon={Trash2} disabled={busy} onClick={() => void remove()} testId="api-key-remove">
            {CLAUDE_KEY.remove}
          </Button>
        )}
      </div>
      {error && (
        <div className="field-error" role="alert" data-testid="api-key-error">
          {error}
        </div>
      )}
      <SetupLinks testId="api-key" />
    </>
  );
}
