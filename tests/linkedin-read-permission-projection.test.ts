import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createConnectionsRouter } from '../src/dashboard/routes/connections.js';
import { createMemoryConnectionsStore } from '../src/lib/connections-store.js';

describe('dashboard LinkedIn saved read-permission metadata', () => {
  it.each([
    ['rw_organization_admin w_organization_social r_organization_social r_organization_social_feed', 'recorded'],
    ['r_organization_social,r_organization_social_feed', 'recorded'],
    ['rw_organization_admin w_organization_social', 'not_recorded'],
    ['r_organization_social', 'not_recorded'],
    ['', 'unknown'],
    [undefined, 'unknown'],
    [['r_organization_social', 'r_organization_social_feed'], 'unknown'],
  ])('projects only the exact saved scope state for %j', async (scope, expected) => {
    const store = createMemoryConnectionsStore();
    await store.create({ apiKeyId: 'synthetic-key', provider: 'linkedin-pages', handle: 'Synthetic Page', credentials: { accountType: 'organization', accessToken: 'synthetic-private-access', refreshToken: 'synthetic-private-refresh', expiresAt: 1, organizationId: '123', scope } });
    await store.create({ apiKeyId: 'synthetic-key', provider: 'linkedin', handle: 'Synthetic member', credentials: { scope } });
    const app = express();
    app.use((req, _res, next) => { req.apiKeyFingerprint = 'synthetic-key'; next(); });
    app.use('/connections', createConnectionsRouter(store));
    const response = await request(app).get('/connections?scope=selected').expect(200);
    const page = response.body.accounts.find((row: { platform: string }) => row.platform === 'linkedin-pages');
    const member = response.body.accounts.find((row: { platform: string }) => row.platform === 'linkedin');
    expect(page.linkedinPageReadPermissions).toBe(expected);
    expect(member).not.toHaveProperty('linkedinPageReadPermissions');
    expect(response.text).not.toContain('synthetic-private');
    expect(page).not.toHaveProperty('scope');
    expect(page).not.toHaveProperty('credentials');
  });
});
