import { readFile } from 'node:fs/promises';
import { planLinkedInErasure } from '../src/lib/linkedin-erasure-plan.js';
// Offline and read-only. Never reads environment credentials or contacts a service.
try {
  if (process.argv.length !== 4) throw new Error('usage');
  const files = await Promise.all(process.argv.slice(2).map(async path => {
    const text = await readFile(path, 'utf8');
    if (Buffer.byteLength(text) > 20_000_000) throw new Error('oversize');
    return JSON.parse(text);
  }));
  const plan = planLinkedInErasure(files[0], files[1]);
  console.log(JSON.stringify(plan, null, 2));
  process.exitCode = plan.metadataResolved ? 0 : 1;
} catch {
  console.error('Invalid or stale metadata. Usage: npx tsx scripts/plan-linkedin-erasure.ts <private-inventory.json> <private-scope.json>');
  process.exitCode = 2;
}
