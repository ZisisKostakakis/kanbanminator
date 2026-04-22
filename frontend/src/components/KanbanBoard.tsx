import { useState, useEffect, useCallback } from 'react';
import { DragDropContext, type DropResult } from '@hello-pangea/dnd';
import { KanbanColumn } from './KanbanColumn';
import { TaskDetailModal } from './TaskDetailModal';
import { SearchFilterBar } from './SearchFilterBar';
import { SettingsModal } from './SettingsModal';
import { CustomInstructionsModal } from './CustomInstructionsModal';
import { ConflictWarningModal } from './ConflictWarningModal';
import { FlappyKanban } from './FlappyKanban';
import { PRRebasePage } from './PRRebasePage';
import { useApp } from '../context/AppContext';
import { useUndoRedo } from '../context/UndoRedoContext';
import { useKeyboardShortcuts } from '../hooks/useKeyboardShortcuts';
import { useDemoInactivityReset } from '../hooks/useDemoInactivityReset';

// Tab types for the main view
type ViewTab = 'board' | 'prs';
import { 
  notifyNewComments, 
  notifyTaskComplete, 
  notifyTaskError,
  isNotificationGranted,
} from '../utils/notifications';
import {
  fetchTasks,
  acceptTask,
  rejectTask,
  approveTask,
  sendBackTask,
  moveToComments,
  moveToTodo,
  triggerSync,
  clearAllTasks,
  createWebSocket,
  bulkAction,
  retryTask,
  fetchQuickReplies,
  applyQuickReply,
  ignoreTask,
} from '../api';
import type { Task, TasksByColumn, Column, ColumnKey, BuildsByPR, PRMetadataByPR, QuickReply, AgentLogEntry, AgentLogsByTask, QueueItem } from '../types';

// Patterns to identify automated bot/CI comments
const BOT_AUTHOR_PATTERNS = [
  /^Test-/i,
  /bot$/i,
  /\[bot\]/i,
  /jenkins/i,
  /ci[-_]?bot/i,
];

// Patterns for comments that should ALWAYS be hidden (informational noise)
const ALWAYS_HIDE_PATTERNS: RegExp[] = [
  /Score for .+ branch:[\s\S]*Code has been rated at/i,
  /\[Pylint Report\]/i,
];

// Bot content patterns with their category names for deduplication
const BOT_CONTENT_CATEGORIES: Array<{ pattern: RegExp; category: string }> = [
  { pattern: /^Unit testing (FAILED|PASSED|Successful|SUCCESS)/i, category: 'unit_test' },
  { pattern: /^Score for .+ branch:/i, category: 'code_score' },
  { pattern: /^Code has been rated at/i, category: 'code_score' },
  { pattern: /^Build (succeeded|failed)/i, category: 'build' },
  { pattern: /^Pipeline (succeeded|failed)/i, category: 'pipeline' },
];

function shouldAlwaysHide(task: Task): boolean {
  if (!task.comment_content) return false;
  for (const pattern of ALWAYS_HIDE_PATTERNS) {
    if (pattern.test(task.comment_content)) {
      return true;
    }
  }
  return false;
}

function isBotComment(task: Task): boolean {
  if (task.comment_author) {
    for (const pattern of BOT_AUTHOR_PATTERNS) {
      if (pattern.test(task.comment_author)) {
        return true;
      }
    }
  }
  
  if (task.comment_content) {
    for (const { pattern } of BOT_CONTENT_CATEGORIES) {
      if (pattern.test(task.comment_content)) {
        return true;
      }
    }
  }
  
  return false;
}

function getBotCommentCategory(task: Task): string {
  if (task.comment_content) {
    for (const { pattern, category } of BOT_CONTENT_CATEGORIES) {
      if (pattern.test(task.comment_content)) {
        return category;
      }
    }
  }
  return task.comment_author || 'unknown';
}

function deduplicateBotComments(tasks: Task[]): Task[] {
  const botComments: Task[] = [];
  const humanComments: Task[] = [];
  
  for (const task of tasks) {
    if (isBotComment(task)) {
      botComments.push(task);
    } else {
      humanComments.push(task);
    }
  }
  
  const botGroups = new Map<string, Task>();
  for (const task of botComments) {
    const category = getBotCommentCategory(task);
    const key = `${task.repo_slug}_${task.pr_id}_${task.comment_author}_${category}`;
    
    const existing = botGroups.get(key);
    if (!existing || task.comment_id > existing.comment_id) {
      botGroups.set(key, task);
    }
  }
  
  return [...humanComments, ...botGroups.values()];
}

const COLUMNS: Omit<Column, 'tasks'>[] = [
  { id: 'comments', title: 'Comments', color: 'gray' },
  { id: 'todo', title: 'Todo', color: 'blue' },
  { id: 'in_progress', title: 'In Progress', color: 'yellow' },
  { id: 'review', title: 'Review', color: 'purple' },
  { id: 'done', title: 'Done', color: 'green' },
];

export function KanbanBoard() {
  const [tasks, setTasks] = useState<TasksByColumn>({
    comments: [],
    todo: [],
    in_progress: [],
    review: [],
    done: [],
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const botFilterMode = 'hide' as const;
  const [allTasks, setAllTasks] = useState<TasksByColumn>({
    comments: [],
    todo: [],
    in_progress: [],
    review: [],
    done: [],
  });
  // Removed local state - now using polled data from AppContext
  const [metadataLoading, setMetadataLoading] = useState(true);
  const [quickReplies, setQuickReplies] = useState<QuickReply[]>([]);
  const [bulkProcessing, setBulkProcessing] = useState(false);
  const [acceptModalTask, setAcceptModalTask] = useState<Task | null>(null);
  const [conflictWarningTask, setConflictWarningTask] = useState<Task | null>(null);
  const [showGame, setShowGame] = useState(false);
  const [agentLogs, setAgentLogs] = useState<AgentLogsByTask>({});
  const [queuedTasks, setQueuedTasks] = useState<Map<string, QueueItem>>(new Map());
  const [activeTab, setActiveTab] = useState<ViewTab>('board');
  const [lastSynced, setLastSynced] = useState<string | null>(null);

  // Get context for selection mode, settings, and filters
  const {
    selectionMode,
    setSelectionMode,
    selectedTaskIds,
    toggleTaskSelection,
    clearSelection,
    setSettingsOpen,
    syncStatus,
    settings,
    searchQuery,
    repoFilter,
    authorFilter,
    dateRangeFilter,
    sortBy,
    sortAscending,
    showIgnored,
    refreshIgnoredCount,
    // PR data for the PR Manager tab
    prData,
    prDataLoading,
    refreshPRData,
    // Status polling data (builds and metadata)
    statusBuilds: builds,
    statusMetadata: prMetadata,
    refreshStatusData,
  } = useApp();

  const loadQuickReplies = async () => {
    try {
      const replies = await fetchQuickReplies();
      setQuickReplies(replies);
    } catch (e) {
      console.error('Failed to load quick replies:', e);
    }
  };

  const handleQuickReply = async (taskId: string, replyId: string) => {
    try {
      await applyQuickReply(taskId, replyId);
      await loadTasks();
    } catch (e) {
      console.error('Failed to apply quick reply:', e);
    }
  };

  const loadBuildsAndMetadata = async () => {
    setMetadataLoading(true);
    try {
      // Use the context's refresh function which updates the polled data
      await refreshStatusData();
    } catch (e) {
      console.error('Failed to load builds/metadata:', e);
    } finally {
      setMetadataLoading(false);
    }
  };

  useEffect(() => {
    const ws = createWebSocket((data: { type: string; [key: string]: unknown }) => {
      if (data.type === 'sync_complete') {
        setSyncing(false);
        loadTasks();
        loadBuildsAndMetadata(); // Refresh builds/metadata after sync
        
        // Show notification for new comments
        if (settings.notifications_enabled && isNotificationGranted()) {
          const newTasks = (data.new_tasks as number) || 0;
          if (newTasks > 0) {
            notifyNewComments(newTasks);
          }
        }
      } else if (data.type === 'task_created' && data.task) {
        const task = data.task as Task;
        if (task.comment_resolved) {
          return;
        }
        // Only add to valid columns (skip archived tasks)
        const validColumns: ColumnKey[] = ['comments', 'todo', 'in_progress', 'review', 'done'];
        const column = (task.status || 'todo') as ColumnKey;
        if (!validColumns.includes(column)) {
          return;
        }
        setAllTasks((prev) => {
          if (prev[column]?.some((t: Task) => t.id === task.id)) {
            return prev;
          }
          return {
            ...prev,
            [column]: [...(prev[column] || []), task],
          };
        });
      } else if (data.type === 'task_updated') {
        loadTasks();
        
        // Check if task moved to review (agent completed)
        const task = data.data as Task | undefined;
        if (task && task.status === 'review' && settings.notifications_enabled && isNotificationGranted()) {
          notifyTaskComplete(
            task.pr_title || 'Task',
            task.action_type === 'accept' ? 'accepted' : 'rejected'
          );
        }
      } else if (data.type === 'task_error') {
        loadTasks();
        
        // Show error notification
        if (settings.notifications_enabled && isNotificationGranted()) {
          const errorData = data.data as { id?: string; error?: string };
          notifyTaskError(errorData?.id || 'Unknown task');
        }
      } else if (data.type === 'task_log') {
        // Handle streaming agent logs for real-time monitoring
        const logData = data.data as { id?: string; line?: string; stream_type?: 'stdout' | 'stderr' };
        if (logData?.id && logData?.line) {
          const newLog: AgentLogEntry = {
            line: logData.line,
            stream_type: logData.stream_type || 'stdout',
            timestamp: Date.now(),
          };
          setAgentLogs((prev) => ({
            ...prev,
            [logData.id!]: [...(prev[logData.id!] || []), newLog],
          }));
        }
      } else if (data.type === 'task_progress') {
        // When a task completes, we can optionally clear logs
        const progressData = data.data as { id?: string; stage?: string };
        if (progressData?.stage === 'completed') {
          // Keep logs for a bit so user can review, then clear
          // (Logs will be cleared when task moves to different status)
        }
      } else if (data.type === 'push_queue_update') {
        // Handle push queue updates
        const queueData = data.data as { type: string; item?: QueueItem; task_id?: string };
        
        if (queueData.type === 'item_queued' || queueData.type === 'item_status') {
          if (queueData.item) {
            setQueuedTasks((prev) => {
              const next = new Map(prev);
              next.set(queueData.item!.task_id, queueData.item!);
              return next;
            });
          }
        } else if (queueData.type === 'item_cancelled') {
          if (queueData.task_id) {
            setQueuedTasks((prev) => {
              const next = new Map(prev);
              next.delete(queueData.task_id!);
              return next;
            });
            loadTasks();
          }
        } else if (queueData.item?.status === 'completed' || queueData.item?.status === 'failed') {
          // Remove completed/failed items from queue tracking
          if (queueData.item) {
            setQueuedTasks((prev) => {
              const next = new Map(prev);
              next.delete(queueData.item!.task_id);
              return next;
            });
          }
          loadTasks();
        }
      } else if (data.type === 'task_queued') {
        // Task was added to push queue
        const queuedData = data.data as { id?: string; position?: number; branch?: string };
        if (queuedData?.id) {
          loadTasks();
        }
      } else if (data.type === 'tasks_reset') {
        loadTasks();
      }
    });

    return () => ws.close();
  }, [settings.notifications_enabled]);

  const applyFilters = useCallback((data: TasksByColumn, mode: 'hide' | 'latest' | 'all'): TasksByColumn => {
    const filterColumn = (tasks: Task[]): Task[] => {
      let filtered = tasks.filter((t) => !t.comment_resolved);
      filtered = filtered.filter((t) => !shouldAlwaysHide(t));
      
      // Apply bot filter mode
      if (mode === 'hide') {
        filtered = filtered.filter((t) => !isBotComment(t));
      } else if (mode === 'latest') {
        filtered = deduplicateBotComments(filtered);
      }
      
      // Apply search filter
      if (searchQuery) {
        const query = searchQuery.toLowerCase();
        filtered = filtered.filter((t) => 
          t.pr_title?.toLowerCase().includes(query) ||
          t.comment_content?.toLowerCase().includes(query) ||
          t.comment_author?.toLowerCase().includes(query) ||
          t.repo_slug?.toLowerCase().includes(query)
        );
      }
      
      // Apply repo filter
      if (repoFilter.length > 0) {
        filtered = filtered.filter((t) => repoFilter.includes(t.repo_slug));
      }
      
      // Apply author filter
      if (authorFilter.length > 0) {
        filtered = filtered.filter((t) => t.comment_author && authorFilter.includes(t.comment_author));
      }
      
      // Apply date range filter
      if (dateRangeFilter !== 'all') {
        const now = new Date();
        const cutoff = new Date();
        
        if (dateRangeFilter === 'today') {
          cutoff.setHours(0, 0, 0, 0);
        } else if (dateRangeFilter === '7days') {
          cutoff.setDate(now.getDate() - 7);
        } else if (dateRangeFilter === '30days') {
          cutoff.setDate(now.getDate() - 30);
        }
        
        filtered = filtered.filter((t) => {
          if (!t.created_at) return true;
          return new Date(t.created_at) >= cutoff;
        });
      }
      
      // Apply sorting
      filtered.sort((a, b) => {
        let aVal: string | number | null = null;
        let bVal: string | number | null = null;
        
        switch (sortBy) {
          case 'created_at':
            aVal = a.created_at || '';
            bVal = b.created_at || '';
            break;
          case 'updated_at':
            aVal = a.updated_at || '';
            bVal = b.updated_at || '';
            break;
          case 'pr_id':
            aVal = a.pr_id;
            bVal = b.pr_id;
            break;
          case 'repo_slug':
            aVal = a.repo_slug;
            bVal = b.repo_slug;
            break;
        }
        
        if (aVal === null || bVal === null) return 0;
        if (aVal < bVal) return sortAscending ? -1 : 1;
        if (aVal > bVal) return sortAscending ? 1 : -1;
        return 0;
      });
      
      return filtered;
    };
    
    return {
      comments: filterColumn(data.comments || []),
      todo: filterColumn(data.todo || []),
      in_progress: filterColumn(data.in_progress || []),
      review: filterColumn(data.review || []),
      done: filterColumn(data.done || []),
    };
  }, [searchQuery, repoFilter, authorFilter, dateRangeFilter, sortBy, sortAscending]);

  useEffect(() => {
    const filtered = applyFilters(allTasks, botFilterMode);
    setTasks(filtered);
  }, [botFilterMode, allTasks, applyFilters, searchQuery, repoFilter, authorFilter, dateRangeFilter, sortBy, sortAscending]);

  const loadTasks = useCallback(async () => {
    try {
      const data = await fetchTasks(showIgnored);
      const unresolvedData: TasksByColumn = {
        comments: (data.comments || []).filter((t: Task) => !t.comment_resolved),
        todo: (data.todo || []).filter((t: Task) => !t.comment_resolved),
        in_progress: (data.in_progress || []).filter((t: Task) => !t.comment_resolved),
        review: (data.review || []).filter((t: Task) => !t.comment_resolved),
        done: (data.done || []).filter((t: Task) => !t.comment_resolved),
      };
      setAllTasks(unresolvedData);
      const filteredData = applyFilters(unresolvedData, botFilterMode);
      setTasks(filteredData);
      setError(null);
      setLastSynced(new Date().toLocaleTimeString());

      // Update selectedTask with fresh data if modal is open
      setSelectedTask((currentSelected) => {
        if (!currentSelected) return null;
        // Find the updated task in any column
        for (const column of Object.values(unresolvedData)) {
          const updatedTask = column.find((t: Task) => t.id === currentSelected.id);
          if (updatedTask) {
            return updatedTask;
          }
        }
        // Task no longer exists (archived/deleted), close modal
        return null;
      });
    } catch (e) {
      setError('Failed to load tasks. Is the backend running?');
    } finally {
      setLoading(false);
    }
  }, [showIgnored, applyFilters, botFilterMode]);
  
  // Refresh ignored count when tasks are loaded or showIgnored changes
  useEffect(() => {
    refreshIgnoredCount();
  }, [showIgnored, refreshIgnoredCount]);

  // On mount, load quick replies and builds/metadata
  // Note: PR data is NOT loaded automatically - only via manual sync or auto-sync interval
  useEffect(() => {
    loadQuickReplies();
    loadBuildsAndMetadata();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load tasks on mount and when showIgnored changes
  useEffect(() => {
    loadTasks();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showIgnored]);

  const handleSync = async () => {
    setSyncing(true);
    setError(null);
    
    const timeout = setTimeout(() => {
      setSyncing((current) => {
        if (current) {
          loadTasks();
          return false;
        }
        return current;
      });
    }, 60000);
    
    try {
      triggerSync().catch(() => {
        clearTimeout(timeout);
        setError('Failed to sync with Bitbucket');
        setSyncing(false);
      });
    } catch (e) {
      clearTimeout(timeout);
      setError('Failed to sync with Bitbucket');
      setSyncing(false);
    }
  };

  const handleClearClick = () => {
    setShowClearConfirm(true);
  };

  const handleClearConfirm = async () => {
    setShowClearConfirm(false);
    setClearing(true);
    try {
      await clearAllTasks();
      await loadTasks();
    } catch (e) {
      setError('Failed to clear tasks');
    } finally {
      setClearing(false);
    }
  };

  const handleClearCancel = () => {
    setShowClearConfirm(false);
  };

  // Show accept modal first, checking for conflicts
  const handleAccept = useCallback((taskId: string) => {
    // Find the task to show in the modal
    const allTasksFlat = [
      ...allTasks.comments,
      ...allTasks.todo,
      ...allTasks.in_progress,
      ...allTasks.review,
      ...allTasks.done,
    ];
    const task = allTasksFlat.find(t => t.id === taskId);
    if (!task) return;
    
    // Check if PR has conflicts
    const prKey = `${task.repo_slug}_${task.pr_id}`;
    const metadata = prMetadata[prKey];
    
    if (metadata?.has_conflicts) {
      // Show conflict warning first
      setConflictWarningTask(task);
    } else {
      // Show accept modal directly
      setAcceptModalTask(task);
    }
  }, [allTasks, prMetadata]);

  // Proceed with accept after conflict warning
  const handleAcceptAfterWarning = useCallback(() => {
    if (conflictWarningTask) {
      setConflictWarningTask(null);
      setAcceptModalTask(conflictWarningTask);
    }
  }, [conflictWarningTask]);

  // Actually accept the task with optional instructions
  const handleAcceptWithInstructions = useCallback(async (customInstructions?: string) => {
    if (!acceptModalTask) return;
    try {
      await acceptTask(acceptModalTask.id, customInstructions);
      setAcceptModalTask(null);
      loadTasks();
    } catch (e) {
      setError('Failed to accept task');
      setAcceptModalTask(null);
    }
  }, [acceptModalTask]);

  const handleReject = useCallback(async (taskId: string) => {
    try {
      await rejectTask(taskId);
      loadTasks();
    } catch (e) {
      setError('Failed to reject task');
    }
  }, []);

  const handleApprove = useCallback(async (taskId: string, commitMessage?: string) => {
    try {
      await approveTask(taskId, commitMessage);
      loadTasks();
    } catch (e) {
      setError('Failed to approve task');
    }
  }, []);

  const handleSendBack = useCallback(async (taskId: string) => {
    try {
      await sendBackTask(taskId);
      loadTasks();
    } catch (e) {
      setError('Failed to send back task');
    }
  }, []);

  const handleMoveToComments = useCallback(async (taskId: string) => {
    try {
      await moveToComments(taskId);
      loadTasks();
    } catch (e) {
      setError('Failed to move task to comments');
    }
  }, []);

  const handleMoveToTodo = useCallback(async (taskId: string) => {
    try {
      await moveToTodo(taskId);
      loadTasks();
    } catch (e) {
      setError('Failed to move task to todo');
    }
  }, []);

  const handleRetry = useCallback(async (taskId: string) => {
    try {
      await retryTask(taskId);
      loadTasks();
    } catch (e) {
      setError('Failed to retry task');
    }
  }, []);

  const handleIgnore = useCallback(async (taskId: string) => {
    try {
      await ignoreTask(taskId);
      loadTasks();
    } catch (e) {
      setError('Failed to ignore task');
    }
  }, []);

  // Bulk action handlers
  const handleBulkAccept = useCallback(async () => {
    if (selectedTaskIds.size === 0) return;
    setBulkProcessing(true);
    try {
      const result = await bulkAction(Array.from(selectedTaskIds), 'accept');
      if (result.failed > 0) {
        setError(`${result.processed} accepted, ${result.failed} failed`);
      }
      clearSelection();
      loadTasks();
    } catch (e) {
      setError('Failed to accept tasks');
    } finally {
      setBulkProcessing(false);
    }
  }, [selectedTaskIds, clearSelection]);

  const handleBulkReject = useCallback(async () => {
    if (selectedTaskIds.size === 0) return;
    setBulkProcessing(true);
    try {
      const result = await bulkAction(Array.from(selectedTaskIds), 'reject');
      if (result.failed > 0) {
        setError(`${result.processed} rejected, ${result.failed} failed`);
      }
      clearSelection();
      loadTasks();
    } catch (e) {
      setError('Failed to reject tasks');
    } finally {
      setBulkProcessing(false);
    }
  }, [selectedTaskIds, clearSelection]);

  const handleBulkMoveToComments = useCallback(async () => {
    if (selectedTaskIds.size === 0) return;
    setBulkProcessing(true);
    try {
      const result = await bulkAction(Array.from(selectedTaskIds), 'move_to_comments');
      if (result.failed > 0) {
        setError(`${result.processed} moved, ${result.failed} failed`);
      }
      clearSelection();
      loadTasks();
    } catch (e) {
      setError('Failed to move tasks');
    } finally {
      setBulkProcessing(false);
    }
  }, [selectedTaskIds, clearSelection]);

  const handleBulkArchive = useCallback(async () => {
    if (selectedTaskIds.size === 0) return;
    setBulkProcessing(true);
    try {
      const result = await bulkAction(Array.from(selectedTaskIds), 'archive');
      if (result.failed > 0) {
        setError(`${result.processed} archived, ${result.failed} failed`);
      }
      clearSelection();
      loadTasks();
    } catch (e) {
      setError('Failed to archive tasks');
    } finally {
      setBulkProcessing(false);
    }
  }, [selectedTaskIds, clearSelection]);

  const handleDragEnd = (result: DropResult) => {
    if (!result.destination) return;
    
    const source = result.source.droppableId;
    const dest = result.destination.droppableId;
    
    if (source === dest) return;
    
    const taskId = result.draggableId;
    
    if (source === 'todo' && dest === 'in_progress') {
      handleAccept(taskId);
    } else if (source === 'review' && dest === 'done') {
      handleApprove(taskId);
    } else if (source === 'review' && dest === 'todo') {
      handleSendBack(taskId);
    }
  };

  const totalTasks = Object.values(tasks).reduce((sum, col) => sum + col.length, 0);

  // Undo/redo context
  const { undo, recordAction, canUndo } = useUndoRedo();

  // Wrap action handlers to record for undo
  const handleAcceptWithUndo = async (taskId: string) => {
    const task = Object.values(allTasks).flat().find(t => t.id === taskId);
    recordAction(taskId, `Accepted task: ${task?.pr_title || taskId}`);
    await handleAccept(taskId);
  };

  const handleRejectWithUndo = async (taskId: string) => {
    const task = Object.values(allTasks).flat().find(t => t.id === taskId);
    recordAction(taskId, `Rejected task: ${task?.pr_title || taskId}`);
    await handleReject(taskId);
  };

  const handleApproveWithUndo = async (taskId: string) => {
    const task = Object.values(allTasks).flat().find(t => t.id === taskId);
    recordAction(taskId, `Approved task: ${task?.pr_title || taskId}`);
    await handleApprove(taskId);
  };

  const handleUndoWithRefresh = async () => {
    if (canUndo) {
      await undo();
      await loadTasks();
    }
  };

  // Keyboard shortcuts
  const { focusedTaskId } = useKeyboardShortcuts({
    tasks,
    selectedTask,
    onSync: handleSync,
    onCloseModal: () => setSelectedTask(null),
    onAccept: handleAcceptWithUndo,
    onReject: handleRejectWithUndo,
    onApprove: handleApproveWithUndo,
    onSendBack: handleSendBack,
    onViewDetails: setSelectedTask,
    onClearSelection: clearSelection,
    onUndo: handleUndoWithRefresh,
  });

  const isDemoMode = import.meta.env.VITE_DEMO_MODE === 'true';
  useDemoInactivityReset(isDemoMode, loadTasks);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-screen" style={{ background: 'var(--bg-primary)' }}>
        <div className="flex flex-col items-center gap-3">
          <div className="w-8 h-8 border-2 border-blue-500/30 border-t-blue-500 rounded-full animate-spin" />
          <span className="text-sm" style={{ color: 'var(--text-muted)' }}>Loading...</span>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen flex flex-col" style={{ background: 'var(--bg-primary)' }}>
      {/* Header */}
      <header 
        className="flex items-center justify-between px-6 py-4"
        style={{ 
          background: 'var(--bg-secondary)',
          borderBottom: '1px solid var(--border-subtle)'
        }}
      >
        <div className="flex items-center gap-6">
          <div className="flex items-center gap-3">
            <img 
              src="/kanbanminator-icon.png" 
              alt="Kanbanminator" 
              className="w-12 h-12 rounded-xl object-cover cursor-pointer hover:scale-110 transition-transform shadow-lg"
              onClick={() => setShowGame(true)}
              title="Play Flappy Kanbanminator!"
            />
            <div>
              <h1 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>Kanbanminator</h1>
              <p className="text-xs" style={{ color: 'var(--text-muted)' }}>AI-powered PR review management</p>
            </div>
          </div>
          
          {/* Last synced */}
          <span className="text-xs text-gray-400">Last synced: {lastSynced ?? 'never'}</span>

          {/* Stats */}
          <div className="hidden md:flex items-center gap-4 pl-6" style={{ borderLeft: '1px solid var(--border-subtle)' }}>
            <div className="text-center">
              <div className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>{totalTasks}</div>
              <div className="text-xs" style={{ color: 'var(--text-muted)' }}>Total</div>
            </div>
            <div className="text-center">
              <div className="text-lg font-semibold text-blue-400">{tasks.todo.length}</div>
              <div className="text-xs" style={{ color: 'var(--text-muted)' }}>Pending</div>
            </div>
            <div className="text-center">
              <div className="text-lg font-semibold text-green-400">{tasks.done.length}</div>
              <div className="text-xs" style={{ color: 'var(--text-muted)' }}>Done</div>
            </div>
            {queuedTasks.size > 0 && (
              <div className="text-center">
                <div className="text-lg font-semibold text-orange-400">{queuedTasks.size}</div>
                <div className="text-xs" style={{ color: 'var(--text-muted)' }}>Queued</div>
              </div>
            )}
          </div>
          
          {/* Tab Switcher */}
          <div 
            className="flex items-center gap-1 p-1 rounded-lg ml-4"
            style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}
          >
            <button
              onClick={() => setActiveTab('board')}
              className="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-md transition-all"
              style={{
                background: activeTab === 'board' ? 'var(--bg-elevated)' : 'transparent',
                color: activeTab === 'board' ? 'var(--text-primary)' : 'var(--text-muted)',
                boxShadow: activeTab === 'board' ? '0 1px 3px rgba(0,0,0,0.2)' : 'none',
              }}
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 17V7m0 10a2 2 0 01-2 2H5a2 2 0 01-2-2V7a2 2 0 012-2h2a2 2 0 012 2m0 10a2 2 0 002 2h2a2 2 0 002-2M9 7a2 2 0 012-2h2a2 2 0 012 2m0 10V7m0 10a2 2 0 002 2h2a2 2 0 002-2V7a2 2 0 00-2-2h-2a2 2 0 00-2 2" />
              </svg>
              Board
            </button>
            <button
              onClick={() => setActiveTab('prs')}
              className="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-md transition-all"
              style={{
                background: activeTab === 'prs' ? 'var(--bg-elevated)' : 'transparent',
                color: activeTab === 'prs' ? 'var(--text-primary)' : 'var(--text-muted)',
                boxShadow: activeTab === 'prs' ? '0 1px 3px rgba(0,0,0,0.2)' : 'none',
              }}
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4" />
              </svg>
              PR Manager
              {prData.filter(p => p.rebase_status.needs_rebase).length > 0 && (
                <span 
                  className="ml-1 px-1.5 py-0.5 text-xs font-semibold rounded-full"
                  style={{ background: 'rgba(251, 191, 36, 0.3)', color: '#fbbf24' }}
                >
                  {prData.filter(p => p.rebase_status.needs_rebase).length}
                </span>
              )}
            </button>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {error && (
            <div 
              className="px-3 py-1.5 rounded-lg text-sm flex items-center gap-2"
              style={{ background: 'rgba(239, 68, 68, 0.1)', color: '#f87171' }}
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              {error}
            </div>
          )}
          
          <button
            onClick={handleSync}
            disabled={syncing}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg transition-all"
            style={{
              background: syncing 
                ? 'rgba(59, 130, 246, 0.2)' 
                : 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
              color: syncing ? '#60a5fa' : 'white',
              boxShadow: syncing 
                ? 'none' 
                : '0 2px 12px rgba(59, 130, 246, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
              cursor: syncing ? 'not-allowed' : 'pointer',
              opacity: syncing ? 0.8 : 1,
            }}
            onMouseEnter={(e) => {
              if (!syncing) {
                e.currentTarget.style.background = 'linear-gradient(135deg, #60a5fa 0%, #3b82f6 100%)';
                e.currentTarget.style.boxShadow = '0 4px 20px rgba(59, 130, 246, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }
            }}
            onMouseLeave={(e) => {
              if (!syncing) {
                e.currentTarget.style.background = 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)';
                e.currentTarget.style.boxShadow = '0 2px 12px rgba(59, 130, 246, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
                e.currentTarget.style.transform = 'translateY(0)';
              }
            }}
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            Sync
          </button>
          
          <button
            onClick={handleClearClick}
            disabled={clearing}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg transition-all"
            style={{
              background: clearing 
                ? 'rgba(239, 68, 68, 0.15)' 
                : 'rgba(239, 68, 68, 0.1)',
              color: '#f87171',
              border: '1px solid rgba(239, 68, 68, 0.2)',
              cursor: clearing ? 'not-allowed' : 'pointer',
              opacity: clearing ? 0.7 : 1,
            }}
            onMouseEnter={(e) => {
              if (!clearing) {
                e.currentTarget.style.background = 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)';
                e.currentTarget.style.color = 'white';
                e.currentTarget.style.borderColor = 'transparent';
                e.currentTarget.style.boxShadow = '0 4px 16px rgba(239, 68, 68, 0.4)';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }
            }}
            onMouseLeave={(e) => {
              if (!clearing) {
                e.currentTarget.style.background = 'rgba(239, 68, 68, 0.1)';
                e.currentTarget.style.color = '#f87171';
                e.currentTarget.style.borderColor = 'rgba(239, 68, 68, 0.2)';
                e.currentTarget.style.boxShadow = 'none';
                e.currentTarget.style.transform = 'translateY(0)';
              }
            }}
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
            </svg>
            {clearing ? 'Clearing...' : 'Clear'}
          </button>
          
          {/* Selection mode toggle - only show on board tab */}
          {activeTab === 'board' && (
            <button
              onClick={() => {
                if (selectionMode) {
                  clearSelection();
                } else {
                  setSelectionMode(true);
                }
              }}
              className="inline-flex items-center gap-2 px-3 py-2 text-sm font-medium rounded-lg transition-all"
              style={{
                background: selectionMode ? 'rgba(139, 92, 246, 0.2)' : 'var(--bg-tertiary)',
                color: selectionMode ? '#a78bfa' : 'var(--text-secondary)',
                border: selectionMode ? '1px solid rgba(139, 92, 246, 0.3)' : '1px solid var(--border-default)',
              }}
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
              </svg>
              {selectionMode ? `${selectedTaskIds.size} selected` : 'Select'}
            </button>
          )}
          
          {/* Settings button */}
          <button
            onClick={() => setSettingsOpen(true)}
            className="p-2 rounded-lg transition-all"
            style={{
              background: 'var(--bg-tertiary)',
              color: 'var(--text-secondary)',
              border: '1px solid var(--border-default)',
            }}
            title="Settings"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
            </svg>
          </button>
        </div>
      </header>
      
      {/* Last sync indicator */}
      {syncStatus?.last_sync_time && (
        <div 
          className="px-6 py-1 text-xs flex items-center gap-2"
          style={{ background: 'var(--bg-secondary)', borderBottom: '1px solid var(--border-subtle)', color: 'var(--text-muted)' }}
        >
          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          Last synced: {new Date(syncStatus.last_sync_time).toLocaleTimeString()}
          {syncStatus.sync_enabled && syncStatus.next_sync_time && (
            <span> · Next: {new Date(syncStatus.next_sync_time).toLocaleTimeString()}</span>
          )}
        </div>
      )}
      
      {/* Tab Content */}
      {activeTab === 'board' ? (
        <>
          {/* Search and filter bar */}
          <SearchFilterBar tasks={allTasks} />

          {/* Board */}
          <div className="flex-1 overflow-x-auto p-6">
            <DragDropContext onDragEnd={handleDragEnd}>
              <div className="flex gap-5 h-full min-w-max">
                {COLUMNS.map((column) => (
                  <KanbanColumn
                    key={column.id}
                    id={column.id}
                    title={column.title}
                    color={column.color}
                    tasks={tasks[column.id] || []}
                    builds={builds}
                    prMetadata={prMetadata}
                    metadataLoading={metadataLoading}
                    quickReplies={quickReplies}
                    onAccept={handleAccept}
                    onReject={handleReject}
                    onApprove={handleApprove}
                    onSendBack={handleSendBack}
                    onMoveToComments={handleMoveToComments}
                    onMoveToTodo={handleMoveToTodo}
                    onViewDetails={setSelectedTask}
                    onRetry={handleRetry}
                    onQuickReply={handleQuickReply}
                    onIgnore={handleIgnore}
                    selectionMode={selectionMode}
                    selectedTaskIds={selectedTaskIds}
                    onToggleSelection={toggleTaskSelection}
                    focusedTaskId={focusedTaskId}
                  />
                ))}
              </div>
            </DragDropContext>
          </div>
        </>
      ) : (
        /* PR Manager tab */
        <PRRebasePage embedded onNavigateBack={() => setActiveTab('board')} />
      )}

      {/* Task detail modal */}
      <TaskDetailModal
        task={selectedTask}
        onClose={() => setSelectedTask(null)}
        onAccept={handleAccept}
        onReject={handleReject}
        onApprove={handleApprove}
        onSendBack={handleSendBack}
        onTaskUpdated={loadTasks}
        agentLogs={selectedTask ? agentLogs[selectedTask.id] || [] : []}
        onClearLogs={(taskId) => setAgentLogs((prev) => {
          const newLogs = { ...prev };
          delete newLogs[taskId];
          return newLogs;
        })}
      />

      {/* Page-level syncing overlay */}
      {syncing && (
        <div 
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ 
            background: 'rgba(10, 10, 15, 0.85)',
            backdropFilter: 'blur(4px)',
          }}
        >
          <div 
            className="flex flex-col items-center gap-6 p-8 rounded-2xl"
            style={{
              background: 'var(--bg-secondary)',
              border: '1px solid var(--border-subtle)',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.5)',
            }}
          >
            <div className="relative">
              <div 
                className="w-16 h-16 rounded-full border-4 animate-spin"
                style={{
                  borderColor: 'rgba(59, 130, 246, 0.2)',
                  borderTopColor: '#3b82f6',
                }}
              />
              <div 
                className="absolute inset-0 flex items-center justify-center"
              >
                <svg className="w-6 h-6 text-blue-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
              </div>
            </div>
            <div className="text-center">
              <h3 className="text-lg font-semibold mb-1" style={{ color: 'var(--text-primary)' }}>
                Syncing with Bitbucket
              </h3>
              <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                Fetching pull requests and comments...
              </p>
            </div>
            <div className="flex gap-1">
              <span className="w-2 h-2 rounded-full bg-blue-500 animate-bounce" style={{ animationDelay: '0ms' }} />
              <span className="w-2 h-2 rounded-full bg-blue-500 animate-bounce" style={{ animationDelay: '150ms' }} />
              <span className="w-2 h-2 rounded-full bg-blue-500 animate-bounce" style={{ animationDelay: '300ms' }} />
            </div>
          </div>
        </div>
      )}

      {/* Clear confirmation modal */}
      {showClearConfirm && (
        <div 
          className="fixed inset-0 z-50 flex items-center justify-center"
          style={{ 
            background: 'rgba(10, 10, 15, 0.85)',
            backdropFilter: 'blur(4px)',
          }}
          onClick={handleClearCancel}
        >
          <div 
            className="flex flex-col gap-6 p-6 rounded-2xl max-w-md mx-4"
            style={{
              background: 'var(--bg-secondary)',
              border: '1px solid var(--border-subtle)',
              boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.5)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-4">
              <div 
                className="flex-shrink-0 w-12 h-12 rounded-full flex items-center justify-center"
                style={{ background: 'rgba(239, 68, 68, 0.15)' }}
              >
                <svg className="w-6 h-6 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
              </div>
              <div>
                <h3 className="text-lg font-semibold mb-1" style={{ color: 'var(--text-primary)' }}>
                  Clear All Tasks
                </h3>
                <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                  Are you sure you want to delete all tasks? This action cannot be undone and will remove all PR comments from the board.
                </p>
              </div>
            </div>
            
            <div className="flex gap-3 justify-end">
              <button
                onClick={handleClearCancel}
                className="px-4 py-2 text-sm font-medium rounded-lg transition-all"
                style={{
                  background: 'var(--bg-tertiary)',
                  color: 'var(--text-secondary)',
                  border: '1px solid var(--border-default)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'var(--bg-elevated)';
                  e.currentTarget.style.color = 'var(--text-primary)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'var(--bg-tertiary)';
                  e.currentTarget.style.color = 'var(--text-secondary)';
                }}
              >
                Cancel
              </button>
              <button
                onClick={handleClearConfirm}
                className="px-4 py-2 text-sm font-semibold rounded-lg transition-all"
                style={{
                  background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
                  color: 'white',
                  boxShadow: '0 2px 12px rgba(239, 68, 68, 0.4)',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = 'linear-gradient(135deg, #f87171 0%, #ef4444 100%)';
                  e.currentTarget.style.boxShadow = '0 4px 20px rgba(239, 68, 68, 0.5)';
                  e.currentTarget.style.transform = 'translateY(-1px)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)';
                  e.currentTarget.style.boxShadow = '0 2px 12px rgba(239, 68, 68, 0.4)';
                  e.currentTarget.style.transform = 'translateY(0)';
                }}
              >
                Delete All
              </button>
            </div>
          </div>
        </div>
      )}
      
      {/* Floating action bar for bulk actions */}
      {selectionMode && selectedTaskIds.size > 0 && (
        <div 
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-40 flex items-center gap-3 px-6 py-3 rounded-2xl animate-fadeIn"
          style={{
            background: 'var(--bg-secondary)',
            border: '1px solid var(--border-default)',
            boxShadow: '0 8px 32px rgba(0, 0, 0, 0.4)',
          }}
        >
          <span className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
            {selectedTaskIds.size} task{selectedTaskIds.size !== 1 ? 's' : ''} selected
          </span>
          
          <div className="w-px h-6" style={{ background: 'var(--border-default)' }} />
          
          <button
            onClick={handleBulkAccept}
            disabled={bulkProcessing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg transition-all"
            style={{
              background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
              color: 'white',
              opacity: bulkProcessing ? 0.6 : 1,
            }}
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
            </svg>
            Accept All
          </button>
          
          <button
            onClick={handleBulkReject}
            disabled={bulkProcessing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg transition-all"
            style={{
              background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
              color: 'white',
              opacity: bulkProcessing ? 0.6 : 1,
            }}
          >
            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
            Reject All
          </button>
          
          <button
            onClick={handleBulkMoveToComments}
            disabled={bulkProcessing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg transition-all"
            style={{
              background: 'var(--bg-tertiary)',
              color: 'var(--text-secondary)',
              border: '1px solid var(--border-default)',
              opacity: bulkProcessing ? 0.6 : 1,
            }}
          >
            Move to Comments
          </button>
          
          <button
            onClick={handleBulkArchive}
            disabled={bulkProcessing}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-lg transition-all"
            style={{
              background: 'var(--bg-tertiary)',
              color: 'var(--text-secondary)',
              border: '1px solid var(--border-default)',
              opacity: bulkProcessing ? 0.6 : 1,
            }}
          >
            Archive
          </button>
          
          <div className="w-px h-6" style={{ background: 'var(--border-default)' }} />
          
          <button
            onClick={clearSelection}
            className="p-1.5 rounded-lg transition-all"
            style={{ color: 'var(--text-muted)' }}
            title="Cancel selection"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      )}
      
      {/* Settings Modal */}
      <SettingsModal />
      
      {/* Accept with Instructions Modal */}
      <CustomInstructionsModal
        isOpen={acceptModalTask !== null}
        onClose={() => setAcceptModalTask(null)}
        onAccept={handleAcceptWithInstructions}
        taskId={acceptModalTask?.id || ''}
        prTitle={acceptModalTask?.pr_title || undefined}
      />
      
      {/* Conflict Warning Modal */}
      <ConflictWarningModal
        isOpen={conflictWarningTask !== null}
        onClose={() => setConflictWarningTask(null)}
        onAcceptAnyway={handleAcceptAfterWarning}
        prTitle={conflictWarningTask?.pr_title || undefined}
      />

      {/* Easter Egg: Flappy Kanbanminator Game */}
      {showGame && (
        <FlappyKanban onClose={() => setShowGame(false)} />
      )}
    </div>
  );
}
