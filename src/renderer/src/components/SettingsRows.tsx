import type { ReactNode } from 'react';
import { Marked } from '../marks';

/**
 * The Settings window's building blocks, shared by its sections (Render machines lives in a
 * file of its own). A row's id is what a deep link or a search pick names (`#set-row-<id>`).
 */

/** One setting: its label in the left column, the control, and help under the control. */
export function Row({ id, label, help, helpTestId, testId, children }: { id: string; label: string; help?: ReactNode; helpTestId?: string; testId?: string; children?: ReactNode }) {
  return (
    <div className="set-row" id={`set-row-${id}`} data-row={id} data-testid={testId} role="group" aria-labelledby={`set-label-${id}`}>
      <div className="set-label" id={`set-label-${id}`}>
        {label}
      </div>
      <div className="set-control">
        {children}
        {help && (
          <div className="set-help" data-testid={helpTestId}>
            {typeof help === 'string' ? <Marked text={help} /> : help}
          </div>
        )}
      </div>
    </div>
  );
}

/** A group of rows, with an optional heading; groups are divided by a hairline. */
export function Group({ title, testId, danger, children }: { title?: string; testId?: string; danger?: boolean; children: ReactNode }) {
  return (
    <section className={`set-group${danger ? ' danger' : ''}`} data-testid={testId} aria-label={title}>
      {title && <h3 className="set-group-title">{title}</h3>}
      {children}
    </section>
  );
}
