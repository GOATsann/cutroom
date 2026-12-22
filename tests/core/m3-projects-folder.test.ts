import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { defaultProjectsRoot, isProjectPath } from '../../src/main/projectsFolder';

describe('default folder for new projects', () => {
  const paths = { videos: '/u/Movies', documents: '/u/Documents', home: '/u' };
  it('uses Cutroom in the videos folder when it is there and writable', () => {
    expect(defaultProjectsRoot((n) => paths[n], () => true)).toBe(join('/u/Movies', 'Cutroom'));
  });
  it('falls back to Documents, then home, when the videos folder is missing or not writable', () => {
    expect(defaultProjectsRoot((n) => paths[n], (d) => d !== '/u/Movies')).toBe(join('/u/Documents', 'Cutroom'));
    expect(defaultProjectsRoot((n) => paths[n], (d) => d === '/u')).toBe(join('/u', 'Cutroom'));
    // app.getPath throws for a folder the system does not know.
    const getPath = (n: 'videos' | 'documents' | 'home') => {
      if (n === 'videos') throw new Error('Failed to get videos path');
      return paths[n];
    };
    expect(defaultProjectsRoot(getPath, () => true)).toBe(join('/u/Documents', 'Cutroom'));
  });
});

describe('opening .cutroom files by double-click or from the command line', () => {
  it('accepts .cutroom and .cutroom.json paths only', () => {
    expect(isProjectPath('/x/Trip/Trip.cutroom')).toBe(true);
    expect(isProjectPath('C:\\x\\Trip.cutroom.json')).toBe(true);
    expect(isProjectPath('/x/video.mp4')).toBe(false);
    expect(isProjectPath('--inspect=9229')).toBe(false);
    expect(isProjectPath(42)).toBe(false);
  });
});
