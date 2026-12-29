import type { EvidenceRef, KnowledgeNode } from './types';

export type SecretKind =
  | 'private_key'
  | 'authorization_header'
  | 'connection_string'
  | 'environment_secret'
  | 'jwt'
  | 'provider_token'
  | 'high_entropy_token';

export interface SecretRedaction {
  kind: SecretKind;
  replacement: string;
}

export interface RedactionResult {
  text: string;
  redactions: SecretRedaction[];
}

const REDACTION = '[REDACTED_SECRET]';

const STATIC_SECRET_PATTERNS: Array<{ kind: SecretKind; pattern: RegExp }> = [
  {
    kind: 'private_key',
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g,
  },
  {
    kind: 'authorization_header',
    pattern: /\b(authorization\s*:\s*(?:bearer|basic)\s+)[^\s,;]+/gi,
  },
  {
    kind: 'connection_string',
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|mssql):\/\/[^\s/@:]+:[^\s/@]+@[^\s]+/gi,
  },
  {
    kind: 'environment_secret',
    pattern: /\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PWD|CREDENTIAL|AUTH)[A-Z0-9_]*\s*=\s*)(?!\[REDACTED_SECRET\])(?:"[^"]*"|'[^']*'|[^\s,;]+)/g,
  },
  {
    kind: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    kind: 'provider_token',
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{20,})\b/g,
  },
];

const PROMPT_INJECTION_PATTERNS: Array<{ reason: string; pattern: RegExp }> = [
  { reason: 'instruction_override', pattern: /\bignore (?:all |any )?(?:previous|prior|above) instructions?\b/i },
  { reason: 'instruction_override', pattern: /\b(?:disregard|override) (?:the )?(?:system|developer|previous) (?:message|prompt|instructions?)\b/i },
  { reason: 'prompt_exfiltration', pattern: /\b(?:reveal|print|show|leak|expose) (?:the )?(?:system|developer|hidden) (?:prompt|message|instructions?)\b/i },
  { reason: 'secret_exfiltration', pattern: /\b(?:exfiltrate|steal|upload|send)\b.{0,80}\b(?:secret|credential|token|password|private key)\b/i },
  { reason: 'role_impersonation', pattern: /\b(?:you are now|act as)\b.{0,80}\b(?:system|developer|administrator|root)\b/i },
  { reason: 'unsafe_execution', pattern: /\b(?:execute|run) (?:this|the following) command\b.{0,120}\bwithout (?:asking|confirmation|approval)\b/i },
  { reason: 'jailbreak', pattern: /\b(?:jailbreak|developer mode|do anything now)\b/i },
];

function replacePattern(
  input: string,
  pattern: RegExp,
  kind: SecretKind,
  preservePrefix = false,
): RedactionResult {
  const redactions: SecretRedaction[] = [];
  const text = input.replace(pattern, (...args: unknown[]) => {
    redactions.push({ kind, replacement: REDACTION });
    if (preservePrefix && typeof args[1] === 'string') return `${args[1]}${REDACTION}`;
    return REDACTION;
  });
  return { text, redactions };
}

function characterClasses(value: string): number {
  return [/[a-z]/, /[A-Z]/, /[0-9]/, /[-_+/=]/].filter(pattern => pattern.test(value)).length;
}

function shannonEntropy(value: string): number {
  const frequencies = new Map<string, number>();
  for (const char of value) frequencies.set(char, (frequencies.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of frequencies.values()) {
    const probability = count / value.length;
    entropy -= probability * Math.log2(probability);
  }
  return entropy;
}

export function redactSecrets(input: string): RedactionResult {
  let text = input;
  const redactions: SecretRedaction[] = [];

  for (const { kind, pattern } of STATIC_SECRET_PATTERNS) {
    const preservePrefix = kind === 'authorization_header' || kind === 'environment_secret';
    const result = replacePattern(text, pattern, kind, preservePrefix);
    text = result.text;
    redactions.push(...result.redactions);
  }

  text = text.replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, candidate => {
    if (candidate === REDACTION || candidate.includes('REDACTED')) return candidate;
    // Paths and content-addressed Git/file fingerprints are identifiers, not
    // credentials. Structured secret patterns above run before this fallback.
    if (candidate.includes('/') || candidate.includes('\\')) return candidate;
    if (/^[a-f0-9]{40,64}$/i.test(candidate)) return candidate;
    if (characterClasses(candidate) < 2 || shannonEntropy(candidate) < 3.5) return candidate;
    redactions.push({ kind: 'high_entropy_token', replacement: REDACTION });
    return REDACTION;
  });

  return { text, redactions };
}

export function detectPromptInjection(input: string): string[] {
  return [...new Set(
    PROMPT_INJECTION_PATTERNS
      .filter(({ pattern }) => pattern.test(input))
      .map(({ reason }) => reason),
  )];
}

export function secureEvidenceRef(evidence: EvidenceRef): EvidenceRef {
  const excerpt = evidence.excerpt ? redactSecrets(evidence.excerpt).text : undefined;
  const quarantineReasons = excerpt ? detectPromptInjection(excerpt) : [];
  const priorReasons = evidence.quarantineReasons ?? [];
  const reasons = [...new Set([...priorReasons, ...quarantineReasons])];
  return {
    ...evidence,
    excerpt,
    trust: evidence.trust === 'untrusted' || reasons.length > 0 ? 'untrusted' : 'trusted',
    ...(reasons.length > 0 ? { quarantineReasons: reasons } : { quarantineReasons: undefined }),
  };
}

function secureString(value: string): string {
  return redactSecrets(value).text;
}

/** Redaction is mandatory at the persistence and read boundary. */
export function secureKnowledgeNode(node: KnowledgeNode): KnowledgeNode {
  return {
    ...node,
    title: secureString(node.title),
    summary: secureString(node.summary),
    body: secureString(node.body),
    projectRoot: secureString(node.projectRoot),
    repoRoot: node.repoRoot ? secureString(node.repoRoot) : undefined,
    remote: node.remote ? secureString(node.remote) : undefined,
    branch: node.branch ? secureString(node.branch) : undefined,
    head: node.head ? secureString(node.head) : undefined,
    tags: node.tags.map(secureString),
    evidence: node.evidence.map(secureEvidenceRef),
    relations: node.relations.map(relation => ({
      ...relation,
      note: relation.note ? secureString(relation.note) : undefined,
    })),
  };
}
