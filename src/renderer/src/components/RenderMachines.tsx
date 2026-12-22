import { useEffect, useState, type DragEvent } from 'react';
import { GripVertical, Plus, Server, Trash2, X } from 'lucide-react';
import { JOB_TYPE_LABEL, LOCAL_MACHINE, MACHINE_JOB_TYPES, sandboxFixText, type MachineForm, type MachineJobType, type MachinesView } from '../../../shared/machines';
import { MACHINES } from '../strings';
import { Button } from './ui';
import { Group, Row } from './SettingsRows';

function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']*': /, '').replace(/^(\w*Error): /, '');
}

/** The machines' view, kept in step with the main process (Settings, the clip bar's Render on). */
export function useMachines(refresh = false): MachinesView | null {
  const [view, setView] = useState<MachinesView | null>(null);
  useEffect(() => {
    let live = true;
    const api = window.cutroom?.machines;
    if (!api) return;
    void (refresh ? api.refresh() : api.get()).then((v) => live && setView(v)).catch(() => undefined);
    if (refresh) void api.get().then((v) => live && setView((cur) => cur ?? v)).catch(() => undefined);
    const off = api.onChanged((v) => setView(v));
    return () => {
      live = false;
      off();
    };
  }, [refresh]);
  return view;
}

/** One job type's ordered list: chips that drag to reorder, × to take one out, + to add one. */
function OrderRow({ type, view, onError }: { type: MachineJobType; view: MachinesView; onError(e: string | null): void }) {
  const ids = view.settings.order[type];
  const [drag, setDrag] = useState<number | null>(null);
  const name = (id: string) => (id === LOCAL_MACHINE ? MACHINES.thisComputer : view.machines.find((m) => m.id === id)?.name ?? '?');
  const save = (next: string[]) => {
    onError(null);
    void window.cutroom?.machines.setOrder(type, next).catch((e) => onError(errorText(e)));
  };
  const drop = (to: number) => (e: DragEvent) => {
    e.preventDefault();
    if (drag === null || drag === to) return;
    const next = [...ids];
    const [moved] = next.splice(drag, 1);
    next.splice(to, 0, moved);
    setDrag(null);
    save(next);
  };
  const missing = [LOCAL_MACHINE, ...view.machines.map((m) => m.id)].filter((id) => !ids.includes(id));
  return (
    <div className="machine-order" data-testid={`machine-order-${type}`}>
      <span className="field-hint machine-order-name">{JOB_TYPE_LABEL[type]}</span>
      <ol className="machine-chips">
        {ids.map((id, i) => (
          <li
            key={id}
            className={`machine-chip${drag === i ? ' dragging' : ''}`}
            draggable
            data-testid="machine-chip"
            data-machine={id}
            onDragStart={() => setDrag(i)}
            onDragEnd={() => setDrag(null)}
            onDragOver={(e) => e.preventDefault()}
            onDrop={drop(i)}
            title={MACHINES.orderHint}
          >
            <GripVertical size={12} aria-hidden />
            <span className="mono">{i + 1}</span> {name(id)}
            {ids.length > 1 && (
              <button type="button" className="chip-x" aria-label={MACHINES.removeFrom(name(id), JOB_TYPE_LABEL[type])} onClick={() => save(ids.filter((x) => x !== id))}>
                <X size={11} aria-hidden />
              </button>
            )}
          </li>
        ))}
      </ol>
      {missing.length > 0 && (
        <select
          className="input machine-add-to"
          aria-label={MACHINES.addTo(JOB_TYPE_LABEL[type])}
          data-testid={`machine-add-to-${type}`}
          value=""
          onChange={(e) => e.target.value && save([...ids, e.target.value])}
        >
          <option value="">+</option>
          {missing.map((id) => (
            <option key={id} value={id}>
              {name(id)}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

function AddMachineForm({ onDone }: { onDone(): void }) {
  const [f, setF] = useState<MachineForm & { port: number }>({ name: '', host: '', user: '', port: 22, preRun: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = (k: keyof MachineForm, label: string, placeholder?: string, type = 'text') => (
    <label className="field-row machine-field">
      <span className="field-hint">{label}</span>
      <input
        className="input grow"
        type={type}
        value={String(f[k] ?? '')}
        placeholder={placeholder}
        data-testid={`machine-${k}`}
        onChange={(e) => setF({ ...f, [k]: type === 'number' ? Number(e.target.value) : e.target.value })}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
      />
    </label>
  );
  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      // The main process asks natively before anything is saved ("Send footage to ... for renders?").
      await window.cutroom?.machines.add(f);
      onDone();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="machine-form" data-testid="machine-form">
      <div className="field-label">{MACHINES.addTitle}</div>
      {field('name', MACHINES.name, MACHINES.namePlaceholder)}
      {field('host', MACHINES.host, MACHINES.hostPlaceholder)}
      {field('user', MACHINES.user, MACHINES.userPlaceholder)}
      {field('port', MACHINES.port, '22', 'number')}
      {field('preRun', MACHINES.preRun, MACHINES.preRunPlaceholder)}
      <div className="field-hint">{MACHINES.preRunHint}</div>
      {error && (
        <div className="field-error" data-testid="machine-form-error">
          {error}
        </div>
      )}
      <div className="field-row">
        <Button variant="primary" size="sm" disabled={busy || !f.name.trim() || !f.host.trim()} testId="machine-add-confirm" onClick={() => void add()}>
          {MACHINES.addButton}
        </Button>
        <Button size="sm" testId="machine-add-cancel" onClick={onDone}>
          {MACHINES.cancel}
        </Button>
      </div>
    </div>
  );
}

/** A machine's "run before each job", saved when the field loses focus (the main process asks first). */
function PreRunField({ value, onSave, testId, label, placeholder = MACHINES.preRunPlaceholder }: { value: string; onSave(v: string): void; testId: string; label: string; placeholder?: string }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <input
      className="input grow mono"
      value={v}
      aria-label={label}
      placeholder={placeholder}
      data-testid={testId}
      spellCheck={false}
      onChange={(e) => setV(e.target.value)}
      onBlur={() => v !== value && onSave(v)}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
    />
  );
}

/** Settings > Render machines. */
export function RenderMachinesSection() {
  const view = useMachines(true);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!view || !window.cutroom?.machines) return null;
  const api = window.cutroom.machines;
  const act = (fn: () => Promise<unknown>) => {
    setError(null);
    void fn().catch((e) => setError(errorText(e)));
  };
  // In the Settings window's grammar: groups of rows, a label column, help under the control.
  return (
    <div data-testid="machines-section">
      {view.waiting.length > 0 && (
        <Group>
          <Row id="waiting" label={MACHINES.waiting}>
            <ul className="machine-waiting set-text" data-testid="machines-waiting">
              {view.waiting.map((w, i) => (
                <li key={i}>
                  {JOB_TYPE_LABEL[w.type]}: {w.note}
                </li>
              ))}
            </ul>
          </Row>
        </Group>
      )}
      <Group>
        <Row id="machines" label={MACHINES.machines} help={MACHINES.intro}>
          <ul className="machine-list set-wide">
            <li className="machine-row" data-testid="machine-row-local">
              <span className="machine-dot online" aria-hidden />
              <span className="machine-name">{MACHINES.thisComputer}</span>
              <span className="field-hint">{MACHINES.alwaysAvailable}</span>
            </li>
            {view.machines.map((m) => {
              const test = view.test?.id === m.id ? view.test : null;
              return (
                <li key={m.id} className="machine-row" data-testid="machine-row" data-machine={m.id} data-state={m.state}>
                  <span className={`machine-dot ${m.state}`} aria-hidden />
                  <span className="machine-name">{m.name}</span>
                  <span className="field-hint mono ellipsis">ssh {m.address}</span>
                  <span className="field-hint" data-testid="machine-state">
                    {[m.gpu, m.freeBytes ? MACHINES.free(m.freeBytes) : '', MACHINES.state[m.state]].filter(Boolean).join(' · ')}
                  </span>
                  <span className="machine-actions">
                    <Button size="sm" icon={Server} label={MACHINES.testTip} testId="machine-test" disabled={Boolean(test && !test.done)} onClick={() => act(() => api.test(m.id))}>
                      {MACHINES.test}
                    </Button>
                    <Button size="sm" icon={Trash2} label={MACHINES.removeTip(m.name)} testId="machine-remove" onClick={() => act(() => api.remove(m.id))} />
                  </span>
                  <label className="field-row machine-prerun">
                    <span className="field-hint">{MACHINES.preRun}</span>
                    <PreRunField value={m.preRun} label={`${m.name}: ${MACHINES.preRun}`} testId="machine-prerun" onSave={(v) => act(() => api.setPreRun(m.id, v))} />
                  </label>
                  <details className="machine-bytype">
                    <summary className="field-hint">{MACHINES.preRunByType}</summary>
                    {MACHINE_JOB_TYPES.map((t) => (
                      <label key={t} className="field-row machine-prerun">
                        <span className="field-hint">{JOB_TYPE_LABEL[t]}</span>
                        <PreRunField value={m.preRunByType?.[t] ?? ''} placeholder={MACHINES.preRunSame} label={`${m.name}, ${JOB_TYPE_LABEL[t]}: ${MACHINES.preRun}`} testId={`machine-prerun-${t}`} onSave={(v) => act(() => api.setPreRunFor(m.id, t, v))} />
                      </label>
                    ))}
                  </details>
                  {m.caps && (
                    <div className="field-hint machine-caps" data-testid="machine-caps">
                      {[`${JOB_TYPE_LABEL.cutout}: ${MACHINES.caps[m.caps.removeBg]}`, `${JOB_TYPE_LABEL.animation}: ${MACHINES.caps[m.caps.animation.gl]}`, `${JOB_TYPE_LABEL.export}: ${MACHINES.caps[m.caps.export]}`, `${JOB_TYPE_LABEL.captions}: ${MACHINES.caps[m.caps.captions]}`].join(' · ')}
                    </div>
                  )}
                  {m.caps?.notes.map((n) => (
                    <div key={n} className="field-hint machine-note">
                      {n}
                    </div>
                  ))}
                  {m.caps && !m.caps.sandbox.ok && (
                    <div className="field-hint machine-note" data-testid="machine-sandbox">
                      {/* (The commands are Cutroom's own text, never something the machine sent.) */}
                      {m.caps.sandbox.apparmor ? (
                        <details>
                          <summary>{m.animationsWithoutSandbox === false ? MACHINES.noSandboxOff : MACHINES.noSandbox}</summary>
                          {MACHINES.noSandboxFix}
                          <pre className="mono machine-fix">{sandboxFixText()}</pre>
                        </details>
                      ) : m.animationsWithoutSandbox === false ? (
                        MACHINES.noSandboxOff
                      ) : (
                        MACHINES.noSandbox
                      )}
                    </div>
                  )}
                  {test && (
                    <div className={test.error ? 'field-error' : 'field-hint'} data-testid="machine-test-status">
                      {test.error ?? test.note}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {view.offer && (
            <div className="machine-offer" data-testid="machine-offer">
              <span>{MACHINES.offer(view.offer.name, view.offer.types.map((t) => JOB_TYPE_LABEL[t]).join(', '))}</span>
              <Button variant="primary" size="sm" testId="machine-offer-yes" onClick={() => act(() => api.acceptOffer(view.offer!.id))}>
                {MACHINES.offerYes}
              </Button>
              <Button size="sm" testId="machine-offer-no" onClick={() => act(() => api.dismissOffer())}>
                {MACHINES.offerNo}
              </Button>
            </div>
          )}
          {adding ? (
            <div className="set-wide">
              <AddMachineForm onDone={() => setAdding(false)} />
            </div>
          ) : (
            <Button variant="secondary" icon={Plus} testId="machine-add" onClick={() => setAdding(true)}>
              {MACHINES.add}
            </Button>
          )}
        </Row>
      </Group>
      <Group>
        <Row id="machine-order" label={MACHINES.order} help={MACHINES.orderHint}>
          <div className="machine-orders set-wide">
            {MACHINE_JOB_TYPES.map((t) => (
              <OrderRow key={t} type={t} view={view} onError={setError} />
            ))}
          </div>
        </Row>
        <Row id="skip-busy" label={MACHINES.busy}>
          <label className="set-inline machine-check">
            <input type="checkbox" checked={view.settings.skipBusy} data-testid="machine-skip-busy" onChange={(e) => act(() => api.setSkipBusy(e.target.checked))} />
            <span>{MACHINES.skipBusy}</span>
          </label>
        </Row>
        <Row id="local-prerun" label={MACHINES.localPreRunLabel} help={MACHINES.localPreRunHint}>
          <div className="set-inline set-wide">
            <PreRunField value={view.settings.localPreRun} label={MACHINES.localPreRun} testId="machine-local-prerun" onSave={(v) => act(() => api.setLocalPreRun(v))} />
          </div>
        </Row>
      </Group>
      {error && (
        <div className="field-error" role="alert" data-testid="machines-error">
          {error}
        </div>
      )}
    </div>
  );
}
