/**
 * Structured Logger Interface
 *
 * Provides consistent logging across all services with component tagging
 * and structured data support for both human-readable and machine-parseable output.
 */

export interface LogData {
  [key: string]: unknown;
}

export interface Logger {
  debug(component: string, message: string, data?: LogData): void;
  info(component: string, message: string, data?: LogData): void;
  warn(component: string, message: string, data?: LogData): void;
  error(component: string, message: string, error?: Error, data?: LogData): void;
}

/**
 * Console Logger - Pretty-printed for humans
 */
export class ConsoleLogger implements Logger {
  debug(component: string, message: string, data?: LogData): void {
    if (process.env.DEBUG) {
      console.log(`[${component}] ${message}`, data || '');
    }
  }

  info(component: string, message: string, data?: LogData): void {
    console.log(`[${component}] ${message}`, data || '');
  }

  warn(component: string, message: string, data?: LogData): void {
    console.warn(`[${component}] ${message}`, data || '');
  }

  error(component: string, message: string, error?: Error, data?: LogData): void {
    console.error(`[${component}] ${message}`, error || '', data || '');
  }
}

/**
 * JSON Logger - Machine-parseable for AI agents
 */
export class JsonLogger implements Logger {
  debug(component: string, message: string, data?: LogData): void {
    if (process.env.DEBUG) {
      console.log(JSON.stringify({
        level: 'debug',
        component,
        message,
        timestamp: new Date().toISOString(),
        ...data,
      }));
    }
  }

  info(component: string, message: string, data?: LogData): void {
    console.log(JSON.stringify({
      level: 'info',
      component,
      message,
      timestamp: new Date().toISOString(),
      ...data,
    }));
  }

  warn(component: string, message: string, data?: LogData): void {
    console.warn(JSON.stringify({
      level: 'warn',
      component,
      message,
      timestamp: new Date().toISOString(),
      ...data,
    }));
  }

  error(component: string, message: string, error?: Error, data?: LogData): void {
    console.error(JSON.stringify({
      level: 'error',
      component,
      message,
      timestamp: new Date().toISOString(),
      error: error ? {
        name: error.name,
        message: error.message,
        stack: error.stack,
      } : undefined,
      ...data,
    }));
  }
}

/**
 * Silent Logger - For tests
 */
export class SilentLogger implements Logger {
  debug(_component: string, _message: string, _data?: LogData): void {}
  info(_component: string, _message: string, _data?: LogData): void {}
  warn(_component: string, _message: string, _data?: LogData): void {}
  error(_component: string, _message: string, _error?: Error, _data?: LogData): void {}
}
