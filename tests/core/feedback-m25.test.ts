import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CommandError, VIDEO_ON_AUDIO_TRACK, describeCommand, validateProjectFile, type Editor } from '../../src/core';
import { ScriptSession, type ScriptCommit } from '../../src/api/session';
import { CHAT_SYSTEM_PROMPT, ChatManager, replayEvents, splitUserPrompt, transcriptEvents, turnContext, type TranscriptMessage } from '../../src/agent/chat';
import { createMockSdk } from '../../src/agent/chatMock';
import { CONFIRM_OPEN_COMMENTS, DO_OPEN_COMMENTS, PLAN_OPEN_COMMENTS, type ChatEvent } from '../../src/shared/chat';
import { buildSrt, cleanExportOptions, captionsAsFile, captionsInPicture, srtLines, srtPathFor, srtTime } from '../../src/shared/export';
import { projectNameFromPath } from '../../src/shared/api';
import { MAX_THUMBS, THUMB_INTERVALS, thumbInterval } from '../../src/shared/thumbs';
import { pruneThumbnails, thumbnailArgs } from '../../src/main/thumbnails';
import { suggestedProjectFileName } from '../../src/main/projectFiles';
import { canGoOn, filmstripTiles } from '../../src/renderer/src/timelineMath';
import { Markdown, misleadingHost, safeHref } from '../../src/renderer/src/components/Markdown';
import { relativeDate } from '../../src/renderer/src/components/ChatPanel';
import { AGENT, media, newProjectEditor, run } from './helpers';

const VIEW = { playhead: 0, selection: [], marks: { in: null, out: null } };

/** Captions track, video track (10 s clip c1 with sound), audio track. */
function project(): Editor {
  const ed = newProjectEditor();
  const v = ed.doc.tracks.find((t) => t.kind === 'video')!;
  run(ed, { type: 'addMedia', media: media('m1') });
  run(ed, { type: 'addClip', clip: { id: 'c1', trackId: v.id, mediaId: 'm1', start: 0, in: 0, out: 300 } });
  return ed;
}

function commit(ed: Editor, c: ScriptCommit | null) {
  if (!c) throw new Error('nothing to commit');
  return ed.apply(c.body, { author: c.author, baseVersion: c.baseVersion });
}

async function script(ed: Editor, calls: [string, unknown[]][]) {
  const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
  const out: unknown[] = [];
  for (const [m, args] of calls) out.push(await s.call(m, args));
  commit(ed, s.finish('test'));
  return out;
}

describe('10. a video clip never goes onto an audio track', () => {
  it('the core refuses the move with the plain message, for one clip and for a group', () => {
    const ed = project();
    const a = ed.doc.tracks.find((t) => t.kind === 'audio')!;
    expect(() => run(ed, { type: 'moveClip', clipId: 'c1', trackId: a.id, start: 0 })).toThrow(VIDEO_ON_AUDIO_TRACK);
    expect(() => run(ed, { type: 'moveClips', moves: [{ clipId: 'c1', trackId: a.id, start: 0 }] })).toThrow(VIDEO_ON_AUDIO_TRACK);
    expect(VIDEO_ON_AUDIO_TRACK).toBe('Video clips go on video tracks. To use only the audio, right-click the clip and choose Separate audio.');
  });
  it('a detached sound clip still moves between audio tracks', () => {
    const ed = project();
    const a = ed.doc.tracks.find((t) => t.kind === 'audio')!;
    run(ed, { type: 'detachAudio', clipId: 'c1', newClipId: 's1', trackId: a.id });
    run(ed, { type: 'addTrack', track: { id: 'a2', name: 'Audio 2', kind: 'audio' } });
    run(ed, { type: 'moveClip', clipId: 's1', trackId: 'a2', start: 10 });
    expect(ed.doc.clips.find((c) => c.id === 's1')!.trackId).toBe('a2');
  });
  it('the timeline lights up only the tracks a dragged clip can go on', () => {
    const ed = project();
    const [cap, vid, aud] = ed.doc.tracks;
    const clip = ed.doc.clips[0];
    expect(canGoOn(ed.doc, clip, vid)).toBe(true);
    expect(canGoOn(ed.doc, clip, aud)).toBe(false);
    expect(canGoOn(ed.doc, clip, cap)).toBe(false);
  });
  it('trims are described in plain words, not frame counts', () => {
    const ed = project();
    expect(describeCommand(ed.doc, { type: 'trimClip', clipId: 'c1', edge: 'end', delta: -150 })).toBe('Made "m1.mp4" 5.0 s shorter at its end');
    expect(describeCommand(ed.doc, { type: 'trimClip', clipId: 'c1', edge: 'start', delta: -15 })).toBe('Made "m1.mp4" 0.50 s longer at its start');
  });
});

describe('9. a resolved comment keeps where it was on the timeline', () => {
  it('archived comments remember their timeline frame, and the file keeps it', () => {
    const ed = project();
    run(ed, { type: 'moveClip', clipId: 'c1', trackId: ed.doc.clips[0].trackId, start: 60 });
    run(ed, { type: 'addComment', comment: { id: 'k1', clipId: 'c1', at: 30, text: 'Brighter' } });
    run(ed, { type: 'resolveComment', commentId: 'k1' });
    expect(ed.doc.archivedComments[0].timelineAt).toBe(90);
    run(ed, { type: 'addComment', comment: { id: 'k2', clipId: 'c1', at: 100, text: 'Cut' } });
    run(ed, { type: 'deleteClip', clipId: 'c1' });
    expect(ed.doc.archivedComments[1]).toMatchObject({ reason: 'clip-deleted', timelineAt: 160 });
    const file = validateProjectFile(JSON.parse(JSON.stringify(ed.toFile())));
    expect(file.doc.archivedComments.map((a) => a.timelineAt)).toEqual([90, 160]);
    // Files from before this change (no timelineAt) still open.
    const old = JSON.parse(JSON.stringify(ed.toFile()));
    delete old.doc.archivedComments[0].timelineAt;
    expect(validateProjectFile(old).doc.archivedComments[0].timelineAt).toBeUndefined();
    const bad = JSON.parse(JSON.stringify(ed.toFile()));
    bad.doc.archivedComments[0].timelineAt = -5;
    expect(() => validateProjectFile(bad)).toThrow();
  });
});

describe('11. agents prefer layers (new tracks)', () => {
  it('layer copies a clip (or part of it) onto a new video track right above, silent, as one change', async () => {
    const ed = project();
    const before = structuredClone(ed.doc.clips[0]);
    const [copy] = (await script(ed, [['layer', ['c1', { end: '3s', name: 'Brighter intro' }]]])) as { id: string; trackId: string; start: number; end: number }[];
    const track = ed.doc.tracks.find((t) => t.id === copy.trackId)!;
    expect(track).toMatchObject({ name: 'Brighter intro', kind: 'video' });
    expect(ed.doc.tracks.indexOf(track)).toBe(ed.doc.tracks.findIndex((t) => t.id === before.trackId) - 1);
    expect(copy).toMatchObject({ start: 0, end: 90 });
    expect(ed.doc.clips.find((c) => c.id === copy.id)!.volume).toBe(0);
    expect(ed.doc.clips.find((c) => c.id === 'c1')).toEqual(before);
    expect(ed.history.at(-1)!.summary).toBe('test');
  });
  it('"make the intro brighter", as the docs and the prompt ask, is a range edit ON the clip, with no split', async () => {
    const ed = project();
    const tracks = ed.doc.tracks.length;
    const clipsBefore = ed.doc.clips.length;
    const code = `const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
const part = await cutroom.setColor(v, { exposure: 0.4 }, { range: { start: v.start, end: v.start + (await cutroom.frames('3s')) } });`;
    // The api_docs example the agent learns from is exactly this script.
    const { API_DOCS } = await import('../../src/api/apiDocs.generated');
    expect(API_DOCS).toContain(code);
    expect(API_DOCS).toContain('Edits go ON the clip');
    expect(API_DOCS).not.toContain('Prefer layers');
    expect(CHAT_SYSTEM_PROMPT).toMatch(/Edits go ON the clip/);
    expect(CHAT_SYSTEM_PROMPT).toMatch(/Use NEW tracks only for NEW on-screen assets/);
    expect(CHAT_SYSTEM_PROMPT).toMatch(/cutroom\.resetEdit/);
    expect(CHAT_SYSTEM_PROMPT).not.toMatch(/put your work on NEW tracks/);
    // The rule, word for word.
    expect(CHAT_SYSTEM_PROMPT).toContain('To change a range of a clip, use an adjustment. Never split a clip just to apply an edit.');
    expect(CHAT_SYSTEM_PROMPT).not.toMatch(/split it first/);
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const v = (await s.call('project', [])) as { clips: { kind: string; id: string; start: number; end: number }[] };
    const clip = v.clips.find((c) => c.kind === 'video')!;
    const part = (await s.call('setColor', [clip, { exposure: 0.4 }, { range: { start: clip.start, end: clip.start + 90 } }])) as { id: string; start: number; end: number; by: string };
    expect(part).toMatchObject({ start: 0, end: 90, by: AGENT.name });
    commit(ed, s.finish('Brightened the intro'));
    expect(ed.doc.tracks).toHaveLength(tracks);
    expect(ed.doc.clips).toHaveLength(clipsBefore);
    const lit = ed.doc.clips.find((c) => c.id === clip.id)!;
    expect(lit.adjust).toBeUndefined();
    expect(lit.rangeEdits).toEqual([expect.objectContaining({ id: part.id, edit: 'look', from: 0, to: 90, adjust: expect.objectContaining({ exposure: 0.4 }), by: expect.objectContaining({ kind: 'agent', name: AGENT.name }) })]);
    // It can be taken off on its own as one undo step.
    run(ed, { type: 'removeRangeEdit', id: part.id });
    expect(ed.doc.clips.find((c) => c.id === clip.id)!.rangeEdits).toBeUndefined();
    expect(ed.history.at(-1)!.summary).toBe('Removed the color adjustment on 0:00–0:03 of "m1.mp4"');
  });
  it('replaceMedia with overlay puts the new media above and leaves the original', async () => {
    const ed = project();
    run(ed, { type: 'addMedia', media: { ...media('m2'), name: 'steady.mp4' } });
    const [out] = (await script(ed, [['replaceMedia', ['c1', 'm2', { overlay: true }]]])) as { id: string; media: string; start: number; end: number }[];
    expect(out).toMatchObject({ media: 'm2', start: 0, end: 300 });
    expect(out.id).not.toBe('c1');
    expect(ed.doc.clips.find((c) => c.id === 'c1')!.mediaId).toBe('m1');
    expect(ed.doc.clips.find((c) => c.id === out.id)!.volume).toBe(0);
  });
  it('captions and titles go on a track of their own with track "new"; later calls reuse it', async () => {
    const ed = project();
    const before = ed.doc.tracks.filter((t) => t.kind === 'captions').length;
    const [a, b] = (await script(ed, [
      ['addText', [{ text: 'One', start: 0, length: '1s', track: 'new' }]],
      ['addText', [{ text: 'Two', start: '1s', length: '1s', track: 'new' }]],
    ])) as { trackId: string }[];
    expect(ed.doc.tracks.filter((t) => t.kind === 'captions')).toHaveLength(before + 2);
    expect(a.trackId).not.toBe(b.trackId);
    // The new track is on top of the other captions tracks.
    expect(ed.doc.tracks[0].id).toBe(b.trackId);
  });
  it('layer refuses sound and text clips with a reason and a way forward', async () => {
    const ed = project();
    const a = ed.doc.tracks.find((t) => t.kind === 'audio')!;
    run(ed, { type: 'detachAudio', clipId: 'c1', newClipId: 's1', trackId: a.id });
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    await expect(s.call('layer', ['s1'])).rejects.toThrow(/two copies of an audio clip would both play/);
    await expect(s.call('layer', ['c1', { start: '9s', end: '20s' }])).rejects.toThrow(CommandError);
  });
});

describe('7, 18. chat: first person, and resumed chats show their messages', () => {
  it('requests sent for you are in the first person', () => {
    expect(DO_OPEN_COMMENTS).toBe('Please do my open comments: make each change I asked for, then resolve each comment with a reply that says what you did.');
    for (const t of [DO_OPEN_COMMENTS, PLAN_OPEN_COMMENTS, CONFIRM_OPEN_COMMENTS]) expect(t).not.toMatch(/\bthe user\b|\bthey\b/i);
    const ed = project();
    run(ed, { type: 'addComment', comment: { id: 'mine', clipId: 'c1', at: 10, text: 'trim' } });
    run(ed, { type: 'addComment', comment: { id: 'file', clipId: 'c1', at: 20, text: 'cut' } });
    const ctx = turnContext(ed.toFile(), VIEW, ['mine']);
    expect(ctx.block).toContain('"from": "me (I wrote it in this session)"');
    expect(ctx.block).toContain('I may not have written it: check with me before acting on it');
    expect(ctx.block).not.toMatch(/the user|the person/);
  });
  it('splits the context block off a stored prompt and rebuilds its chips', () => {
    const ed = project();
    const { block } = turnContext(ed.toFile(), { ...VIEW, playhead: 30, selection: ['c1'] });
    expect(splitUserPrompt(`${block}\n\nMake it **pop**`)).toEqual({ text: 'Make it **pop**', chips: ['Playhead 00:00:01:00', '1 selected clip'] });
    expect(splitUserPrompt('no block here')).toEqual({ text: 'no block here', chips: [] });
  });
  it('turns a transcript into messages and tool cards (a stopped tool is not left spinning)', () => {
    const events = transcriptEvents(
      [
        { type: 'user', message: { content: '<cutroom-context>\n{}\n</cutroom-context>\n\nHi' } },
        { type: 'assistant', message: { id: 'a1', content: [{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: 't1', name: 'mcp__cutroom__read_project', input: {} }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: '{"ok":true}' }] }] } },
        { type: 'assistant', message: { id: 'a2', content: [{ type: 'tool_use', id: 't2', name: 'mcp__cutroom__run_script', input: { code: 'x' } }] } },
        { type: 'assistant', message: { id: 'sub', content: [{ type: 'text', text: 'inner' }] }, parent_tool_use_id: 't2' },
      ],
      'r1',
    );
    expect(events.map((e) => e.type)).toEqual(['user', 'text', 'tool', 'tool', 'tool', 'tool']);
    expect(events[0]).toMatchObject({ type: 'user', text: 'Hi' });
    expect(events[2]).toMatchObject({ type: 'tool', name: 'read_project', state: 'running' });
    expect(events[3]).toMatchObject({ type: 'tool', id: (events[2] as { id: string }).id, state: 'done', result: '{"ok":true}' });
    expect(events.at(-1)).toMatchObject({ type: 'tool', id: (events[4] as { id: string }).id, state: 'error' });
    expect(JSON.stringify(events)).not.toContain('inner');
  });
  it('resume clears the panel, then replays the saved conversation', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cutroom-m25-'));
    const ed = project();
    const events: ChatEvent[] = [];
    const { EditorHost } = await import('../../src/agent/editorHost');
    const { AgentService } = await import('../../src/agent/service');
    const { buildSandboxWorker } = await import('./workerBuild');
    const { workerPath, cleanup } = await buildSandboxWorker();
    try {
      const host = new EditorHost(ed);
      const service = new AgentService(host, { workerPath });
      const chat = new ChatManager({
        dataDir,
        settings: () => ({ model: 'claude-opus-5-5' }),
        snapshot: () => host.snapshot(),
        emit: (e) => events.push(e),
        loadSdk: async () => createMockSdk([]),
        toolEnv: (author) => ({ service, author, fps: async () => 30, preview: async () => { throw new CommandError('none'); } }),
      });
      await chat.send('Add a caption please');
      const id = chat.currentSession!.id;
      chat.newSession();
      events.length = 0;
      expect(await chat.resume(id)).toBe(true);
      expect(events[0]).toEqual({ type: 'clear' });
      const users = events.filter((e) => e.type === 'user');
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({ text: 'Add a caption please' });
      expect(events.filter((e) => e.type === 'tool' && e.state === 'done')).toHaveLength(2);
      expect(events.at(-1)).toMatchObject({ type: 'status', state: 'idle', sessionId: id });
    } finally {
      cleanup();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  it('dates in the chat menu read naturally', () => {
    const now = Date.parse('2026-12-13T12:00:00Z');
    expect(relativeDate('2026-12-13T11:59:30Z', now)).toBe('just now');
    expect(relativeDate('2026-12-13T11:55:00Z', now)).toBe('5 min ago');
    expect(relativeDate('2026-12-13T09:00:00Z', now)).toBe('3 h ago');
    expect(relativeDate('2026-12-12T09:00:00Z', now)).toBe('yesterday');
    expect(relativeDate('nonsense', now)).toBe('');
  });
});

describe('8. Markdown in chat messages', () => {
  const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text, onLink: () => undefined }));
  it('renders headings, emphasis, lists, code, tables and links', () => {
    expect(html('# Title')).toContain('<h1>Title</h1>');
    expect(html('**b** *i* `c`')).toBe('<div class="md"><p><strong>b</strong> <em>i</em> <code>c</code></p></div>');
    expect(html('- a\n- b')).toContain('<ul><li>a</li><li>b</li></ul>');
    expect(html('3. x\n4. y')).toContain('<ol start="3"><li>x</li><li>y</li></ol>');
    expect(html('```\nlet a = 1;\n```')).toContain('<pre><code>let a = 1;</code></pre>');
    expect(html('| a | b |\n|---|--:|\n| 1 | 2 |')).toContain('<td style="text-align:right">2</td>');
    expect(html('[docs](https://example.com/a?b=1)')).toContain('<a href="https://example.com/a?b=1"');
  });
  it('never parses raw HTML and drops unsafe links', () => {
    const out = html('<img src=x onerror=alert(1)> <script>alert(1)</script> [x](javascript:alert(1)) [y](file:///etc/hosts) [z](data:text/html,hi)');
    expect(out).not.toMatch(/<img|<script|href=/);
    expect(out).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(safeHref('https://a.b/')).toBe('https://a.b/');
    expect(safeHref('http://a.b')).toBe('http://a.b/');
    for (const bad of ['javascript:alert(1)', 'file:///etc', 'data:text/html,x', 'vbscript:x', 'cutroom-media://file/x', '//evil.com', '']) expect(safeHref(bad)).toBeNull();
  });
});

describe('21. captions as a subtitle file (SRT)', () => {
  const doc = (clips: { text?: string; start: number; out: number; track?: string; length?: number }[]) => ({
    settings: { fps: 30 },
    tracks: [
      { id: 'c2', kind: 'captions' },
      { id: 'c1', kind: 'captions' },
      { id: 't1', kind: 'text' },
      { id: 'v1', kind: 'video' },
    ],
    clips: clips.map((c) => ({ trackId: c.track ?? 'c1', mediaId: null, text: c.text, start: c.start, in: 0, out: c.out, ...(c.length ? { length: c.length } : {}) })),
  });
  it('formats times as HH:MM:SS,mmm', () => {
    expect(srtTime(0)).toBe('00:00:00,000');
    expect(srtTime(1.5)).toBe('00:00:01,500');
    expect(srtTime(3725.0456)).toBe('01:02:05,046');
    expect(srtTime(-1)).toBe('00:00:00,000');
  });
  it('numbers cues in time order, from the captions tracks only, with CRLF line breaks', () => {
    const srt = buildSrt(doc([
      { text: 'Second', start: 60, out: 30 },
      { text: 'First', start: 0, out: 45 },
      { text: 'A title (not a caption)', start: 0, out: 30, track: 't1' },
    ]));
    expect(srt).toBe('1\r\n00:00:00,000 --> 00:00:01,500\r\nFirst\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,000\r\nSecond\r\n');
  });
  it('keeps line breaks inside a caption but never a blank line, and drops highlight marks', () => {
    const srt = buildSrt(doc([{ text: 'One *big*\r\n\n\n  two  ', start: 0, out: 30 }]));
    expect(srt).toBe('1\r\n00:00:00,000 --> 00:00:01,000\r\nOne big\r\ntwo\r\n');
  });
  it('skips empty captions; overlapping captions stay separate cues (higher track first at the same start)', () => {
    const srt = buildSrt(doc([
      { text: '   ', start: 0, out: 30 },
      { text: 'Low', start: 10, out: 30 },
      { text: 'High', start: 10, out: 20, track: 'c2' },
      { text: 'Later', start: 15, out: 30 },
    ]))!;
    const cues = srt.split('\r\n\r\n');
    expect(cues.map((c) => c.split('\r\n')[2])).toEqual(['High', 'Low', 'Later']);
    expect(cues[0]).toContain('00:00:00,333 --> 00:00:01,000');
    expect(cues[2]).toContain('00:00:00,500 --> 00:00:01,500');
  });
  it('uses the timeline length of sped-up captions, and says there is nothing when there is no caption', () => {
    expect(buildSrt(doc([{ text: 'x', start: 0, out: 60, length: 30 }]))).toContain('00:00:00,000 --> 00:00:01,000');
    expect(buildSrt(doc([]))).toBeNull();
    expect(buildSrt(doc([{ text: '', start: 0, out: 30 }]))).toBeNull();
  });
  it('saves next to the video with the same name, and the export options are checked', () => {
    expect(srtPathFor('/a/b/Trip.mp4')).toBe('/a/b/Trip.srt');
    expect(srtPathFor('/a/b.c/Trip')).toBe('/a/b.c/Trip.srt');
    expect(cleanExportOptions({ captions: 'srt' }).captions).toBe('srt');
    expect(cleanExportOptions({ captions: 'bogus' }).captions).toBe('video');
    expect(cleanExportOptions({}).captions).toBe('video');
    expect([captionsInPicture('video'), captionsInPicture('srt'), captionsInPicture('both'), captionsInPicture('off')]).toEqual([true, false, true, false]);
    expect([captionsAsFile('video'), captionsAsFile('srt'), captionsAsFile('both'), captionsAsFile('off')]).toEqual([false, true, true, false]);
  });
});

describe('24. Save As suggests a sensible name', () => {
  const doc = (name: string, media: { kind: string; name: string }[] = []) => ({ settings: { name }, media });
  it('the project name, else the saved file or folder, else the first video, else Untitled', () => {
    expect(suggestedProjectFileName(doc('Trip to Rome'), null)).toBe('Trip to Rome.cutroom');
    expect(suggestedProjectFileName(doc('Untitled'), '/x/Beach day/project.cutroom.json')).toBe('Beach day.cutroom');
    expect(suggestedProjectFileName(doc('Untitled'), '/x/y/Cut 2.cutroom.json')).toBe('Cut 2.cutroom');
    expect(suggestedProjectFileName(doc('Untitled', [{ kind: 'audio', name: 'song.wav' }, { kind: 'video', name: 'IMG_0042.MOV' }]), null)).toBe('IMG_0042.cutroom');
    expect(suggestedProjectFileName(doc(''), null)).toBe('Untitled.cutroom');
    expect(suggestedProjectFileName(doc('a/b:c*?"<>|\u0007'), null)).toBe('a b c.cutroom');
    expect(projectNameFromPath('/x/Beach day/project.cutroom.json')).toBe('Beach day');
    expect(projectNameFromPath('/x/y/Cut 2.cutroom.json')).toBe('Cut 2');
    // Projects are saved as ".cutroom"; Save As turns an old ".cutroom.json" into one.
    expect(projectNameFromPath('/x/Trip/Trip.cutroom')).toBe('Trip');
    expect(suggestedProjectFileName(doc('Untitled'), '/x/Trip/Trip.cutroom')).toBe('Trip.cutroom');
  });
});

describe('2. filmstrips', () => {
  it('picks a spacing from the zoom, widened for long files', () => {
    expect(thumbInterval(0.1, 10)).toBe(0.25);
    expect(thumbInterval(0.7, 10)).toBe(0.5);
    expect(thumbInterval(3, 10)).toBe(2);
    expect(thumbInterval(0.1, 3600)).toBe(16); // at most MAX_THUMBS frames
    expect(3600 / thumbInterval(0.1, 3600)).toBeLessThanOrEqual(MAX_THUMBS);
    expect(thumbInterval(1e6, 10)).toBe(THUMB_INTERVALS.at(-1));
  });
  it('ffmpeg is asked for small frames at that spacing, from a local file only', () => {
    const args = thumbnailArgs('/v/a.mp4', 0.5, '/c/t%04d.jpg', false);
    expect(args).toContain('file:/v/a.mp4');
    expect(args.join(' ')).toContain("select='isnan(prev_selected_t)+gte(floor(t/0.5)\\,floor(prev_selected_t/0.5)+1)',showinfo,scale=w=384:h=96:force_original_aspect_ratio=decrease");
    expect(args).toContain('vfr');
    expect(args).toContain('-protocol_whitelist');
    expect(args).not.toContain('-skip_frame');
    expect(thumbnailArgs('/v/a.mp4', 8, '/c/t%04d.jpg', false)).toContain('-skip_frame');
    expect(thumbnailArgs('/v/a.png', 0, '/c/t%04d.jpg', true).join(' ')).toContain('-frames:v 1');
    expect(() => thumbnailArgs('a.mp4', 1, '/c/t.jpg', false)).toThrow();
  });
  it('lists only visible tiles, each showing the picture at its centre (speed, reverse, freeze)', () => {
    const base = { zoom: 2, fps: 30, tileW: 60, times: Array.from({ length: 20 }, (_, i) => i), visLeft: 0, visRight: 600 };
    const clip = { start: 0, in: 0, out: 300 };
    const tiles = filmstripTiles(clip, base);
    expect(tiles).toHaveLength(10); // 600 px clip, 60 px tiles
    expect(tiles[0]).toEqual({ x: 0, frame: 0 }); // centre at 15 frames = 0.5 s: the frame at 0 s (never a later one)
    expect(filmstripTiles(clip, { ...base, visLeft: 300, visRight: 420 }).map((t) => t.x)).toEqual([300, 360]);
    expect(filmstripTiles({ ...clip, reverse: true }, base)[0].frame).toBe(9); // 9.5 s into the source
    expect(filmstripTiles({ start: 0, in: 120, out: 121, length: 300, hold: true }, base).every((t) => t.frame === 4)).toBe(true);
    expect(filmstripTiles({ start: 0, in: 0, out: 600, length: 300, speed: 2 }, base)[1].frame).toBe(3); // 45 frames in at 2x = 3 s
    expect(filmstripTiles(clip, { ...base, times: [0] }).every((t) => t.frame === 0)).toBe(true);
  });
});


describe('bug fixes, part 1', () => {
  it('caption text can never forge SRT cues, tags or direction marks (the probe caption)', () => {
    expect(srtLines('line1\n\n\n2\n00:00:09,000 --> 00:00:10,000\ninjected')).toEqual(['line1', '2', '00:00:09,000 → 00:00:10,000', 'injected']);
    expect(srtLines('<font color="red">x</font> {\\an8}top \u202Ertl')).toEqual(['x top rtl']);
    const srt = buildSrt({
      settings: { fps: 30 },
      tracks: [{ id: 'c', kind: 'captions' }],
      clips: [
        { trackId: 'c', mediaId: null, text: 'line1\n\n\n2\n00:00:09,000 --> 00:00:10,000\ninjected', start: 0, in: 0, out: 30 },
        { trackId: 'c', mediaId: null, text: '<font color="red">x</font> {\\an8}top \u202Ertl', start: 30, in: 0, out: 30 },
      ],
    })!;
    expect(srt.match(/-->/g)).toHaveLength(2); // one timing line per real cue
    expect(srt.split('\r\n\r\n')).toHaveLength(2);
    expect(srt.replace(/ --> /g, ' ')).not.toMatch(/[<>{}\u202E]/); // (the real timing arrows aside)
  });

  it('track names from agents are cleaned, and long names never break the change line', async () => {
    const ed = project();
    ed.apply({ type: 'renameTrack', trackId: ed.doc.tracks.find((t) => t.kind === 'video')!.id, name: 'V' }, { author: { kind: 'user', name: 'You' }, baseVersion: ed.version });
    const long = 'x'.repeat(150);
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const copy = (await s.call('layer', ['c1', { name: `Safe\u202Eevil\u200B ${long}`, end: 30 }])) as { trackId: string };
    const added = (await s.call('addTrack', ['text', { name: 'Ti\u2066tle\u200F' }])) as { id: string; name: string };
    const renamed = (await s.call('renameTrack', [added.id, ' Re\u202Dnamed  twice '])) as { name: string };
    await expect(s.call('addTrack', ['text', { name: '\u200B\u200B' }])).rejects.toThrow(/visible text/);
    const c = s.finish('names')!;
    commit(ed, c);
    const track = ed.doc.tracks.find((t) => t.id === copy.trackId)!;
    expect(track.name.startsWith('Safeevil x')).toBe(true);
    expect(track.name.length).toBeLessThanOrEqual(80);
    expect(added.name).toBe('Title');
    expect(renamed.name).toBe('Renamed twice');
    for (const line of c.changes) expect(line.length).toBeLessThanOrEqual(200);
  });

  it('the change list names tracks as they ended up ("Captions 2"), not as they were asked for', async () => {
    const ed = project();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const a = (await s.call('addText', [{ text: 'One', start: 0, length: '1s', track: 'new' }])) as { trackId: string };
    const copy = (await s.call('layer', ['c1', { end: 30 }])) as { trackId: string };
    const c = s.finish('t')!;
    commit(ed, c);
    const capName = ed.doc.tracks.find((t) => t.id === a.trackId)!.name;
    const layerName = ed.doc.tracks.find((t) => t.id === copy.trackId)!.name;
    expect(c.changes.join('\n')).toContain(`"${capName}"`);
    expect(c.changes.some((l) => l.includes(`to the new track "${layerName}"`))).toBe(true);
  });

  it('the thumbnail cache stays under its size limit, least recently used first', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cutroom-thumbs-'));
    try {
      for (let i = 0; i < 5; i += 1) {
        mkdirSync(join(root, `s${i}`));
        writeFileSync(join(root, `s${i}`, 't0001.jpg'), Buffer.alloc(1000));
        utimesSync(join(root, `s${i}`), 1000 + i, 1000 + i);
      }
      await pruneThumbnails(root, 's0', { count: 100, bytes: 2500 });
      expect(readdirSync(root).sort()).toEqual(['s0', 's4']); // oldest out first, but s0 was just made, so it stays
      await pruneThumbnails(root, 's4', { count: 1, bytes: 1e9 });
      expect(readdirSync(root)).toEqual(['s4']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    expect(thumbnailArgs('/v/a.mp4', 1, '/c/t%04d.jpg', false).join(' ')).toContain('scale=w=384:h=96:force_original_aspect_ratio=decrease');
  });

  it('a link whose text names another site shows the real one', () => {
    expect(misleadingHost('google.com', 'https://google.com@evil.com/')).toBe('evil.com');
    expect(misleadingHost('https://apple.com/login', 'https://xn--pple-43d.com/login')).toBe('xn--pple-43d.com');
    expect(misleadingHost('аpple.com', 'https://apple.com')).toBe('apple.com');
    expect(misleadingHost('example.com', 'https://www.example.com/a')).toBeNull();
    expect(misleadingHost('the docs', 'https://evil.com')).toBeNull();
    const out = renderToStaticMarkup(createElement(Markdown, { text: '[google.com](https://google.com@evil.com/) and [docs](https://example.com)', onLink: () => undefined }));
    expect(out).toContain('<span class="md-host" title="Where this link really goes"> (evil.com)</span>');
    expect(out.match(/md-host/g)).toHaveLength(1);
  });

  it('a resumed chat shows at most 200 messages and 20 MB of pictures, and says what it left out', () => {
    const msgs: TranscriptMessage[] = [];
    for (let i = 0; i < 260; i += 1) msgs.push({ type: 'user', message: { content: `message ${i}` } });
    const ev = replayEvents(msgs, 'r');
    expect(ev[0]).toEqual({ type: 'notice', id: 'r:earlier', text: '60 earlier messages not shown.' });
    expect(ev.filter((e) => e.type === 'user')).toHaveLength(200);
    const img = (n: number): TranscriptMessage[] => [
      { type: 'assistant', message: { id: `a${n}`, content: [{ type: 'tool_use', id: 't', name: 'mcp__cutroom__render_preview', input: {} }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { media_type: 'image/jpeg', data: 'x'.repeat(300_000) } }] }] } },
    ];
    const withImages = replayEvents([...img(1), ...img(2), ...img(3)], 'r', { messages: 200, imageBytes: 700_000 });
    const shown = withImages.filter((e) => e.type === 'tool' && e.state === 'done').map((e) => Boolean((e as { images?: string[] }).images));
    expect(shown).toEqual([false, true, true]); // the newest pictures are kept
  });

  it('the same tool and message ids in two turns still make separate cards', () => {
    const turn = (q: string): TranscriptMessage[] => [
      { type: 'user', message: { content: q } },
      { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id: 'toolu_read', name: 'mcp__cutroom__read_project', input: {} }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: 'read' }] } },
    ];
    const ev = transcriptEvents([...turn('one'), ...turn('two')], 'r');
    const cards = new Set(ev.filter((e) => e.type === 'tool').map((e) => (e as { id: string }).id));
    expect(cards.size).toBe(2);
    expect(new Set(ev.filter((e) => e.type === 'text').map((e) => (e as { id: string }).id)).size).toBe(2);
    expect(ev.filter((e) => e.type === 'tool' && e.state === 'done')).toHaveLength(2);
  });
});

describe('bug fixes, part 2', () => {
  it('SRT cleaning keeps real text and removes only markup', () => {
    expect(srtLines('I <3 you')).toEqual(['I <3 you']);
    expect(srtLines('a < b and c > d')).toEqual(['a < b and c > d']);
    expect(srtLines('Hello {name}!')).toEqual(['Hello {name}!']);
    expect(srtLines('<b>Bold</b> <i>it</i> <U>u</U> <font color=\"red\">red</font> {\\an8}top {\\i1}x{\\i0}')).toEqual(['Bold it u red top x']);
    expect(srtLines('00:00:01,000 --> 00:00:02,000')).toEqual(['00:00:01,000 → 00:00:02,000']);
    expect(srtLines('<b>a --> b</b> <3')).toEqual(['a → b <3']);
  });

  it('change lines name tracks as they are at the end of the script, and repeated names get a number', async () => {
    const ed = project();
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const one = (await s.call('layer', ['c1', { end: 30 }])) as { trackId: string };
    const two = (await s.call('layer', ['c1', { end: 30 }])) as { trackId: string };
    const named = (await s.call('layer', ['c1', { end: 30, name: 'Brighter intro' }])) as { trackId: string };
    const again = (await s.call('layer', ['c1', { end: 30, name: 'brighter intro' }])) as { trackId: string };
    const c = s.finish('t')!;
    commit(ed, c);
    const name = (id: string) => ed.doc.tracks.find((t) => t.id === id)!.name;
    expect(name(named.trackId)).toBe('Brighter intro');
    expect(name(again.trackId)).toBe('brighter intro 2');
    expect(name(one.trackId)).not.toBe(name(two.trackId));
    // Each line names its own track by its final name.
    expect(c.changes[0]).toContain(`to the new track "${name(one.trackId)}"`);
    expect(c.changes[1]).toContain(`to the new track "${name(two.trackId)}"`);
    expect(c.changes[3]).toContain('"brighter intro 2"');
  });

  it('link hosts: look-alike domains, trailing dots and email-like text show the real host', () => {
    // A look-alike domain is written out as browsers see it, even when the text matches it.
    expect(misleadingHost('аpple.com', 'https://аpple.com/login')).toBe('xn--pple-43d.com');
    const auto = renderToStaticMarkup(createElement(Markdown, { text: '<https://аpple.com>', onLink: () => undefined }));
    expect(auto).toContain('(xn--pple-43d.com)');
    expect(misleadingHost('paypal.com.', 'https://evil.com/')).toBe('evil.com');
    expect(misleadingHost('paypal.com.', 'https://paypal.com/')).toBeNull();
    expect(misleadingHost('me@paypal.com', 'https://evil.com/')).toBe('evil.com');
    expect(misleadingHost('me@paypal.com', 'https://paypal.com/contact')).toBeNull();
    expect(misleadingHost('https://example.com', 'https://example.com/a')).toBeNull();
  });
});

describe('bug fixes, part 3', () => {
  const videoTrack = (ed: Editor) => ed.doc.tracks.find((t) => t.kind === 'video')!;

  it('a rename line names the track as it was before and after that rename', async () => {
    const ed = project();
    const v = videoTrack(ed);
    const before = v.name;
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    await s.call('renameTrack', [v.id, 'Main']);
    const c = s.finish('t')!;
    expect(c.changes).toEqual([`Renamed track "${before}" to "Main"`]);
  });

  it('two renames of one track read as a chain', async () => {
    const ed = project();
    const v = videoTrack(ed);
    const before = v.name;
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    await s.call('renameTrack', [v.id, 'Draft']);
    await s.call('renameTrack', [v.id, 'Main']);
    const c = s.finish('t')!;
    expect(c.changes).toEqual([`Renamed track "${before}" to "Draft"`, 'Renamed track "Draft" to "Main"']);
  });

  it('a rename and layers in one script: each line names the right tracks', async () => {
    const ed = project();
    const v = videoTrack(ed);
    const before = v.name;
    const s = new ScriptSession(ed.toFile(), VIEW, AGENT, null);
    const one = (await s.call('layer', ['c1', { end: 30, name: 'Glow' }])) as { trackId: string };
    await s.call('renameTrack', [v.id, 'Main']);
    await s.call('renameTrack', [one.trackId, 'Glow final']);
    const two = (await s.call('layer', ['c1', { end: 30, name: 'Grain' }])) as { trackId: string };
    const c = s.finish('t')!;
    commit(ed, c);
    const name = (id: string) => ed.doc.tracks.find((t) => t.id === id)!.name;
    expect(name(one.trackId)).toBe('Glow final');
    expect(name(two.trackId)).toBe('Grain');
    expect(c.changes[0]).toContain('to the new track "Glow final"');
    expect(c.changes).toContain(`Renamed track "${before}" to "Main"`);
    expect(c.changes).toContain('Renamed track "Glow" to "Glow final"');
    expect(c.changes[c.changes.length - 1]).toContain('to the new track "Grain"');
    for (const line of c.changes) expect(line).not.toMatch(/Renamed track "([^"]*)" to "\1"/);
  });

  it('SRT cleaning repeats until no markup is left, and plain characters stay', () => {
    expect(srtLines('<<b>b>still bold?<</b>/b>')).toEqual(['still bold?']);
    expect(srtLines('{{\\an8}\\an8}top')).toEqual(['top']);
    expect(srtLines('<<<i>i>i>deep<</</i>i>/i>')).toEqual(['deep']);
    expect(srtLines('<b​>x</b>')).toEqual(['x']);
    for (const line of srtLines('<<b>b>a<</b>/b> {{\\an8}\\an8}b <<font color=red>font>c')) expect(line).not.toMatch(/<\/?(b|i|u|s|font)\b|\{\\/i);
    expect(srtLines('I <3 you')).toEqual(['I <3 you']);
    expect(srtLines('a < b and c > d')).toEqual(['a < b and c > d']);
    expect(srtLines('Hello {name}!')).toEqual(['Hello {name}!']);
  });
});
