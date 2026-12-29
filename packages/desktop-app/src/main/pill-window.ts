/**
 * Pill Window - floating always-on-top session status pill
 */

import { BrowserWindow } from 'electron';
import * as path from 'path';
import { store } from './store';
import { IPC_CHANNELS } from '../shared/types';

const isDev = process.env.NODE_ENV === 'development';

export class PillWindow {
  private window: BrowserWindow | null = null;
  private visible = false;

  create(): void {
    this.window = new BrowserWindow({
      width: 400,
      height: 40,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      hasShadow: true,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, '../../preload/preload/index.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });

    if (isDev) {
      this.window.loadURL('http://localhost:5173/pill.html');
    } else {
      this.window.loadFile(path.join(__dirname, '../../renderer/pill.html'));
    }

    // Position at top-center of screen
    this.window.once('ready-to-show', () => {
      const { screen } = require('electron');
      const { width } = screen.getPrimaryDisplay().workAreaSize;
      const [winWidth] = this.window!.getSize();
      this.window!.setPosition(Math.round((width - winWidth) / 2), 10);
    });

    this.window.on('closed', () => {
      this.window = null;
      this.visible = false;
    });

    if (store.get('pillVisible', false)) {
      this.show();
    }
  }

  show(): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.show();
      this.visible = true;
      store.set('pillVisible', true);
    }
  }

  hide(): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.hide();
      this.visible = false;
      store.set('pillVisible', false);
    }
  }

  toggle(): void {
    if (this.visible) {
      this.hide();
    } else {
      this.show();
    }
  }

  isVisible(): boolean {
    return this.visible;
  }

  updateData(data: Record<string, unknown>): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC_CHANNELS.PILL_UPDATE_EVENT, data);
    }
  }

  setExpanded(expanded: boolean): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.setSize(400, expanded ? 200 : 40, true);
    }
  }

  destroy(): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
    this.visible = false;
  }
}
