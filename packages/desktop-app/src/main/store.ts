/**
 * Electron Store for persistent settings
 */

import Store from 'electron-store';
import { defaultSettings, type Settings } from '../shared/types';

export const store = new Store<Settings>({
  defaults: defaultSettings,
});
