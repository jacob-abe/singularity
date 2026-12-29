/**
 * Tray Manager - simplified tray for Singularity
 */

import { Tray, Menu, nativeImage, BrowserWindow, app } from 'electron';
import * as path from 'path';
import type { MonitorManager } from './monitor-manager';
import type { PillWindow } from './pill-window';

export class TrayManager {
  private tray: Tray | null = null;
  private mainWindow: BrowserWindow;
  private monitorManager: MonitorManager;
  private pillWindow: PillWindow | null = null;

  constructor(mainWindow: BrowserWindow, monitorManager: MonitorManager) {
    this.mainWindow = mainWindow;
    this.monitorManager = monitorManager;
  }

  setPillWindow(pill: PillWindow): void {
    this.pillWindow = pill;
  }

  create(): void {
    const icon = this.loadTrayIcon();
    this.tray = new Tray(icon);
    this.tray.setToolTip('Singularity');

    this.updateContextMenu();

    this.tray.on('click', () => {
      if (this.mainWindow.isVisible()) {
        this.mainWindow.hide();
      } else {
        this.mainWindow.show();
        this.mainWindow.focus();
      }
    });
  }

  updateStatus(): void {
    this.updateContextMenu();
    const status = this.monitorManager.getStatus();
    if (this.tray) {
      this.tray.setToolTip(status.running ? 'Singularity - Monitoring' : 'Singularity - Idle');
    }
  }

  private updateContextMenu(): void {
    if (!this.tray) return;

    const status = this.monitorManager.getStatus();

    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Open Singularity',
        click: () => {
          this.mainWindow.show();
          this.mainWindow.focus();
        },
      },
      { type: 'separator' },
      {
        label: status.running ? 'Stop Monitor' : 'Start Monitor',
        click: async () => {
          if (status.running) {
            await this.monitorManager.stop();
          } else {
            await this.monitorManager.start();
          }
          this.updateStatus();
        },
      },
      { type: 'separator' },
      {
        label: this.pillWindow?.isVisible() ? 'Hide Pill' : 'Show Pill',
        click: () => {
          this.pillWindow?.toggle();
          this.updateStatus();
        },
      },
      { type: 'separator' },
      {
        label: 'Quit',
        click: () => {
          app.quit();
        },
      },
    ]);

    this.tray.setContextMenu(contextMenu);
  }

  /**
   * Load tray icon from assets.
   *
   * macOS: Template images auto-adapt to menu bar light/dark mode.
   * Windows: Uses .ico file for proper system tray rendering.
   * Falls back to a simple programmatic circle if file not found.
   */
  private loadTrayIcon(): Electron.NativeImage {
    // Windows: use .ico for proper system tray rendering
    if (process.platform === 'win32') {
      const icoPath = path.join(__dirname, '../../../assets/tray/tray-icon.ico');
      try {
        const img = nativeImage.createFromPath(icoPath);
        if (!img.isEmpty()) return img;
      } catch {
        // Fall through to PNG fallback, then programmatic fallback
      }
    }

    // macOS: use template image (auto-adapts to light/dark menu bar)
    const trayPath = path.join(__dirname, '../../../assets/tray/tray-iconTemplate.png');

    try {
      const img = nativeImage.createFromPath(trayPath);
      if (!img.isEmpty()) {
        if (process.platform === 'darwin') {
          img.setTemplateImage(true);
        }
        return img;
      }
    } catch {
      // Fall through to fallback
    }

    // Fallback: simple programmatic circle
    const size = 16;
    const buf = Buffer.alloc(size * size * 4, 0);
    const cx = 7.5, cy = 7.5;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dist = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
        if (dist >= 3 && dist <= 6.5) {
          const edge = Math.max(0, 1 - Math.abs(dist - 4.75) / 1.75);
          const idx = (y * size + x) * 4;
          buf[idx + 3] = Math.round(edge * 255);
        }
      }
    }
    const fallback = nativeImage.createFromBuffer(buf, { width: size, height: size });
    if (process.platform === 'darwin') {
      fallback.setTemplateImage(true);
    }
    return fallback;
  }

  destroy(): void {
    if (this.tray) {
      this.tray.destroy();
      this.tray = null;
    }
  }
}
