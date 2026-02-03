import { useState, useEffect } from 'react';

interface CustomInstructionsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onAccept: (customInstructions?: string) => void;
  taskId: string;
  prTitle?: string;
}

const RECENT_INSTRUCTIONS_KEY = 'pr-kanban-recent-instructions';
const MAX_RECENT = 5;

export function CustomInstructionsModal({
  isOpen,
  onClose,
  onAccept,
  taskId,
  prTitle,
}: CustomInstructionsModalProps) {
  const [instructions, setInstructions] = useState('');
  const [recentInstructions, setRecentInstructions] = useState<string[]>([]);

  useEffect(() => {
    if (isOpen) {
      // Load recent instructions from localStorage
      const stored = localStorage.getItem(RECENT_INSTRUCTIONS_KEY);
      if (stored) {
        try {
          setRecentInstructions(JSON.parse(stored));
        } catch {
          setRecentInstructions([]);
        }
      }
      setInstructions('');
    }
  }, [isOpen]);

  const saveRecentInstruction = (text: string) => {
    if (!text.trim()) return;
    
    const updated = [text, ...recentInstructions.filter(i => i !== text)].slice(0, MAX_RECENT);
    setRecentInstructions(updated);
    localStorage.setItem(RECENT_INSTRUCTIONS_KEY, JSON.stringify(updated));
  };

  const handleAccept = () => {
    if (instructions.trim()) {
      saveRecentInstruction(instructions.trim());
    }
    onAccept(instructions.trim() || undefined);
    onClose();
  };

  const handleAcceptWithout = () => {
    onAccept(undefined);
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 flex items-center justify-center z-50 p-4"
      style={{ background: 'rgba(0, 0, 0, 0.8)', backdropFilter: 'blur(4px)' }}
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl overflow-hidden animate-fadeIn"
        style={{ 
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-default)',
          boxShadow: '0 24px 48px rgba(0, 0, 0, 0.4)'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div 
          className="flex items-center justify-between p-5"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div>
            <h2 className="text-lg font-semibold" style={{ color: 'var(--text-primary)' }}>
              Accept Task
            </h2>
            {prTitle && (
              <p className="text-xs mt-1 truncate max-w-md" style={{ color: 'var(--text-muted)' }}>
                {prTitle}
              </p>
            )}
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg hover:bg-white/5"
            style={{ color: 'var(--text-muted)' }}
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Content */}
        <div className="p-5 space-y-4">
          <div>
            <label className="block text-sm font-medium mb-2" style={{ color: 'var(--text-primary)' }}>
              Custom Instructions (optional)
            </label>
            <textarea
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="Add any specific instructions for the AI agent..."
              rows={4}
              className="w-full px-4 py-3 text-sm rounded-lg resize-none"
              style={{
                background: 'var(--bg-tertiary)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
            <p className="text-xs mt-1.5" style={{ color: 'var(--text-muted)' }}>
              These instructions will be included in the prompt sent to the AI agent.
            </p>
          </div>

          {/* Recent instructions */}
          {recentInstructions.length > 0 && (
            <div>
              <label className="block text-xs font-medium mb-2" style={{ color: 'var(--text-muted)' }}>
                Recent Instructions
              </label>
              <div className="space-y-1.5">
                {recentInstructions.map((text, index) => (
                  <button
                    key={index}
                    onClick={() => setInstructions(text)}
                    className="w-full text-left px-3 py-2 text-xs rounded-lg truncate hover:bg-white/5 transition-colors"
                    style={{ 
                      background: 'var(--bg-tertiary)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {text}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Actions */}
        <div 
          className="flex items-center gap-3 p-5"
          style={{ borderTop: '1px solid var(--border-subtle)' }}
        >
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm font-medium rounded-lg transition-all"
            style={{
              background: 'var(--bg-tertiary)',
              color: 'var(--text-secondary)',
              border: '1px solid var(--border-default)',
            }}
          >
            Cancel
          </button>
          <div className="flex-1" />
          <button
            onClick={handleAcceptWithout}
            className="px-4 py-2 text-sm font-medium rounded-lg transition-all"
            style={{
              background: 'var(--bg-tertiary)',
              color: '#34d399',
              border: '1px solid rgba(52, 211, 153, 0.3)',
            }}
          >
            Accept
          </button>
          <button
            onClick={handleAccept}
            disabled={!instructions.trim()}
            className="px-4 py-2 text-sm font-semibold rounded-lg transition-all"
            style={{
              background: instructions.trim() 
                ? 'linear-gradient(135deg, #10b981 0%, #059669 100%)'
                : 'var(--bg-elevated)',
              color: instructions.trim() ? 'white' : 'var(--text-muted)',
              opacity: instructions.trim() ? 1 : 0.5,
            }}
          >
            Accept with Instructions
          </button>
        </div>
      </div>
    </div>
  );
}
