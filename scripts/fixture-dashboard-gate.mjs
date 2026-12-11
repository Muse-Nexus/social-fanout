// Reuse the shipped gate markup without starting any real server/auth client.
import { readFile } from 'node:fs/promises';
export const FIXTURE_SESSION = 'synthetic-fixture-not-a-credential';
const source = await readFile('src/app.ts','utf8');
const gate = source.match(/function dashboardGateHtml\(returnTo: string\): string \{[\s\S]*?return `([\s\S]*?<\/html>)`;/)?.[1];
if (!gate) throw new Error('Cannot locate the actual dashboard gate template');
export function fixtureDashboardGate(pathname) {
  if (!['/dashboard/setup','/dashboard/publishing','/dashboard'].includes(pathname)) throw new Error('Unsupported fixture return path');
  return gate.replaceAll('${DASHBOARD_SESSION_COOKIE}','pf_sb_token').replaceAll('${JSON.stringify(safeReturnTo)}',JSON.stringify(pathname));
}
export function fixtureHasSession(req, session = FIXTURE_SESSION) {
  return String(req.headers.cookie||'').split(';').some(item=>item.trim()==='pf_sb_token='+session);
}
// Public readiness only: no owner accounts, keys, grants, or credential material.
export async function fixtureGuestSetup() {
  const ids=['meta','instagram','twitter','threads','linkedin','linkedin-pages','youtube','tiktok','bluesky','discord','reddit','pinterest'];
  const limited=new Set(['linkedin-pages','youtube','pinterest']);
  const availability=ids.map(id=>({id,status:limited.has(id)?'limited':'production',available:!limited.has(id)}));
  return (await readFile('public/setup.html','utf8')).replace('__SETUP_AVAILABILITY__',JSON.stringify(availability));
}
