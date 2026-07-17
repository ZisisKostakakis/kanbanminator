import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useApp } from '../context/AppContext';
import type { TasksByColumn } from '../types';

interface SearchFilterBarProps {
  tasks: TasksByColumn;
}

// Active filters all use the accent tint so "filtered" reads as one state
const activeFilterClass = 'bg-accent/15 border-accent/30 text-accent-2';
const idleFilterClass = 'bg-surface-2 border-stroke-2 text-ink-2';

export function SearchFilterBar({ tasks }: SearchFilterBarProps) {
  const {
    searchQuery,
    setSearchQuery,
    repoFilter,
    setRepoFilter,
    authorFilter,
    setAuthorFilter,
    dateRangeFilter,
    setDateRangeFilter,
    sortBy,
    setSortBy,
    sortAscending,
    setSortAscending,
    groupBy,
    setGroupBy,
    showIgnored,
    setShowIgnored,
    ignoredCount,
  } = useApp();

  const [showFilters, setShowFilters] = useState(false);
  const [repoDropdownOpen, setRepoDropdownOpen] = useState(false);
  const [authorDropdownOpen, setAuthorDropdownOpen] = useState(false);
  const repoDropdownRef = useRef<HTMLDivElement>(null);
  const authorDropdownRef = useRef<HTMLDivElement>(null);

  // Extract unique repos and authors from tasks
  const { uniqueRepos, uniqueAuthors } = useMemo(() => {
    const allTasks = [
      ...tasks.comments,
      ...tasks.todo,
      ...tasks.in_progress,
      ...tasks.review,
      ...tasks.done,
    ];

    const repos = new Set<string>();
    const authors = new Set<string>();

    for (const task of allTasks) {
      if (task.repo_slug) repos.add(task.repo_slug);
      if (task.comment_author) authors.add(task.comment_author);
    }

    return {
      uniqueRepos: Array.from(repos).sort(),
      uniqueAuthors: Array.from(authors).sort(),
    };
  }, [tasks]);

  // Close dropdowns when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (repoDropdownRef.current && !repoDropdownRef.current.contains(e.target as Node)) {
        setRepoDropdownOpen(false);
      }
      if (authorDropdownRef.current && !authorDropdownRef.current.contains(e.target as Node)) {
        setAuthorDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const handleRepoToggle = useCallback((repo: string) => {
    if (repoFilter.includes(repo)) {
      setRepoFilter(repoFilter.filter(r => r !== repo));
    } else {
      setRepoFilter([...repoFilter, repo]);
    }
  }, [repoFilter, setRepoFilter]);

  const handleAuthorToggle = useCallback((author: string) => {
    if (authorFilter.includes(author)) {
      setAuthorFilter(authorFilter.filter(a => a !== author));
    } else {
      setAuthorFilter([...authorFilter, author]);
    }
  }, [authorFilter, setAuthorFilter]);

  const clearAllFilters = useCallback(() => {
    setSearchQuery('');
    setRepoFilter([]);
    setAuthorFilter([]);
    setDateRangeFilter('all');
  }, [setSearchQuery, setRepoFilter, setAuthorFilter, setDateRangeFilter]);

  const hasActiveFilters = searchQuery || repoFilter.length > 0 || authorFilter.length > 0 || dateRangeFilter !== 'all';

  return (
    <div className="px-6 py-3 bg-surface-1 border-b border-stroke">
      <div className="flex items-center gap-3 flex-wrap">
        {/* Search input */}
        <div className="relative flex-1 min-w-[200px] max-w-md">
          <svg
            className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-ink-3"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
          </svg>
          <input
            type="text"
            placeholder="Search tasks..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="input w-full pl-10 pr-4"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-white/10 text-ink-3"
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          )}
        </div>

        {/* Toggle filters button */}
        <button
          onClick={() => setShowFilters(!showFilters)}
          className={`btn text-sm ${showFilters || hasActiveFilters ? activeFilterClass : 'btn-quiet'}`}
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
          </svg>
          Filters
          {hasActiveFilters && <span className="w-2 h-2 rounded-full bg-accent-2" />}
        </button>

        {/* Sort dropdown */}
        <div className="flex items-center gap-1">
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
            className="input appearance-none cursor-pointer text-ink-2"
          >
            <option value="created_at">Created</option>
            <option value="updated_at">Updated</option>
            <option value="pr_id">PR Number</option>
            <option value="repo_slug">Repository</option>
          </select>
          <button
            onClick={() => setSortAscending(!sortAscending)}
            className="btn btn-quiet p-2"
            title={sortAscending ? 'Ascending' : 'Descending'}
          >
            <svg
              className={`w-4 h-4 transition-transform ${sortAscending ? 'rotate-180' : ''}`}
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </button>
        </div>

        {/* Clear filters */}
        {hasActiveFilters && (
          <button
            onClick={clearAllFilters}
            className="text-xs px-2 py-1 rounded text-danger-2 hover:bg-danger/10 transition-colors"
          >
            Clear filters
          </button>
        )}
      </div>

      {/* Expanded filter options */}
      {showFilters && (
        <div className="flex items-center gap-3 mt-3 flex-wrap animate-fadeIn">
          {/* Repository filter */}
          <div className="relative" ref={repoDropdownRef}>
            <button
              onClick={() => setRepoDropdownOpen(!repoDropdownOpen)}
              className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                repoFilter.length > 0 ? activeFilterClass : idleFilterClass
              }`}
            >
              Repository
              {repoFilter.length > 0 && <span>({repoFilter.length})</span>}
              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {repoDropdownOpen && (
              <div className="absolute top-full mt-1 left-0 min-w-[160px] rounded-lg overflow-hidden z-10 animate-fadeIn bg-surface-3 border border-stroke-2 shadow-xl">
                {uniqueRepos.map((repo) => (
                  <label
                    key={repo}
                    className="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-white/5"
                  >
                    <input
                      type="checkbox"
                      checked={repoFilter.includes(repo)}
                      onChange={() => handleRepoToggle(repo)}
                      className="w-3.5 h-3.5 rounded"
                    />
                    <span className="text-xs text-ink-2">{repo}</span>
                  </label>
                ))}
                {uniqueRepos.length === 0 && (
                  <div className="px-3 py-2 text-xs text-ink-3">
                    No repositories
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Author filter */}
          <div className="relative" ref={authorDropdownRef}>
            <button
              onClick={() => setAuthorDropdownOpen(!authorDropdownOpen)}
              className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                authorFilter.length > 0 ? activeFilterClass : idleFilterClass
              }`}
            >
              Author
              {authorFilter.length > 0 && <span>({authorFilter.length})</span>}
              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {authorDropdownOpen && (
              <div className="absolute top-full mt-1 left-0 min-w-[180px] max-h-[200px] overflow-y-auto rounded-lg z-10 animate-fadeIn bg-surface-3 border border-stroke-2 shadow-xl">
                {uniqueAuthors.map((author) => (
                  <label
                    key={author}
                    className="flex items-center gap-2 px-3 py-2 cursor-pointer hover:bg-white/5"
                  >
                    <input
                      type="checkbox"
                      checked={authorFilter.includes(author)}
                      onChange={() => handleAuthorToggle(author)}
                      className="w-3.5 h-3.5 rounded"
                    />
                    <span className="text-xs truncate text-ink-2">{author}</span>
                  </label>
                ))}
                {uniqueAuthors.length === 0 && (
                  <div className="px-3 py-2 text-xs text-ink-3">
                    No authors
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Date range filter */}
          <select
            value={dateRangeFilter}
            onChange={(e) => setDateRangeFilter(e.target.value)}
            className={`px-3 py-1.5 text-xs rounded-lg border appearance-none cursor-pointer transition-colors ${
              dateRangeFilter !== 'all' ? activeFilterClass : idleFilterClass
            }`}
          >
            <option value="all">All time</option>
            <option value="today">Today</option>
            <option value="7days">Last 7 days</option>
            <option value="30days">Last 30 days</option>
          </select>

          {/* Group by filter */}
          <div className="flex items-center gap-1">
            <span className="text-xs text-ink-3">Group by:</span>
            <select
              value={groupBy}
              onChange={(e) => setGroupBy(e.target.value as typeof groupBy)}
              className={`px-3 py-1.5 text-xs rounded-lg border appearance-none cursor-pointer transition-colors ${
                groupBy !== 'none' ? activeFilterClass : idleFilterClass
              }`}
            >
              <option value="none">None</option>
              <option value="repo_slug">Repository</option>
              <option value="pr_id">PR</option>
            </select>
          </div>

          {/* Show ignored toggle */}
          <button
            onClick={() => setShowIgnored(!showIgnored)}
            className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
              showIgnored ? activeFilterClass : idleFilterClass
            }`}
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              {showIgnored ? (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
              ) : (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
              )}
            </svg>
            {showIgnored ? 'Showing ignored' : 'Show ignored'}
            {ignoredCount > 0 && <span className="badge badge-neutral">{ignoredCount}</span>}
          </button>
        </div>
      )}
    </div>
  );
}
