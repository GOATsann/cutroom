import { Keyboard } from 'lucide-react';
import { gestureWords, shortcutGuide } from '../shortcuts';
import { SHORTCUTS_GUIDE } from '../strings';
import { Button, Dialog, keys } from './ui';

const isMac = typeof window !== 'undefined' && window.cutroom?.platform === 'darwin';

/** A written key as this system shows it: "Mod+Shift+F" is "⇧⌘F" on a Mac and "Ctrl+Shift+F" elsewhere. */
function shown(how: string, kind: 'key' | 'gesture'): string {
  // One written key goes through the tooltips' own formatter; anything longer ("= or +", a gesture) is words.
  if (kind === 'key' && !how.includes(' ')) return keys(how);
  return gestureWords(how, isMac);
}

/**
 * The keyboard shortcuts, read-only, grouped by area. Drawn from the
 * table the editor's key handler itself reads (shortcuts.ts), so it cannot drift from what the keys do.
 */
export function ShortcutsDialog({ onClose }: { onClose(): void }) {
  return (
    <Dialog
      title={SHORTCUTS_GUIDE.title}
      icon={Keyboard}
      onClose={onClose}
      testId="shortcuts-dialog"
      width={620}
      actions={
        <Button variant="secondary" onClick={onClose} testId="shortcuts-close">
          {SHORTCUTS_GUIDE.done}
        </Button>
      }
    >
      <p className="field-hint shortcuts-intro">{SHORTCUTS_GUIDE.intro}</p>
      <div className="shortcuts" data-testid="shortcuts-list">
        {shortcutGuide().map((g) => (
          <section key={g.area} className="shortcuts-group" data-testid="shortcuts-group" data-area={g.area} aria-label={g.area}>
            <h3 className="shortcuts-area">{g.area}</h3>
            <dl>
              {g.rows.map((r) => (
                <div key={r.id} className="shortcuts-row" data-testid="shortcut-row" data-id={r.id} data-kind={r.kind}>
                  <dt>{r.label}</dt>
                  <dd className={r.kind === 'key' ? 'mono' : undefined} data-how={r.how}>
                    {shown(r.how, r.kind)}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
