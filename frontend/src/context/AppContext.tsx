import { createContext, useContext, useState, useEffect, useCallback, useRef, type ReactNode } from 'react';
import { fetchSettings, updateSettings as apiUpdateSettings, fetchSyncStatus, fetchIgnoredCount, fetchPullRequests, fetchBuilds, fetchPRMetadata, createWebSocket } from '../api';
import { useAuth } from './AuthContext';
import type { AppSettings, SyncStatus, PullRequest, BuildsByPR } from '../types';

// Default settings
const DEFAULT_SETTINGS: AppSettings = {
  sync_enabled: false,
  sync_interval_minutes: 5,
  status_poll_interval_seconds: 30,
  repositories: [],
  author_filter: '',
  collapsed_columns: [],
  theme: 'dark',
  notifications_enabled: false,
};

interface AppContextType {
  // Settings
  settings: AppSettings;
  updateSettings: (updates: Partial<AppSettings>) => Promise<void>;
  
  // Sync status
  syncStatus: SyncStatus | null;
  refreshSyncStatus: () => Promise<void>;
  
  // PR Rebase data (persisted between page navigations)
  prData: PullRequest[];
  prBuilds: BuildsByPR;
  prDataLoading: boolean;
  prDataError: string | null;
  prLastSyncTime: Date | null;
  refreshPRData: () => Promise<void>;
  clearPRConflictStatus: (repoSlug: string, prId: number) => void;
  
  // Status polling data (builds and metadata)
  statusBuilds: BuildsByPR;
  statusMetadata: Record<string, any>;
  refreshStatusData: () => Promise<void>;
  
  // UI State
  isSettingsOpen: boolean;
  setSettingsOpen: (open: boolean) => void;
  
  // Selection mode for bulk actions
  selectionMode: boolean;
  setSelectionMode: (enabled: boolean) => void;
  selectedTaskIds: Set<string>;
  toggleTaskSelection: (taskId: string) => void;
  selectAllInColumn: (taskIds: string[]) => void;
  clearSelection: () => void;
  
  // Focused task for keyboard navigation
  focusedTaskId: string | null;
  setFocusedTaskId: (taskId: string | null) => void;
  
  // Filters
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  repoFilter: string[];
  setRepoFilter: (repos: string[]) => void;
  authorFilter: string[];
  setAuthorFilter: (authors: string[]) => void;
  dateRangeFilter: string;
  setDateRangeFilter: (range: string) => void;
  
  // Sorting
  sortBy: 'created_at' | 'updated_at' | 'pr_id' | 'repo_slug';
  setSortBy: (field: 'created_at' | 'updated_at' | 'pr_id' | 'repo_slug') => void;
  sortAscending: boolean;
  setSortAscending: (asc: boolean) => void;
  
  // Grouping
  groupBy: 'none' | 'repo_slug' | 'pr_id';
  setGroupBy: (group: 'none' | 'repo_slug' | 'pr_id') => void;
  
  // Show ignored tasks
  showIgnored: boolean;
  setShowIgnored: (show: boolean) => void;
  ignoredCount: number;
  refreshIgnoredCount: () => Promise<void>;
  
  // Mobile
  isMobile: boolean;
  activeColumnMobile: string;
  setActiveColumnMobile: (column: string) => void;
}

const AppContext = createContext<AppContextType | null>(null);

export function useApp(): AppContextType {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within AppProvider');
  }
  return context;
}

interface AppProviderProps {
  children: ReactNode;
}

export function AppProvider({ children }: AppProviderProps) {
  // Get authentication status from AuthContext
  const { isAuthenticated } = useAuth();
  
  // Settings state
  const [settings, setSettings] = useState<AppSettings>(() => {
    // Try to load from localStorage first for instant UI
    const cached = localStorage.getItem('pr-kanban-settings');
    if (cached) {
      try {
        return { ...DEFAULT_SETTINGS, ...JSON.parse(cached) };
      } catch {
        // Ignore parse errors
      }
    }
    return DEFAULT_SETTINGS;
  });
  
  // Sync status
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  
  // PR Rebase data (persisted between page navigations)
  const [prData, setPRData] = useState<PullRequest[]>([]);
  const [prBuilds, setPRBuilds] = useState<BuildsByPR>({});
  const [prDataLoading, setPRDataLoading] = useState(false);
  const [prDataError, setPRDataError] = useState<string | null>(null);
  const [prLastSyncTime, setPRLastSyncTime] = useState<Date | null>(null);
  const prDataInitialized = useRef(false);
  
  // Status polling data (builds and metadata)
  const [statusBuilds, setStatusBuilds] = useState<BuildsByPR>({});
  const [statusMetadata, setStatusMetadata] = useState<Record<string, any>>({});
  
  // UI state
  const [isSettingsOpen, setSettingsOpen] = useState(false);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedTaskIds, setSelectedTaskIds] = useState<Set<string>>(new Set());
  const [focusedTaskId, setFocusedTaskId] = useState<string | null>(null);
  
  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [repoFilter, setRepoFilter] = useState<string[]>([]);
  const [authorFilter, setAuthorFilter] = useState<string[]>([]);
  const [dateRangeFilter, setDateRangeFilter] = useState('all');
  
  // Sorting
  const [sortBy, setSortBy] = useState<'created_at' | 'updated_at' | 'pr_id' | 'repo_slug'>('created_at');
  const [sortAscending, setSortAscending] = useState(false);
  
  // Grouping - default to grouping by PR so all comment threads for a PR are visible together
  const [groupBy, setGroupBy] = useState<'none' | 'repo_slug' | 'pr_id'>('pr_id');
  
  // Show ignored tasks
  const [showIgnored, setShowIgnored] = useState(false);
  const [ignoredCount, setIgnoredCount] = useState(0);
  
  // Mobile detection
  const [isMobile, setIsMobile] = useState(false);
  const [activeColumnMobile, setActiveColumnMobile] = useState('todo');
  
  // Load settings from backend when authenticated
  useEffect(() => {
    if (!isAuthenticated) {
      return;
    }
    fetchSettings()
      .then((data) => {
        setSettings({ ...DEFAULT_SETTINGS, ...data });
        localStorage.setItem('pr-kanban-settings', JSON.stringify(data));
      })
      .catch((err) => {
        console.debug('Failed to load settings:', err);
      });
  }, [isAuthenticated]);
  
  // Load sync status (only when authenticated)
  const refreshSyncStatus = useCallback(async () => {
    try {
      const status = await fetchSyncStatus();
      setSyncStatus(status);
    } catch (err) {
      console.debug('Failed to load sync status:', err);
    }
  }, []);
  
  useEffect(() => {
    if (!isAuthenticated) {
      return;
    }
    refreshSyncStatus();
    // Refresh every 30 seconds
    const interval = setInterval(refreshSyncStatus, 30000);
    return () => clearInterval(interval);
  }, [isAuthenticated, refreshSyncStatus]);
  
  // Load ignored count (stable callback - check auth at call site)
  const refreshIgnoredCount = useCallback(async () => {
    try {
      const result = await fetchIgnoredCount();
      setIgnoredCount(result.count);
    } catch (err) {
      console.debug('Failed to load ignored count:', err);
    }
  }, []);
  
  // Refresh status data (builds and metadata) - for polling
  const refreshStatusData = useCallback(async () => {
    try {
      const [buildsResult, metadataResult] = await Promise.all([
        fetchBuilds(),
        fetchPRMetadata(),
      ]);
      setStatusBuilds(buildsResult);
      setStatusMetadata(metadataResult);
    } catch (err) {
      console.debug('Failed to refresh status data:', err);
    }
  }, []);
  
  // Fetch ignored count when authenticated
  useEffect(() => {
    if (isAuthenticated) {
      refreshIgnoredCount();
    }
  }, [isAuthenticated, refreshIgnoredCount]);
  
  // Status polling - poll at configured interval
  useEffect(() => {
    if (!isAuthenticated) {
      return;
    }
    
    // Initial fetch
    refreshStatusData();
    
    // Set up polling interval
    const pollInterval = (settings.status_poll_interval_seconds || 30) * 1000;
    const interval = setInterval(refreshStatusData, pollInterval);
    
    return () => clearInterval(interval);
  }, [isAuthenticated, settings.status_poll_interval_seconds, refreshStatusData]);
  
  // Load PR data (stable callback)
  const refreshPRData = useCallback(async () => {
    try {
      setPRDataLoading(true);
      setPRDataError(null);
      // Fetch PRs and builds in parallel
      const [prDataResult, buildsResult] = await Promise.all([
        fetchPullRequests(),
        fetchBuilds().catch(() => ({})), // Don't fail if builds fetch fails
      ]);
      setPRData(prDataResult);
      setPRBuilds(buildsResult);
      setPRLastSyncTime(new Date());
      prDataInitialized.current = true;
    } catch (err) {
      setPRDataError(err instanceof Error ? err.message : 'Failed to load PRs');
    } finally {
      setPRDataLoading(false);
    }
  }, []);
  
  // Update a specific PR's conflict status optimistically (for when sync/rebase succeeds)
  const clearPRConflictStatus = useCallback((repoSlug: string, prId: number) => {
    setPRData((prev) => prev.map((pr) => {
      if (pr.repo_slug === repoSlug && pr.id === prId) {
        return {
          ...pr,
          has_conflicts: false,
          rebase_status: {
            ...pr.rebase_status,
            has_conflicts: false,
            conflict_files: [],
            needs_rebase: false,
            behind_count: 0,
          },
        };
      }
      return pr;
    }));
  }, []);
  
  // Note: PR data is NOT loaded automatically on mount.
  // It should only be fetched when:
  // 1. Auto-sync interval triggers (handled by backend WebSocket sync_complete event)
  // 2. User manually clicks the sync/refresh button
  
  // WebSocket for PR data sync (same as tasks)
  useEffect(() => {
    if (!isAuthenticated) return;
    
    const ws = createWebSocket((data: { type: string; [key: string]: unknown }) => {
      // Listen for sync_complete to refresh PR data
      if (data.type === 'sync_complete') {
        refreshPRData();
      }
    });
    
    return () => ws.close();
  }, [isAuthenticated, refreshPRData]);
  
  // Update settings
  const updateSettings = useCallback(async (updates: Partial<AppSettings>) => {
    try {
      const updated = await apiUpdateSettings(updates);
      setSettings({ ...DEFAULT_SETTINGS, ...updated });
      localStorage.setItem('pr-kanban-settings', JSON.stringify(updated));
    } catch (err) {
      console.error('Failed to update settings:', err);
      throw err;
    }
  }, []);
  
  // Selection helpers
  const toggleTaskSelection = useCallback((taskId: string) => {
    setSelectedTaskIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) {
        next.delete(taskId);
      } else {
        next.add(taskId);
      }
      return next;
    });
  }, []);
  
  const selectAllInColumn = useCallback((taskIds: string[]) => {
    setSelectedTaskIds((prev) => {
      const next = new Set(prev);
      taskIds.forEach((id) => next.add(id));
      return next;
    });
  }, []);
  
  const clearSelection = useCallback(() => {
    setSelectedTaskIds(new Set());
    setSelectionMode(false);
  }, []);
  
  // Mobile detection
  useEffect(() => {
    const checkMobile = () => {
      setIsMobile(window.innerWidth < 768);
    };
    checkMobile();
    window.addEventListener('resize', checkMobile);
    return () => window.removeEventListener('resize', checkMobile);
  }, []);
  
  // Exit selection mode when clearing all
  useEffect(() => {
    if (selectedTaskIds.size === 0 && selectionMode) {
      // Keep selection mode on if user explicitly enabled it
    }
  }, [selectedTaskIds, selectionMode]);
  
  const value: AppContextType = {
    settings,
    updateSettings,
    syncStatus,
    refreshSyncStatus,
    prData,
    prBuilds,
    prDataLoading,
    prDataError,
    prLastSyncTime,
    refreshPRData,
    clearPRConflictStatus,
    statusBuilds,
    statusMetadata,
    refreshStatusData,
    isSettingsOpen,
    setSettingsOpen,
    selectionMode,
    setSelectionMode,
    selectedTaskIds,
    toggleTaskSelection,
    selectAllInColumn,
    clearSelection,
    focusedTaskId,
    setFocusedTaskId,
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
    refreshIgnoredCount,
    isMobile,
    activeColumnMobile,
    setActiveColumnMobile,
  };
  
  return (
    <AppContext.Provider value={value}>
      {children}
    </AppContext.Provider>
  );
}
