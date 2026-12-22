/**
 * The update check in the page (the checker is src/main/updates.ts).
 *
 * - The Cutroom menu: the logo is a button (in the titlebar and on Home). Its menu has About Cutroom
 *   and Settings; when a newer version is out, a small dot sits on the logo and the menu's first row
 *   is "Cutroom 0.6 is ready" (Download).
 * - The one-time line under the logo: "Cutroom 0.6 is ready · Download · What's new · Skip this
 *   version", and a close. Quiet (no dialog, nothing to dismiss before working), and shown once per
 *   new version: any of its buttons or its close answers it for good.
 * - About: the version, whether it is up to date, Check now.
 * - Settings > General > Updates: Check for updates, with exactly what is sent.
 */
import { createPortal } from 'react-dom';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Download, Info, Settings as SettingsIcon, X } from 'lucide-react';
import type { UpdateView } from '../../../shared/updates';
import { UPDATES } from '../strings';
import { BrandMark, Button, Dialog, Menu, useMenu } from './ui';
import { Row } from './SettingsRows';

/** The checker's view, kept up to date (null until it answers, or without the app). */
export function useUpdates(): UpdateView | null {
  const [view, setView] = useState<UpdateView | null>(null);
  useEffect(() => {
    const api = window.cutroom?.updates;
    if (!api) return;
    let live = true;
    void api.get().then((v) => live && v && setView(v));
    const off = api.onView((v) => setView(v));
    return () => {
      live = false;
      off();
    };
  }, []);
  return view;
}

/** "today", "yesterday" or a short date ("Dec 3"). */
export function checkedWhen(at: number, now = Date.now()): string {
  const day = (t: number) => new Date(t).toDateString();
  if (day(at) === day(now)) return UPDATES.today;
  if (day(at) === day(now - 86_400_000)) return UPDATES.yesterday;
  return new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** The status line in About. */
export function aboutStatus(view: UpdateView | null): string {
  if (!view || !view.available) return UPDATES.notInBuild;
  if (!view.check) return UPDATES.off;
  if (view.checking) return UPDATES.checking;
  if (view.newer) return `${UPDATES.ready(view.newer.short)}.`;
  if (view.skipped) return UPDATES.skippedLine(view.skipped.short);
  if (view.offline) return UPDATES.offline;
  if (view.lastChecked) return `${UPDATES.upToDate} ${UPDATES.checked(checkedWhen(view.lastChecked))}`;
  return UPDATES.checking;
}

const api = () => window.cutroom?.updates;

/** The logo as the Cutroom menu, with the dot and the one-time line. */
export function AppMenu({ onSettings }: { onSettings(): void }) {
  const view = useUpdates();
  const menu = useMenu();
  const [about, setAbout] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const newer = view?.newer ?? null;
  const seen = () => void api()?.seen();
  return (
    <>
      <button
        type="button"
        ref={button}
        className="brand-button no-drag"
        onClick={(e) => menu.open(e.currentTarget)}
        aria-haspopup="menu"
        aria-expanded={Boolean(menu.anchor)}
        aria-label={newer ? UPDATES.menuNew(newer.short) : UPDATES.menu}
        title={newer ? UPDATES.ready(newer.short) : UPDATES.menu}
        data-testid="app-menu"
        data-update={newer ? newer.version : ''}
      >
        <BrandMark />
        {newer && <span className="brand-dot" aria-hidden data-testid="app-menu-dot" />}
      </button>
      {menu.anchor && (
        <Menu
          label={UPDATES.menu}
          anchor={menu.anchor}
          onClose={menu.close}
          items={[
            ...(newer
              ? [
                  {
                    label: UPDATES.ready(newer.short),
                    icon: Download,
                    title: UPDATES.downloadTip,
                    testId: 'menu-update',
                    onSelect: () => {
                      seen();
                      void api()?.open('download');
                    },
                  },
                ]
              : []),
            { label: UPDATES.about, icon: Info, testId: 'menu-about', section: newer ? '' : undefined, onSelect: () => setAbout(true) },
            { label: UPDATES.settings, icon: SettingsIcon, shortcut: 'Mod+,', testId: 'menu-settings', onSelect: onSettings },
          ]}
        />
      )}
      {view?.notice && newer && <UpdateNotice anchor={button} short={newer.short} onAnswered={seen} />}
      {about && <AboutDialog view={view} onClose={() => setAbout(false)} />}
    </>
  );
}

/** The one-time line, under the logo. */
function UpdateNotice({ anchor, short, onAnswered }: { anchor: React.RefObject<HTMLButtonElement>; short: string; onAnswered(): void }) {
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (r) setAt({ left: Math.max(8, r.left - 4), top: r.bottom + 6 });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [anchor]);
  if (!at) return null;
  const answer = (then?: () => void) => () => {
    onAnswered();
    then?.();
  };
  return createPortal(
    <div className="update-notice" style={{ left: at.left, top: at.top }} role="status" aria-label={UPDATES.noticeLabel} data-testid="update-notice">
      <span className="update-notice-text">{UPDATES.ready(short)}</span>
      <span className="update-notice-sep" aria-hidden>
        ·
      </span>
      <button type="button" className="link-button" title={UPDATES.downloadTip} data-testid="update-download" onClick={answer(() => void api()?.open('download'))}>
        {UPDATES.download}
      </button>
      <span className="update-notice-sep" aria-hidden>
        ·
      </span>
      <button type="button" className="link-button" title={UPDATES.whatsNewTip} data-testid="update-notes" onClick={answer(() => void api()?.open('notes'))}>
        {UPDATES.whatsNew}
      </button>
      <span className="update-notice-sep" aria-hidden>
        ·
      </span>
      <button type="button" className="link-button quiet" title={UPDATES.skipTip} data-testid="update-skip" onClick={() => void api()?.skip()}>
        {UPDATES.skip}
      </button>
      <Button icon={X} size="sm" label={UPDATES.closeNotice} onClick={answer()} testId="update-close" className="update-notice-close" />
    </div>,
    document.body,
  );
}

/** About Cutroom: the version and whether it is up to date. */
function AboutDialog({ view, onClose }: { view: UpdateView | null; onClose(): void }) {
  // A skipped version is still offered here (no dot, no line, but About tells the truth).
  const newer = view?.newer ?? view?.skipped ?? null;
  const canCheck = Boolean(view?.available && view.check);
  return (
    <Dialog
      title={UPDATES.about}
      onClose={onClose}
      testId="about-dialog"
      width={380}
      actions={
        <>
          {newer && (
            <Button variant="secondary" onClick={() => void api()?.open('notes')} testId="about-notes">
              {UPDATES.whatsNew}
            </Button>
          )}
          {newer ? (
            <Button variant="primary" icon={Download} onClick={() => void api()?.open('download')} testId="about-download">
              {UPDATES.download}
            </Button>
          ) : (
            canCheck && (
              <Button variant="secondary" disabled={view?.checking} onClick={() => void api()?.checkNow()} testId="about-check-now">
                {UPDATES.checkNow}
              </Button>
            )
          )}
          <Button variant="secondary" onClick={onClose} testId="about-close">
            {UPDATES.close}
          </Button>
        </>
      }
    >
      <div className="about">
        <BrandMark />
        <div>
          <div className="about-name">Cutroom</div>
          <div className="about-version mono" data-testid="about-version">
            {UPDATES.version(view?.current ?? '')}
          </div>
        </div>
      </div>
      <p className="about-line fg2">{UPDATES.tagline}</p>
      <p className="about-line fg3" data-testid="about-independent">
        {UPDATES.independent}
      </p>
      <p className="about-line" role="status" data-testid="about-status">
        {aboutStatus(view)}
      </p>
    </Dialog>
  );
}

/** Settings > General > Updates: the switch, and exactly what is sent. */
export function UpdatesSettingRow({ check, onCheck }: { check: boolean; onCheck(on: boolean): void }) {
  const view = useUpdates();
  const s = view?.sends;
  return (
    <Row id="updates" label={UPDATES.row} help={s ? <span data-testid="updates-sends">{UPDATES.sends(s.v, s.os, s.arch)}</span> : undefined}>
      <label className="set-inline machine-check">
        <input type="checkbox" checked={check} data-testid="updates-check" onChange={(e) => onCheck(e.target.checked)} />
        <span>{UPDATES.toggle}</span>
      </label>
    </Row>
  );
}
