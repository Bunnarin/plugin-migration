import { MockServer, createMockServer } from '@nocobase/test';
import {
  CONFIG_COLLECTION,
  TEMP_CREDENTIAL_TTL_MS,
  TEMP_KEY_EXPIRES_AT,
  TEMP_KEY_HASH,
  generateTempCredentials,
  getTempCredentialStatus,
  revokeTempCredentials,
  verifyTempCredentials,
} from '../credentials';
import PluginMigrationServer from '../plugin';

describe('migration temporary credentials', () => {
  let app: MockServer;

  beforeEach(async () => {
    app = await createMockServer({
      registerActions: true,
      acl: true,
      plugins: ['users', 'auth', 'acl', PluginMigrationServer],
    });
  });

  afterEach(async () => {
    await app.destroy();
  });

  describe('credential lifecycle helpers', () => {
    it('generates a 10-minute credential, stores only its hash, and validates reuse within window', async () => {
      const start = 1_700_000_000_000;
      const generated = await generateTempCredentials(app.db, start);

      expect(generated.token).toBeTruthy();
      expect(generated.token.length).toBeGreaterThanOrEqual(24);
      expect(generated.expiresAt).toBe(start + TEMP_CREDENTIAL_TTL_MS);

      const storedHashRow = await app.db.getRepository(CONFIG_COLLECTION).findOne({
        filter: { key: TEMP_KEY_HASH },
      });
      expect(storedHashRow).toBeTruthy();
      expect(storedHashRow?.get('value')).not.toBe(generated.token);

      const status = await getTempCredentialStatus(app.db, start + 60_000);
      expect(status.active).toBe(true);
      expect(status.remainingMs).toBe(TEMP_CREDENTIAL_TTL_MS - 60_000);

      // Reusable within the 10-minute window
      expect(await verifyTempCredentials(app.db, generated.token, start + 1_000)).toEqual({ valid: true });
      expect(await verifyTempCredentials(app.db, generated.token, start + TEMP_CREDENTIAL_TTL_MS)).toEqual({
        valid: true,
      });

      // Wrong token fails
      expect(await verifyTempCredentials(app.db, `${generated.token}-wrong`, start + 1_000)).toEqual({
        valid: false,
        reason: 'invalid_token',
      });

      // Missing token fails
      expect(await verifyTempCredentials(app.db, '', start + 1_000)).toEqual({
        valid: false,
        reason: 'missing_token',
      });

      // Expired after 10 minutes
      expect(await verifyTempCredentials(app.db, generated.token, start + TEMP_CREDENTIAL_TTL_MS + 1)).toEqual({
        valid: false,
        reason: 'expired',
      });

      const expiredStatus = await getTempCredentialStatus(app.db, start + TEMP_CREDENTIAL_TTL_MS + 1);
      expect(expiredStatus.active).toBe(false);
      expect(expiredStatus.remainingMs).toBe(0);
    });

    it('invalidates previous credential when regenerated or revoked', async () => {
      const start = 1_700_000_000_000;
      const first = await generateTempCredentials(app.db, start);
      const second = await generateTempCredentials(app.db, start + 5_000);

      expect(first.token).not.toBe(second.token);
      expect(await verifyTempCredentials(app.db, first.token, start + 6_000)).toEqual({
        valid: false,
        reason: 'invalid_token',
      });
      expect(await verifyTempCredentials(app.db, second.token, start + 6_000)).toEqual({ valid: true });

      await revokeTempCredentials(app.db);
      expect(await verifyTempCredentials(app.db, second.token, start + 6_000)).toEqual({
        valid: false,
        reason: 'no_active_credentials',
      });
      expect(await getTempCredentialStatus(app.db, start + 6_000)).toEqual({
        active: false,
        createdAt: null,
        expiresAt: null,
        remainingMs: 0,
      });
    });
  });

  describe('HTTP sync endpoints', () => {
    it('requires admin ACL to generate/revoke credentials and rejects legacy static keys on sync:pull', async () => {
      const userRepo = app.db.getRepository('users');
      const rootUser = await userRepo.findOne({ filterByTk: 1 });
      const adminAgent = app.agent();
      await adminAgent.login(rootUser);

      // Unauthenticated caller cannot generate credentials
      const unauthGen = await app.agent().post('/api/sync:generateCredentials');
      expect(unauthGen.status).toBe(401);

      // Non-admin logged-in user without permission cannot generate credentials
      const memberUser = await userRepo.create({
        values: {
          nickname: 'member',
          username: 'member_user',
          email: 'member@example.com',
          roles: ['member'],
        },
      });
      const memberAgent = app.agent();
      await memberAgent.login(memberUser);
      const memberGen = await memberAgent.set('X-Role', 'member').post('/api/sync:generateCredentials');
      expect(memberGen.status).toBe(403);

      // Legacy static pullKey/pushKey in DB must no longer work
      await app.db.getRepository(CONFIG_COLLECTION).create({
        values: [
          { key: 'pullKey', value: 'legacy-static-password' },
          { key: 'pushKey', value: 'legacy-push-password' },
        ],
      });
      const legacyPullRes = await app.agent().get('/api/sync:pull').set('X-Sync-Key', 'legacy-static-password');
      expect(legacyPullRes.status).toBe(401);

      // Root admin generates temporary credential
      const genRes = await adminAgent.post('/api/sync:generateCredentials');
      expect(genRes.status).toBe(200);
      const { token, expiresAt } = genRes.body.data;
      expect(typeof token).toBe('string');
      expect(expiresAt).toBeGreaterThan(Date.now());

      const statusRes = await adminAgent.get('/api/sync:credentialStatus');
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.data.active).toBe(true);

      // Wrong key fails
      const wrongPullRes = await app.agent().get('/api/sync:pull').set('X-Sync-Key', 'wrong-token');
      expect(wrongPullRes.status).toBe(401);

      // Valid key passes auth check and executes pull (stub getNonGeneratedColumns for SQLite test DB)
      const pluginInstance = app.pm.get(PluginMigrationServer) as PluginMigrationServer;
      const origMethod = pluginInstance.getNonGeneratedColumns.bind(pluginInstance);
      pluginInstance.getNonGeneratedColumns = async (sequelize, tableName) => {
        const cols = await sequelize.getQueryInterface().describeTable(tableName);
        return Object.keys(cols);
      };

      try {
        const okPullRes = await app.agent().get('/api/sync:pull').set('X-Sync-Key', token);
        expect(okPullRes.status).toBe(200);
        expect(okPullRes.body.system).toBeDefined();
        expect(okPullRes.body.system[CONFIG_COLLECTION]).toBeUndefined();

        // Reusable on second call within 10 minutes
        const secondOkPullRes = await app.agent().get('/api/sync:pull').set('X-Sync-Key', token);
        expect(secondOkPullRes.status).toBe(200);
      } finally {
        pluginInstance.getNonGeneratedColumns = origMethod;
      }

      // Expired credential returns 401
      await app.db.getRepository(CONFIG_COLLECTION).update({
        filter: { key: TEMP_KEY_EXPIRES_AT },
        values: { value: String(Date.now() - 1000) },
      });
      const expiredPullRes = await app.agent().get('/api/sync:pull').set('X-Sync-Key', token);
      expect(expiredPullRes.status).toBe(401);

      // Regenerate and revoke
      const regenRes = await adminAgent.post('/api/sync:generateCredentials');
      const newToken = regenRes.body.data.token;
      const revokeRes = await adminAgent.post('/api/sync:revokeCredentials');
      expect(revokeRes.status).toBe(200);
      const revokedPullRes = await app.agent().get('/api/sync:pull').set('X-Sync-Key', newToken);
      expect(revokedPullRes.status).toBe(401);
    });
  });
});
