import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ChevronLeft, ChevronRight } from 'lucide-react';

/**
 * Pages inside a tool sheet: no dropdowns or expanders in sheets
 * (or in the Project popover: "Match a clip" is a page there too).
 * A sub-section (a font list, the colours, the files in Media...) opens as a NEW PAGE in the same
 * sheet panel, like an iOS settings stack: a header with a back arrow and the page's title. Back,
 * or Escape, returns to the page before, which kept its state (it stays mounted, only hidden).
 *
 * One shared component for every sheet: wrap the sheet's body in <SheetPages>, and put a
 * <SubPage title=... > row wherever a sub-section starts; its children are the page.
 */

interface Nav {
  stack: readonly string[];
  push(id: string): void;
  pop(): boolean;
  /** Where the open pages draw (the sheet body). */
  slot: HTMLElement | null;
}

const NavContext = createContext<Nav | null>(null);

/** Go back a page from inside one (for example after saving what the page is for). */
export function useSheetBack(): () => void {
  const nav = useContext(NavContext);
  return () => void nav?.pop();
}

/**
 * Every mounted set of pages, newest last (a tool sheet, and a popover opened over it), so Escape
 * anywhere goes back a page in the newest one before it closes anything.
 */
const mounted: Nav[] = [];

/** Back one page in the newest pages (popover, else sheet); false when its first page is showing (or none is open). */
export function popSheetPage(): boolean {
  return mounted.at(-1)?.pop() ?? false;
}

export function SheetPages({ children, resetKey }: { children: ReactNode; resetKey?: string }) {
  const [stack, setStackState] = useState<string[]>([]);
  const stackRef = useRef<string[]>([]);
  const setStack = (s: string[]) => {
    stackRef.current = s;
    setStackState(s);
  };
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const openers = useRef<(HTMLElement | null)[]>([]);
  // Another tool or clip starts again at the first page.
  useLayoutEffect(() => setStack([]), [resetKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const push = useCallback((id: string) => {
    openers.current = [...openers.current.slice(0, stackRef.current.length), document.activeElement as HTMLElement | null];
    setStack([...stackRef.current, id]);
  }, []);
  const pop = useCallback((): boolean => {
    const s = stackRef.current;
    if (s.length === 0) return false;
    const back = openers.current[s.length - 1];
    setStack(s.slice(0, -1));
    // Focus goes back to the row that opened the page.
    requestAnimationFrame(() => back?.isConnected && back.focus({ preventScroll: true }));
    return true;
  }, []);
  const nav: Nav = { stack, push, pop, slot };
  const navRef = useRef(nav);
  navRef.current = nav;
  useEffect(() => {
    const me: Nav = { get stack() { return navRef.current.stack; }, push: (id) => navRef.current.push(id), pop: () => navRef.current.pop(), get slot() { return navRef.current.slot; } };
    mounted.push(me);
    return () => {
      const i = mounted.indexOf(me);
      if (i >= 0) mounted.splice(i, 1);
    };
  }, []);
  return (
    <NavContext.Provider value={nav}>
      <div className="sheet-page root" hidden={stack.length > 0} data-testid="sheet-page-root">
        {children}
      </div>
      <div className="sheet-pages-slot" ref={setSlot} />
    </NavContext.Provider>
  );
}

/**
 * A row that opens a sub-page ("Font   Inter  >"), and that page. The page's children render only
 * while it is open (or a page it opened is), and keep their state while a deeper page shows.
 */
export function SubPage({ id, title, value, testId, disabled, children }: { id: string; title: string; value?: ReactNode; testId: string; disabled?: boolean; children: ReactNode }) {
  const nav = useContext(NavContext);
  const backRef = useRef<HTMLButtonElement>(null);
  const at = nav ? nav.stack.indexOf(id) : -1;
  const open = at >= 0;
  const top = open && nav ? at === nav.stack.length - 1 : false;
  // Opening a page puts keyboard focus on its back arrow.
  useLayoutEffect(() => {
    if (top) backRef.current?.focus({ preventScroll: true });
  }, [top, nav?.slot]);
  return (
    <>
      <button type="button" className="sheet-link" data-testid={testId} aria-haspopup="true" disabled={disabled} onClick={() => nav?.push(id)}>
        <span className="sheet-link-title">{title}</span>
        {value !== undefined && <span className="sheet-link-value">{value}</span>}
        <ChevronRight size={14} strokeWidth={1.75} className="fg3" aria-hidden />
      </button>
      {open &&
        nav?.slot &&
        createPortal(
          <div
            className="sheet-page sub"
            hidden={!top}
            role="group"
            aria-label={title}
            data-testid={`${testId}-page`}
            onKeyDown={(e) => {
              // Escape anywhere in the page (a field too, unless it used the key itself) goes back a page.
              if (e.key !== 'Escape' || e.defaultPrevented || !top) return;
              e.preventDefault();
              e.stopPropagation();
              nav.pop();
            }}
          >
            <div className="sheet-page-head">
              <button ref={backRef} type="button" className="btn ghost sm sheet-back" aria-label={`Back from ${title}`} title="Back (Esc)" data-testid="sheet-back" onClick={() => nav.pop()}>
                <ChevronLeft size={16} strokeWidth={1.75} aria-hidden />
              </button>
              <span className="sheet-page-title">{title}</span>
            </div>
            <div className="sheet-page-body">{children}</div>
          </div>,
          nav.slot,
        )}
    </>
  );
}
