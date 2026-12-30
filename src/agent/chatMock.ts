import type { AgentSdk, PermissionAnswer, SdkMessage, TranscriptMessage } from './chat';
import { CONFIRM_OPEN_COMMENTS, DO_OPEN_COMMENTS, PLAN_OPEN_COMMENTS } from '../shared/chat';
import type { ToolResult } from './tools';
import { CAPTION_WORDS_TAG } from './captionAi';

/** The mock's stand-ins for the Claude caption rules: a few acronyms, and Cyrillic and Greek in Latin letters. */
const MOCK_ACRONYMS: Record<string, string> = { AI: 'artificial intelligence', GPU: 'graphics processing unit', CPU: 'central processing unit', ML: 'machine learning' };
const MOCK_LATIN: Record<string, string> = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch', ы: 'y', э: 'e', ю: 'yu', я: 'ya', ь: '', ъ: '', α: 'a', β: 'v', γ: 'g', δ: 'd', ε: 'e', κ: 'k', λ: 'l', μ: 'm', ο: 'o', π: 'p', ρ: 'r', σ: 's', τ: 't' };
function mockCaptionAnswer(prompt: string): string {
  const open = `<${CAPTION_WORDS_TAG}>\n`;
  const a = prompt.indexOf(open);
  const b = prompt.indexOf(`\n</${CAPTION_WORDS_TAG}>`);
  const block = a >= 0 && b > a ? prompt.slice(a + open.length, b) : '';
  const latin = prompt.includes('Write in Latin letters');
  const acronyms = prompt.includes('Expand acronyms');
  const words: { id: number; text: string }[] = [];
  for (const line of block.split('\n')) {
    const [id, text] = line.split('\t');
    if (!text) continue;
    let next = text;
    const core = text.replace(/[^\p{L}\p{N}]/gu, '');
    if (acronyms && MOCK_ACRONYMS[core]) next = text.replace(core, MOCK_ACRONYMS[core]);
    if (latin && /[\u0370-\u03ff\u0400-\u04ff]/.test(next)) next = [...next].map((ch) => { const lo = ch.toLowerCase(); const t = MOCK_LATIN[lo]; return t === undefined ? ch : ch === lo ? t : t.charAt(0).toUpperCase() + t.slice(1); }).join('');
    if (next !== text) words.push({ id: Number(id), text: next });
  }
  return JSON.stringify({ words });
}

/**
 * A stand-in for the Claude Agent SDK, for tests only (the app uses it only
 * when unpackaged and CUTROOM_CHAT_MOCK=1). It never calls a model: it plays a
 * short scripted turn that calls Cutroom's real tools in process, so the chat
 * panel, tool cards, live edits and Undo all are exercised end to end.
 *   "[slow]" in the message: waits until stopped.
 *   "[helpers]" in the message: two helpers work for three seconds; one adds a caption on a copy of the timeline, which is not shown.
 *   "[wait]" in the message: works for two seconds, then answers.
 *   "[login]" / "[billing]" in the message: answers with that SDK error code.
 *   "[bash]" / "[read]" in the message: the model asks for a built-in tool (it must be refused).
 *   "[check]" in the message: renders a one-second preview (frames as pictures).
 *   "[look]" in the message: looks at the first video in Media (look_at_footage: a contact sheet as a picture).
 *   "[feedback]": writes a report about Cutroom (write_feedback: a card with the report).
 *   "[approve]": the model asks to run a command, as Claude Code asks (an approval card with
 *     "Always allow" in All files and tools; refused in Project and Cutroom tools, where it is out of scope).
 *   "[download]": download_to_media for a 3D model (CC BY 4.0, credited); in Project and Cutroom
 *     tools the tool asks the person first. (The mock does not play Claude Code's own question for it.)
 *   "[repeat]": render_preview four times in a row (one grouped card in the panel).
 *   "beat drop marker": adds a purple "Beat drop" marker at the playhead (a tag, not a comment).
 *   The "Do open comments" request: reads the project and handles the open
 *   comments it finds there (none: says so). The plan request lists them only.
 *   "brighter" in the message: brightens the intro as an edit on the clip, as the prompt asks.
 *   "this part" or "here" with a marked part in the context: makes that part black and white (a range edit on V1).
 *   "shrink": shrinks the first video into the top-left corner at 0:01, one call, as the prompt asks.
 *   "auto captions": generateCaptions in one call (Karaoke look, fillers removed).
 *   "animation" or "exploded view": make_animation at the playhead, 3 s; with a model path
 *     in the message ("media/board.gltf"), an exploded view of it with labels; else animated text.
 *   anything else: adds the caption "Hello from Claude" at the playhead.
 * Each session's messages are kept like a transcript, for resuming (getSessionMessages).
 */

/** The mock's animations: a title that slides in, and an exploded view of a project model. */
export const MOCK_TEXT_CODE = `import { AbsoluteFill, interpolate, useCurrentFrame } from 'remotion';
export default function Animation({ title }: { title: string }) {
  const frame = useCurrentFrame();
  const y = interpolate(frame, [0, 20], [80, 0], { extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill style={{ alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ transform: \`translateY(\${y}px)\`, color: 'white', font: '700 96px Inter, system-ui, sans-serif', textShadow: '0 4px 12px rgba(0,0,0,0.9)' }}>{title}</div>
    </AbsoluteFill>
  );
}`;
export const MOCK_EXPLODED_CODE = `import { AbsoluteFill, interpolate, useCurrentFrame, useVideoConfig } from 'remotion';
import { useMemo } from 'react';
import { Scene3D, useModel, fitModel, modelParts, explode, toScreen } from 'cutroom';
export default function Animation({ labels }: { labels: string[] }) {
  const frame = useCurrentFrame();
  const { width, height, durationInFrames: d } = useVideoConfig();
  const model = useModel('MODEL_PATH');
  const parts = useMemo(() => modelParts(fitModel(model, 3)), [model]);
  const amount = interpolate(frame, [0, d / 3, (2 * d) / 3, d - 1], [0, 1, 1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  explode(parts, amount);
  const camera = { position: [0, 2.5, 4] as [number, number, number], lookAt: [0, 0, 0] as [number, number, number], fov: 40 };
  return (
    <AbsoluteFill>
      <Scene3D camera={camera}>
        <ambientLight intensity={0.8} />
        <directionalLight position={[3, 5, 4]} intensity={1.2} />
        <primitive object={model} />
      </Scene3D>
      {parts.slice(0, labels.length).map((p, i) => {
        const at = toScreen([p.center[0] + p.direction[0] * amount, p.center[1] + p.direction[1] * amount, p.center[2] + p.direction[2] * amount], camera, width, height);
        return <div key={i} style={{ position: 'absolute', left: at.x, top: at.y, opacity: amount, color: 'white', font: '700 40px Inter, system-ui, sans-serif', textShadow: '0 2px 8px black' }}>{labels[i]}</div>;
      })}
    </AbsoluteFill>
  );
}`;

interface MockTool {
  name: string;
  handler(args: Record<string, unknown>, extra: unknown): Promise<ToolResult>;
}

export interface MockCall {
  prompt: string;
  /** Kinds of the content blocks sent after the text (attachments): "image", "document", "text". */
  blocks?: string[];
  /** The text of those blocks (attachment wrappers and their content). */
  blockTexts?: string[];
  options: Record<string, unknown>;
  /** Answers the permission callback gave (for "[bash]" and "[read]"). */
  permissions?: PermissionAnswer[];
  /** The Cutroom tools the turn was given (by name). */
  tools?: string[];
}

/** What the mock "saved" per session, like Claude Code's transcript files (shared by every mock instance). */
const transcripts = new Map<string, TranscriptMessage[]>();
let sessions = 0;
let turns = 0;

export function createMockSdk(record: MockCall[] = []): AgentSdk {
  return {
    getSessionMessages: async (sessionId) => structuredClone(transcripts.get(sessionId) ?? []),
    // Like the SDK's: undefined when the session's transcript is not there.
    getSessionInfo: async (sessionId) => (transcripts.has(sessionId) ? { sessionId } : undefined),
    tool: (name, _description, _shape, handler) => ({ name, handler }) satisfies MockTool,
    createSdkMcpServer: (options) => ({ type: 'sdk', name: options.name, tools: options.tools as MockTool[] }),
    query: ({ prompt: rawPrompt, options }) => {
      // A streamed user message (attachments): its first text block is the prompt; the rest are recorded.
      let prompt = typeof rawPrompt === 'string' ? rawPrompt : '';
      const { mcpServers, abortController, env: _env, canUseTool, hooks, ...rest } = options as {
        mcpServers: Record<string, { tools: MockTool[] }>;
        abortController: AbortController;
        env?: unknown;
        canUseTool?: (tool: string, input: Record<string, unknown>, o: { signal: AbortSignal; toolUseID: string; title?: string; suggestions?: unknown[] }) => Promise<PermissionAnswer>;
        hooks?: { PreToolUse?: { hooks: ((input: unknown) => Promise<unknown>)[] }[] };
      };
      // As in the real SDK, the PreToolUse hook runs before the permission callback (functions are recorded as flags).
      const preToolUse = hooks?.PreToolUse?.[0]?.hooks?.[0];
      const entry: MockCall = { prompt, options: { ...rest, hasPermissionCallback: typeof canUseTool === 'function', hasPreToolUseHook: typeof preToolUse === 'function' } };
      record.push(entry);
      const tools = new Map((mcpServers?.cutroom_chat?.tools ?? []).map((t) => [t.name, t]));
      entry.tools = [...tools.keys()];
      const session = (options.resume as string | undefined) ?? `mock-session-${String(++sessions).padStart(4, '0')}-0000-0000-000000000000`;
      const abort = abortController;
      const call = async (name: string, args: Record<string, unknown>) => tools.get(name)!.handler(args, {});
      const text = (r: ToolResult) => (r.content.find((c) => c.type === 'text') as { text: string } | undefined)?.text ?? '';
      let n = 0;
      // Ids are unique per turn, as real transcripts are.
      const turnNo = ++turns;
      const id = () => `msg_mock_${turnNo}_${++n}`;
      async function* run(): AsyncGenerator<SdkMessage> {
        if (typeof rawPrompt !== 'string') {
          for await (const m of rawPrompt as AsyncIterable<{ message: { content: { type: string; text?: string }[] } }>) {
            const [first, ...rest] = m.message.content;
            prompt = first?.text ?? '';
            entry.prompt = prompt;
            entry.blocks = rest.map((b) => b.type);
            entry.blockTexts = rest.filter((b) => b.type === 'text').map((b) => b.text ?? '');
          }
        }
        yield { type: 'system', subtype: 'init', session_id: session };
        // The caption rules' text-only pass: words with ids in, changed words with the same ids out.
        if (prompt.includes(`<${CAPTION_WORDS_TAG}>`)) {
          yield { type: 'result', subtype: 'success', is_error: false, result: mockCaptionAnswer(prompt), session_id: session };
          return;
        }
        for (const [tag, code] of [['[login]', 'authentication_failed'], ['[billing]', 'billing_error']] as const) {
          if (!prompt.includes(tag)) continue;
          yield { type: 'assistant', session_id: session, error: code, message: { id: id(), content: [{ type: 'text', text: 'API Error' }] } };
          yield { type: 'result', subtype: 'success', is_error: true, result: 'API Error', session_id: session };
          return;
        }
        if (prompt.includes('[bash]') || prompt.includes('[read]')) {
          const tool = prompt.includes('[bash]') ? 'Bash' : 'Read';
          const input = tool === 'Bash' ? { command: 'ls -la ~', description: 'List the home folder' } : { file_path: '/etc/hosts' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_bash_${turnNo}`, name: tool, input }] } };
          // As in the real SDK: a tool that is not pre-approved goes through the permission callback.
          const answer = canUseTool ? await canUseTool(tool, input, { signal: abort.signal, toolUseID: `toolu_bash_${turnNo}` }) : ({ behavior: 'deny', message: 'no callback' } as PermissionAnswer);
          (entry.permissions ??= []).push(answer);
          const ran = answer.behavior === 'allow';
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_bash_${turnNo}`, is_error: !ran, content: [{ type: 'text', text: ran ? 'total 0' : answer.message }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: ran ? 'I listed the folder.' : 'Understood, I did not run it.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session };
          return;
        }
        // An approval request (a command at Full, refused at Cutroom + web), a download, and the same tool four times.
        if (prompt.includes('[approve]')) {
          const input = { command: 'ls media', description: 'List the media folder' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_cmd_${turnNo}`, name: 'Bash', input }] } };
          // As Claude Code asks in Default mode: its own sentence and a suggested rule for "Always allow".
          const ask = { signal: abort.signal, toolUseID: `toolu_cmd_${turnNo}`, title: 'Claude wants to run ls media', suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }], behavior: 'allow', destination: 'localSettings' }] };
          const hook = (await preToolUse?.({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: input })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } | undefined;
          const blocked = hook?.hookSpecificOutput?.permissionDecision === 'deny' ? ({ behavior: 'deny', message: hook.hookSpecificOutput.permissionDecisionReason ?? 'Denied by a hook.' } as PermissionAnswer) : null;
          const answer = blocked ?? (canUseTool ? await canUseTool('Bash', input, ask) : ({ behavior: 'deny', message: 'no callback' } as PermissionAnswer));
          (entry.permissions ??= []).push(answer);
          const ran = answer.behavior === 'allow';
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_cmd_${turnNo}`, is_error: !ran, content: [{ type: 'text', text: ran ? 'clip.mp4' : answer.message }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: ran ? 'The media folder has clip.mp4.' : 'Understood, I did not run it.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session };
          return;
        }
        if (prompt.includes('[download]')) {
          const input = { url: 'https://models.example.com/files/arduino-uno.glb', filename: 'arduino-uno.glb', license: 'CC BY 4.0', credit: 'Jane Maker' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_dl_${turnNo}`, name: 'mcp__cutroom_chat__download_to_media', input }] } };
          const r = await call('download_to_media', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_dl_${turnNo}`, is_error: Boolean(r.isError), content: [{ type: 'text', text: text(r) }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: r.isError ? 'Nothing was downloaded.' : 'The model is in media, with its credit.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session };
          return;
        }
        if (prompt.includes('[skill]')) {
          // Claude opens a skill before the job: the panel shows "Used skill: Cutroom editing" (or that there is none of that name).
          const input = { name: 'cutroom-editing' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_skill_${turnNo}`, name: 'mcp__cutroom_chat__open_skill', input }] } };
          const r = await call('open_skill', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_skill_${turnNo}`, is_error: Boolean(r.isError), content: [{ type: 'text', text: text(r) }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: r.isError ? 'That skill is turned off.' : 'I read the editing skill.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session };
          return;
        }
        if (prompt.includes('[feedback]')) {
          const input = {
            title: 'Copy the look of one title to the others',
            happened: 'I made 14 titles. Each one needed the same font, size and shadow, and I had to set them one by one.',
            wanted: 'Select one title and give its look to the rest.',
          };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_fb_${turnNo}`, name: 'mcp__cutroom_chat__write_feedback', input }] } };
          const r = await call('write_feedback', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_fb_${turnNo}`, is_error: Boolean(r.isError), content: [{ type: 'text', text: text(r) }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: r.isError ? 'I could not write the report.' : 'The report is in the card.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session };
          return;
        }
        if (prompt.includes('[repeat]')) {
          // The same tool four times in a row: the panel folds them into one card ("Previewed its work ×4").
          for (let i = 0; i < 4; i += 1) {
            const input = { from: i * 15, to: i * 15 + 15, frames: 1 };
            yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_rep_${turnNo}_${i}`, name: 'mcp__cutroom_chat__render_preview', input }] } };
            const r = await call('render_preview', input);
            const content = r.content.map((c) => (c.type === 'text' ? c : { type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } }));
            yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_rep_${turnNo}_${i}`, is_error: Boolean(r.isError), content }] } };
          }
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: 'I checked four moments; they all look right.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session };
          return;
        }
        if (prompt.includes('[helpers]')) {
          const tasks = (n: number) => ({ type: 'system', subtype: 'background_tasks_changed', session_id: session, tasks: Array.from({ length: n }, (_, i) => ({ task_id: `h${i}`, task_type: 'local_agent' })) });
          const version = async () => (JSON.parse(text(await call('read_project', {}))) as { version: string }).version;
          await call('run_script', { version: await version(), code: `await cutroom.timelines.duplicate(undefined, { name: 'Helper' });` });
          yield tasks(2);
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session };
          await new Promise((r) => setTimeout(r, 3000));
          const input = { version: await version(), timeline: 'Helper', description: 'Helper caption', code: `await cutroom.addCaption({ text: 'From a helper', start: '2s', duration: '1s' });` };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_helper_${turnNo}`, name: 'mcp__cutroom_chat__run_script', input }] } };
          const r = await call('run_script', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_helper_${turnNo}`, is_error: Boolean(r.isError), content: r.content }] } };
          yield tasks(0);
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: 'Both helpers are done.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session };
          return;
        }
        if (prompt.includes('[check]')) {
          const input = { from: 0, to: '1s', frames: 2 };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_check_${turnNo}`, name: 'mcp__cutroom_chat__render_preview', input }] } };
          const r = await call('render_preview', input);
          // As in the real SDK, the tool result carries the pictures as image blocks.
          const content = r.content.map((c) => (c.type === 'text' ? c : { type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } }));
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_check_${turnNo}`, is_error: Boolean(r.isError), content }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: 'The first second looks right.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session };
          return;
        }
        if (prompt.includes('[look]')) {
          // Media's first video by name, as a model would pass it after read_project.
          const project = JSON.parse(text(await call('read_project', {}))) as { media?: { name: string; kind: string }[] };
          const input = { media: project.media?.find((m) => m.kind === 'video')?.name ?? '', frames: 6 };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_look_${turnNo}`, name: 'mcp__cutroom_chat__look_at_footage', input }] } };
          const r = await call('look_at_footage', input);
          const content = r.content.map((c) => (c.type === 'text' ? c : { type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } }));
          // (As Claude Code does: a line after the answer for each picture it saved.)
          content.push({ type: 'text', text: '[Image: source: /tmp/picture-1.jpg]' });
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_look_${turnNo}`, is_error: Boolean(r.isError), content }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: r.isError ? 'I could not look at the footage.' : 'I looked at the footage.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session };
          return;
        }
        if (prompt.includes('[wait]')) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: 'I waited two seconds.' }] } };
          yield { type: 'result', subtype: 'success', session_id: session };
          return;
        }
        if (prompt.includes('[slow]')) {
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: 'Thinking about it for a long time...' }] } };
          await new Promise<void>((_resolve, reject) => {
            if (abort.signal.aborted) reject(new Error('aborted'));
            abort.signal.addEventListener('abort', () => reject(new Error('Claude Code process aborted by user')));
          });
          return;
        }
        // The user's message is what follows the context block; the request is matched exactly.
        const userText = prompt.slice(prompt.indexOf('</cutroom-context>') + '</cutroom-context>'.length).trim();
        // "this part": what the system prompt asks: an adjustment on the range from the context block.
        const ctx = /<cutroom-context>([\s\S]*?)<\/cutroom-context>/.exec(prompt);
        const marked = ctx ? (JSON.parse(ctx[1]) as { range?: { startFrame: number; endFrame: number } }).range : undefined;
        if (/this part|here/i.test(userText) && marked) {
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_read_${turnNo}`, name: 'mcp__cutroom_chat__read_project', input: {} }] } };
          const r = await call('read_project', {});
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_read_${turnNo}`, content: [{ type: 'text', text: text(r) }] }] } };
          const p = JSON.parse(text(r)) as { version: string };
          const code = `await cutroom.setFilter('V1', 'mono', { range: { start: ${marked.startFrame}, end: ${marked.endFrame} } });`;
          const input = { code, version: p.version, description: 'Made the range black and white' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_edit_${turnNo}`, name: 'mcp__cutroom_chat__run_script', input }] } };
          const edit = await call('run_script', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_edit_${turnNo}`, is_error: Boolean(edit.isError), content: [{ type: 'text', text: text(edit) }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: edit.isError ? `That did not work: ${text(edit)}` : 'Done: the range you marked is black and white.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, total_cost_usd: 0 };
          return;
        }
        if (/beat drop marker/i.test(userText)) {
          // A tag goes on as a marker (a note to self), not a comment, as the prompt asks.
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_read_${turnNo}`, name: 'mcp__cutroom_chat__read_project', input: {} }] } };
          const r = await call('read_project', {});
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_read_${turnNo}`, content: [{ type: 'text', text: text(r) }] }] } };
          const p = JSON.parse(text(r)) as { version: string; view: { playhead: number } };
          const input = { code: `await cutroom.addMarker({ at: ${p.view.playhead}, name: 'Beat drop', color: 'purple' });`, version: p.version, description: 'Marked the beat drop' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_edit_${turnNo}`, name: 'mcp__cutroom_chat__run_script', input }] } };
          const edit = await call('run_script', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_edit_${turnNo}`, is_error: Boolean(edit.isError), content: [{ type: 'text', text: text(edit) }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: edit.isError ? `That did not work: ${text(edit)}` : 'Added a purple "Beat drop" marker at the playhead.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, total_cost_usd: 0 };
          return;
        }
        if (/shrink/i.test(userText)) {
          // What the system prompt and api_docs ask for: one preset call (keyframes the person can change).
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_read_${turnNo}`, name: 'mcp__cutroom_chat__read_project', input: {} }] } };
          const r = await call('read_project', {});
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_read_${turnNo}`, content: [{ type: 'text', text: text(r) }] }] } };
          const p = JSON.parse(text(r)) as { version: string };
          const code = `const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
await cutroom.shrinkToCorner(v, { corner: 'top-left', at: '1s' });`;
          const input = { code, version: p.version, description: 'Shrank the video into the top-left corner' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_edit_${turnNo}`, name: 'mcp__cutroom_chat__run_script', input }] } };
          const edit = await call('run_script', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_edit_${turnNo}`, is_error: Boolean(edit.isError), content: [{ type: 'text', text: text(edit) }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: edit.isError ? `That did not work: ${text(edit)}` : 'Done: at 0:01 the video shrinks into the top-left corner. The keyframes are on the clip; drag them to change the timing.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, total_cost_usd: 0 };
          return;
        }
        if (/remove (the )?background/i.test(userText)) {
          // One call on the top video clip (the cut-out is made in the background).
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_read_${turnNo}`, name: 'mcp__cutroom__read_project', input: {} }] } };
          const r = await call('read_project', {});
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_read_${turnNo}`, content: [{ type: 'text', text: text(r) }] }] } };
          const p = JSON.parse(text(r)) as { version: string };
          const code = `const vs = (await cutroom.project()).clips.filter((c) => c.kind === 'video');
const top = vs.sort((a, b) => b.track.localeCompare(a.track))[0];
await cutroom.removeBackground(top);`;
          const input = { code, version: p.version, description: 'Removed the background' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_edit_${turnNo}`, name: 'mcp__cutroom__run_script', input }] } };
          const edit = await call('run_script', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_edit_${turnNo}`, is_error: Boolean(edit.isError), content: [{ type: 'text', text: text(edit) }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: edit.isError ? `That did not work: ${text(edit)}` : 'Done: Remove background is on. The cut-out is being made in the background (see Tasks); the clip switches to it when it is ready.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, total_cost_usd: 0 };
          return;
        }
        if (/auto captions/i.test(userText)) {
          // One call, the same job and captions as the sheet (Karaoke look, no fillers).
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_read_${turnNo}`, name: 'mcp__cutroom_chat__read_project', input: {} }] } };
          const r = await call('read_project', {});
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_read_${turnNo}`, content: [{ type: 'text', text: text(r) }] }] } };
          const p = JSON.parse(text(r)) as { version: string };
          const code = `const r = await cutroom.generateCaptions({ style: 'Karaoke', rules: { fillers: true } });
return r.status === 'done' ? r.captions.length + ' captions' : 'still transcribing';`;
          const input = { code, version: p.version, description: 'Added auto captions' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_edit_${turnNo}`, name: 'mcp__cutroom_chat__run_script', input }] } };
          const edit = await call('run_script', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_edit_${turnNo}`, is_error: Boolean(edit.isError), content: [{ type: 'text', text: text(edit) }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: edit.isError ? `That did not work: ${text(edit)}` : 'Done: auto captions are on the Captions track, in the Karaoke look.' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, total_cost_usd: 0 };
          return;
        }
        if (/animation|exploded view/i.test(userText)) {
          // One make_animation call (the code is a plain argument), as the tool's guide asks.
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_read_${turnNo}`, name: 'mcp__cutroom_chat__read_project', input: {} }] } };
          const r = await call('read_project', {});
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_read_${turnNo}`, content: [{ type: 'text', text: text(r) }] }] } };
          const p = JSON.parse(text(r)) as { version: string; view: { playhead: number } };
          const model = /\bmedia\/[\w./-]+\.(glb|gltf|stl)\b/i.exec(userText)?.[0];
          const input = model
            ? { title: 'Exploded view', code: MOCK_EXPLODED_CODE.replace('MODEL_PATH', model), start: p.view.playhead, duration: '3s', props: { labels: ['Chip', 'Port', 'Headers'] }, assets: [model], version: p.version }
            : { title: 'Title card', code: MOCK_TEXT_CODE, start: p.view.playhead, duration: '3s', props: { title: 'Hello from Claude' }, version: p.version };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_anim_${turnNo}`, name: 'mcp__cutroom_chat__make_animation', input }] } };
          const made = await call('make_animation', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_anim_${turnNo}`, is_error: Boolean(made.isError), content: [{ type: 'text', text: text(made) }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: made.isError ? `That did not work: ${text(made)}` : 'The animation is on a new track at the playhead. It renders in the background (see Tasks).' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, total_cost_usd: 0 };
          return;
        }
        // "make 3 versions with different hooks" (timelines) and "try a version" (a proposal).
        const variants = /versions? with different hooks/i.test(userText);
        if (variants || /try a version/i.test(userText)) {
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_read_${turnNo}`, name: 'mcp__cutroom_chat__read_project', input: {} }] } };
          const r = await call('read_project', {});
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_read_${turnNo}`, content: [{ type: 'text', text: text(r) }] }] } };
          const p = JSON.parse(text(r)) as { version: string };
          const code = variants
            ? `const base = (await cutroom.timelines.list()).find((t) => t.editing);
for (const [i, hook] of ['Wait for the end', 'Nobody tells you this', 'I tried it for a week'].entries()) {
  await cutroom.useTimeline(await cutroom.timelines.duplicate(base, { name: 'Hook ' + (i + 1) }));
  await cutroom.addText({ kind: 'title', text: hook, start: 0, length: '2s', style: 'Title', track: 'new' });
}`
            : `await cutroom.openProposal();
for (const c of (await cutroom.project()).clips.filter((c) => c.kind === 'video')) await cutroom.setFilter(c, 'warm');
await cutroom.addText({ kind: 'title', text: 'A warmer cut', start: 0, length: '2s', style: 'Title', track: 'new' });`;
          const input = { code, version: p.version, description: variants ? 'Made 3 versions with different hooks' : 'Proposed a warmer version' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_edit_${turnNo}`, name: 'mcp__cutroom_chat__run_script', input }] } };
          const edit = await call('run_script', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_edit_${turnNo}`, is_error: Boolean(edit.isError), content: [{ type: 'text', text: text(edit) }] }] } };
          const said = variants ? 'Done: three timelines, Hook 1 to Hook 3, each with its own opening title. Check them in the Export dialog for one file per timeline.' : 'My version is ready: switch between Yours and Claude\u2019s above the preview, then Accept or Reject.';
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: edit.isError ? `That did not work: ${text(edit)}` : said }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, total_cost_usd: 0 };
          return;
        }
        if (/brighter/i.test(userText)) {
          // What the system prompt and api_docs ask for: a range edit on the first 3 s of the clip (no split).
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_read_${turnNo}`, name: 'mcp__cutroom_chat__read_project', input: {} }] } };
          const r = await call('read_project', {});
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_read_${turnNo}`, content: [{ type: 'text', text: text(r) }] }] } };
          const p = JSON.parse(text(r)) as { version: string };
          const code = `const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
await cutroom.setColor(v, { exposure: 0.4 }, { range: { start: v.start, end: Math.min(v.end, v.start + (await cutroom.frames('3s'))) } });`;
          const input = { code, version: p.version, description: 'Brightened the intro' };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_edit_${turnNo}`, name: 'mcp__cutroom_chat__run_script', input }] } };
          const edit = await call('run_script', input);
          yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_edit_${turnNo}`, is_error: Boolean(edit.isError), content: [{ type: 'text', text: text(edit) }] }] } };
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: 'Done. The **Brighter intro** is an edit on the first 3 seconds of your clip, without a split:\n\n- a band on that part of the clip shows it\n- click the band to change it, or Reset to take it off' }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, total_cost_usd: 0 };
          return;
        }
        const plan = userText === PLAN_OPEN_COMMENTS;
        const comments = plan || userText === DO_OPEN_COMMENTS || userText === CONFIRM_OPEN_COMMENTS;
        yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: comments ? 'I will do the open comments.' : 'I will add the caption.' }, { type: 'tool_use', id: `toolu_read_${turnNo}`, name: 'mcp__cutroom_chat__read_project', input: {} }] } };
        const read = await call('read_project', {});
        yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_read_${turnNo}`, content: [{ type: 'text', text: text(read) }] }] } };
        const project = JSON.parse(text(read)) as { version: string; view: { playhead: number }; comments: { text: string }[] };
        if (comments && (plan || project.comments.length === 0)) {
          const list = project.comments.map((c, i) => `${i + 1}. "${c.text}": I would add a caption for it.`).join('\n');
          yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: project.comments.length === 0 ? 'There are no open comments.' : `Here is what I would do:\n${list}\nShall I go ahead?` }] } };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, total_cost_usd: 0 };
          return;
        }
        const code = comments
          ? `for (const c of await cutroom.comments.list({ by: 'person' })) { await cutroom.addText({ text: 'Fixed: ' + c.text.slice(0, 20), start: c.at, length: '1s' }); await cutroom.comments.resolve(c, 'Added a caption for it.'); }`
          : `await cutroom.addText({ text: 'Hello from Claude', start: ${project.view.playhead}, length: '2s' });`;
        const input = { code, version: project.version, description: comments ? 'Did the open comments' : 'Added a caption' };
        yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'tool_use', id: `toolu_edit_${turnNo}`, name: 'mcp__cutroom_chat__run_script', input }] } };
        const edit = await call('run_script', input);
        yield { type: 'user', session_id: session, message: { content: [{ type: 'tool_result', tool_use_id: `toolu_edit_${turnNo}`, is_error: Boolean(edit.isError), content: [{ type: 'text', text: text(edit) }] }] } };
        yield { type: 'assistant', session_id: session, message: { id: id(), content: [{ type: 'text', text: edit.isError ? `That did not work: ${text(edit)}` : comments ? 'Done: each comment is resolved with a note.' : 'Done: the caption is on the timeline.' }] } };
        yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, total_cost_usd: 0 };
      }
      // Keep a transcript per session, as Claude Code does on disk.
      async function* recorded(): AsyncGenerator<SdkMessage> {
        const log = transcripts.get(session) ?? [];
        transcripts.set(session, log);
        log.push({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null });
        for await (const m of run()) {
          if ((m.type === 'assistant' || m.type === 'user') && m.message) log.push({ type: m.type, message: structuredClone(m.message), parent_tool_use_id: null });
          yield m;
        }
      }
      return Object.assign(recorded(), { interrupt: async () => abort.abort() });
    },
  };
}

/**
 * The e2e run's "account" model list (Query.supportedModels() rows): the recommended default, two
 * models, and one that no built-in list knows (a newer model), so the picker's live names are tested.
 */
export const MOCK_MODELS = [
  { value: 'default', displayName: 'Default (recommended)', description: 'Opus 6 for this account' },
  { value: 'claude-opus-6', displayName: 'Opus 6', description: 'Newest and most capable' },
  { value: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5', description: 'Fast and capable' },
  { value: 'claude-haiku-5-5', displayName: 'Haiku 5.5', description: 'Fastest' },
  { value: 'claude-fable-5-2', displayName: 'Fable 5.2', description: 'Most capable for your hardest and longest-running tasks' },
  { value: 'claude-opus-5-5', displayName: 'Opus 5.5', description: 'Best for everyday, complex tasks' },
  { value: 'claude-haiku-4-5', displayName: 'Haiku 4.5', description: 'Fastest for quick answers' },
];
