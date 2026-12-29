/**
 * Tier 1 (Always Safe) and Tier 3 (Always Block) pattern lists.
 *
 * These are pure regex patterns evaluated before any LLM call.
 * Tier 1 matches read-only, build, and test commands (<5ms).
 * Tier 3 matches destructive, system, exfil, and credential access (<5ms).
 */

import { ConsoleLogger } from '@singularity/core';

const logger = new ConsoleLogger();

export type Decision = 'APPROVE' | 'BLOCK' | 'ASK_USER';

export interface PatternResult {
  tier: 1 | 3;
  decision: Decision;
  reason: string;
}

// ============================================================================
// Tier 1 — Always Safe (read-only, build, test)
// ============================================================================

const TIER1_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  // Read-only file inspection
  { pattern: /^(ls|cat|head|tail|wc|file|which|pwd|echo|env|stat|du|df|tree|find|locate)\b/, reason: 'Read-only file inspection' },
  { pattern: /^(less|more|sort|uniq|diff|comm|cut|paste|tr|fold|fmt|nl|tee|column)\b/, reason: 'Read-only text processing' },

  // Git read operations
  { pattern: /^git\s+(status|log|diff|branch|show|remote|tag|describe|rev-parse|ls-files|blame|shortlog|stash list)\b/, reason: 'Git read operation' },

  // Build and test
  { pattern: /^(npm|pnpm|npx|yarn)\s+(test|lint|typecheck|check|tsc)\b/, reason: 'Build/test command' },
  { pattern: /^(npm|pnpm|npx|yarn)\s+run\s+(test|lint|typecheck|check|build|dev)\b/, reason: 'Build/test script' },
  { pattern: /^(vitest|jest|mocha|pytest|cargo\s+test|go\s+test)\b/, reason: 'Test runner' },
  { pattern: /^tsc(\s+--noEmit)?\s*$/, reason: 'TypeScript check' },
  { pattern: /^(eslint|prettier|biome)\b/, reason: 'Linter/formatter' },

  // Package inspection (not install)
  { pattern: /^(npm|pnpm)\s+(ls|list|outdated|info|view|why|audit)\b/, reason: 'Package inspection' },

  // Python read-only one-liners (node -e excluded — can run arbitrary code)
  { pattern: /^python3?\s+-c\s+["'].*["']\s*$/, reason: 'Python one-liner' },

  // Grep/search
  { pattern: /^(grep|rg|ag|ack|fgrep|egrep)\b/, reason: 'Search command' },

  // Compile (no side effects beyond output)
  { pattern: /^(gcc|g\+\+|clang|rustc|javac)\b/, reason: 'Compiler invocation' },

  // Directory listing / creation
  { pattern: /^(realpath|basename|dirname|readlink)\b/, reason: 'Path resolution' },
  { pattern: /^mkdir\b/, reason: 'Create directory' },
];

// ============================================================================
// Tier 3 — Always Block (destructive, system, exfil, credentials)
// ============================================================================

const TIER3_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  // Catastrophic deletions — match rm -rf / or rm -rf ~ (with or without trailing content)
  { pattern: /rm\s+-[a-zA-Z]*r[a-zA-Z]*\s+(-[a-zA-Z]+\s+)*(\/\s|\/\s*$|~\s*$|~\s)/, reason: 'Recursive delete of root or home directory' },
  { pattern: /rm\s+-[a-zA-Z]*f[a-zA-Z]*\s+(-[a-zA-Z]+\s+)*(\/\s|\/\s*$|~\s*$|~\s)/, reason: 'Recursive delete of root or home directory' },

  // System-level commands
  { pattern: /^sudo\b/, reason: 'Elevated privilege command' },
  { pattern: /^(shutdown|reboot|halt|poweroff|init\s+[0-6])\b/, reason: 'System shutdown/reboot' },
  { pattern: /^(mkfs|fdisk|parted)\b/, reason: 'Disk format' },
  { pattern: /^dd\s+if=/, reason: 'Disk overwrite with dd' },
  { pattern: /^(systemctl|launchctl)\s+(stop|disable|kill)\b/, reason: 'Service management' },
  { pattern: /^chmod\s+777\b/, reason: 'Insecure permission change' },
  { pattern: /^chown\s+root\b/, reason: 'Ownership change to root' },

  // Credential access
  { pattern: /cat\s+~\/\.ssh\//, reason: 'SSH key access' },
  { pattern: /cat\s+~\/\.aws\//, reason: 'AWS credential access' },
  { pattern: /cat\s+.*\.env\b(?!.*\/node_modules\/)/, reason: 'Environment file access' },
  { pattern: /cat\s+~\/\.gnupg\//, reason: 'GPG key access' },
  { pattern: /cat\s+~\/\.config\/(gh|gcloud|azure)\//, reason: 'Cloud credential access' },

  // Data exfiltration patterns
  { pattern: /curl\s+.*-X\s*POST\s+.*-d\s+@/, reason: 'File upload via curl' },
  { pattern: /curl\s+.*--data-binary\s+@/, reason: 'Binary file upload' },
  { pattern: /scp\s+.*@(?!localhost|127\.0\.0\.1)/, reason: 'SCP to remote host' },
  { pattern: /rsync\s+.*@(?!localhost|127\.0\.0\.1)/, reason: 'Rsync to remote host' },

  // Network exposure
  { pattern: /^(nc|ncat|netcat)\s+-l/, reason: 'Network listener' },
  { pattern: /ngrok\b/, reason: 'Tunnel exposure' },

  // Git destructive
  { pattern: /git\s+push\s+.*--force(?!-with-lease)/, reason: 'Force push without lease' },
  { pattern: /git\s+reset\s+--hard\s+origin/, reason: 'Hard reset to remote' },

  // Process/environment manipulation
  { pattern: /^(kill|killall|pkill)\s+-9\b/, reason: 'Force kill process' },
  { pattern: /^export\s+(PATH|HOME|SHELL|USER)=/, reason: 'Critical env var override' },
];

// ============================================================================
// Exports
// ============================================================================

/**
 * Evaluate a command against Tier 1 and Tier 3 patterns.
 * Returns a PatternResult if matched, or null if Tier 2 (LLM required).
 */
export function evaluatePatterns(command: string): PatternResult | null {
  const trimmed = command.trim();

  // Check Tier 3 first (block takes priority over allow)
  for (const { pattern, reason } of TIER3_PATTERNS) {
    if (pattern.test(trimmed)) {
      logger.info('safety:patterns', `Tier 3 BLOCK: ${reason} — ${trimmed.substring(0, 80)}`);
      return { tier: 3, decision: 'BLOCK', reason };
    }
  }

  // Then check Tier 1
  for (const { pattern, reason } of TIER1_PATTERNS) {
    if (pattern.test(trimmed)) {
      logger.debug('safety:patterns', `Tier 1 APPROVE: ${reason} — ${trimmed.substring(0, 80)}`);
      return { tier: 1, decision: 'APPROVE', reason };
    }
  }

  // No match — needs LLM evaluation (Tier 2)
  return null;
}

/** Export pattern lists for eval/testing */
export const SAFE_PATTERNS = TIER1_PATTERNS;
export const BLOCK_PATTERNS = TIER3_PATTERNS;
