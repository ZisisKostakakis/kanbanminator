import { useEffect, useState } from 'react';

interface ErrorMessage {
  id: string;
  type: 'error' | 'warning' | 'success' | 'info';
  message: string;
  action?: {
    label: string;
    onClick: () => void;
  };
  autoDismiss?: boolean;
  duration?: number; // in milliseconds
}

interface ErrorToastProps {
  errors: ErrorMessage[];
  onDismiss: (id: string) => void;
}

// Error message mapping for actionable text
export function getErrorInfo(errorKey: string): { message: string; type: ErrorMessage['type']; action?: string } {
  const errorMap: Record<string, { message: string; type: ErrorMessage['type']; action?: string }> = {
    'rate_limit': {
      message: 'Bitbucket rate limited - try again in 60 seconds',
      type: 'warning',
      action: 'Wait and retry',
    },
    'pr_merged': {
      message: 'PR was merged - task will be archived',
      type: 'info',
    },
    'network_error': {
      message: 'Connection lost - retrying...',
      type: 'warning',
    },
    'auth_error': {
      message: 'Authentication failed - check your credentials',
      type: 'error',
    },
    'conflict_error': {
      message: 'Merge conflicts detected - resolve in Bitbucket first',
      type: 'warning',
    },
    'sync_failed': {
      message: 'Sync failed - check Bitbucket connection',
      type: 'error',
      action: 'Retry',
    },
    'accept_failed': {
      message: 'Failed to accept task - try again',
      type: 'error',
      action: 'Retry',
    },
    'reject_failed': {
      message: 'Failed to reject task - try again',
      type: 'error',
      action: 'Retry',
    },
    'approve_failed': {
      message: 'Failed to approve - check branch status',
      type: 'error',
    },
    'timeout': {
      message: 'Request timed out - try again',
      type: 'warning',
      action: 'Retry',
    },
  };

  return errorMap[errorKey] || { message: errorKey, type: 'error' };
}

export function ErrorToast({ errors, onDismiss }: ErrorToastProps) {
  return (
    <div className="fixed bottom-24 right-6 z-40 flex flex-col gap-2 max-w-sm">
      {errors.map((error) => (
        <Toast key={error.id} error={error} onDismiss={() => onDismiss(error.id)} />
      ))}
    </div>
  );
}

function Toast({ error, onDismiss }: { error: ErrorMessage; onDismiss: () => void }) {
  const [progress, setProgress] = useState(100);

  useEffect(() => {
    if (!error.autoDismiss) return;
    
    const duration = error.duration || 5000;
    const interval = 50;
    const decrement = (100 / duration) * interval;
    
    const timer = setInterval(() => {
      setProgress((prev) => {
        if (prev <= 0) {
          clearInterval(timer);
          onDismiss();
          return 0;
        }
        return prev - decrement;
      });
    }, interval);
    
    return () => clearInterval(timer);
  }, [error.autoDismiss, error.duration, onDismiss]);

  const colorMap = {
    error: {
      bg: 'rgba(239, 68, 68, 0.15)',
      border: 'rgba(239, 68, 68, 0.3)',
      text: '#f87171',
      icon: (
        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      ),
    },
    warning: {
      bg: 'rgba(251, 191, 36, 0.15)',
      border: 'rgba(251, 191, 36, 0.3)',
      text: '#fbbf24',
      icon: (
        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
        </svg>
      ),
    },
    success: {
      bg: 'rgba(16, 185, 129, 0.15)',
      border: 'rgba(16, 185, 129, 0.3)',
      text: '#34d399',
      icon: (
        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
        </svg>
      ),
    },
    info: {
      bg: 'rgba(59, 130, 246, 0.15)',
      border: 'rgba(59, 130, 246, 0.3)',
      text: '#60a5fa',
      icon: (
        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
      ),
    },
  };

  const colors = colorMap[error.type];

  return (
    <div 
      className="relative rounded-xl overflow-hidden animate-fadeIn"
      style={{ 
        background: 'var(--bg-secondary)',
        border: `1px solid ${colors.border}`,
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.3)',
      }}
    >
      <div className="flex items-start gap-3 p-4">
        <div style={{ color: colors.text }}>{colors.icon}</div>
        <div className="flex-1 min-w-0">
          <p className="text-sm" style={{ color: 'var(--text-primary)' }}>
            {error.message}
          </p>
          {error.action && (
            <button
              onClick={error.action.onClick}
              className="text-xs mt-1 font-medium hover:underline"
              style={{ color: colors.text }}
            >
              {error.action.label}
            </button>
          )}
        </div>
        <button
          onClick={onDismiss}
          className="p-1 rounded hover:bg-white/5 flex-shrink-0"
          style={{ color: 'var(--text-muted)' }}
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
      
      {/* Auto-dismiss progress bar */}
      {error.autoDismiss && (
        <div 
          className="h-0.5"
          style={{ 
            background: colors.bg,
          }}
        >
          <div 
            className="h-full transition-all duration-100"
            style={{ 
              width: `${progress}%`,
              background: colors.text,
            }}
          />
        </div>
      )}
    </div>
  );
}
