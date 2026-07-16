import { createContext, useContext, useState, useCallback, type ReactNode } from 'react';
import { undoTask } from '../api';

interface UndoAction {
  id: string;
  taskId: string;
  description: string;
  timestamp: number;
}

interface UndoRedoContextType {
  history: UndoAction[];
  canUndo: boolean;
  lastAction: UndoAction | null;
  recordAction: (taskId: string, description: string) => void;
  undo: () => Promise<void>;
  clearHistory: () => void;
  showUndoToast: boolean;
  dismissUndoToast: () => void;
}

const UndoRedoContext = createContext<UndoRedoContextType | undefined>(undefined);

const MAX_HISTORY = 20;

export function UndoRedoProvider({ children }: { children: ReactNode }) {
  const [history, setHistory] = useState<UndoAction[]>([]);
  const [showUndoToast, setShowUndoToast] = useState(false);
  const [lastUndoneAction, setLastUndoneAction] = useState<UndoAction | null>(null);

  const recordAction = useCallback((taskId: string, description: string) => {
    const action: UndoAction = {
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      taskId,
      description,
      timestamp: Date.now(),
    };
    
    setHistory(prev => {
      const newHistory = [action, ...prev].slice(0, MAX_HISTORY);
      return newHistory;
    });
  }, []);

  const undo = useCallback(async () => {
    if (history.length === 0) return;

    const lastAction = history[0];
    
    try {
      await undoTask(lastAction.taskId);
      setLastUndoneAction(lastAction);
      setHistory(prev => prev.slice(1));
      setShowUndoToast(true);
      
      // Auto-dismiss toast after 3 seconds
      setTimeout(() => {
        setShowUndoToast(false);
      }, 3000);
    } catch (error) {
      console.error('Failed to undo action:', error);
    }
  }, [history]);

  const clearHistory = useCallback(() => {
    setHistory([]);
  }, []);

  const dismissUndoToast = useCallback(() => {
    setShowUndoToast(false);
  }, []);

  return (
    <UndoRedoContext.Provider
      value={{
        history,
        canUndo: history.length > 0,
        lastAction: history[0] || null,
        recordAction,
        undo,
        clearHistory,
        showUndoToast,
        dismissUndoToast,
      }}
    >
      {children}
      
      {/* Undo Toast */}
      {showUndoToast && lastUndoneAction && (
        <div 
          className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 animate-fadeIn"
          style={{
            background: 'linear-gradient(135deg, #1e293b 0%, #0f172a 100%)',
            border: '1px solid rgba(59, 130, 246, 0.3)',
            borderRadius: '12px',
            padding: '12px 20px',
            boxShadow: '0 8px 32px rgba(0, 0, 0, 0.4)',
          }}
        >
          <div className="flex items-center gap-3">
            <svg className="w-5 h-5 text-blue-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6" />
            </svg>
            <span className="text-sm text-gray-200">
              Undone: {lastUndoneAction.description}
            </span>
            <button
              onClick={dismissUndoToast}
              className="ml-2 p-1 rounded hover:bg-white/10 text-gray-400"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>
      )}
    </UndoRedoContext.Provider>
  );
}

export function useUndoRedo() {
  const context = useContext(UndoRedoContext);
  if (context === undefined) {
    throw new Error('useUndoRedo must be used within an UndoRedoProvider');
  }
  return context;
}
