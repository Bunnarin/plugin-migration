import { Plugin } from '@nocobase/server';
import type { Database } from '@nocobase/database';
import {
  type CredentialFailureReason,
  CONFIG_COLLECTION,
  TEMP_CREDENTIAL_CONFIG_KEYS,
  generateTempCredentials,
  getTempCredentialStatus,
  revokeTempCredentials,
  verifyTempCredentials,
} from './credentials';
import { runSyncPull } from './run-pull';

const SYSTEM_EXCLUDED_COLLECTIONS = new Set(['environmentVariables', 'authenticators', 'jobs', CONFIG_COLLECTION]);

interface SyncContext {
  request: {
    headers: Record<string, string | string[] | undefined>;
    body?: Record<string, unknown>;
  };
  withoutDataWrapping?: boolean;
  body?: unknown;
  set: (field: string, val: string) => void;
  throw: (status: number, message?: string) => never;
}

type SyncNext = () => Promise<void>;

export class PluginMigrationServer extends Plugin {
  async beforeLoad() {
    this.app.acl.registerSnippet({
      name: ['pm', this.name, 'configuration'].join('.'),
      actions: [
        'sync:generateCredentials',
        'sync:credentialStatus',
        'sync:revokeCredentials',
        'sync:runPull',
        'sync:listCollections',
        '__migration_sync_config:*',
        '__migration_sync_settings:*',
      ],
    });
  }

  async load() {
    // Action handler for the /sync/pull endpoint
    // Returns a JSON dump using raw physical columns, allowing the dev side to bypass ORM bloat
    // and seamlessly trigger NocoBase's native schema synchronizer.
    const syncPullAction = async (ctx: SyncContext, next: SyncNext) => {
      const rawKey = ctx.request.headers['x-sync-key'];
      const reqKey = typeof rawKey === 'string' ? rawKey : undefined;

      const verification = await verifyTempCredentials(this.db, reqKey);
      // explicit `=== false`: truthiness checks don't narrow the union without strictNullChecks
      if (verification.valid === false) {
        const messageByReason: Record<CredentialFailureReason, string> = {
          missing_token: 'Unauthorized',
          no_active_credentials: 'No active temporary sync credentials on server',
          expired: 'Temporary sync credentials have expired',
          invalid_token: 'Unauthorized',
        };
        ctx.throw(401, messageByReason[verification.reason]);
      }

      const userCollections = await this.app.db.getRepository('collections').find();
      const businessNames = userCollections.map((c) => String(c.get('name') ?? c.name));

      const dump: {
        system: Record<string, Record<string, unknown>[]>;
        business: Record<string, Record<string, unknown>[]>;
      } = {
        system: {},
        business: {},
      };

      for (const [name, collection] of this.app.db.collections) {
        const setting = await this.app.db.getRepository('__migration_sync_settings').findOne({
          filter: { collectionName: name },
        });

        let isEnabled = true;
        if (setting) {
          isEnabled = Boolean(setting.get('enabled'));
        } else if (!businessNames.includes(name) && !SYSTEM_EXCLUDED_COLLECTIONS.has(name)) {
          // system = true by default
          isEnabled = true;
        } else if (businessNames.includes(name) || SYSTEM_EXCLUDED_COLLECTIONS.has(name)) {
          // business and instance-local config collections = false by default
          isEnabled = false;
        }

        if (!isEnabled) continue;

        const tableName = collection.model.tableName;

        // Skip real rows for business collections if not enabled, but here we only query if enabled
        // Use raw SQL — returns plain JS objects with physical column names, no Sequelize overhead
        // sequelize.query returns [rows, metadata] tuple; QueryTypes.SELECT makes rows be plain objects
        // do this cuz we can't have the dev to insert value into generated columns
        const columns = await this.getNonGeneratedColumns(this.app.db.sequelize, tableName);
        const columnList = columns.map((c) => `"${c}"`).join(', ');

        const [rows] = (await this.app.db.sequelize.query(`SELECT ${columnList} FROM "${tableName}"`, {
          raw: true,
        })) as [Record<string, unknown>[], unknown];

        const sanitizedRows =
          name === CONFIG_COLLECTION
            ? rows.filter((row) => !TEMP_CREDENTIAL_CONFIG_KEYS.includes(String(row.key) as never))
            : rows;

        const isSystem = !businessNames.includes(name);
        if (isSystem) {
          dump.system[tableName] = sanitizedRows;
        } else {
          dump.business[tableName] = sanitizedRows;
        }
      }

      ctx.withoutDataWrapping = true;
      ctx.set('Content-Type', 'application/json');
      ctx.body = JSON.stringify(dump);
      await next();
    };

    const generateCredentialsAction = async (ctx: SyncContext, next: SyncNext) => {
      const credentials = await generateTempCredentials(this.db);
      ctx.body = credentials;
      await next();
    };

    const credentialStatusAction = async (ctx: SyncContext, next: SyncNext) => {
      const status = await getTempCredentialStatus(this.db);
      ctx.body = status;
      await next();
    };

    const revokeCredentialsAction = async (ctx: SyncContext, next: SyncNext) => {
      await revokeTempCredentials(this.db);
      ctx.body = { success: true };
      await next();
    };

    // Action handler for triggering a pull from the UI
    const runPullAction = async (ctx: SyncContext, next: SyncNext) => {
      const body = ctx.request.body || {};
      const prodUrl = typeof body.prodUrl === 'string' ? body.prodUrl.trim() : '';
      const pullKey = typeof body.pullKey === 'string' ? body.pullKey.trim() : '';

      if (!prodUrl || !pullKey) {
        ctx.throw(400, 'prodUrl and pullKey are required');
      }

      try {
        await runSyncPull(this.app, prodUrl, pullKey);
        ctx.body = { success: true };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        ctx.throw(500, message);
      }
      await next();
    };

    const listCollectionsAction = async (ctx: SyncContext, next: SyncNext) => {
      const userCollections = await this.app.db.getRepository('collections').find();
      const businessNames = userCollections.map((c) => String(c.get('name') ?? c.name));

      const allCollections: { name: string; title: string; isBusiness: boolean }[] = [];
      for (const [name, collection] of this.app.db.collections) {
        const isBusiness = businessNames.includes(name);
        allCollections.push({
          name,
          title: (collection.options?.title as string) || name,
          isBusiness,
        });
      }

      ctx.body = allCollections;
      await next();
    };

    this.app.resourceManager.define({
      name: 'sync',
      actions: {
        pull: syncPullAction,
        generateCredentials: generateCredentialsAction,
        credentialStatus: credentialStatusAction,
        revokeCredentials: revokeCredentialsAction,
        runPull: runPullAction,
        listCollections: listCollectionsAction,
      },
    });

    this.app.acl.allow('sync', 'pull', 'public');
    this.app.acl.allow('sync', 'runPull', 'loggedIn');
    this.app.acl.allow('sync', 'listCollections', 'loggedIn');

    this.app
      .command('sync:generate-credentials')
      .description('Generate a temporary 10-minute credential for pulling from this instance')
      .action(async () => {
        try {
          const credentials = await generateTempCredentials(this.app.db);
          console.log(`Temporary pull credential: ${credentials.token}`);
          console.log(`Expires at: ${new Date(credentials.expiresAt).toISOString()} (valid for 10 minutes)`);
          process.exit(0);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error('Error generating temporary credentials:', message);
          process.exit(1);
        }
      });

    this.app
      .command('sync:from-prod')
      .description('Pull data from production and insert into local DB')
      .argument('[prod-url]', 'Production URL (e.g., https://prod.example.com)')
      .argument('[pull-key]', 'Temporary 10-minute credential generated on production')
      .option('-k, --key <credential>', 'Temporary 10-minute credential generated on production')
      .action(async (prodUrlArg: string | undefined, pullKeyArg: string | undefined, options: { key?: string }) => {
        try {
          const configRepo = this.app.db.getRepository(CONFIG_COLLECTION);
          const savedUrl = await configRepo.findOne({ filter: { key: 'prodUrl' } });

          const prodUrl = prodUrlArg || (savedUrl?.get('value') as string | undefined);
          const pullKey = options?.key || pullKeyArg;

          if (!prodUrl || !pullKey) {
            throw new Error(
              'prod-url (argument or saved prodUrl) and a temporary credential (argument or --key) are required.',
            );
          }

          await runSyncPull(this.app, prodUrl, pullKey);
          process.exit(0);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error('Error during sync:', message);
          process.exit(1);
        }
      });
  }

  async getNonGeneratedColumns(
    sequelize: Database['sequelize'],
    tableName: string,
    schema = 'public',
  ): Promise<string[]> {
    // Use pg_catalog instead of information_schema — pg_attribute.attgenerated
    // is stable across all PostgreSQL versions ('' = normal, 's' = stored generated).
    // information_schema.columns.is_generated changed behavior in PG 18.
    const [physicalCols] = (await sequelize.query(
      `SELECT a.attname AS column_name
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = :schema
         AND c.relname = :tableName
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND a.attgenerated = ''
       ORDER BY a.attnum`,
      { replacements: { schema, tableName }, raw: true },
    )) as [{ column_name: string }[], unknown];

    const allPhysical = physicalCols.map((c) => c.column_name);
    if (allPhysical.length === 0) return [];

    // Try to narrow to only fields registered in NocoBase's fields table.
    // For business collections the collectionName != tableName, so fall back
    // to all physical columns when nothing matches.
    const [fieldRows] = (await sequelize
      .query(`SELECT name FROM fields WHERE "collectionName" = :tableName`, {
        replacements: { tableName },
        raw: true,
      })
      .catch(() => [[]])) as [{ name: string }[], unknown];

    if (fieldRows.length === 0) return allPhysical;

    const filtered = allPhysical.filter((col) => fieldRows.some((f) => f.name === col));
    return filtered.length > 0 ? filtered : allPhysical;
  }
}

export default PluginMigrationServer;
