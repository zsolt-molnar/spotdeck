import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { renderMarkdown, reportFromFile } from '../src/analytics/quant-report.js';
import { getEnv, getRepoRoot } from '../src/config/env.js';

const USAGE =
  'Usage: npm run quant:report -- [--mode=paper|live|all] [--since-hours=168] [--pair=SOL/USD] [--json]';

const flagsSchema = z.object({
  mode: z.enum(['paper', 'live', 'all']).default('all'),
  // Capped at 100 years so the start date stays valid.
  'since-hours': z.coerce.number().positive().max(876_000).default(168),
  pair: z
    .string()
    .transform((p) => p.toUpperCase().replace('-', '/'))
    .pipe(z.string().regex(/^[A-Z0-9]+\/[A-Z0-9]+$/, 'must look like SOL/USD'))
    .optional(),
  json: z.boolean().default(false),
});

function readFlags(): z.infer<typeof flagsSchema> {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string' },
      'since-hours': { type: 'string' },
      pair: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const parsed = flagsSchema.safeParse(values);
  if (!parsed.success) {
    throw new Error(
      parsed.error.issues.map((i) => `--${i.path.join('.')}: ${i.message}`).join('\n'),
    );
  }
  return parsed.data;
}

try {
  const flags = readFlags();
  const report = reportFromFile(path.resolve(getRepoRoot(), getEnv().SPOTDECK_DB_PATH), {
    mode: flags.mode,
    sinceHours: flags['since-hours'],
    pair: flags.pair,
  });
  if (flags.json) {
    // The summary goes to stderr so that stdout stays valid JSON.
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.stderr.write(renderMarkdown(report));
  } else {
    process.stdout.write(renderMarkdown(report));
  }
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n${USAGE}\n`);
  process.exitCode = 1;
}
