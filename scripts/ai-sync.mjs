#!/usr/bin/env node
/**
 * Keeps Cursor and Google Antigravity wired to the single source of truth in `.ai/`.
 *
 *   node scripts/ai-sync.mjs           # adopt, symlink, generate rules and per-tool agents
 *   node scripts/ai-sync.mjs --check   # report drift and exit 1 (no changes)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AI = '.ai';
const AI_SKILLS = `${AI}/skills`;
const AI_AGENTS = `${AI}/agents`;
const AI_RULES = `${AI}/rules`;
const AI_WORKFLOWS = `${AI}/workflows`;
const INSTRUCTIONS = `${AI}/context/project-instructions.md`;

const INSTRUCTION_LINKS = ['AGENTS.md', 'GEMINI.md'];
const SKILL_LINK_DIRS = ['.agents/skills', '.cursor/skills'];
const AGENT_LINK_DIRS = ['.cursor/agents', '.agents/agents'];
/** Agents with these frontmatter blocks are generated per tool instead of symlinked. */
const AGENT_VARIANT_DIRS = { cursor: '.cursor/agents', antigravity: '.agents/agents' };
const WORKFLOW_LINK_DIRS = ['.agents/workflows', '.cursor/commands'];

const GENERATED_MARK = 'DO NOT EDIT DIRECTLY — edit in /.ai and run npm run ai:sync';
const check = process.argv.includes('--check');
const problems = [];
const actions = [];

const abs = (p) => path.join(ROOT, p);
const exists = (p) => fs.existsSync(abs(p));
const lstat = (p) => {
  try {
    return fs.lstatSync(abs(p));
  } catch {
    return undefined;
  }
};
const rel = (fromDir, to) => path.relative(abs(fromDir), abs(to));

function act(description, fn) {
  if (check) {
    problems.push(description);
    return;
  }
  fn();
  actions.push(description);
}

function communitySkills() {
  const lock = abs('skills-lock.json');
  if (!fs.existsSync(lock)) {
    return new Set();
  }
  return new Set(Object.keys(JSON.parse(fs.readFileSync(lock, 'utf8')).skills ?? {}));
}

function sameTree(a, b) {
  const sa = fs.statSync(a);
  const sb = fs.statSync(b);
  if (sa.isDirectory() !== sb.isDirectory()) {
    return false;
  }
  if (!sa.isDirectory()) {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  }
  const ea = fs.readdirSync(a).sort();
  const eb = fs.readdirSync(b).sort();
  return (
    ea.join('\0') === eb.join('\0') && ea.every((e) => sameTree(path.join(a, e), path.join(b, e)))
  );
}

function adoptStray(linkDir, sourceDir, isEntry, skip) {
  if (!exists(linkDir)) {
    return;
  }
  for (const entry of fs.readdirSync(abs(linkDir))) {
    const p = `${linkDir}/${entry}`;
    const st = lstat(p);
    if (!st || st.isSymbolicLink() || skip(entry) || !isEntry(entry, st)) {
      continue;
    }
    const dest = `${sourceDir}/${entry}`;
    if (!exists(dest)) {
      act(`adopt ${p} -> ${dest}`, () => fs.renameSync(abs(p), abs(dest)));
    } else if (sameTree(abs(p), abs(dest))) {
      act(`remove duplicate ${p} (identical to ${dest})`, () =>
        fs.rmSync(abs(p), { recursive: true }),
      );
    } else {
      problems.push(
        `conflict: ${p} is a real file and differs from ${dest}; merge into ${dest} and delete ${p}`,
      );
    }
  }
}

function ensureSymlink(linkPath, targetPath) {
  const want = rel(path.dirname(linkPath), targetPath);
  const st = lstat(linkPath);
  if (st?.isSymbolicLink() && fs.readlinkSync(abs(linkPath)) === want) {
    return;
  }
  if (st && !st.isSymbolicLink()) {
    problems.push(`${linkPath} is a real file; expected symlink -> ${want}`);
    return;
  }
  act(`link ${linkPath} -> ${want}`, () => {
    fs.mkdirSync(path.dirname(abs(linkPath)), { recursive: true });
    if (st) {
      fs.unlinkSync(abs(linkPath));
    }
    fs.symlinkSync(want, abs(linkPath));
  });
}

function pruneDangling(linkDir) {
  if (!exists(linkDir)) {
    return;
  }
  for (const entry of fs.readdirSync(abs(linkDir))) {
    const p = `${linkDir}/${entry}`;
    const st = lstat(p);
    if (!st?.isSymbolicLink()) {
      continue;
    }
    const target = fs.readlinkSync(abs(p));
    if (target.includes(`${AI}/`) && !fs.existsSync(path.resolve(path.dirname(abs(p)), target))) {
      act(`prune dangling ${p}`, () => fs.unlinkSync(abs(p)));
    }
  }
}

function parseFrontmatter(text, _file) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    return { data: {}, body: text };
  }
  const data = {};
  for (const line of match[1].split('\n')) {
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (kv) {
      data[kv[1]] = kv[2].replace(/^(["'])(.*)\1$/, '$2');
    }
  }
  return { data, body: match[2] };
}

/** Both tools load a skill on demand by its `name` and `description`. */
function checkSkillFrontmatter(name) {
  const file = `${AI_SKILLS}/${name}/SKILL.md`;
  const { data } = parseFrontmatter(fs.readFileSync(abs(file), 'utf8'), file);
  if (data.name !== name) {
    problems.push(`${file} frontmatter needs \`name: ${name}\` (found ${data.name || 'none'})`);
  }
  if (!data.description?.trim()) {
    problems.push(`${file} frontmatter needs a one-line \`description\``);
  }
}

function isGenerated(p) {
  return lstat(p)?.isFile() === true && fs.readFileSync(abs(p), 'utf8').includes(GENERATED_MARK);
}

/** Per-tool frontmatter from the `cursor:` and `antigravity:` blocks, or null without them. */
function parseAgentVariants(text, file) {
  const match = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const blocks = {};
  let current;
  for (const line of match?.[1].split('\n') ?? []) {
    const key = line.match(/^(\w+):\s*$/)?.[1];
    if (key && key in AGENT_VARIANT_DIRS) {
      current = [];
      blocks[key] = current;
    } else if (current && line.startsWith('  ')) {
      current.push(line.slice(2));
    } else {
      current = undefined;
    }
  }
  if (Object.keys(blocks).length === 0) {
    return null;
  }
  for (const tool of Object.keys(AGENT_VARIANT_DIRS)) {
    if (!blocks[tool]?.length) {
      problems.push(`${file} needs a \`${tool}:\` frontmatter block`);
      return { blocks: {}, body: '' };
    }
  }
  return { blocks, body: match[2] };
}

function syncAgent(name) {
  const src = `${AI_AGENTS}/${name}.md`;
  const variants = parseAgentVariants(fs.readFileSync(abs(src), 'utf8'), src);
  if (!variants) {
    for (const dir of AGENT_LINK_DIRS) {
      const link = `${dir}/${name}.md`;
      if (isGenerated(link)) {
        act(`remove generated ${link}`, () => fs.unlinkSync(abs(link)));
      }
      ensureSymlink(link, src);
    }
    return;
  }
  const body = variants.body.trimStart().replace(/\s*$/, '\n');
  for (const [tool, lines] of Object.entries(variants.blocks)) {
    const out = `${AGENT_VARIANT_DIRS[tool]}/${name}.md`;
    // Writing through an old symlink would overwrite the source file.
    if (lstat(out)?.isSymbolicLink()) {
      act(`unlink ${out}`, () => fs.unlinkSync(abs(out)));
    }
    writeIfChanged(out, ['---', `# ${GENERATED_MARK}`, ...lines, '---', '', body].join('\n'));
  }
}

function pruneGenerated(dir, ext, names) {
  if (!exists(dir)) {
    return;
  }
  for (const entry of fs.readdirSync(abs(dir))) {
    const p = `${dir}/${entry}`;
    if (entry.endsWith(ext) && !names.includes(entry.slice(0, -ext.length)) && isGenerated(p)) {
      act(`remove stale ${p}`, () => fs.unlinkSync(abs(p)));
    }
  }
}

function writeIfChanged(outPath, content) {
  const have = exists(outPath) ? fs.readFileSync(abs(outPath), 'utf8') : undefined;
  if (have === content) {
    return;
  }
  act(`generate ${outPath}`, () => {
    fs.mkdirSync(path.dirname(abs(outPath)), { recursive: true });
    fs.writeFileSync(abs(outPath), content);
  });
}

function syncRules() {
  if (!exists(AI_RULES)) {
    return;
  }
  const rules = fs
    .readdirSync(abs(AI_RULES))
    .filter((e) => e.endsWith('.md'))
    .map((e) => e.replace(/\.md$/, ''));

  for (const name of rules) {
    const src = `${AI_RULES}/${name}.md`;
    const { data, body } = parseFrontmatter(fs.readFileSync(abs(src), 'utf8'), src);
    const description = data.description || name;
    const globs = data.globs || '';
    const alwaysApply = data.alwaysApply === 'true' || data.alwaysApply === true;

    const cursorFront = [
      '---',
      `# ${GENERATED_MARK}`,
      `description: ${description}`,
      ...(globs ? [`globs: ${globs}`] : []),
      `alwaysApply: ${alwaysApply}`,
      '---',
      '',
    ].join('\n');

    const agentsFront = [
      '---',
      `# ${GENERATED_MARK}`,
      `description: ${description}`,
      ...(globs ? [`globs: ${globs}`] : []),
      `trigger: ${alwaysApply ? 'always_on' : 'glob'}`,
      '---',
      '',
    ].join('\n');

    const bodyText = body.trimStart().replace(/\s*$/, '\n');
    writeIfChanged(`.cursor/rules/${name}.mdc`, `${cursorFront}${bodyText}`);
    writeIfChanged(`.agents/rules/${name}.md`, `${agentsFront}${bodyText}`);
  }

  pruneGenerated('.cursor/rules', '.mdc', rules);
  pruneGenerated('.agents/rules', '.md', rules);
}

function syncInstructions() {
  if (!exists(INSTRUCTIONS)) {
    problems.push(`missing ${INSTRUCTIONS}`);
  }
  for (const link of INSTRUCTION_LINKS) {
    ensureSymlink(link, INSTRUCTIONS);
  }
}

function main() {
  const community = communitySkills();
  const isSkillDir = (_e, st) => st.isDirectory();
  const isAgentFile = (e, st) => st.isFile() && e.endsWith('.md');
  const isWorkflowFile = (e, st) => st.isFile() && e.endsWith('.md');

  for (const dir of SKILL_LINK_DIRS) {
    adoptStray(dir, AI_SKILLS, isSkillDir, (e) => community.has(e) || e.startsWith('.'));
  }
  for (const dir of AGENT_LINK_DIRS) {
    adoptStray(dir, AI_AGENTS, isAgentFile, (e) => e.startsWith('.') || isGenerated(`${dir}/${e}`));
  }
  for (const dir of WORKFLOW_LINK_DIRS) {
    adoptStray(dir, AI_WORKFLOWS, isWorkflowFile, (e) => e.startsWith('.'));
  }

  if (!exists(AI_SKILLS)) {
    problems.push(`missing ${AI_SKILLS}`);
  }
  if (!exists(AI_AGENTS)) {
    problems.push(`missing ${AI_AGENTS}`);
  }

  const skills = exists(AI_SKILLS)
    ? fs
        .readdirSync(abs(AI_SKILLS))
        .filter((e) => fs.statSync(abs(`${AI_SKILLS}/${e}`)).isDirectory())
    : [];
  for (const s of skills) {
    if (!exists(`${AI_SKILLS}/${s}/SKILL.md`)) {
      problems.push(`${AI_SKILLS}/${s} has no SKILL.md (filename is case-sensitive)`);
    } else {
      checkSkillFrontmatter(s);
    }
    if (community.has(s)) {
      problems.push(`${AI_SKILLS}/${s} collides with npx-skills entry in skills-lock.json`);
    }
    for (const dir of SKILL_LINK_DIRS) {
      ensureSymlink(`${dir}/${s}`, `${AI_SKILLS}/${s}`);
    }
  }

  const agents = exists(AI_AGENTS)
    ? fs
        .readdirSync(abs(AI_AGENTS))
        .filter((e) => e.endsWith('.md'))
        .map((e) => e.slice(0, -3))
    : [];
  for (const a of agents) {
    syncAgent(a);
  }
  for (const dir of AGENT_LINK_DIRS) {
    pruneGenerated(dir, '.md', agents);
  }

  const workflows = exists(AI_WORKFLOWS)
    ? fs.readdirSync(abs(AI_WORKFLOWS)).filter((e) => e.endsWith('.md'))
    : [];
  for (const w of workflows) {
    for (const dir of WORKFLOW_LINK_DIRS) {
      ensureSymlink(`${dir}/${w}`, `${AI_WORKFLOWS}/${w}`);
    }
  }

  for (const dir of [...SKILL_LINK_DIRS, ...AGENT_LINK_DIRS, ...WORKFLOW_LINK_DIRS]) {
    pruneDangling(dir);
  }

  syncRules();
  syncInstructions();

  for (const a of actions) {
    console.log(`✔ ${a}`);
  }
  if (problems.length) {
    console.error(
      `✖ AI config drift (${problems.length}). Run \`npm run ai:sync\`, fix the rest by hand. See .ai/README.md\n`,
    );
    for (const p of problems) {
      console.error(`  - ${p}`);
    }
    process.exit(1);
  }
  console.log(
    check
      ? '✔ AI config in sync'
      : `✔ AI config synced (${skills.length} skills, ${agents.length} agents, ${workflows.length} workflows)`,
  );
}

main();
