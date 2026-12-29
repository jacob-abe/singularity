/**
 * IPC handlers for license key validation (offline-first).
 *
 * License key format: SIN-PRO-XXXXXX-XXXXXX-XXXXXX-XXXXXX (24 hex chars).
 * Validation: format check + local storage. Online revalidation is a future follow-up.
 */

import { ipcMain } from 'electron';
import crypto from 'crypto';
import { IPC_CHANNELS } from '../../shared/types';
import type { LicenseActivationResult, LicenseStatusData } from '../../shared/types';
import { getDbHandle } from '../db-handle';
import { dbQuery } from './db-query';

/** Regex for valid license key format */
const LICENSE_KEY_PATTERN = /^SIN-PRO-[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$/;

/** Generate a stable machine ID from hostname + username + platform */
function getMachineId(): string {
  const os = require('os');
  const raw = `${os.hostname()}:${os.userInfo().username}:${os.platform()}:${os.arch()}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

export function registerLicenseHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.ACTIVATE_LICENSE, (_event, licenseKey: string): LicenseActivationResult => {
    // Normalize: trim whitespace, uppercase
    const key = licenseKey.trim().toUpperCase();

    // Format validation
    if (!LICENSE_KEY_PATTERN.test(key)) {
      return { success: false, tier: 'free', error: 'Invalid license key format. Expected: SIN-PRO-XXXXXX-XXXXXX-XXXXXX-XXXXXX' };
    }

    // Store in DB
    const result = dbQuery(() => {
      const now = new Date().toISOString();
      const machineId = getMachineId();
      getDbHandle().saveLicense({
        key,
        tier: 'pro',
        status: 'valid',
        activated_at: now,
        last_validated_at: now,
        machine_id: machineId,
      });
      return { success: true as const, tier: 'pro' as const };
    });

    if ('error' in result) {
      return { success: false, tier: 'free', error: result.error };
    }
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.GET_LICENSE_STATUS, (): LicenseStatusData => {
    const result = dbQuery(() => {
      const license = getDbHandle().getLicense();
      if (!license) {
        return { tier: 'free' as const, status: 'none' as const };
      }
      return {
        tier: license.tier as 'free' | 'pro',
        licenseKey: maskKey(license.key),
        activatedAt: license.activated_at,
        status: license.status as LicenseStatusData['status'],
      };
    });

    if ('error' in result) {
      return { tier: 'free', status: 'none' };
    }
    return result;
  });

  ipcMain.handle(IPC_CHANNELS.DEACTIVATE_LICENSE, () => {
    return dbQuery(() => getDbHandle().removeLicense());
  });
}

/** Mask a license key for display: SIN-PRO-XXXXXX-****-****-XXXXXX */
function maskKey(key: string): string {
  const parts = key.split('-');
  if (parts.length !== 6) return key;
  return `${parts[0]}-${parts[1]}-${parts[2]}-****-****-${parts[5]}`;
}
