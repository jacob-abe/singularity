import { useState, useEffect, useCallback, useMemo } from 'react';

interface Explainer {
  id?: number;
  session_id: string;
  turn_index?: number;
  category: string;
  title: string;
  content: string;
  depth: string;
  user_rating?: number;
  timestamp: string;
}

interface ExplainerGroup {
  category: string;
  label: string;
  items: Explainer[];
}

interface UseSessionExplainersResult {
  explainers: Explainer[];
  depth: string;
  handleDepthChange: (newDepth: string) => Promise<void>;
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  searchResults: Explainer[] | null;
  handleSearch: () => Promise<void>;
  clearSearch: () => void;
  clearSearchResults: () => void;
  grouped: ExplainerGroup[];
  rateExplainer: (id: number, rating: number) => Promise<void>;
  loading: boolean;
  totalCount: number;
  displayedCount: number;
}

const CATEGORIES = ['architecture', 'code_approach', 'command', 'resource'] as const;

const CATEGORY_LABELS: Record<string, string> = {
  architecture: 'Architecture',
  code_approach: 'Patterns & Approaches',
  command: 'CLI & Tools',
  resource: 'Cloud & Resources',
};

export function useSessionExplainers(sessionId: string): UseSessionExplainersResult {
  const [explainers, setExplainers] = useState<Explainer[]>([]);
  const [depth, setDepth] = useState<string>('mid');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<Explainer[] | null>(null);
  const [loading, setLoading] = useState(true);

  const loadExplainers = useCallback(async () => {
    const data = await window.singularity.sessions.getExplainers(sessionId);
    setExplainers(Array.isArray(data) ? data as Explainer[] : []);
    setLoading(false);
  }, [sessionId]);

  useEffect(() => {
    loadExplainers();
    // Load saved depth from settings
    window.singularity.settings.get().then((s) => {
      setDepth(s.explainerDepth || 'mid');
    });
  }, [loadExplainers]);

  // Real-time: refresh when new explainer events arrive
  useEffect(() => {
    const cleanup = window.singularity.llm.onSupervisorEvent((data) => {
      if (data.type === 'explainer' && data.sessionId === sessionId) {
        loadExplainers();
      }
    });
    return cleanup;
  }, [sessionId, loadExplainers]);

  const handleDepthChange = useCallback(async (newDepth: string) => {
    setDepth(newDepth);
    await window.singularity.settings.save({ explainerDepth: newDepth as 'junior' | 'mid' | 'senior' });
  }, []);

  const handleSearch = useCallback(async () => {
    if (!searchQuery.trim()) {
      setSearchResults(null);
      return;
    }
    const results = await window.singularity.sessions.searchExplainers(searchQuery);
    setSearchResults(Array.isArray(results) ? results as Explainer[] : []);
  }, [searchQuery]);

  const clearSearch = useCallback(() => {
    setSearchQuery('');
    setSearchResults(null);
  }, []);

  const clearSearchResults = useCallback(() => {
    setSearchResults(null);
  }, []);

  const rateExplainer = useCallback(async (id: number, rating: number) => {
    await window.singularity.sessions.rateExplainer(id, rating);
    // Optimistic update: apply rating locally without full reload
    setExplainers((prev) =>
      prev.map((e) => (e.id === id ? { ...e, user_rating: rating } : e))
    );
  }, []);

  const displayExplainers = searchResults ?? explainers;

  // Filter by selected depth (only show explainers at the selected depth level)
  const filteredByDepth = useMemo(() => {
    const matching = displayExplainers.filter((e) => e.depth === depth);
    // If no explainers at the selected depth, fall back to showing all
    return matching.length > 0 ? matching : displayExplainers;
  }, [displayExplainers, depth]);

  // Group by category
  const grouped = useMemo(() => {
    const groups: Record<string, Explainer[]> = {};
    for (const e of filteredByDepth) {
      const cat = e.category || 'other';
      if (!groups[cat]) groups[cat] = [];
      groups[cat].push(e);
    }
    return CATEGORIES
      .filter((c) => groups[c]?.length)
      .map((c) => ({ category: c, label: CATEGORY_LABELS[c] || c, items: groups[c] }));
  }, [filteredByDepth]);

  // Total explainers at all depths vs. what's shown after depth filtering
  const totalCount = displayExplainers.length;
  const displayedCount = filteredByDepth.length;

  return {
    explainers,
    depth,
    handleDepthChange,
    searchQuery,
    setSearchQuery,
    searchResults,
    handleSearch,
    clearSearch,
    clearSearchResults,
    grouped,
    rateExplainer,
    loading,
    totalCount,
    displayedCount,
  };
}
