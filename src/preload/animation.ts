import { contextBridge, ipcRenderer } from 'electron';
import type { AnimBridge, AnimJobMessage } from '../shared/animation';

/**
 * The locked render page's only bridge: read the job, send progress, frames and the
 * finished file. No other channel, no Node, no file access (the page runs sandboxed).
 */
const bridge: AnimBridge = {
  job: () => ipcRenderer.invoke('anim:job') as Promise<AnimJobMessage>,
  progress: (p) => ipcRenderer.send('anim:progress', Number(p)),
  frame: (pixels, format) => ipcRenderer.invoke('anim:frame', pixels, String(format)) as Promise<void>,
  done: (webm) => ipcRenderer.invoke('anim:done', webm) as Promise<void>,
  fail: (message) => ipcRenderer.send('anim:fail', String(message).slice(0, 2000)),
};

contextBridge.exposeInMainWorld('cutroomAnim', bridge);
