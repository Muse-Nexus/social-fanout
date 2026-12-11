import { readFile } from 'node:fs/promises';
import { evaluateLinkedInErasureEvidence } from '../src/lib/linkedin-erasure-evidence.js';
// Read-only: never connects to a provider or database, and never prints input.
try {
  const path = process.argv[2];
  if (!path || process.argv.length !== 3) throw new Error('usage');
  const contents = await readFile(path, 'utf8');
  if (contents.length > 100_000) throw new Error('oversize');
  const parsed = JSON.parse(contents);
  if (!parsed || !Array.isArray(parsed.evidence)) throw new Error('shape');
  const result = evaluateLinkedInErasureEvidence({ requestId: parsed.requestId, requestedAt: parsed.requestedAt, scopeFingerprint: parsed.scopeFingerprint, evidence: parsed.evidence });
  console.log(JSON.stringify(result));
  process.exitCode = result.complete ? 0 : 1;
} catch {
  console.error('Invalid evidence file. Usage: npx tsx scripts/check-linkedin-erasure-evidence.ts <private-evidence.json>');
  process.exitCode = 2;
}
