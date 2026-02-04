import { useState, useEffect } from 'react';
import { getConflictState, resolveConflicts, abortRebase } from '../api';
import type { ConflictState, ConflictFile } from '../types';

interface ConflictEditorProps {
  repoSlug: string;
  prId: number;
  isOpen: boolean;
  onClose: () => void;
  onResolved: () => void;
  onError: (error: string) => void;
}

type ResolutionMode = 'ours' | 'theirs' | 'manual';

interface FileResolution {
  path: string;
  mode: ResolutionMode;
  content: string;
}

export function ConflictEditor({
  repoSlug,
  prId,
  isOpen,
  onClose,
  onResolved,
  onError,
}: ConflictEditorProps) {
  const [conflictState, setConflictState] = useState<ConflictState | null>(null);
  const [loading, setLoading] = useState(true);
  const [resolving, setResolving] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [currentFileIndex, setCurrentFileIndex] = useState(0);
  const [resolutions, setResolutions] = useState<Map<string, FileResolution>>(new Map());

  useEffect(() => {
    if (isOpen) {
      loadConflictState();
    }
  }, [isOpen, repoSlug, prId]);

  const loadConflictState = async () => {
    try {
      setLoading(true);
      const state = await getConflictState(repoSlug, prId);
      setConflictState(state);
      
      // Initialize resolutions
      const initialResolutions = new Map<string, FileResolution>();
      for (const file of state.files) {
        initialResolutions.set(file.path, {
          path: file.path,
          mode: 'manual',
          content: file.ours, // Default to ours
        });
      }
      setResolutions(initialResolutions);
      setCurrentFileIndex(0);
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to load conflict state');
    } finally {
      setLoading(false);
    }
  };

  const currentFile = conflictState?.files[currentFileIndex];
  const currentResolution = currentFile ? resolutions.get(currentFile.path) : null;

  const handleModeChange = (mode: ResolutionMode) => {
    if (!currentFile) return;
    
    const newResolutions = new Map(resolutions);
    const content = mode === 'ours' 
      ? currentFile.ours 
      : mode === 'theirs' 
        ? currentFile.theirs 
        : resolutions.get(currentFile.path)?.content || currentFile.ours;
    
    newResolutions.set(currentFile.path, {
      path: currentFile.path,
      mode,
      content,
    });
    setResolutions(newResolutions);
  };

  const handleContentChange = (content: string) => {
    if (!currentFile) return;
    
    const newResolutions = new Map(resolutions);
    newResolutions.set(currentFile.path, {
      path: currentFile.path,
      mode: 'manual',
      content,
    });
    setResolutions(newResolutions);
  };

  const handleResolve = async () => {
    try {
      setResolving(true);
      
      const resolutionList = Array.from(resolutions.values()).map(r => ({
        path: r.path,
        content: r.content,
      }));
      
      const result = await resolveConflicts(repoSlug, prId, resolutionList);
      
      if (result.success) {
        onResolved();
        onClose();
      } else if (result.conflicts) {
        // More conflicts to resolve
        setConflictState({
          ...result.conflicts,
          pr_id: prId,
          repo_slug: repoSlug,
        });
        
        // Reset resolutions for new conflicts
        const newResolutions = new Map<string, FileResolution>();
        for (const file of result.conflicts.files) {
          newResolutions.set(file.path, {
            path: file.path,
            mode: 'manual',
            content: file.ours,
          });
        }
        setResolutions(newResolutions);
        setCurrentFileIndex(0);
      } else {
        onError(result.error || 'Failed to resolve conflicts');
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to resolve conflicts');
    } finally {
      setResolving(false);
    }
  };

  const handleAbort = async () => {
    try {
      setAborting(true);
      await abortRebase(repoSlug, prId);
      onClose();
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to abort rebase');
    } finally {
      setAborting(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" />
      
      {/* Modal */}
      <div className="relative bg-[var(--bg-secondary)] rounded-xl border border-[var(--border-subtle)] shadow-2xl w-[95vw] h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)]">
          <div>
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">
              Resolve Merge Conflicts
            </h2>
            <p className="text-sm text-[var(--text-muted)]">
              {repoSlug} #{prId} - {conflictState?.files.length || 0} files with conflicts
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              onClick={handleAbort}
              disabled={aborting || resolving}
              className="px-4 py-2 text-sm font-semibold rounded-lg transition-all disabled:opacity-50"
              style={{
                background: 'linear-gradient(135deg, rgba(239, 68, 68, 0.2) 0%, rgba(220, 38, 38, 0.2) 100%)',
                color: '#f87171',
                border: '1px solid rgba(239, 68, 68, 0.3)',
              }}
              onMouseEnter={(e) => {
                if (!aborting && !resolving) {
                  e.currentTarget.style.background = 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)';
                  e.currentTarget.style.color = 'white';
                  e.currentTarget.style.borderColor = 'transparent';
                  e.currentTarget.style.boxShadow = '0 4px 16px rgba(239, 68, 68, 0.4)';
                  e.currentTarget.style.transform = 'translateY(-1px)';
                }
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = 'linear-gradient(135deg, rgba(239, 68, 68, 0.2) 0%, rgba(220, 38, 38, 0.2) 100%)';
                e.currentTarget.style.color = '#f87171';
                e.currentTarget.style.borderColor = 'rgba(239, 68, 68, 0.3)';
                e.currentTarget.style.boxShadow = 'none';
                e.currentTarget.style.transform = 'translateY(0)';
              }}
            >
              {aborting ? 'Aborting...' : 'Abort Rebase'}
            </button>
            <button
              onClick={onClose}
              className="p-2 rounded-lg hover:bg-[var(--bg-primary)] text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
            >
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>

        {loading ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500"></div>
          </div>
        ) : !conflictState?.in_progress || conflictState.files.length === 0 ? (
          <div className="flex-1 flex items-center justify-center">
            <div className="text-center">
              <svg className="w-16 h-16 mx-auto text-green-500 mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
              <h3 className="text-lg font-medium text-[var(--text-primary)]">No Conflicts</h3>
              <p className="text-[var(--text-muted)]">There are no merge conflicts to resolve.</p>
            </div>
          </div>
        ) : (
          <>
            {/* File tabs */}
            <div className="flex items-center gap-2 px-4 py-2 bg-[var(--bg-primary)] border-b border-[var(--border-subtle)] overflow-x-auto">
              {conflictState.files.map((file, index) => {
                const resolution = resolutions.get(file.path);
                const isResolved = resolution?.mode !== 'manual' || resolution?.content !== file.ours;
                
                return (
                  <button
                    key={file.path}
                    onClick={() => setCurrentFileIndex(index)}
                    className={`flex items-center gap-2 px-3 py-1.5 text-xs font-medium rounded-lg whitespace-nowrap transition-colors ${
                      index === currentFileIndex
                        ? 'bg-blue-500/20 text-blue-400 border border-blue-500/30'
                        : 'bg-[var(--bg-secondary)] text-[var(--text-muted)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)]'
                    }`}
                  >
                    {isResolved && (
                      <svg className="w-3 h-3 text-green-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                      </svg>
                    )}
                    {file.path.split('/').pop()}
                  </button>
                );
              })}
            </div>

            {/* Resolution mode buttons */}
            <div className="flex items-center gap-4 px-4 py-3 bg-[var(--bg-primary)] border-b border-[var(--border-subtle)]">
              <span className="text-sm text-[var(--text-muted)]">Resolution:</span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => handleModeChange('ours')}
                  className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                    currentResolution?.mode === 'ours'
                      ? 'bg-green-500/20 text-green-400 border border-green-500/30'
                      : 'bg-[var(--bg-secondary)] text-[var(--text-muted)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)]'
                  }`}
                >
                  Accept Ours (Current)
                </button>
                <button
                  onClick={() => handleModeChange('theirs')}
                  className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                    currentResolution?.mode === 'theirs'
                      ? 'bg-blue-500/20 text-blue-400 border border-blue-500/30'
                      : 'bg-[var(--bg-secondary)] text-[var(--text-muted)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)]'
                  }`}
                >
                  Accept Theirs (Incoming)
                </button>
                <button
                  onClick={() => handleModeChange('manual')}
                  className={`px-3 py-1.5 text-xs font-medium rounded transition-colors ${
                    currentResolution?.mode === 'manual'
                      ? 'bg-purple-500/20 text-purple-400 border border-purple-500/30'
                      : 'bg-[var(--bg-secondary)] text-[var(--text-muted)] hover:text-[var(--text-primary)] border border-[var(--border-subtle)]'
                  }`}
                >
                  Manual Edit
                </button>
              </div>
              <span className="text-xs text-[var(--text-muted)] ml-auto">
                File {currentFileIndex + 1} of {conflictState.files.length}
              </span>
            </div>

            {/* Three-way merge view */}
            <div className="flex-1 grid grid-cols-3 gap-0 overflow-hidden">
              {/* Ours (Current) */}
              <div className="flex flex-col border-r border-[var(--border-subtle)]">
                <div className="px-3 py-2 bg-green-500/10 border-b border-[var(--border-subtle)]">
                  <h4 className="text-xs font-semibold text-green-400 uppercase">
                    Ours (Current Branch)
                  </h4>
                </div>
                <pre className="flex-1 p-3 overflow-auto text-xs font-mono text-[var(--text-primary)] bg-[var(--bg-primary)]">
                  {currentFile?.ours || 'No content'}
                </pre>
              </div>

              {/* Resolved (Editable) */}
              <div className="flex flex-col">
                <div className="px-3 py-2 bg-purple-500/10 border-b border-[var(--border-subtle)]">
                  <h4 className="text-xs font-semibold text-purple-400 uppercase">
                    Resolved (Edit Below)
                  </h4>
                </div>
                <textarea
                  value={currentResolution?.content || ''}
                  onChange={(e) => handleContentChange(e.target.value)}
                  className="flex-1 p-3 text-xs font-mono text-[var(--text-primary)] bg-[var(--bg-primary)] border-0 resize-none focus:outline-none focus:ring-2 focus:ring-purple-500/50"
                  spellCheck={false}
                />
              </div>

              {/* Theirs (Incoming) */}
              <div className="flex flex-col border-l border-[var(--border-subtle)]">
                <div className="px-3 py-2 bg-blue-500/10 border-b border-[var(--border-subtle)]">
                  <h4 className="text-xs font-semibold text-blue-400 uppercase">
                    Theirs (Incoming)
                  </h4>
                </div>
                <pre className="flex-1 p-3 overflow-auto text-xs font-mono text-[var(--text-primary)] bg-[var(--bg-primary)]">
                  {currentFile?.theirs || 'No content'}
                </pre>
              </div>
            </div>

            {/* Footer */}
            <div className="flex items-center justify-between p-4" style={{ borderTop: '1px solid var(--border-subtle)' }}>
              <div className="flex items-center gap-4">
                <button
                  onClick={() => setCurrentFileIndex(Math.max(0, currentFileIndex - 1))}
                  disabled={currentFileIndex === 0}
                  className="px-3 py-1.5 text-sm font-semibold rounded-lg transition-all disabled:opacity-50"
                  style={{
                    background: 'rgba(255, 255, 255, 0.06)',
                    color: 'var(--text-secondary)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                  }}
                  onMouseEnter={(e) => {
                    if (currentFileIndex !== 0) {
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
                  Previous File
                </button>
                <button
                  onClick={() => setCurrentFileIndex(Math.min(conflictState.files.length - 1, currentFileIndex + 1))}
                  disabled={currentFileIndex === conflictState.files.length - 1}
                  className="px-3 py-1.5 text-sm font-semibold rounded-lg transition-all disabled:opacity-50"
                  style={{
                    background: 'rgba(255, 255, 255, 0.06)',
                    color: 'var(--text-secondary)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                  }}
                  onMouseEnter={(e) => {
                    if (currentFileIndex !== conflictState.files.length - 1) {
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
                  Next File
                </button>
              </div>
              
              <button
                onClick={handleResolve}
                disabled={resolving}
                className="px-6 py-2 text-sm font-semibold rounded-lg transition-all disabled:opacity-50 flex items-center gap-2"
                style={{
                  background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                  color: 'white',
                  boxShadow: '0 2px 8px rgba(16, 185, 129, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
                }}
                onMouseEnter={(e) => {
                  if (!resolving) {
                    e.currentTarget.style.background = 'linear-gradient(135deg, #34d399 0%, #10b981 100%)';
                    e.currentTarget.style.boxShadow = '0 4px 16px rgba(16, 185, 129, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                    e.currentTarget.style.transform = 'translateY(-1px)';
                  }
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = 'linear-gradient(135deg, #10b981 0%, #059669 100%)';
                  e.currentTarget.style.boxShadow = '0 2px 8px rgba(16, 185, 129, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
                  e.currentTarget.style.transform = 'translateY(0)';
                }}
              >
                {resolving ? (
                  <>
                    <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24">
                      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                      <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                    </svg>
                    Resolving...
                  </>
                ) : (
                  <>
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    </svg>
                    Apply Resolutions & Continue
                  </>
                )}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
