/**
 * IPC handlers for Razorpay payment flow.
 * Creates orders and verifies payments via the website API.
 * On successful verification, auto-activates the returned license key.
 */

import { ipcMain, net } from 'electron';
import { IPC_CHANNELS } from '../../shared/types';
import type { PaymentOrderResult, PaymentVerifyResult } from '../../shared/types';
import { getDbHandle } from '../db-handle';
import { dbQuery } from './db-query';

const API_BASE = 'https://singularitytool.com/api/razorpay';

/** Make an HTTPS request using Electron's net module (respects proxy settings). */
async function apiRequest<T>(endpoint: string, body: Record<string, string>): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = net.request({
      method: 'POST',
      url: `${API_BASE}/${endpoint}`,
    });
    request.setHeader('Content-Type', 'application/json');

    let responseData = '';
    request.on('response', (response) => {
      response.on('data', (chunk) => { responseData += chunk.toString(); });
      response.on('end', () => {
        try {
          const parsed = JSON.parse(responseData) as T;
          resolve(parsed);
        } catch {
          reject(new Error(`Invalid JSON from ${endpoint}`));
        }
      });
    });
    request.on('error', (err) => reject(err));
    request.write(JSON.stringify(body));
    request.end();
  });
}

export function registerPaymentHandlers(): void {
  ipcMain.handle(IPC_CHANNELS.CREATE_ORDER, async (): Promise<PaymentOrderResult> => {
    try {
      const result = await apiRequest<{
        orderId: string;
        amount: number;
        currency: string;
        keyId: string;
      }>('create-order', { email: '' });
      return {
        orderId: result.orderId,
        amount: result.amount,
        currency: result.currency,
        keyId: result.keyId,
      };
    } catch (err) {
      return { orderId: '', amount: 0, currency: 'USD', keyId: '', error: String(err) };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.VERIFY_PAYMENT,
    async (_event, orderId: string, paymentId: string, signature: string): Promise<PaymentVerifyResult> => {
      try {
        const result = await apiRequest<{
          success: boolean;
          licenseKey?: string;
          error?: string;
        }>('verify', {
          razorpay_order_id: orderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: signature,
        });

        if (result.success && result.licenseKey) {
          // Auto-activate the license
          const saveResult = dbQuery(() => {
            const now = new Date().toISOString();
            const os = require('os');
            const crypto = require('crypto');
            const raw = `${os.hostname()}:${os.userInfo().username}:${os.platform()}:${os.arch()}`;
            const machineId = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
            getDbHandle().saveLicense({
              key: result.licenseKey!,
              tier: 'pro',
              status: 'valid',
              activated_at: now,
              last_validated_at: now,
              machine_id: machineId,
            });
          });
          if (saveResult && typeof saveResult === 'object' && 'error' in saveResult) {
            return { success: false, error: saveResult.error };
          }
          return { success: true, licenseKey: result.licenseKey };
        }

        return { success: false, error: result.error || 'Verification failed' };
      } catch (err) {
        return { success: false, error: String(err) };
      }
    },
  );
}
