import { createContext, useContext, useState, useEffect, useCallback, type ReactNode } from 'react';
import { fetchSettings, updateSettings as apiUpdateSettings, fetchSyncStatus } from '../api';
import type { AppSettings, SyncStatus } from '../types';

// Default settings
const DEFAULT_SETTINGS: AppSettings = {
  sync_enabled: false,
  sync_interval_minutes: 5,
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
  
  // Mobile detection
  const [isMobile, setIsMobile] = useState(false);
  const [activeColumnMobile, setActiveColumnMobile] = useState('todo');
  
  // Load settings from backend on mount
  useEffect(() => {
    fetchSettings()
      .then((data) => {
        setSettings({ ...DEFAULT_SETTINGS, ...data });
        localStorage.setItem('pr-kanban-settings', JSON.stringify(data));
      })
      .catch((err) => {
        console.error('Failed to load settings:', err);
      });
  }, []);
  
  // Load sync status
  const refreshSyncStatus = useCallback(async () => {
    try {
      const status = await fetchSyncStatus();
      setSyncStatus(status);
    } catch (err) {
      console.error('Failed to load sync status:', err);
    }
  }, []);
  
  useEffect(() => {
    refreshSyncStatus();
    // Refresh every 30 seconds
    const interval = setInterval(refreshSyncStatus, 30000);
    return () => clearInterval(interval);
  }, [refreshSyncStatus]);
  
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
