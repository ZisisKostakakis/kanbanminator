interface ConflictWarningModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAcceptAnyway: () => void;
  prTitle?: string;
}

export function ConflictWarningModal({
  isOpen,
  onClose,
  onAcceptAnyway,
  prTitle,
}: ConflictWarningModalProps) {
  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 flex items-center justify-center z-50 p-4"
      style={{ background: 'rgba(0, 0, 0, 0.8)', backdropFilter: 'blur(4px)' }}
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl overflow-hidden animate-fadeIn"
        style={{ 
          background: 'var(--bg-secondary)',
          border: '1px solid rgba(251, 191, 36, 0.3)',
          boxShadow: '0 24px 48px rgba(0, 0, 0, 0.4), 0 0 40px rgba(251, 191, 36, 0.1)'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header with warning icon */}
        <div 
          className="flex items-center gap-3 p-5"
          style={{ 
            background: 'rgba(251, 191, 36, 0.1)',
            borderBottom: '1px solid rgba(251, 191, 36, 0.2)' 
          }}
        >
          <div 
            className="w-12 h-12 rounded-full flex items-center justify-center flex-shrink-0"
            style={{ 
              background: 'rgba(251, 191, 36, 0.2)',
              boxShadow: '0 0 20px rgba(251, 191, 36, 0.3)',
            }}
          >
            <svg 
              className="w-6 h-6" 
              style={{ color: '#fcd34d' }}
              fill="none" 
              viewBox="0 0 24 24" 
              stroke="currentColor"
            >
              <path 
                strokeLinecap="round" 
                strokeLinejoin="round" 
                strokeWidth={2} 
                d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" 
              />
            </svg>
          </div>
          <div>
            <h2 className="text-lg font-semibold" style={{ color: '#fcd34d' }}>
              Merge Conflicts Detected
            </h2>
            {prTitle && (
              <p className="text-xs mt-0.5 truncate" style={{ color: 'var(--text-muted)' }}>
                {prTitle}
              </p>
            )}
          </div>
        </div>

        {/* Content */}
        <div className="p-5">
          <p className="text-sm mb-4" style={{ color: 'var(--text-secondary)' }}>
            This pull request has merge conflicts that need to be resolved before the AI agent 
            can make changes. The fix may not apply correctly.
          </p>
          
          <div 
            className="rounded-lg p-3 text-sm"
            style={{ 
              background: 'var(--bg-tertiary)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
          >
            <strong style={{ color: 'var(--text-primary)' }}>Recommended actions:</strong>
            <ul className="list-disc list-inside mt-2 space-y-1">
              <li>Resolve merge conflicts in Bitbucket first</li>
              <li>Update the PR branch with the latest changes</li>
              <li>Then retry accepting the task</li>
            </ul>
          </div>
        </div>

        {/* Actions */}
        <div 
          className="flex items-center gap-3 p-5"
          style={{ borderTop: '1px solid var(--border-subtle)' }}
        >
          <button
            onClick={onClose}
            className="flex-1 py-2.5 text-sm font-semibold rounded-lg transition-all"
            style={{
              background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
              color: 'white',
            }}
          >
            Cancel
          </button>
          <button
            onClick={onAcceptAnyway}
            className="flex-1 py-2.5 text-sm font-medium rounded-lg transition-all"
            style={{
              background: 'rgba(251, 191, 36, 0.15)',
              color: '#fcd34d',
              border: '1px solid rgba(251, 191, 36, 0.3)',
            }}
          >
            Accept Anyway
          </button>
        </div>
      </div>
    </div>
  );
}
