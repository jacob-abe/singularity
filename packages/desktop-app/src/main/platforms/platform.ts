/**
 * Platform Adapter Interface
 *
 * Abstracts platform-specific operations (window detection, terminal interaction,
 * permissions) so the app can run on macOS and Windows with the same core logic.
 *
 * macOS: AppleScript + System Events
 * Windows: @paymoapp/active-window + SendInput (future)
 */

export interface WindowInfo {
  title: string;
  processName: string;
  processId: number;
  /** macOS bundle identifier (e.g. com.apple.Terminal) */
  bundleId?: string;
  /** Executable path */
  path?: string;
}

export interface ProcessInfo {
  name: string;
  pid: number;
  path?: string;
  windowTitle?: string;
}

export interface PlatformAdapter {
  /** Human-readable platform name for logging */
  readonly platformName: string;

  // -- Window detection --

  /** Get the currently focused/frontmost window. */
  getActiveWindow(): Promise<WindowInfo | null>;

  /** Check whether a known terminal emulator is currently the frontmost app. */
  isTerminalActive(): Promise<boolean>;

  /** Find a running process by (partial) name match. */
  findProcessByName(name: string): Promise<ProcessInfo | null>;

  /** List all visible (non-background) application processes. */
  getRunningProcesses(): Promise<ProcessInfo[]>;

  // -- Terminal intervention --

  /** Bring a window/app to the front by name or identifier. */
  activateWindow(identifier: string): Promise<void>;

  /** Paste text into the frontmost application via clipboard + keyboard shortcut. */
  pasteText(text: string): Promise<void>;

  /** Simulate pressing Enter/Return in the frontmost application. */
  pressEnter(): Promise<void>;

  // -- Permissions --

  /** Check if the app has the platform-specific permissions needed for intervention. */
  hasRequiredPermissions(): boolean;

  /** Request the required permissions (may open system dialogs). Returns true if granted. */
  requestPermissions(): Promise<boolean>;
}
