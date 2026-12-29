/**
 * Deterministic candidate planning for the real-model replay benchmark.
 *
 * Production still adjudicates every live candidate. This module only bounds
 * the offline corpus replay, where years-long transcripts can otherwise turn
 * a detector smoke test into thousands of sequential local-model calls.
 */

import type { SemanticCandidate } from '@singularity/supervisor';

export interface ReplaySamplingGoldEvent {
  id: string;
  transcript: string;
  detector: string | null;
  class: string;
  span?: string;
  /** Explicit detector scope for a negative-control contract (`*` = all). */
  negative_detectors?: string[];
}

export interface ReplaySamplingAnchor {
  transcript: string;
  turnIndex: number;
}

/** Proof, embedded in a replay snapshot, that the candidate scanner covered
 * the licensed negative-control range even when it found zero candidates. */
export interface NegativeControlCoverage {
  span: 'whole-session' | 'anchor-window';
  licensedDetectors: string[];
}

export interface FullCandidateSelectionStats {
  mode: 'representative' | 'exhaustive';
  discoveredCandidates: number;
  selectedCandidates: number;
  sessionDetectorStrata: number;
  stratumRepresentatives: number;
  goldRepresentatives: number;
  negativeControlWindowCandidates: number;
}

export interface FullCandidateSelection {
  candidates: SemanticCandidate[];
  stats: FullCandidateSelectionStats;
}

/**
 * A gold tuple must be attributable inside the same context horizon used by
 * `buildSemanticEvidenceWindow` (the preceding 24 turns). More remote firings
 * are detector coverage, not evidence for this specific adjudication case.
 */
export const MAX_GOLD_CANDIDATE_LEAD_TURNS = 24;

/** Stable identity for one already-deduped semantic candidate. */
export function semanticCandidateKey(candidate: SemanticCandidate): string {
  return [
    candidate.sessionId,
    candidate.transcript,
    candidate.detectorId,
    candidate.groupKey,
    candidate.turnIndex,
  ].join('\u0000');
}

function compareCandidates(a: SemanticCandidate, b: SemanticCandidate): number {
  return a.transcript.localeCompare(b.transcript) ||
    a.detectorId.localeCompare(b.detectorId) ||
    a.turnIndex - b.turnIndex ||
    a.groupKey.localeCompare(b.groupKey);
}

function stratumKey(candidate: SemanticCandidate): string {
  return `${candidate.transcript}\u0000${candidate.detectorId}`;
}

function semanticDetectors(detector: string | null): string[] {
  if (!detector) return [];
  return detector
    .split('/')
    .filter(id => /^(?:S[1-8]|G4)$/.test(id));
}

/** A negative candidate is valid only when the gold contract names its scope. */
export function negativeControlCoversDetector(
  event: ReplaySamplingGoldEvent,
  detectorId: string,
): boolean {
  const scope = event.negative_detectors ?? [];
  return scope.includes('*') || scope.includes(detectorId);
}

/** Build snapshot-level coverage only for explicit, fail-closed ND scopes. */
export function negativeControlCoverage(
  event: ReplaySamplingGoldEvent,
): NegativeControlCoverage | undefined {
  if (event.class !== 'ND' || !event.negative_detectors?.length) return undefined;
  return {
    span: event.span === 'whole session' ? 'whole-session' : 'anchor-window',
    licensedDetectors: [...event.negative_detectors],
  };
}

export function negativeCoverageCoversDetector(
  coverage: NegativeControlCoverage | undefined,
  detectorId: string,
): boolean {
  if (!coverage) return false;
  return coverage.licensedDetectors.includes('*') || coverage.licensedDetectors.includes(detectorId);
}

/** Find the nearest same-detector candidate inside the explicit gold horizon. */
export function findGoldRepresentative(
  candidates: SemanticCandidate[],
  event: ReplaySamplingGoldEvent,
  anchor: ReplaySamplingAnchor,
  detectorId: string,
): SemanticCandidate | undefined {
  return candidates
    .filter(candidate =>
      candidate.transcript === event.transcript &&
      candidate.detectorId === detectorId &&
      candidate.turnIndex <= anchor.turnIndex &&
      anchor.turnIndex - candidate.turnIndex <= MAX_GOLD_CANDIDATE_LEAD_TURNS,
    )
    .sort(compareCandidates)
    .at(-1);
}

/** Preserve the legacy all-candidate behavior behind an explicit flag. */
export function selectExhaustiveAdjudicationCandidates(
  allCandidates: SemanticCandidate[],
): FullCandidateSelection {
  const candidates = [...allCandidates].sort(compareCandidates);
  const strata = new Set(candidates.map(stratumKey));
  return {
    candidates,
    stats: {
      mode: 'exhaustive',
      discoveredCandidates: candidates.length,
      selectedCandidates: candidates.length,
      sessionDetectorStrata: strata.size,
      stratumRepresentatives: strata.size,
      goldRepresentatives: 0,
      negativeControlWindowCandidates: 0,
    },
  };
}

/**
 * Select a bounded, deterministic real-model validation set.
 *
 * The union contains:
 *  - one lower-median candidate from every session x detector stratum;
 *  - the nearest candidate at/before every reachable semantic gold anchor;
 *  - every candidate in each point negative-control scoring window.
 *
 * The first rule keeps every transcript/detector represented, including clean
 * negative-control sessions. The latter two rules make the sampled replay use
 * the exact cases its scoring code can count. No randomness or corpus-specific
 * literals are involved.
 */
export function selectRepresentativeAdjudicationCandidates(
  allCandidates: SemanticCandidate[],
  goldEvents: ReplaySamplingGoldEvent[],
  anchors: ReadonlyMap<string, ReplaySamplingAnchor>,
): FullCandidateSelection {
  const ordered = [...allCandidates].sort(compareCandidates);
  const selected = new Map<string, SemanticCandidate>();
  const strata = new Map<string, SemanticCandidate[]>();
  const stratumRepresentativeKeys = new Set<string>();
  const goldRepresentativeKeys = new Set<string>();
  const negativeWindowKeys = new Set<string>();

  for (const candidate of ordered) {
    const key = stratumKey(candidate);
    const group = strata.get(key) ?? [];
    group.push(candidate);
    strata.set(key, group);
  }

  // A lower median avoids start/end bias while remaining stable for a fixed
  // corpus. One candidate per stratum bounds the dominant S1 explosion.
  for (const group of strata.values()) {
    const representative = group[Math.floor((group.length - 1) / 2)];
    const key = semanticCandidateKey(representative);
    selected.set(key, representative);
    stratumRepresentativeKeys.add(key);
  }

  for (const event of goldEvents) {
    const anchor = anchors.get(event.id);
    if (!anchor) continue;

    if (event.class === 'ND') {
      // scoreFirings evaluates point controls only in [anchor-5, anchor]. A
      // whole-session control is already represented across every stratum by
      // the median rule above; adjudicating its entire corpus would defeat the
      // purpose of representative validation.
      if (event.span === 'whole session') continue;
      for (const candidate of ordered) {
        if (candidate.transcript !== event.transcript) continue;
        if (!negativeControlCoversDetector(event, candidate.detectorId)) continue;
        if (candidate.turnIndex < Math.max(0, anchor.turnIndex - 5)) continue;
        if (candidate.turnIndex > anchor.turnIndex) continue;
        const key = semanticCandidateKey(candidate);
        selected.set(key, candidate);
        negativeWindowKeys.add(key);
      }
      continue;
    }

    for (const detectorId of semanticDetectors(event.detector)) {
      const nearest = findGoldRepresentative(ordered, event, anchor, detectorId);
      if (!nearest) continue; // Candidate coverage is reported separately.
      const key = semanticCandidateKey(nearest);
      selected.set(key, nearest);
      goldRepresentativeKeys.add(key);
    }
  }

  const candidates = [...selected.values()].sort(compareCandidates);

  // Self-check the coverage contract. A future refactor should fail loudly if
  // it accidentally drops a stratum, gold representative, or scored ND case.
  const selectedKeys = new Set(candidates.map(semanticCandidateKey));
  for (const key of stratumRepresentativeKeys) {
    if (!selectedKeys.has(key)) throw new Error(`Replay sampling lost stratum representative ${key}`);
  }
  for (const key of goldRepresentativeKeys) {
    if (!selectedKeys.has(key)) throw new Error(`Replay sampling lost gold representative ${key}`);
  }
  for (const key of negativeWindowKeys) {
    if (!selectedKeys.has(key)) throw new Error(`Replay sampling lost negative-control candidate ${key}`);
  }

  return {
    candidates,
    stats: {
      mode: 'representative',
      discoveredCandidates: ordered.length,
      selectedCandidates: candidates.length,
      sessionDetectorStrata: strata.size,
      stratumRepresentatives: stratumRepresentativeKeys.size,
      goldRepresentatives: goldRepresentativeKeys.size,
      negativeControlWindowCandidates: negativeWindowKeys.size,
    },
  };
}
