import React from 'react';
import { Dropdown } from '../Dropdown';
import { SegmentedControl } from '../SegmentedControl';

export type OverviewFilter = 'all' | 'live' | 'flagged' | 'awaiting';
export type OverviewGroup = 'tool' | 'project' | 'status' | 'none';
export type OverviewSort = 'recent' | 'tool' | 'attention';
export type OverviewLayout = 'list' | 'grid';

interface OverviewControlsProps {
  filter: OverviewFilter;
  groupBy: OverviewGroup;
  sortBy: OverviewSort;
  layout: OverviewLayout;
  search: string;
  onFilter: (value: OverviewFilter) => void;
  onGroupBy: (value: OverviewGroup) => void;
  onSortBy: (value: OverviewSort) => void;
  onLayout: (value: OverviewLayout) => void;
  onSearch: (value: string) => void;
}

export function OverviewControls({
  filter,
  groupBy,
  sortBy,
  layout,
  search,
  onFilter,
  onGroupBy,
  onSortBy,
  onLayout,
  onSearch,
}: OverviewControlsProps) {
  return (
    <div className="overview-controls">
      <SegmentedControl
        label="Filter sessions"
        value={filter}
        onChange={onFilter}
        options={[
          { value: 'all', label: 'All' },
          { value: 'live', label: 'Live' },
          { value: 'flagged', label: 'Attention' },
          { value: 'awaiting', label: 'Awaiting you' },
        ]}
      />
      <Dropdown
        label="Group"
        value={groupBy}
        onChange={onGroupBy}
        options={[
          { value: 'tool', label: 'Tool' },
          { value: 'project', label: 'Project' },
          { value: 'status', label: 'Status' },
          { value: 'none', label: 'None' },
        ]}
      />
      <Dropdown
        label="Sort"
        value={sortBy}
        onChange={onSortBy}
        options={[
          { value: 'recent', label: 'Recent' },
          { value: 'attention', label: 'Attention' },
          { value: 'tool', label: 'Tool' },
        ]}
      />
      <SegmentedControl
        label="Layout"
        value={layout}
        onChange={onLayout}
        options={[
          { value: 'list', label: 'List' },
          { value: 'grid', label: 'Grid' },
        ]}
      />
      <input
        className="overview-controls__search"
        type="search"
        placeholder="Search project or title..."
        value={search}
        onChange={(event) => onSearch(event.target.value)}
      />
    </div>
  );
}
