/**
 * Saved presets (text styles, text animations, export settings) are renamed and deleted in
 * their sheets (the preset picked there) and in Settings (every saved one). They live in Settings, so
 * every change is one settings change (src/renderer/src/settings.ts).
 */
import { useState } from 'react';
import { Pencil, Trash2 } from 'lucide-react';
import type { Settings } from '../../../shared/settings';
import { presetChange, type PresetListKey } from '../presets';
import { Button } from './ui';
import { TEMPLATES } from '../strings';

/** Rename (in place) and Delete for one saved preset. */
export function PresetActions({ name, onRename, onDelete, testId = 'preset' }: { name: string; onRename(next: string): void; onDelete(): void; testId?: string }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <input
        className="input grow"
        aria-label={TEMPLATES.presetName}
        defaultValue={name}
        maxLength={40}
        autoFocus
        data-testid={`${testId}-rename-field`}
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            setEditing(false);
          }
          if (e.key === 'Enter') {
            const v = e.currentTarget.value;
            setEditing(false);
            if (v.trim() && v.trim() !== name) onRename(v);
          }
        }}
      />
    );
  }
  return (
    <span className="preset-actions">
      <Button variant="ghost" size="sm" icon={Pencil} label={TEMPLATES.renamePreset(name)} testId={`${testId}-rename`} onClick={() => setEditing(true)} />
      <Button variant="ghost" size="sm" icon={Trash2} label={TEMPLATES.deletePreset(name)} testId={`${testId}-delete`} onClick={onDelete} />
    </span>
  );
}

/** Settings: every saved preset, by kind, with Rename and Delete. */
export { presetChange, type PresetListKey };

export function PresetsSection({ settings, onChange }: { settings: Settings; onChange(change: Partial<Settings>): void }) {
  const groups: { key: PresetListKey; label: string }[] = [
    { key: 'textPresets', label: TEMPLATES.stylePresets },
    { key: 'animPresets', label: TEMPLATES.animPresets },
    { key: 'exportPresets', label: TEMPLATES.exportPresets },
  ];
  // Settings > Saved presets: one group per kind (rows in a well), with the same Rename and Delete as the sheets.
  return (
    <div data-testid="presets-section" id="set-row-presets">
      {groups.map((g) => {
        const list = settings[g.key] as readonly { name: string }[];
        return (
          <section key={g.key} className="set-group" aria-label={g.label}>
            <h3 className="set-group-title">
              {g.label} <span className="set-count">{list.length}</span>
            </h3>
            {list.length ? (
              <div className="set-list">
                {list.map((p) => (
                  <div key={p.name} className="preset-row" data-testid="preset-row" data-kind={g.key} data-name={p.name}>
                    <span className="preset-name">{p.name}</span>
                    <PresetActions
                      name={p.name}
                      onRename={(next) => {
                        const c = presetChange(settings, g.key, p.name, next);
                        if (c) onChange(c);
                      }}
                      onDelete={() => onChange(presetChange(settings, g.key, p.name, null)!)}
                    />
                  </div>
                ))}
              </div>
            ) : (
              <p className="set-text set-empty">{TEMPLATES.noPresetsOf[g.key]}</p>
            )}
          </section>
        );
      })}
    </div>
  );
}
