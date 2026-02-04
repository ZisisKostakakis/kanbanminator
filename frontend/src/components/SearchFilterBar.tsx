import { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import { useApp } from '../context/AppContext';
import type { Task, TasksByColumn } from '../types';

interface SearchFilterBarProps {
  tasks: TasksByColumn;
}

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
    <div 
      className="px-6 py-3"
      style={{ 
        background: 'var(--bg-secondary)', 
        borderBottom: '1px solid var(--border-subtle)' 
      }}
    >
      <div className="flex items-center gap-3 flex-wrap">
        {/* Search input */}
        <div className="relative flex-1 min-w-[200px] max-w-md">
          <svg 
            className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4" 
            style={{ color: 'var(--text-muted)' }}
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
            className="w-full pl-10 pr-4 py-2 text-sm rounded-lg"
            style={{
              background: 'var(--bg-tertiary)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-primary)',
            }}
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-3 top-1/2 -translate-y-1/2 p-0.5 rounded hover:bg-white/10"
              style={{ color: 'var(--text-muted)' }}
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
          className="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg transition-all"
          style={{
            background: showFilters || hasActiveFilters ? 'rgba(59, 130, 246, 0.15)' : 'var(--bg-tertiary)',
            color: showFilters || hasActiveFilters ? '#60a5fa' : 'var(--text-secondary)',
            border: `1px solid ${showFilters || hasActiveFilters ? 'rgba(59, 130, 246, 0.3)' : 'var(--border-default)'}`,
          }}
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
          </svg>
          Filters
          {hasActiveFilters && (
            <span 
              className="w-2 h-2 rounded-full bg-blue-400"
              style={{ boxShadow: '0 0 4px rgba(96, 165, 250, 0.5)' }}
            />
          )}
        </button>

        {/* Sort dropdown */}
        <div className="flex items-center gap-1">
          <select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
            className="px-3 py-2 text-sm rounded-lg appearance-none cursor-pointer"
            style={{
              background: 'var(--bg-tertiary)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-secondary)',
            }}
          >
            <option value="created_at">Created</option>
            <option value="updated_at">Updated</option>
            <option value="pr_id">PR Number</option>
            <option value="repo_slug">Repository</option>
          </select>
          <button
            onClick={() => setSortAscending(!sortAscending)}
            className="p-2 rounded-lg transition-all"
            style={{
              background: 'var(--bg-tertiary)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-secondary)',
            }}
            title={sortAscending ? 'Ascending' : 'Descending'}
          >
            <svg 
              className="w-4 h-4 transition-transform" 
              style={{ transform: sortAscending ? 'rotate(180deg)' : 'none' }}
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
            className="text-xs px-2 py-1 rounded transition-all"
            style={{ color: '#f87171' }}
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
              className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg"
              style={{
                background: repoFilter.length > 0 ? 'rgba(16, 185, 129, 0.15)' : 'var(--bg-tertiary)',
                color: repoFilter.length > 0 ? '#34d399' : 'var(--text-secondary)',
                border: `1px solid ${repoFilter.length > 0 ? 'rgba(16, 185, 129, 0.3)' : 'var(--border-default)'}`,
              }}
            >
              Repository
              {repoFilter.length > 0 && <span>({repoFilter.length})</span>}
              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {repoDropdownOpen && (
              <div 
                className="absolute top-full mt-1 left-0 min-w-[160px] rounded-lg overflow-hidden z-10 animate-fadeIn"
                style={{
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-default)',
                  boxShadow: '0 8px 24px rgba(0, 0, 0, 0.3)',
                }}
              >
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
                    <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{repo}</span>
                  </label>
                ))}
                {uniqueRepos.length === 0 && (
                  <div className="px-3 py-2 text-xs" style={{ color: 'var(--text-muted)' }}>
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
              className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg"
              style={{
                background: authorFilter.length > 0 ? 'rgba(139, 92, 246, 0.15)' : 'var(--bg-tertiary)',
                color: authorFilter.length > 0 ? '#a78bfa' : 'var(--text-secondary)',
                border: `1px solid ${authorFilter.length > 0 ? 'rgba(139, 92, 246, 0.3)' : 'var(--border-default)'}`,
              }}
            >
              Author
              {authorFilter.length > 0 && <span>({authorFilter.length})</span>}
              <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {authorDropdownOpen && (
              <div 
                className="absolute top-full mt-1 left-0 min-w-[180px] max-h-[200px] overflow-y-auto rounded-lg z-10 animate-fadeIn"
                style={{
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-default)',
                  boxShadow: '0 8px 24px rgba(0, 0, 0, 0.3)',
                }}
              >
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
                    <span className="text-xs truncate" style={{ color: 'var(--text-secondary)' }}>{author}</span>
                  </label>
                ))}
                {uniqueAuthors.length === 0 && (
                  <div className="px-3 py-2 text-xs" style={{ color: 'var(--text-muted)' }}>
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
            className="px-3 py-1.5 text-xs rounded-lg appearance-none cursor-pointer"
            style={{
              background: dateRangeFilter !== 'all' ? 'rgba(245, 158, 11, 0.15)' : 'var(--bg-tertiary)',
              border: `1px solid ${dateRangeFilter !== 'all' ? 'rgba(245, 158, 11, 0.3)' : 'var(--border-default)'}`,
              color: dateRangeFilter !== 'all' ? '#fbbf24' : 'var(--text-secondary)',
            }}
          >
            <option value="all">All time</option>
            <option value="today">Today</option>
            <option value="7days">Last 7 days</option>
            <option value="30days">Last 30 days</option>
          </select>
          
          {/* Group by filter */}
          <div className="flex items-center gap-1">
            <span className="text-xs" style={{ color: 'var(--text-muted)' }}>Group by:</span>
            <select
              value={groupBy}
              onChange={(e) => setGroupBy(e.target.value as typeof groupBy)}
              className="px-3 py-1.5 text-xs rounded-lg appearance-none cursor-pointer"
              style={{
                background: groupBy !== 'none' ? 'rgba(16, 185, 129, 0.15)' : 'var(--bg-tertiary)',
                border: `1px solid ${groupBy !== 'none' ? 'rgba(16, 185, 129, 0.3)' : 'var(--border-default)'}`,
                color: groupBy !== 'none' ? '#34d399' : 'var(--text-secondary)',
              }}
            >
              <option value="none">None</option>
              <option value="repo_slug">Repository</option>
              <option value="pr_id">PR</option>
            </select>
          </div>
          
          {/* Show ignored toggle */}
          <button
            onClick={() => setShowIgnored(!showIgnored)}
            className="inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg transition-all"
            style={{
              background: showIgnored ? 'rgba(239, 68, 68, 0.15)' : 'var(--bg-tertiary)',
              color: showIgnored ? '#f87171' : 'var(--text-secondary)',
              border: `1px solid ${showIgnored ? 'rgba(239, 68, 68, 0.3)' : 'var(--border-default)'}`,
            }}
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              {showIgnored ? (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
              ) : (
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
              )}
            </svg>
            {showIgnored ? 'Showing ignored' : 'Show ignored'}
            {ignoredCount > 0 && (
              <span 
                className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 text-xs font-semibold rounded-full"
                style={{
                  background: showIgnored ? 'rgba(239, 68, 68, 0.3)' : 'rgba(107, 114, 128, 0.3)',
                  color: showIgnored ? '#fca5a5' : 'var(--text-muted)',
                }}
              >
                {ignoredCount}
              </span>
            )}
          </button>
        </div>
      )}
    </div>
  );
}
