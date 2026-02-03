import { useEffect, useCallback } from 'react';
import { useApp } from '../context/AppContext';
import type { Task, TasksByColumn, ColumnKey } from '../types';

interface KeyboardShortcutsOptions {
  tasks: TasksByColumn;
  selectedTask: Task | null;
  onSync: () => void;
  onCloseModal: () => void;
  onAccept: (taskId: string) => void;
  onReject: (taskId: string) => void;
  onApprove: (taskId: string) => void;
  onSendBack: (taskId: string) => void;
  onViewDetails: (task: Task) => void;
  onClearSelection: () => void;
  onUndo?: () => void;
}

const COLUMN_ORDER: ColumnKey[] = ['comments', 'todo', 'in_progress', 'review', 'done'];

export function useKeyboardShortcuts({
  tasks,
  selectedTask,
  onSync,
  onCloseModal,
  onAccept,
  onReject,
  onApprove,
  onSendBack,
  onViewDetails,
  onClearSelection,
  onUndo,
}: KeyboardShortcutsOptions) {
  const { 
    focusedTaskId, 
    setFocusedTaskId,
    selectionMode,
    setSelectionMode,
    toggleTaskSelection,
    setSettingsOpen,
  } = useApp();

  // Get all tasks in order for navigation
  const getAllTasksFlat = useCallback((): Task[] => {
    const allTasks: Task[] = [];
    for (const col of COLUMN_ORDER) {
      allTasks.push(...(tasks[col] || []));
    }
    return allTasks;
  }, [tasks]);

  // Find the focused task
  const getFocusedTask = useCallback((): Task | null => {
    if (!focusedTaskId) return null;
    const allTasks = getAllTasksFlat();
    return allTasks.find(t => t.id === focusedTaskId) || null;
  }, [focusedTaskId, getAllTasksFlat]);

  // Navigate to next/previous task
  const navigateTask = useCallback((direction: 'next' | 'prev') => {
    const allTasks = getAllTasksFlat();
    if (allTasks.length === 0) return;

    if (!focusedTaskId) {
      // Focus first task
      setFocusedTaskId(allTasks[0].id);
      return;
    }

    const currentIndex = allTasks.findIndex(t => t.id === focusedTaskId);
    if (currentIndex === -1) {
      setFocusedTaskId(allTasks[0].id);
      return;
    }

    let newIndex: number;
    if (direction === 'next') {
      newIndex = currentIndex + 1 >= allTasks.length ? 0 : currentIndex + 1;
    } else {
      newIndex = currentIndex - 1 < 0 ? allTasks.length - 1 : currentIndex - 1;
    }

    setFocusedTaskId(allTasks[newIndex].id);
  }, [focusedTaskId, getAllTasksFlat, setFocusedTaskId]);

  // Handle keyboard events
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't trigger shortcuts when typing in inputs
      const target = e.target as HTMLElement;
      if (
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable
      ) {
        // Allow Escape to work even in inputs
        if (e.key !== 'Escape') {
          return;
        }
      }

      // Modal is open - only allow Escape
      if (selectedTask) {
        if (e.key === 'Escape') {
          e.preventDefault();
          onCloseModal();
        }
        return;
      }

      // Handle Ctrl+Z for undo
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        onUndo?.();
        return;
      }

      switch (e.key.toLowerCase()) {
        case 'escape':
          e.preventDefault();
          if (selectionMode) {
            onClearSelection();
          } else if (focusedTaskId) {
            setFocusedTaskId(null);
          }
          break;

        case 'a':
          if (!e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            const task = getFocusedTask();
            if (task && task.status === 'todo') {
              onAccept(task.id);
            }
          }
          break;

        case 'r':
          if (!e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            const task = getFocusedTask();
            if (task && task.status === 'todo') {
              onReject(task.id);
            }
          }
          break;

        case 'p':
          if (!e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            const task = getFocusedTask();
            if (task && task.status === 'review') {
              onApprove(task.id);
            }
          }
          break;

        case 'b':
          if (!e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            const task = getFocusedTask();
            if (task && task.status === 'review') {
              onSendBack(task.id);
            }
          }
          break;

        case 'enter':
          e.preventDefault();
          const task = getFocusedTask();
          if (task) {
            onViewDetails(task);
          }
          break;

        case 'arrowleft':
        case 'arrowup':
          e.preventDefault();
          navigateTask('prev');
          break;

        case 'arrowright':
        case 'arrowdown':
          e.preventDefault();
          navigateTask('next');
          break;

        case ' ':
          // Space to toggle selection in selection mode
          if (selectionMode && focusedTaskId) {
            e.preventDefault();
            toggleTaskSelection(focusedTaskId);
          }
          break;

        case 'x':
          // Toggle selection mode
          if (!e.metaKey && !e.ctrlKey) {
            e.preventDefault();
            setSelectionMode(!selectionMode);
          }
          break;

        case ',':
          // Open settings
          e.preventDefault();
          setSettingsOpen(true);
          break;

        case '?':
          // Show shortcuts help (could open a modal)
          e.preventDefault();
          // TODO: Show shortcuts help modal
          console.log('Keyboard shortcuts:', {
            'A': 'Accept focused task',
            'R': 'Reject focused task',
            'P': 'Approve focused task (in review)',
            'B': 'Send back focused task (in review)',
            'Enter': 'View details',
            'Arrow keys': 'Navigate tasks',
            'X': 'Toggle selection mode',
            'Space': 'Toggle selection (in selection mode)',
            ',': 'Open settings',
            'Ctrl+Z': 'Undo last action',
            'Esc': 'Close modal / Clear selection',
          });
          break;
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    selectedTask,
    focusedTaskId,
    selectionMode,
    getFocusedTask,
    navigateTask,
    onSync,
    onCloseModal,
    onAccept,
    onReject,
    onApprove,
    onSendBack,
    onViewDetails,
    onClearSelection,
    onUndo,
    setFocusedTaskId,
    setSelectionMode,
    toggleTaskSelection,
    setSettingsOpen,
  ]);

  return {
    focusedTaskId,
    setFocusedTaskId,
  };
}
