import { useEffect, useRef } from 'react';
import { Button, Dialog } from './ui';
import { EXPORT_FRAME } from '../strings';

/**
 * Asked when Export is pressed with a resolution sharper than the sharpest footage being exported
 * (shared/export.ts, upscaleAdvice), as Instagram Edits asks: "HD is the best fit for this video".
 * Two stacked buttons: the best fit first (the default; Enter picks it) and the chosen resolution
 * anyway. Escape (or the backdrop) goes back to the Export dialog without exporting.
 *
 * One small piece on purpose: its look can change without touching the dialog.
 */
export interface UpscaleConfirmProps {
  /** The footage's name: "HD". */
  footage: string;
  /** The best-fit resolution's name: "HD". */
  fit: string;
  /** The chosen resolution's name: "4K". */
  chosen: string;
  onUseFit(): void;
  onAnyway(): void;
  onCancel(): void;
}

export function UpscaleConfirm({ footage, fit, chosen, onUseFit, onAnyway, onCancel }: UpscaleConfirmProps) {
  const primary = useRef<HTMLDivElement>(null);
  // The best fit is the default: focused, so Enter (and Space) pick it.
  useEffect(() => {
    primary.current?.querySelector('button')?.focus();
  }, []);
  return (
    <Dialog title={EXPORT_FRAME.upscaleTitle(fit)} onClose={onCancel} testId="export-upscale" width={360} className="upscale-confirm">
      <p className="dialog-text">{EXPORT_FRAME.upscaleBody(footage)}</p>
      <div className="upscale-confirm-actions">
        <div ref={primary}>
          <Button variant="primary" onClick={onUseFit} testId="export-upscale-fit">
            {EXPORT_FRAME.upscaleUseFit(fit)}
          </Button>
        </div>
        <Button variant="secondary" onClick={onAnyway} testId="export-upscale-anyway">
          {EXPORT_FRAME.upscaleAnyway(chosen)}
        </Button>
      </div>
    </Dialog>
  );
}
