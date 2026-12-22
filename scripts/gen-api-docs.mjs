#!/usr/bin/env node
// Generates the agent-facing API reference (the api_docs tool) from src/api/types.ts.
//   node scripts/gen-api-docs.mjs          write src/api/apiDocs.generated.ts
//   node scripts/gen-api-docs.mjs --print  print the reference
// A unit test fails when the generated file is out of date with the types.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const typesPath = join(root, 'src', 'api', 'types.ts');
const outPath = join(root, 'src', 'api', 'apiDocs.generated.ts');

// Each example is its own script (one block = one run_script call). A unit test runs
// them in order against a small project, so the examples can never drift from the API.
const EXAMPLES = `## Examples (each block is one run_script call)

\`\`\`js
// Read first: the version token goes into run_script.
const p = await cutroom.project();
return { version: p.version, clips: p.clips.length };
\`\`\`

\`\`\`js
// Split the first video clip 2 seconds in and ripple delete the left part (closing the gap).
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
const [left] = await cutroom.split(v, v.start + (await cutroom.frames('2s')));
await cutroom.remove(left, { ripple: true });
\`\`\`

\`\`\`js
// Captions on a track of their own (the first call makes it, the next reuses it), and a title.
const first = await cutroom.addText({ text: 'Hello *world*', start: '0s', end: '2.5s', track: 'new' });
await cutroom.addText({ text: 'And welcome', start: '2.5s', end: '4s', track: first.trackId });
await cutroom.addText({ kind: 'title', text: 'Day 1', start: 0, length: '1.5s', style: 'Title', position: { y: -300 }, track: 'new' });
\`\`\`

\`\`\`js
// "Make the intro brighter": an adjustment on the first 3 s of the clip (no split). The person
// sees a band on that range with your name and can reset just that adjustment.
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
const part = await cutroom.setColor(v, { exposure: 0.4 }, { range: { start: v.start, end: v.start + (await cutroom.frames('3s')) } });
return part.id;
\`\`\`

\`\`\`js
// An adjustment across cuts: vivid from 1 s to 4 s on every clip of V1 under it; then make it a
// little longer, and quieter audio over the same range. adjustments.remove(id) takes one off.
const look = await cutroom.setFilter('V1', 'vivid', { range: { start: '1s', end: '4s' } });
await cutroom.adjustments.update(look, { end: '4.5s' });
await cutroom.setAudio('V1', { volume: 0.5 }, { range: { start: '1s', end: '4.5s' } });
return (await cutroom.adjustments.list()).map((r) => [r.edit, r.start, r.end, r.parts.length]);
\`\`\`

\`\`\`js
// A warmer color, a fade from black and quieter audio, all on the clip; then take one edit back off.
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
await cutroom.setFilter(v, 'warm');
await cutroom.setTransition(v, 'in', 'fadeBlack', '0.5s');
await cutroom.setAudio(v, { volume: 0.7, fadeOut: '1s' });
await cutroom.resetEdit(v, 'look');
\`\`\`

\`\`\`js
// Do the person's open comments (not your own questions), resolving each with a reply.
for (const c of await cutroom.comments.list({ by: 'person' })) {
  await cutroom.addText({ text: 'Fixed', start: c.at, length: '1s' });
  await cutroom.comments.resolve(c, 'Added the caption you asked for.');
}
\`\`\`

\`\`\`js
// "Shrink my face into the top left at 0:03": one call (eased keyframes at 3 s and 3.5 s). Then a
// manual duck: the sound dips to 30% at 1 s and comes back at 2.5 s. Keyframes stick to the footage.
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
await cutroom.shrinkToCorner(v, { corner: 'top-left', at: '3s' });
await cutroom.animate(v, 'volume', [['1s', 1], ['1.5s', 0.3], ['2s', 0.3], ['2.5s', 1]]);
return (await cutroom.clip(v)).keyframes;
\`\`\`

\`\`\`js
// Start a media job (a NEW file from the original); it runs after this script ends.
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
const job = await cutroom.media.derive(v.media, 'stabilize', { strength: 'light' });
return job.id; // check later with cutroom.media.jobs() or read_project
\`\`\`

\`\`\`js
// A later script: swap a finished job's file into the clip (one undo step; the original file
// stays in Media). Pass { overlay: true } instead to put it on a new track above, when asked.
const job = (await cutroom.media.jobs()).find((j) => j.status === 'done' && !j.used);
if (!job) return 'Not done yet: try again in a moment.';
const steady = await cutroom.media.useJob(job.id);
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video' && c.track === 'V1');
await cutroom.replaceMedia(v, steady);
\`\`\`

\`\`\`js
// Media files you could import from the project folder.
return (await cutroom.media.listFolder()).filter((f) => !f.inProject).map((f) => f.path);
\`\`\`

\`\`\`js
// A 20x time-lapse, then a Hero speed ramp instead; then a custom ramp.
const v = (await cutroom.project()).clips.find((c) => c.kind === 'video');
await cutroom.setSpeed(v, 20);
await cutroom.setSpeedCurve(v, 'hero');
await cutroom.setSpeedCurve(v, { points: [{ at: 0, speed: 1 }, { at: 0.5, speed: 0.3 }, { at: 1, speed: 4 }] });
\`\`\`

\`\`\`js
// Trial reels: three versions with different hooks, each a copy of this timeline with its own title.
const base = (await cutroom.timelines.list()).find((t) => t.editing);
for (const [i, hook] of ['Wait for the end', 'Nobody tells you this', 'I tried it for a week'].entries()) {
  await cutroom.useTimeline(await cutroom.timelines.duplicate(base, { name: \`Hook \${i + 1}\` }));
  await cutroom.addText({ kind: 'title', text: hook, start: 0, length: '2s', style: 'Title', track: 'new' });
}
\`\`\`

\`\`\`js
// A big change as a proposal: the person compares it with theirs, then accepts or rejects it.
await cutroom.openProposal();
for (const c of (await cutroom.project()).clips.filter((c) => c.kind === 'video')) await cutroom.setFilter(c, 'warm');
\`\`\`
`;

// Only the comment right before a declaration (the file's own header comment is not its doc).
function docOf(node) {
  const parts = (node.jsDoc ?? []).slice(-1).map((d) => (typeof d.comment === 'string' ? d.comment : (d.comment ?? []).map((c) => c.text).join('')));
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function blockDocOf(node) {
  return (node.jsDoc ?? [])
    .slice(-1)
    .map((d) => (typeof d.comment === 'string' ? d.comment : (d.comment ?? []).map((c) => c.text).join('')))
    .join('\n')
    .trim();
}

function text(node, sf) {
  return node.getText(sf).replace(/\s+/g, ' ').trim();
}

function member(m, sf, indent, prefix = '') {
  const lines = [];
  const doc = docOf(m);
  if (ts.isPropertySignature(m) && m.type && ts.isTypeLiteralNode(m.type) && m.type.members.every((x) => ts.isMethodSignature(x) || ts.isPropertySignature(x))) {
    // A namespace such as comments: { list(): ...; add(...): ... }
    const name = `${prefix}${m.name.getText(sf)}`;
    lines.push('');
    lines.push(`${indent}${name}.*${doc ? `  // ${doc}` : ''}`);
    for (const x of m.type.members) lines.push(...member(x, sf, indent, `${name}.`));
    return lines;
  }
  let sig;
  if (ts.isMethodSignature(m)) {
    const params = m.parameters.map((p) => text(p, sf)).join(', ');
    sig = `${prefix}${m.name.getText(sf)}(${params}): ${m.type ? text(m.type, sf) : 'void'}`;
  } else if (ts.isPropertySignature(m)) {
    sig = `${prefix}${m.name.getText(sf)}${m.questionToken ? '?' : ''}: ${m.type ? text(m.type, sf) : 'unknown'}`;
  } else {
    sig = text(m, sf);
  }
  lines.push(`${indent}${sig}${doc ? `  // ${doc}` : ''}`);
  return lines;
}

/** The code of each example block in the reference, in order (the test runs them). */
export function exampleScripts(docs) {
  return [...docs.matchAll(/\`\`\`js\n([\s\S]*?)\`\`\`/g)].map((m) => m[1]);
}

/** The reference text for a types.ts source. */
export function buildApiDocs(source) {
  const sf = ts.createSourceFile('types.ts', source, ts.ScriptTarget.ES2022, true);
  const header = [];
  const types = [];
  const api = [];
  // The file's leading block comment is the introduction.
  const lead = /^\/\*\*([\s\S]*?)\*\//.exec(source);
  if (lead) {
    for (const line of lead[1].split('\n')) {
      const t = line.replace(/^\s*\* ?/, '').trimEnd();
      if (/source of api_docs/.test(t)) continue;
      header.push(t);
    }
  }
  for (const st of sf.statements) {
    if (ts.isInterfaceDeclaration(st) && st.name.text === 'CutroomApi') {
      const doc = docOf(st);
      if (doc) api.push(`// ${doc}`);
      for (const m of st.members) api.push(...member(m, sf, '', 'cutroom.'));
      continue;
    }
    if (ts.isTypeAliasDeclaration(st)) {
      const doc = blockDocOf(st);
      if (doc) for (const l of doc.split('\n')) types.push(`// ${l}`.trimEnd());
      types.push(`type ${st.name.text} = ${text(st.type, sf)}`);
      continue;
    }
    if (ts.isInterfaceDeclaration(st)) {
      const doc = docOf(st);
      types.push(`interface ${st.name.text} {${doc ? `  // ${doc}` : ''}`);
      for (const m of st.members) types.push(...member(m, sf, '  '));
      types.push('}');
    }
  }
  const out = [
    '# Cutroom API reference (for run_script)',
    '',
    ...header.filter((l, i, a) => !(l === '' && (i === 0 || a[i - 1] === ''))),
    '',
    'Scripts are plain JavaScript run in a sandbox (no Node, no files, no network, no DOM). The',
    'body runs inside an async function: use await, and return a JSON value to get it back.',
    'console.log output is returned too. Limits: about 30 s, 64 MB, 2000 API calls (media',
    'jobs run outside that time limit). A misspelt method fails with the closest real one.',
    '',
    '## cutroom.*',
    ...api,
    '',
    '## Types',
    ...types,
    '',
    EXAMPLES,
  ];
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

export function generatedModule(docs) {
  return `// Generated by scripts/gen-api-docs.mjs from src/api/types.ts. Do not edit by hand.\nexport const API_DOCS = ${JSON.stringify(docs)};\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const docs = buildApiDocs(readFileSync(typesPath, 'utf8'));
  if (process.argv.includes('--print')) process.stdout.write(docs);
  else {
    writeFileSync(outPath, generatedModule(docs));
    console.log(`Wrote ${outPath} (${docs.length} characters).`);
  }
}
