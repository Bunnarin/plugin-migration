import crypto from 'node:crypto';
import type { Database } from '@nocobase/database';

export const TEMP_CREDENTIAL_TTL_MS = 10 * 60 * 1000;

export const CONFIG_COLLECTION = '__migration_sync_config';
export const TEMP_KEY_HASH = 'tempPullKeyHash';
export const TEMP_KEY_EXPIRES_AT = 'tempPullKeyExpiresAt';
export const TEMP_KEY_CREATED_AT = 'tempPullKeyCreatedAt';

export const TEMP_CREDENTIAL_CONFIG_KEYS = [TEMP_KEY_HASH, TEMP_KEY_EXPIRES_AT, TEMP_KEY_CREATED_AT] as const;

export interface GeneratedTempCredentials {
  token: string;
  createdAt: number;
  expiresAt: number;
  ttlMs: number;
}

export interface TempCredentialStatus {
  active: boolean;
  createdAt: number | null;
  expiresAt: number | null;
  remainingMs: number;
}

export type CredentialFailureReason = 'missing_token' | 'no_active_credentials' | 'expired' | 'invalid_token';

export type CredentialVerificationResult = { valid: true } | { valid: false; reason: CredentialFailureReason };

/**
 * Hashes a raw sync credential using SHA-256 so plaintext secrets are never persisted in the database.
 */
export function hashSyncToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

async function getConfigMap(db: Database, keys: readonly string[]): Promise<Record<string, string>> {
  const repo = db.getRepository(CONFIG_COLLECTION);
  const rows = await repo.find({
    filter: {
      key: {
        $in: [...keys],
      },
    },
  });

  const result: Record<string, string> = {};
  for (const row of rows) {
    const key = row.get('key');
    const value = row.get('value');
    if (typeof key === 'string' && typeof value === 'string') {
      result[key] = value;
    }
  }
  return result;
}

async function upsertConfigValue(db: Database, key: string, value: string): Promise<void> {
  const repo = db.getRepository(CONFIG_COLLECTION);
  const existing = await repo.findOne({ filter: { key } });
  if (existing) {
    await repo.update({
      filter: { key },
      values: { value },
    });
    return;
  }

  await repo.create({
    values: { key, value },
  });
}

/**
 * Generates a cryptographically random temporary credential valid for 10 minutes and replaces any prior credential.
 */
export async function generateTempCredentials(db: Database, now = Date.now()): Promise<GeneratedTempCredentials> {
  const token = crypto.randomBytes(24).toString('base64url');
  const tokenHash = hashSyncToken(token);
  const expiresAt = now + TEMP_CREDENTIAL_TTL_MS;

  await upsertConfigValue(db, TEMP_KEY_HASH, tokenHash);
  await upsertConfigValue(db, TEMP_KEY_EXPIRES_AT, String(expiresAt));
  await upsertConfigValue(db, TEMP_KEY_CREATED_AT, String(now));

  return {
    token,
    createdAt: now,
    expiresAt,
    ttlMs: TEMP_CREDENTIAL_TTL_MS,
  };
}

/**
 * Returns whether an active temporary credential currently exists and how much time remains before expiration.
 */
export async function getTempCredentialStatus(db: Database, now = Date.now()): Promise<TempCredentialStatus> {
  const map = await getConfigMap(db, TEMP_CREDENTIAL_CONFIG_KEYS);
  const hash = map[TEMP_KEY_HASH];
  const expiresAtRaw = Number(map[TEMP_KEY_EXPIRES_AT]);
  const createdAtRaw = Number(map[TEMP_KEY_CREATED_AT]);

  if (!hash || !Number.isFinite(expiresAtRaw) || expiresAtRaw <= now) {
    return {
      active: false,
      createdAt: null,
      expiresAt: null,
      remainingMs: 0,
    };
  }

  return {
    active: true,
    createdAt: Number.isFinite(createdAtRaw) ? createdAtRaw : null,
    expiresAt: expiresAtRaw,
    remainingMs: expiresAtRaw - now,
  };
}

/**
 * Revokes any currently active temporary credential immediately.
 */
export async function revokeTempCredentials(db: Database): Promise<void> {
  const repo = db.getRepository(CONFIG_COLLECTION);
  await repo.destroy({
    filter: {
      key: {
        $in: [...TEMP_CREDENTIAL_CONFIG_KEYS],
      },
    },
  });
}

/**
 * Verifies a request credential against the stored temporary credential hash and its 10-minute expiration window.
 */
export async function verifyTempCredentials(
  db: Database,
  providedToken: unknown,
  now = Date.now(),
): Promise<CredentialVerificationResult> {
  if (typeof providedToken !== 'string' || providedToken.trim().length === 0) {
    return { valid: false, reason: 'missing_token' };
  }

  const map = await getConfigMap(db, [TEMP_KEY_HASH, TEMP_KEY_EXPIRES_AT]);
  const storedHash = map[TEMP_KEY_HASH];
  const expiresAt = Number(map[TEMP_KEY_EXPIRES_AT]);

  if (!storedHash || !Number.isFinite(expiresAt)) {
    return { valid: false, reason: 'no_active_credentials' };
  }

  if (now > expiresAt) {
    return { valid: false, reason: 'expired' };
  }

  const providedHash = hashSyncToken(providedToken);
  const storedBuffer = Buffer.from(storedHash, 'hex');
  const providedBuffer = Buffer.from(providedHash, 'hex');

  if (storedBuffer.length === 0 || storedBuffer.length !== providedBuffer.length) {
    return { valid: false, reason: 'invalid_token' };
  }

  if (!crypto.timingSafeEqual(storedBuffer, providedBuffer)) {
    return { valid: false, reason: 'invalid_token' };
  }

  return { valid: true };
}
