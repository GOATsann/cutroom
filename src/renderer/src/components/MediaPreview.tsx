import { useEffect, useRef, useState } from 'react';
import type { MediaItem } from '../../../core';
import { mediaUrl } from '../../../shared/api';
import { MEDIA } from '../strings';
import { Button, Dialog } from './ui';
import '../styles/mediaPreview.css';

/** How wide the window is for a picture of this shape: as large as fits, never wider than the screen. */
export function previewWidth(m: Pick<MediaItem, 'kind' | 'probe'>, screen: { width: number; height: number }): number {
  if (m.kind === 'audio') return 420;
  const aspect = m.probe.width && m.probe.height ? m.probe.width / m.probe.height : 16 / 9;
  // A small picture keeps its own size. (40: the space left and right of the picture.)
  const wide = Math.min(screen.height * 0.68 * aspect, m.kind === 'image' && m.probe.width ? m.probe.width : Infinity);
  return Math.round(Math.min(screen.width - 48, Math.max(360, wide + 40)));
}

/**
 * Look at (or listen to) one file from Media, without adding it to the timeline. `playPath` is the copy
 * to play in place of the file itself: an HDR video shows its SDR preview copy, as the timeline does.
 */
export function MediaPreview({ media, playPath, onClose }: { media: MediaItem; playPath?: string; onClose(): void }) {
  const [failed, setFailed] = useState(false);
  const player = useRef<HTMLMediaElement | null>(null);
  const url = mediaUrl(playPath ?? media.path);
  // The player has the keys (Space plays and pauses). After the dialog took the focus for itself.
  useEffect(() => {
    const t = window.setTimeout(() => player.current?.focus({ preventScroll: true }), 0);
    return () => window.clearTimeout(t);
  }, []);
  // Only play, seek and volume: the rest of the browser's menu has no use here.
  const controls = { controls: true, autoPlay: true, controlsList: 'nofullscreen nodownload noremoteplayback noplaybackrate', 'aria-label': media.name, 'data-testid': 'media-preview-player', onError: () => setFailed(true) };
  return (
    <Dialog
      title={media.name}
      onClose={onClose}
      testId="media-preview"
      className="media-preview"
      width={previewWidth(media, { width: window.innerWidth, height: window.innerHeight })}
      actions={
        <Button variant="secondary" onClick={onClose} testId="media-preview-close">
          {MEDIA.previewClose}
        </Button>
      }
    >
      {failed ? (
        <p className="dialog-text" role="alert" data-testid="media-preview-failed">
          {MEDIA.previewFailed}
        </p>
      ) : media.kind === 'image' ? (
        <img src={url} alt={media.name} data-testid="media-preview-image" onError={() => setFailed(true)} />
      ) : media.kind === 'audio' ? (
        <audio ref={(el) => void (player.current = el)} src={url} {...controls} />
      ) : (
        <video ref={(el) => void (player.current = el)} src={url} disablePictureInPicture {...controls} />
      )}
    </Dialog>
  );
}
