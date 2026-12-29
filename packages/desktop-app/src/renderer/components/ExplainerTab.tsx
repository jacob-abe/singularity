import React from 'react';
import { useSessionExplainers } from '../hooks/useSessionExplainers';
import { ExplainerCard } from './ExplainerCard';
import { LoadingState, EmptyState } from './LoadingState';

interface ExplainerTabProps {
  sessionId: string;
}

const DEPTH_OPTIONS = ['junior', 'mid', 'senior'] as const;

export function ExplainerTab({ sessionId }: ExplainerTabProps) {
  const {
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
  } = useSessionExplainers(sessionId);

  const isEmpty = grouped.length === 0;
  const hasDepthFilter = displayedCount < totalCount;

  if (loading) {
    return (
      <div className="explainer-tab">
        <LoadingState message="Learning from session..." />
      </div>
    );
  }

  return (
    <div className="explainer-tab">
      {/* Depth toggle */}
      <div className="explainer-tab__controls">
        <div className="depth-toggle">
          {DEPTH_OPTIONS.map((d) => (
            <button
              key={d}
              className={`depth-toggle__btn ${depth === d ? 'depth-toggle__btn--active' : ''}`}
              onClick={() => handleDepthChange(d)}
            >
              {d.charAt(0).toUpperCase() + d.slice(1)}
            </button>
          ))}
        </div>
        <div className="explainer-tab__search">
          <input
            type="text"
            placeholder="Search all sessions..."
            value={searchQuery}
            onChange={(e) => {
              setSearchQuery(e.target.value);
              if (!e.target.value.trim()) clearSearchResults();
            }}
            onKeyDown={(e) => e.key === 'Enter' && handleSearch()}
          />
          <button className="btn btn-sm btn-secondary" onClick={handleSearch}>
            Search
          </button>
        </div>
      </div>

      {searchResults !== null && (
        <div className="explainer-tab__search-info">
          {searchResults.length} result{searchResults.length !== 1 ? 's' : ''} for &ldquo;{searchQuery}&rdquo;
          <button className="explainer-tab__clear" onClick={clearSearch}>
            Clear
          </button>
        </div>
      )}

      {/* Noise reduction badge: show when depth filter reduces count */}
      {!isEmpty && hasDepthFilter && (
        <div className="explainer-tab__count-badge">
          Showing {displayedCount} of {totalCount} explanations
        </div>
      )}

      {/* Explainer cards grouped by category (or phase when available) */}
      {isEmpty ? (
        searchResults !== null ? (
          <EmptyState message="No matching explainers found." />
        ) : (
          <EmptyState
            message="Explanations appear as Claude works."
            hint="They activate after 15-20 turns as the LLM builds context."
          />
        )
      ) : (
        grouped.map(({ category, label, items }) => (
          <div key={category} className="explainer-tab__group">
            <div className="explainer-tab__group-label">
              {label}
            </div>
            {items.map((e, i) => (
              <ExplainerCard
                key={e.id ?? `${e.session_id}-${i}`}
                id={e.id}
                title={e.title}
                content={e.content}
                category={e.category}
                turnIndex={e.turn_index}
                timestamp={e.timestamp}
                userRating={e.user_rating}
                onRate={rateExplainer}
              />
            ))}
          </div>
        ))
      )}
    </div>
  );
}
