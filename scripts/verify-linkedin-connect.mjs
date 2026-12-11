// Actual dashboard, fresh synthetic Chrome profile, no live auth/provider/network.
// This diagnostic records native-dialog and popup lifecycle; no production credentials.
import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { renderOAuthPopupPage } from '../dist/src/lib/oauth-popup.js';
import { fixtureHasSession, fixtureDashboardGate, FIXTURE_SESSION } from './fixture-dashboard-gate.mjs';
const require = createRequire(path.join(process.env.SF_BROWSER_TOOLS, 'package.json'));
const { chromium } = require('playwright');
const root = path.resolve('public'), out = path.resolve('artifacts/linkedin-connect-synthetic');
await mkdir(out, { recursive: true });
const html = await readFile('src/dashboard/ui.html', 'utf8');
const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost'), p = u.pathname;
  if (p === '/config.js') { res.setHeader('content-type', 'text/javascript'); res.end('window.__ENV__={SUPABASE_URL:location.origin+"/fixture-auth",SUPABASE_ANON_KEY:"synthetic-not-a-key"};'); return; }
  if (p === '/dashboard/setup') {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('content-type', 'text/html');
    res.end(fixtureHasSession(req) ? html : fixtureDashboardGate(p)); return;
  }
  if (p === '/synthetic-provider') { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>Synthetic provider only</title><h1>Synthetic consent pending</h1>'); return; }
  if (p === '/synthetic-callback') {
    res.setHeader('Cross-Origin-Opener-Policy', 'unsafe-none');
    res.setHeader('content-type', 'text/html');
    res.end(renderOAuthPopupPage({ ok: u.searchParams.get('ok') !== '0', provider: u.searchParams.get('provider'), connectionId: 'fixture-page', oauthAttemptId: u.searchParams.get('attempt') || undefined, returnTo: '/dashboard/setup?oauthPopup=1', message: 'Synthetic callback outcome' })); return;
  }
  const file = path.resolve(root, '.' + p);
  if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
  try { const bytes = await readFile(file); res.setHeader('content-type', ({ '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' })[path.extname(file)] || 'application/octet-stream'); res.end(bytes); }
  catch { res.writeHead(404); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
// A separate loopback origin models a provider that isolates its opener. It has
// no API, auth or outbound requests; completion uses the actual callback renderer.
const providerServer = createServer((req, res) => {
  if (req.url !== '/synthetic-provider') { res.writeHead(404); res.end(); return; }
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('content-type', 'text/html');
  res.end('<!doctype html><link rel="icon" href="data:,"><title>Isolated synthetic provider</title><h1>Synthetic isolated consent pending</h1>');
});
await new Promise(resolve => providerServer.listen(0, '127.0.0.1', resolve));
const providerBase = `http://127.0.0.1:${providerServer.address().port}`;
const waitUntil = async (condition, message) => {
  const deadline = Date.now() + 10000;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};
const now = new Date().toISOString();
const key = { id: 'fixture-key', name: 'Synthetic workspace', keyPrefix: 'fixture_never_valid', selectionReady: true, createdAt: now, billing: { plan: 'pro', status: 'active' }, usage: { publishAttempts: 0, platformTypes: [] }, entitlements: { monthlyPublishLimit: 3000 } };
const oldPage = { id: 'fixture-page', platform: 'linkedin-pages', provider: 'linkedin-pages', displayName: 'Synthetic existing Page', handle: 'Synthetic existing Page', status: 'active', connectedAt: now, linkedinPageReadPermissions: 'not_recorded', profile: { title: 'Synthetic existing Page' } };
const providers = ['meta', 'instagram', 'twitter', 'threads', 'linkedin', 'linkedin-pages', 'youtube', 'tiktok', 'bluesky', 'discord', 'reddit', 'pinterest'].map(id => ({ id, name: id, configured: true, kind: 'native', readiness: { status: 'production', sellableToday: true }, capabilities: { platforms: [id], supportsPublishText: true, supportsMedia: true } }));
// Keep Chrome's popup protection: Playwright normally adds --disable-popup-blocking.
// A native trusted locator click, NOT page.evaluate(), initiates each connection.
const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true, headless: process.env.SF_CHROME_HEADED !== '1', ignoreDefaultArgs: ['--disable-popup-blocking'] });
const results = [], failures = [];
try {
  for (const scenario of ['member-connect', 'page-connect', 'page-read-accept', 'page-read-decline', 'page-read-delayed-cancel', 'page-read-closed', 'member-connect-delayed', 'page-connect-delayed', 'page-read-isolated-success', 'page-read-isolated-failure', 'page-read-long-review', 'page-read-escape', 'page-read-already-recorded', 'page-read-blocked', 'page-read-stale-key', 'page-read-stale-provider', 'page-read-stale-window', 'page-read-mobile', 'page-read-narrow']) {
    const context = await browser.newContext({ viewport: { width: scenario.endsWith('narrow') ? 320 : scenario.endsWith('mobile') ? 390 : 1440, height: 900 }, reducedMotion: 'reduce', serviceWorkers: 'block' });
    const events = [], unexpected = [], errors = [], starts = [], claims = [], popups = [], activationObservations = [];
    let releaseStart, heldStart;
    const pageRead = scenario.startsWith('page-read'), accounts = pageRead ? [{ ...oldPage, ...(scenario.endsWith('already-recorded') ? { linkedinPageReadPermissions: 'recorded' } : {}) }] : [];
    const noStart = ['decline', 'escape', 'stale-key', 'stale-provider'].some(ending => scenario.endsWith(ending));
    const provider = scenario.startsWith('member-') ? 'linkedin' : 'linkedin-pages';
    const isolated = scenario.includes('isolated'), delayedConnect = scenario.endsWith('connect-delayed');
    const authorizationUrl = (isolated ? providerBase : base) + '/synthetic-provider';
    await context.addCookies([{ name: 'pf_sb_token', value: FIXTURE_SESSION, url: base }]);
    await context.addInitScript(() => {
      if (!location.pathname.startsWith('/dashboard')) return;
      localStorage.setItem('spa_sb_token', 'synthetic-fixture-not-a-credential'); localStorage.setItem('spa_sb_email', 'synthetic@example.invalid'); localStorage.setItem('spa_sb_exp', String(Math.floor(Date.now() / 1000) + 3600)); localStorage.setItem('spa_key', 'id:fixture-key');
      window.fixtureLifecycle = [];
      // Playwright 1.56.1 page.evaluate uses CDP userGesture:true. Never read
      // live activation through evaluate: observe natural tasks and report a
      // snapshot without causing another browser evaluation/user gesture.
      const observeActivation = (event, since) => {
        const observation = { event, active: navigator.userActivation.isActive, elapsedMs: performance.now() - since };
        window.fixtureLifecycle.push(observation);
        console.debug('SF_FIXTURE_ACTIVATION ' + JSON.stringify(observation));
      };
      document.addEventListener('click', event => {
        if (!event.isTrusted || !event.target.closest?.('button[onclick^="reconnectLinkedInReview("]')) return;
        const since = performance.now();
        setTimeout(() => observeActivation('review-activation-after-delay', since), 6500);
      }, true);
      const fetch = window.fetch.bind(window);
      window.fetch = async (...args) => {
        const since = performance.now();
        const response = await fetch(...args);
        if (/\/v1\/connections\/(linkedin|linkedin-pages)\/start\?/.test(String(args[0]))) {
          const json = response.json.bind(response);
          response.json = async () => {
            const data = await json();
            observeActivation('start-response-activation', since);
            // Observe a later task after the application's await/json continuation.
            setTimeout(() => window.fixtureLifecycle.push({ event: 'start-json-consumed' }), 0);
            return data;
          };
        }
        return response;
      };
      const confirm = window.confirm.bind(window), open = window.open.bind(window);
      window.addEventListener('message', event => { if (event.data?.type === 'social-publisher:oauth-result') setTimeout(() => window.fixtureLifecycle.push({ event: 'result-message-delivered', attempt: event.data.oauthAttemptId }), 0); });
      window.confirm = message => { window.fixtureLifecycle.push({ event: 'confirm-called', visible: document.visibilityState, focused: document.hasFocus() }); const approved = confirm(message); window.fixtureLifecycle.push({ event: 'confirm-returned', approved }); return approved; };
      window.open = (...args) => { window.fixtureLifecycle.push({ event: 'open-called', active: navigator.userActivation.isActive }); const popup = window.fixtureBlockNextPopup ? (window.fixtureBlockNextPopup = false, null) : open(...args); window.fixtureLifecycle.push({ event: 'open-returned', opened: Boolean(popup) }); return popup; };
    });
    await context.route('**/*', async route => {
      const req = route.request(), u = new URL(req.url()), p = u.pathname, method = req.method();
      const json = (data, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
      if (req.url() === 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm') return route.fulfill({ contentType: 'text/javascript', headers: { 'access-control-allow-origin': '*' }, body: 'export function createClient(){return {auth:{getSession:async()=>({data:{session:null}})}};}' });
      if (u.origin === providerBase && p === '/synthetic-provider' && method === 'GET' && isolated) return route.continue();
      if (u.origin !== base) { if (!['fonts.googleapis.com', 'fonts.gstatic.com'].includes(u.hostname)) unexpected.push(method + ' ' + u.origin + p); return route.abort(); }
      if (p === '/health') return json({ ok: true, synthetic: true });
      if (/^\/v1\/connections\/(linkedin|linkedin-pages)\/start$/.test(p) && method === 'GET') {
        const attempt = String(starts.length + 1).padStart(32, 'a'); starts.push({ path: p, params: Object.fromEntries(u.searchParams), attempt }); events.push('start-request');
        if (scenario === 'page-read-delayed-cancel' || scenario.endsWith('closed')) { heldStart = true; await new Promise(resolve => { releaseStart = resolve; }); }
        if (delayedConnect) { await new Promise(resolve => setTimeout(resolve, 6500)); events.push('start-response-after-6500ms'); }
        return json({ authorizationUrl, oauthAttemptId: attempt });
      }
      if (p === '/dashboard/api/connections/fixture-page/claim' && method === 'POST') { claims.push('fixture-page'); return json({ ok: true }); }
      if (p.startsWith('/dashboard/api/') || p.startsWith('/v1/') || p.startsWith('/oauth/')) {
        if (['/dashboard/api/activation/events', '/v1/events'].includes(p) && method === 'POST') return json({ ok: true });
        if (method !== 'GET') { unexpected.push(method + ' ' + p); return json({ error: 'fixture forbids mutation' }, 403); }
        if (p === '/dashboard/api/api-keys') return json({ keys: [key, { ...key, id: 'fixture-key-2', name: 'Second synthetic workspace' }], keyLimit: 5 });
        if (p === '/dashboard/api/summary') return json({ billing: { billing: key.billing, usage: key.usage, entitlements: key.entitlements, xUsage: { textPublishesUsed: 0, textPublishesLimit: 100, linkCreditsAvailable: 0 } } });
        if (p === '/dashboard/api/connections' || p === '/v1/connections') return json({ accounts, connections: accounts });
        if (p === '/dashboard/api/connections/available') return json({ accounts: [] });
        if (p === '/dashboard/api/posts') return json({ posts: [] });
        if (p === '/dashboard/api/config') return json({});
    if(p==='/v1/publish/strict-comment/capabilities'&&method==='GET')return json({available:false});
        if (['/v1/publish/command-capability', '/v1/publish/first-comment-capability', '/v1/owned-media/config', '/v1/media-assets/config'].includes(p)) return json({ available: false });
        if (p === '/oauth/grants') return json({ grants: [] });
        if (p === '/v1/providers') return json({ providers });
        if (p === '/v1/posts/metrics') return json({ metrics: [], unavailable: [] });
        unexpected.push(method + ' ' + p); return json({ error: 'unmocked fixture route' }, 404);
      }
      return route.continue();
    });
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
      const prefix = 'SF_FIXTURE_ACTIVATION ';
      if (message.type() === 'debug' && message.text().startsWith(prefix)) activationObservations.push(JSON.parse(message.text().slice(prefix.length)));
    });
    page.on('popup', popup => { popups.push(popup); events.push('popup-created'); popup.on('close', () => events.push('popup-closed')); });
    page.on('dialog', dialog => { events.push('unexpected-native-dialog'); void dialog.dismiss(); });
    try {
      await page.goto(base + '/dashboard/setup');
      await page.waitForFunction(() => document.querySelector('#stat-keys')?.textContent === '2' && !accountInventoryLoading);
      await page.bringToFront();
      if (scenario.endsWith('already-recorded')) {
        await page.getByText('Page read permissions recorded', { exact: true }).waitFor();
        assert.equal(await page.getByRole('button', { name: 'Read Page comments and reactions', exact: true }).count(), 0);
        await page.evaluate(() => reconnectLinkedInReview('fixture-page'));
        assert.equal(starts.length, 0); assert.equal(popups.length, 0);
        assert.deepEqual(unexpected, []); assert.deepEqual(errors, []);
        results.push({ scenario, passed: true, events, starts, activationObservations, lifecycle: await page.evaluate(() => window.fixtureLifecycle), errors, unexpected });
        continue;
      }
      const target = pageRead ? page.getByRole('button', { name: 'Read Page comments and reactions', exact: true }) : page.locator(`[data-platform="${provider}"] .platform-connect-btn`);
      await target.click();
      if (pageRead) {
        const consent = page.locator('#linkedin-review-consent');
        if (scenario.endsWith('long-review')) {
          const other = await context.newPage(); await other.bringToFront();
          await waitUntil(() => activationObservations.some(item => item.event === 'review-activation-after-delay'), 'Passive delayed review activation snapshot was not delivered');
          const activation = activationObservations.find(item => item.event === 'review-activation-after-delay');
          assert.ok(activation.elapsedMs >= 6500, 'review really waited beyond transient activation');
          assert.equal(activation.active, false, 'natural delayed review task has no activation');
          await page.bringToFront(); await other.close();
          events.push('consent-survived-focus-change-and-6500ms');
        }
        await consent.waitFor({ state: 'visible' });
        if (scenario.endsWith('long-review')) assert.equal(await consent.isVisible(), true, 'review survives a long pause and window focus change');
        assert.equal(popups.length, 0, 'review itself opens no popup'); assert.equal(starts.length, 0, 'review itself starts no OAuth');
        assert.equal(await consent.evaluate(el => el.getBoundingClientRect().left >= 0 && el.getBoundingClientRect().right <= innerWidth), true, 'consent fits viewport');
        if (['page-read-accept', 'page-read-mobile', 'page-read-narrow'].includes(scenario)) await page.screenshot({ path: path.join(out, scenario + '-consent.png'), fullPage: true });
        if (scenario.endsWith('decline')) await consent.getByRole('button', { name: 'Cancel', exact: true }).click();
        else if (scenario.endsWith('escape')) await page.keyboard.press('Escape');
        else {
          if (scenario.endsWith('stale-key')) {
            await page.evaluate(() => selectPublishingKey('fixture-key-2'));
            await page.waitForFunction(() => activeKey === 'id:fixture-key-2' && !publishingKeySwitchPending && !accountInventoryLoading);
          }
          if (scenario.endsWith('stale-provider')) await page.evaluate(() => { dashboardConnections.find(row => row.id === 'fixture-page').platform = 'linkedin'; });
          if (scenario.endsWith('blocked')) {
            await page.evaluate(() => { window.fixtureBlockNextPopup = true; });
            await page.locator('#linkedin-review-consent-allow').click();
            await page.locator('#linkedin-review-consent-error:not([hidden])').waitFor();
            assert.equal(starts.length, 0); assert.equal(popups.length, 0); assert.equal(await consent.isVisible(), true);
            events.push('simulated-blocked-popup-retains-consent');
          }
          if (scenario === 'page-read-accept') {
            assert.equal(await consent.getByRole('button', { name: 'Cancel', exact: true }).evaluate(el => el === document.activeElement), true, 'Cancel receives initial focus');
            await page.keyboard.press('Tab');
            assert.equal(await page.locator('#linkedin-review-consent-allow').evaluate(el => el === document.activeElement), true, 'Tab reaches Allow');
            await page.keyboard.press('Enter');
            events.push('keyboard-allow');
          } else await page.locator('#linkedin-review-consent-allow').click();
        }
        await consent.waitFor({ state: 'hidden' });
        if (scenario.endsWith('decline') || scenario.endsWith('escape')) assert.equal(await target.evaluate(el => el === document.activeElement), true, 'dismissal restores the invoking control');
      }
      if (!noStart) await waitUntil(() => starts.length > 0 && popups.length > 0, 'Accepted click did not open a popup and request a synthetic OAuth start');
      if (noStart) { assert.equal(starts.length, 0, 'canceled or stale review must not start OAuth'); assert.equal(popups.length, 0, 'canceled or stale review must not open a popup'); }
      else {
        assert.equal(starts.length, 1, 'one accepted trusted click must start one OAuth attempt');
        assert.equal(popups.length, 1, 'one trusted click opens one popup');
        const popup = popups[0];
        if (pageRead) { assert.equal(starts[0].params.useCase, 'engagement-review'); assert.equal(starts[0].params.replaceConnectionId, oldPage.id); }
        if (!delayedConnect) assert.equal(await page.locator('#publishing-key-select').isDisabled(), true, 'owner remains locked while consent is unfinished');
        if (scenario === 'page-read-delayed-cancel') {
          assert.equal(heldStart, true); await page.bringToFront(); await page.locator('#publishing-oauth-cancel').click();
          await page.locator('#publishing-key-select').selectOption('fixture-key-2');
          await page.waitForFunction(() => activeKey === 'id:fixture-key-2' && !publishingKeySwitchPending);
          releaseStart(); releaseStart = null;
          await page.waitForFunction(() => window.fixtureLifecycle.some(event => event.event === 'start-json-consumed'));
          await waitUntil(() => popup.isClosed(), 'Cancel did not close old popup'); assert.equal(popup.isClosed(), true, 'cancel closes old popup');
          assert.equal(await page.locator('#publishing-key-select').inputValue(), 'fixture-key-2', 'late start cannot change selected key');
        } else if (scenario.endsWith('closed')) {
          await popup.close(); releaseStart(); releaseStart = null; await page.waitForFunction(() => !pendingOAuthKey || Boolean(pendingLinkedInReview?.oauthAttemptId));
          assert.equal(await page.locator('#publishing-key-select').isDisabled(), false, 'closed blank window releases key lock');
          assert.match(await page.locator('#toast').textContent(), /Connection window was closed/);
          events.push('closed-popup-key-unlocked');
        } else {
          await popup.waitForURL(authorizationUrl);
          if (delayedConnect) {
            assert.ok(events.includes('start-response-after-6500ms'));
            await waitUntil(() => activationObservations.some(item => item.event === 'start-response-activation'), 'Passive start-response activation snapshot was not delivered');
            const activation = activationObservations.find(item => item.event === 'start-response-activation');
            assert.ok(activation.elapsedMs >= 6500, 'start response really waited beyond transient activation');
            assert.equal(activation.active, false, 'slow start navigates the reserved popup after transient activation expired');
          }
          if (isolated) {
            assert.equal(await popup.evaluate(() => Boolean(window.opener)), false, 'synthetic provider actually severs opener');
            events.push('provider-opener-isolated');
          }
          assert.equal(popup.isClosed(), false, 'existing active connection must not close a fresh consent window');
          assert.equal(await page.locator('#publishing-key-select').isDisabled(), true, 'active old row is not fresh success');
          if (scenario.endsWith('stale-window')) {
            await popup.evaluate(() => window.opener.postMessage({ type: 'social-publisher:oauth-result', ok: true, provider: 'linkedin-pages', connectionId: 'fixture-page', oauthAttemptId: 'b'.repeat(32) }, location.origin));
            await page.waitForFunction(() => window.fixtureLifecycle.some(event => event.event === 'result-message-delivered' && event.attempt === 'b'.repeat(32)));
            assert.equal(await page.locator('#publishing-key-select').isDisabled(), true, 'stale window result cannot finish current attempt');
            events.push('stale-result-ignored');
          }
          await popup.goto(base + '/synthetic-callback?provider=' + provider + (pageRead ? '&attempt=' + starts[0].attempt : '') + (scenario.endsWith('failure') ? '&ok=0' : ''));
          await page.waitForFunction(() => !document.querySelector('#publishing-key-select').disabled);
          assert.equal(claims.length, pageRead ? 0 : 1, 'review completion retains selected-row callback binding');
          if (isolated) events.push('isolated-callback-finished-through-storage');
          if (scenario.endsWith('failure')) assert.match(await page.locator('#toast').textContent(), /Synthetic callback outcome/);
        }
      }
      assert.equal(events.includes('unexpected-native-dialog'), false, 'Page read flow never uses native confirm');
      assert.equal(await page.evaluate(() => window.fixtureLifecycle.filter(event => event.event === 'open-called').every(event => event.active)), true, 'each popup uses a fresh trusted click');
      assert.deepEqual(unexpected, [], 'no unexpected or live provider traffic'); assert.deepEqual(errors, [], 'no dashboard exceptions');
      results.push({ scenario, passed: true, events, starts, activationObservations, lifecycle: await page.evaluate(() => window.fixtureLifecycle), errors, unexpected });
    } catch (error) {
      failures.push({ scenario, message: error.message });
      results.push({ scenario, passed: false, error: error.message, events, starts, activationObservations, lifecycle: await page.evaluate(() => window.fixtureLifecycle).catch(() => []), errors, unexpected });
      await page.screenshot({ path: path.join(out, scenario + '-failure.png'), fullPage: true }).catch(() => {});
    } finally { if (releaseStart) releaseStart(); await context.close(); }
  }
} finally {
  const receipt = { syntheticOnly: true, externalNetworkAllowed: false, chromiumSandbox: true, popupBlockingDisabled: false, headed: process.env.SF_CHROME_HEADED === '1', browserVersion: browser.version(), dashboardSha256: createHash('sha256').update(html).digest('hex'), results, failures };
  await writeFile(path.join(out, 'results.json'), JSON.stringify(receipt, null, 2)); console.log(JSON.stringify(receipt));
  await browser.close(); await new Promise(resolve => server.close(resolve)); await new Promise(resolve => providerServer.close(resolve));
}
assert.deepEqual(failures, [], 'LinkedIn trusted-click diagnostic failures');
