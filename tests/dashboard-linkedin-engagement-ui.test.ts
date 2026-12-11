import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
const html = readFileSync(new URL('../src/dashboard/ui.html', import.meta.url), 'utf8');
function harness() {
  const start = html.indexOf('function clearPostEngagement()');
  const end = html.indexOf('function renderPostFlightDeck', start);
  if (start < 0 || end < 0) throw new Error('Missing engagement UI');
  return new Function(`
    let postEngagementRequest = 0;
    let selectedKeyRevision = 1, activeKey = 'key-a', activePostFlightJobId = 'job-a';
    const panel = { textContent: '', rows: [], replaceChildren() { this.rows = []; this.textContent = ''; }, appendChild(p) { this.rows.push(p.textContent); } };
    const button = { disabled: false, isConnected: true };
    const document = { hidden: false, getElementById() { return panel; }, createElement() { return { textContent: '' }; }, addEventListener() {} };
    const requests = [], timers = [];
    const keyAuthHeaders = () => ({ 'x-api-key': activeKey });
    const setTimeout = f => timers.push(f);
    const readDashboardJson = (path, headers, cache) => new Promise(resolve => requests.push({ path, headers, cache, resolve }));
    ${html.slice(start, end)}
    return { panel, button, requests, timers, load: () => loadPostEngagement('job-a', button), close: () => { activePostFlightJobId = ''; clearPostEngagement(); }, switchKey: () => { selectedKeyRevision++; activeKey = 'key-b'; clearPostEngagement(); }, hide: () => { document.hidden = true; clearPostEngagement(); } };
  `)() as { panel: { textContent: string; rows: string[] }; button: { disabled: boolean }; requests: Array<{ path: string; cache: string; resolve: (v: unknown) => void }>; timers: Array<() => void>; load: () => Promise<void>; close: () => void; switchKey: () => void; hide: () => void };
}
const result = { response: { ok: true }, data: { ok: true, engagement: { comments: [{ actor: { name: '<img onerror=alert(1)>' }, text: '<script>not HTML</script>' }], reactions: [] } } };
describe('LinkedIn transient receipt UI', () => {
  it('renders provider text using textContent and clears it after expiry', async () => {
    const h = harness(); const p = h.load(); h.requests[0]!.resolve(result); await p;
    expect(h.requests[0]!.cache).toBe('no-store');
    expect(h.panel.rows.join(' ')).toContain('<script>not HTML</script>');
    expect(h.button.disabled).toBe(false);
    h.timers[0]!(); expect(h.panel.rows).toEqual([]);
  });
  it.each(['close', 'switchKey', 'hide'] as const)('discards a delayed response after %s', async action => {
    const h = harness(); const p = h.load(); h[action](); h.requests[0]!.resolve(result); await p;
    expect(h.panel.rows).toEqual([]);
  });
  it('ignores an older repeated request', async () => {
    const h = harness(); const a = h.load(); const b = h.load();
    h.requests[1]!.resolve(result); await b;
    const rows = [...h.panel.rows];
    h.requests[0]!.resolve({ response: { ok: false }, data: {} }); await a;
    expect(h.panel.rows).toEqual(rows);
  });
});

it('places the single engagement result inside the receipt deck, not repeated history cards', () => {
  const panel = 'id="post-engagement-result"';
  expect(html.split(panel)).toHaveLength(2);
  const start = html.indexOf('function renderPostFlightDeck(post)');
  const end = html.indexOf('async function copyText', start);
  expect(html.slice(start, end)).toContain(panel);
  expect(html.slice(0, start)).not.toContain(panel);
});
