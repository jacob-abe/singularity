export type PinnedAskKind = 'task' | 'bug-report' | 'decision' | 'correction';

export interface PinnedAsk {
  sessionId?: string;
  turn: number;
  kind: PinnedAskKind;
  verbatimText: string;
}

const MIN_SUBSTANTIVE_CHARS = 18;
const MAX_PINNED_TEXT_CHARS = 4000;

export function extractPinnedAskFromText(text: string, turn: number): PinnedAsk | null {
  const verbatim = text.trim();
  const normalized = normalizeUserText(text);
  if (!isSubstantiveUserMessage(normalized)) return null;

  return {
    turn,
    kind: classifyPinnedAskKind(normalized),
    verbatimText: verbatim.slice(0, MAX_PINNED_TEXT_CHARS),
  };
}

export function classifyPinnedAskKind(text: string): PinnedAskKind {
  const lower = text.toLowerCase();

  if (/\b(wrong|incorrect|not what i asked|not fixed|still broken|same issue|try again|stop doing|you (deleted|changed|hid|missed)|dude no|wtf)\b/.test(lower)) {
    return 'correction';
  }

  if (/\b(bug|broken|failing|failure|error|exception|regression|doesn'?t work|not working|crash|blank window|hang|stuck)\b/.test(lower)) {
    return 'bug-report';
  }

  if (/\b(decide|choose|option|approve|merge|ship|do not|don't|never|always|must|should|require|pause|hold)\b/.test(lower)) {
    return 'decision';
  }

  return 'task';
}

function isSubstantiveUserMessage(text: string): boolean {
  if (text.length < MIN_SUBSTANTIVE_CHARS) return false;
  if (/^\/(?:compact|clear)\b/i.test(text)) return false;
  if (/^\s*(thanks|thank you|ok|okay|yes|no|done|cool|great)\s*[.!?]*\s*$/i.test(text)) return false;
  if (/^(tool_result|exit code|stdout|stderr|===|\d+\t|<task-notification>|<system-reminder>)/i.test(text)) return false;
  return true;
}

function normalizeUserText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}
