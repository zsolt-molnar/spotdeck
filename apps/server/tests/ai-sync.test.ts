import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function isSymlinkToAi(linkPath: string): boolean {
  const st = fs.lstatSync(linkPath);
  if (!st.isSymbolicLink()) {
    return false;
  }
  const target = fs.readlinkSync(linkPath);
  return target.includes('.ai/');
}

const OPS_SKILLS = [
  'db-hygiene',
  'debug-execution',
  'adapt-code',
  'daily-gate',
  'exchange-adapter-scaffolder',
  'strategy-backtester',
  'quant-backtest',
  'risk-policy-builder',
  'api-ws-contract-sync',
  'ui-terminal-components',
  'deploy-hardening',
  'ledger-reconciliation',
  'alerts-and-webhooks',
  'secrets-and-rollback',
];

describe('ai-sync targets', () => {
  it('symlinks AGENTS.md and GEMINI.md to .ai context', () => {
    expect(isSymlinkToAi(path.join(root, 'AGENTS.md'))).toBe(true);
    expect(isSymlinkToAi(path.join(root, 'GEMINI.md'))).toBe(true);
  });

  it('symlinks skills into Cursor and Antigravity', () => {
    expect(isSymlinkToAi(path.join(root, '.agents/skills/revolut-x-protocol'))).toBe(true);
    expect(isSymlinkToAi(path.join(root, '.cursor/skills/revolut-x-protocol'))).toBe(true);
  });

  it('generates Cursor and Antigravity rules with DO NOT EDIT header', () => {
    const cursorRule = fs.readFileSync(
      path.join(root, '.cursor/rules/00-core-financial-safety.mdc'),
      'utf8',
    );
    const agentsRule = fs.readFileSync(
      path.join(root, '.agents/rules/00-core-financial-safety.md'),
      'utf8',
    );
    expect(cursorRule).toContain('DO NOT EDIT DIRECTLY');
    expect(agentsRule).toContain('DO NOT EDIT DIRECTLY');
    expect(cursorRule).toContain('alwaysApply: true');
  });

  it('symlinks workflows to Antigravity and Cursor commands', () => {
    expect(isSymlinkToAi(path.join(root, '.agents/workflows/qa-check.md'))).toBe(true);
    expect(isSymlinkToAi(path.join(root, '.cursor/commands/qa-check.md'))).toBe(true);
  });

  it('generates the quant agent with separate frontmatter for each tool', () => {
    const read = (dir: string) => {
      const file = path.join(root, dir, 'agents/trading-quant-specialist.md');
      expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
      const [, front = '', body = ''] = fs.readFileSync(file, 'utf8').split(/^---$/m);
      expect(front).toContain('DO NOT EDIT DIRECTLY');
      return { front, body };
    };
    const cursor = read('.cursor');
    const antigravity = read('.agents');
    expect(cursor.front).toContain('\nmodel: inherit\nreadonly: false\n');
    expect(cursor.front).not.toContain('mainAgent');
    expect(antigravity.front).toContain(
      '\nmainAgent: true\nsubagent: true\nskills:\n  - review-trades\n',
    );
    expect(antigravity.front).not.toContain('readonly');
    expect(cursor.body).toBe(antigravity.body);
    expect(cursor.body).toContain('Spot-Only Mandate');
  });

  it('keeps agents without tool-specific frontmatter as symlinks', () => {
    expect(isSymlinkToAi(path.join(root, '.cursor/agents/qa-verifier.md'))).toBe(true);
    expect(isSymlinkToAi(path.join(root, '.agents/agents/qa-verifier.md'))).toBe(true);
  });

  it('links review-trades as a skill and a command in both tools', () => {
    for (const link of [
      '.cursor/skills/review-trades',
      '.agents/skills/review-trades',
      '.cursor/commands/review-trades.md',
      '.agents/workflows/review-trades.md',
    ]) {
      expect(isSymlinkToAi(path.join(root, link))).toBe(true);
    }
  });

  it.each(OPS_SKILLS)('links skill %s into both tools', (name) => {
    for (const dir of ['.cursor/skills', '.agents/skills']) {
      expect(isSymlinkToAi(path.join(root, dir, name))).toBe(true);
      expect(fs.existsSync(path.join(root, dir, name, 'SKILL.md'))).toBe(true);
    }
  });

  it('starts every skill with a matching name and a description', () => {
    const skills = path.join(root, '.ai/skills');
    for (const name of fs.readdirSync(skills)) {
      if (!fs.statSync(path.join(skills, name)).isDirectory()) {
        continue;
      }
      const text = fs.readFileSync(path.join(skills, name, 'SKILL.md'), 'utf8');
      const front = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? '';
      expect(front.split('\n')).toContain(`name: ${name}`);
      expect(front).toMatch(/^description: \S/m);
    }
  });

  it('links the read-only agents into both tools', () => {
    for (const name of ['ops-debugger', 'exchange-security-auditor']) {
      for (const dir of ['.cursor/agents', '.agents/agents']) {
        const file = path.join(root, dir, `${name}.md`);
        expect(isSymlinkToAi(file)).toBe(true);
        expect(fs.readFileSync(file, 'utf8')).toContain('\nreadonly: true\n');
      }
    }
  });

  it('keeps db-check.sh executable through both links', () => {
    for (const dir of ['.cursor/skills', '.agents/skills']) {
      const script = path.join(root, dir, 'db-hygiene/scripts/db-check.sh');
      expect(() => fs.accessSync(script, fs.constants.X_OK)).not.toThrow();
    }
  });
});
