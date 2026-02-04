import { useState, useEffect } from 'react';
import { fetchPRCommits, squashRebasePR } from '../api';
import type { Commit, PullRequest, RebaseResult } from '../types';

interface SquashModalProps {
  pr: PullRequest;
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (result: RebaseResult) => void;
  onError: (error: string) => void;
}

export function SquashModal({ pr, isOpen, onClose, onSuccess, onError }: SquashModalProps) {
  const [commits, setCommits] = useState<Commit[]>([]);
  const [loading, setLoading] = useState(true);
  const [squashing, setSquashing] = useState(false);
  const [squashMessage, setSquashMessage] = useState('');

  useEffect(() => {
    if (isOpen) {
      loadCommits();
    }
  }, [isOpen, pr.id]);

  const loadCommits = async () => {
    try {
      setLoading(true);
      const data = await fetchPRCommits(pr.repo_slug, pr.id);
      setCommits(data);
      
      // Generate default squash message from commit messages
      if (data.length > 0) {
        const messages = data.map(c => `- ${c.message}`).join('\n');
        setSquashMessage(`${pr.title}\n\n${messages}`);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to load commits');
    } finally {
      setLoading(false);
    }
  };

  const handleSquash = async () => {
    if (!squashMessage.trim()) {
      onError('Please enter a commit message');
      return;
    }

    try {
      setSquashing(true);
      const result = await squashRebasePR(pr.repo_slug, pr.id, squashMessage.trim());
      if (result.success) {
        onSuccess(result);
        onClose();
      } else {
        onError(result.error || result.message);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to squash commits');
    } finally {
      setSquashing(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div 
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
      />
      
      {/* Modal */}
      <div className="relative bg-[var(--bg-secondary)] rounded-xl border border-[var(--border-subtle)] shadow-2xl w-full max-w-2xl max-h-[80vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)]">
          <div>
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">Squash Commits</h2>
            <p className="text-sm text-[var(--text-muted)]">
              {pr.repo_slug} #{pr.id} - {pr.source_branch}
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg hover:bg-[var(--bg-primary)] text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-auto p-4 space-y-4">
          {loading ? (
            <div className="flex items-center justify-center py-8">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-500"></div>
            </div>
          ) : (
            <>
              {/* Commits to squash */}
              <div>
                <h3 className="text-sm font-medium text-[var(--text-primary)] mb-2">
                  Commits to squash ({commits.length})
                </h3>
                <div className="bg-[var(--bg-primary)] rounded-lg border border-[var(--border-subtle)] divide-y divide-[var(--border-subtle)] max-h-48 overflow-auto">
                  {commits.length === 0 ? (
                    <div className="p-4 text-center text-[var(--text-muted)]">
                      No commits found
                    </div>
                  ) : (
                    commits.map((commit) => (
                      <div key={commit.hash} className="p-3">
                        <div className="flex items-start gap-3">
                          <code className="text-xs font-mono text-blue-400 bg-blue-500/10 px-1.5 py-0.5 rounded">
                            {commit.hash}
                          </code>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm text-[var(--text-primary)] truncate">
                              {commit.message}
                            </p>
                            <p className="text-xs text-[var(--text-muted)] mt-0.5">
                              {commit.author} - {new Date(commit.date).toLocaleDateString()}
                            </p>
                          </div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Squash message */}
              <div>
                <label className="block text-sm font-medium text-[var(--text-primary)] mb-2">
                  New commit message
                </label>
                <textarea
                  value={squashMessage}
                  onChange={(e) => setSquashMessage(e.target.value)}
                  rows={6}
                  className="w-full px-3 py-2 bg-[var(--bg-primary)] border border-[var(--border-subtle)] rounded-lg text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none focus:ring-2 focus:ring-blue-500/50 font-mono text-sm"
                  placeholder="Enter the commit message for the squashed commit..."
                />
              </div>

              {/* Preview */}
              <div className="bg-yellow-500/10 border border-yellow-500/30 rounded-lg p-3">
                <div className="flex items-start gap-2">
                  <svg className="w-5 h-5 text-yellow-500 flex-shrink-0 mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <div className="text-sm text-yellow-400">
                    <p className="font-medium">This will:</p>
                    <ul className="list-disc list-inside mt-1 space-y-0.5 text-yellow-400/80">
                      <li>Squash {commits.length} commits into a single commit</li>
                      <li>Rebase onto {pr.destination_branch}</li>
                      <li>Force push to {pr.source_branch}</li>
                    </ul>
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-3 p-4" style={{ borderTop: '1px solid var(--border-subtle)' }}>
          <button
            onClick={onClose}
            disabled={squashing}
            className="px-4 py-2 text-sm font-semibold rounded-lg transition-all disabled:opacity-50"
            style={{
              background: 'rgba(255, 255, 255, 0.06)',
              color: 'var(--text-secondary)',
              border: '1px solid rgba(255, 255, 255, 0.1)',
            }}
            onMouseEnter={(e) => {
              if (!squashing) {
                e.currentTarget.style.background = 'rgba(255, 255, 255, 0.12)';
                e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.2)';
                e.currentTarget.style.color = 'var(--text-primary)';
              }
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)';
              e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.1)';
              e.currentTarget.style.color = 'var(--text-secondary)';
            }}
          >
            Cancel
          </button>
          <button
            onClick={handleSquash}
            disabled={squashing || loading || commits.length === 0}
            className="px-4 py-2 text-sm font-semibold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
            style={{
              background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
              color: 'white',
              boxShadow: '0 2px 8px rgba(245, 158, 11, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
            }}
            onMouseEnter={(e) => {
              if (!squashing && !loading && commits.length > 0) {
                e.currentTarget.style.background = 'linear-gradient(135deg, #fbbf24 0%, #f59e0b 100%)';
                e.currentTarget.style.boxShadow = '0 4px 16px rgba(245, 158, 11, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)';
              e.currentTarget.style.boxShadow = '0 2px 8px rgba(245, 158, 11, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
              e.currentTarget.style.transform = 'translateY(0)';
            }}
          >
            {squashing ? (
              <>
                <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                </svg>
                Squashing...
              </>
            ) : (
              <>
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 11H5m14 0a2 2 0 012 2v6a2 2 0 01-2 2H5a2 2 0 01-2-2v-6a2 2 0 012-2m14 0V9a2 2 0 00-2-2M5 11V9a2 2 0 012-2m0 0V5a2 2 0 012-2h6a2 2 0 012 2v2M7 7h10" />
                </svg>
                Squash & Rebase
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
