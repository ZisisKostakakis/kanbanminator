import { useState, useEffect, useRef } from 'react';
import type { Task, AgentLogEntry } from '../types';
import { getBitbucketPrUrl, getBitbucketCommentUrl } from '../types';
import { ConversationThread } from './ConversationThread';
import { DiffViewer } from './DiffViewer';
import { cancelTask, editProposedChanges, postCustomReply } from '../api';

interface TaskDetailModalProps {
  task: Task | null;
  onClose: () => void;
  onAccept: (taskId: string) => void;
  onReject: (taskId: string) => void;
  onApprove: (taskId: string, commitMessage?: string) => Promise<void>;
  onSendBack: (taskId: string) => void;
  onTaskUpdated?: () => void;
  agentLogs?: AgentLogEntry[];
  onClearLogs?: (taskId: string) => void;
}

export function TaskDetailModal({
  task,
  onClose,
  onAccept,
  onReject,
  onApprove,
  onSendBack,
  onTaskUpdated,
  agentLogs = [],
  onClearLogs,
}: TaskDetailModalProps) {
  const [showPrompt, setShowPrompt] = useState(false);
  const [editingDraft, setEditingDraft] = useState(false);
  const [draftMessage, setDraftMessage] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [elapsedTime, setElapsedTime] = useState(0);
  const [logsExpanded, setLogsExpanded] = useState(true);
  const [showCustomReply, setShowCustomReply] = useState(false);
  const [customReplyMessage, setCustomReplyMessage] = useState('');
  const [sendingReply, setSendingReply] = useState(false);
  const [approving, setApproving] = useState(false);
  const logContainerRef = useRef<HTMLDivElement>(null);

  // Track elapsed time for in-progress tasks
  useEffect(() => {
    if (task?.status === 'in_progress' && task.updated_at) {
      const startTime = new Date(task.updated_at).getTime();
      // Set initial elapsed time immediately
      setElapsedTime(Math.floor((Date.now() - startTime) / 1000));
      const interval = setInterval(() => {
        setElapsedTime(Math.floor((Date.now() - startTime) / 1000));
      }, 1000);
      return () => clearInterval(interval);
    } else {
      // Reset elapsed time when not in progress
      setElapsedTime(0);
    }
  }, [task?.status, task?.updated_at]);

  // Auto-scroll logs to bottom when new logs arrive
  useEffect(() => {
    if (logContainerRef.current && logsExpanded) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [agentLogs, logsExpanded]);

  // Reset edit state when task changes
  useEffect(() => {
    if (task?.proposed_changes?.draft_message) {
      setDraftMessage(task.proposed_changes.draft_message);
    }
    setEditingDraft(false);
    setShowPrompt(false);
    setCommitMessage('');
    setShowCustomReply(false);
    setCustomReplyMessage('');
    setApproving(false);
  }, [task?.id, task?.proposed_changes?.draft_message]);

  if (!task) return null;

  const formatElapsedTime = (seconds: number): string => {
    if (seconds < 60) return `${seconds}s`;
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}m ${secs}s`;
  };

  const handleCancel = async () => {
    setCancelling(true);
    try {
      await cancelTask(task.id);
      onTaskUpdated?.();
      onClose();
    } catch (e) {
      console.error('Failed to cancel task:', e);
    } finally {
      setCancelling(false);
    }
  };

  const handleSaveDraft = async () => {
    if (!task.proposed_changes) return;
    setSaving(true);
    try {
      await editProposedChanges(task.id, {
        ...task.proposed_changes,
        draft_message: draftMessage,
      });
      setEditingDraft(false);
      onTaskUpdated?.();
    } catch (e) {
      console.error('Failed to save draft:', e);
    } finally {
      setSaving(false);
    }
  };

  const handleSendCustomReply = async () => {
    if (!customReplyMessage.trim()) return;
    setSendingReply(true);
    try {
      await postCustomReply(task.id, customReplyMessage.trim());
      setCustomReplyMessage('');
      setShowCustomReply(false);
      onTaskUpdated?.();
    } catch (e) {
      console.error('Failed to send custom reply:', e);
    } finally {
      setSendingReply(false);
    }
  };

  const handleApproveAndPush = async () => {
    setApproving(true);
    try {
      await onApprove(task.id, commitMessage || undefined);
      onClose();
    } catch (e) {
      console.error('Failed to approve task:', e);
    } finally {
      setApproving(false);
    }
  };

  const progress = task.proposed_changes?.progress ?? 0;
  const stage = task.proposed_changes?.stage ?? 'processing';

  const stageLabels: Record<string, string> = {
    switching_branch: 'Switching branch...',
    analyzing_context: 'Analyzing context...',
    generating_fix: 'Generating fix...',
    applying_changes: 'Applying changes...',
    completed: 'Completed',
    processing: 'Processing...',
  };

  return (
    <div
      className="fixed inset-0 flex items-center justify-center z-50 p-4"
      style={{ background: 'rgba(0, 0, 0, 0.8)', backdropFilter: 'blur(4px)' }}
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl max-h-[90vh] overflow-hidden flex flex-col rounded-2xl animate-fadeIn"
        style={{ 
          background: 'var(--bg-secondary)',
          border: '1px solid var(--border-default)',
          boxShadow: '0 24px 48px rgba(0, 0, 0, 0.4)'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div 
          className="flex items-start justify-between p-5"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2 mb-2">
              <a
                href={getBitbucketPrUrl(task)}
                target="_blank"
                rel="noopener noreferrer"
                className="tag hover:text-blue-400"
              >
                {task.repo_slug}
              </a>
              <a
                href={getBitbucketPrUrl(task)}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs hover:text-blue-400"
                style={{ color: 'var(--text-muted)' }}
              >
                PR #{task.pr_id}
              </a>
              <span style={{ color: 'var(--text-muted)' }}>·</span>
              <a
                href={getBitbucketCommentUrl(task)}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs hover:text-blue-400 flex items-center gap-1"
                style={{ color: 'var(--text-muted)' }}
              >
                Comment #{task.comment_id}
                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                </svg>
              </a>
            </div>
            <h2 className="text-lg font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
              {task.pr_title || 'PR Comment'}
            </h2>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg hover:bg-white/5 ml-4"
            style={{ color: 'var(--text-muted)' }}
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {/* File location and code context */}
          {task.file_path && (
            <div 
              className="rounded-xl p-4"
              style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}
            >
              <div className="text-xs mb-2 flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                </svg>
                Code Location
              </div>
              <code className="text-sm text-blue-400 font-mono">
                {task.file_path}
                {task.line_number && <span style={{ color: 'var(--text-muted)' }}>:{task.line_number}</span>}
              </code>
              
              {/* Code context snippet */}
              {task.code_context && (
                <div className="mt-3">
                  <div 
                    className="text-xs mb-1.5 flex items-center gap-1.5" 
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 20l4-16m4 4l4 4-4 4M6 16l-4-4 4-4" />
                    </svg>
                    Code Context
                  </div>
                  <pre 
                    className="rounded-lg p-3 text-xs font-mono overflow-x-auto"
                    style={{ 
                      background: 'var(--bg-elevated)', 
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    {task.code_context.split('\n').map((line, idx) => {
                      // Check if this is the highlighted line (starts with "→")
                      const isHighlighted = line.startsWith('→');
                      return (
                        <div 
                          key={idx}
                          className="leading-relaxed"
                          style={{
                            background: isHighlighted ? 'rgba(251, 191, 36, 0.15)' : undefined,
                            color: isHighlighted ? '#fbbf24' : undefined,
                            marginLeft: '-0.75rem',
                            marginRight: '-0.75rem',
                            paddingLeft: '0.75rem',
                            paddingRight: '0.75rem',
                          }}
                        >
                          {line}
                        </div>
                      );
                    })}
                  </pre>
                </div>
              )}
            </div>
          )}

          {/* Comment content */}
          <div 
            className="rounded-xl p-4"
            style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}
          >
            <div className="flex items-center gap-2 text-xs mb-3" style={{ color: 'var(--text-muted)' }}>
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
              </svg>
              <span>Conversation Thread</span>
            </div>
            {task.comment_content ? (
              <ConversationThread content={task.comment_content} fallbackAuthor={task.comment_author} />
            ) : (
              <p className="text-sm italic" style={{ color: 'var(--text-muted)' }}>
                No comments available
              </p>
            )}
          </div>

          {/* Enhanced progress display for in-progress tasks */}
          {task.status === 'in_progress' && (
            <div 
              className="rounded-xl p-4"
              style={{ background: 'rgba(245, 158, 11, 0.1)', border: '1px solid rgba(245, 158, 11, 0.2)' }}
            >
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2 text-sm font-medium" style={{ color: '#fbbf24' }}>
                  <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  {stageLabels[stage] || stage}
                </div>
                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  {formatElapsedTime(elapsedTime)}
                </span>
              </div>
              
              {/* Progress bar */}
              <div 
                className="h-2 rounded-full overflow-hidden mb-3"
                style={{ background: 'rgba(0, 0, 0, 0.2)' }}
              >
                <div 
                  className="h-full rounded-full transition-all duration-500"
                  style={{ 
                    width: `${progress}%`,
                    background: 'linear-gradient(90deg, #fbbf24 0%, #f59e0b 100%)',
                  }}
                />
              </div>
              
              <div className="flex items-center gap-2">
                <button
                  onClick={handleCancel}
                  disabled={cancelling}
                  className="text-xs px-3 py-1.5 rounded-lg transition-all"
                  style={{
                    background: 'rgba(239, 68, 68, 0.15)',
                    color: '#f87171',
                    border: '1px solid rgba(239, 68, 68, 0.2)',
                    opacity: cancelling ? 0.5 : 1,
                  }}
                >
                  {cancelling ? 'Cancelling...' : 'Cancel'}
                </button>
                
                <button
                onClick={() => setLogsExpanded(!logsExpanded)}
                className="text-xs px-3 py-1.5 rounded-lg transition-all flex items-center gap-1.5"
                style={{
                  background: 'rgba(59, 130, 246, 0.15)',
                  color: '#60a5fa',
                  border: '1px solid rgba(59, 130, 246, 0.2)',
                }}
              >
                <svg 
                  className={`w-3 h-3 transition-transform ${logsExpanded ? 'rotate-180' : ''}`} 
                  fill="none" 
                  viewBox="0 0 24 24" 
                  stroke="currentColor"
                >
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                </svg>
                {logsExpanded ? 'Hide Output' : 'Show Output'}
                {agentLogs.length > 0 && (
                  <span 
                    className="px-1.5 py-0.5 rounded text-xs"
                    style={{ background: 'rgba(59, 130, 246, 0.2)' }}
                  >
                    {agentLogs.length}
                  </span>
                )}
              </button>
              </div>
              
              {/* Agent logs viewer - always show when expanded during processing */}
              {logsExpanded && (
                <div className="mt-3">
                  <div 
                    className="text-xs mb-2 flex items-center gap-1.5" 
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                    </svg>
                    <span>Agent Output</span>
                  </div>
                  <div 
                    ref={logContainerRef}
                    className="rounded-lg overflow-hidden font-mono text-xs"
                    style={{ 
                      background: 'rgba(0, 0, 0, 0.4)',
                      border: '1px solid rgba(0, 0, 0, 0.3)',
                      maxHeight: '200px',
                      overflowY: 'auto',
                    }}
                  >
                    <div className="p-3 space-y-0.5">
                      {agentLogs.length === 0 ? (
                        <div 
                          className="leading-relaxed flex items-center gap-2"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <svg className="w-3 h-3 animate-pulse" fill="currentColor" viewBox="0 0 8 8">
                            <circle cx="4" cy="4" r="3" />
                          </svg>
                          Waiting for agent output...
                        </div>
                      ) : (
                        agentLogs.map((log, index) => (
                          <div 
                            key={index}
                            className="leading-relaxed"
                            style={{ 
                              color: log.stream_type === 'stderr' ? '#f87171' : '#a5b4c6',
                              wordBreak: 'break-word',
                            }}
                          >
                            {log.stream_type === 'stderr' && (
                              <span style={{ color: '#ef4444', marginRight: '4px' }}>!</span>
                            )}
                            {log.line}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Proposed changes */}
          {task.proposed_changes && task.status !== 'in_progress' && (
            <div 
              className="rounded-xl p-4"
              style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}
            >
              <div className="text-xs mb-3 flex items-center justify-between">
                <div className="flex items-center gap-1.5" style={{ color: 'var(--text-muted)' }}>
                  {task.action_type === 'accept' ? (
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    </svg>
                  ) : (
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                    </svg>
                  )}
                  {task.action_type === 'accept' ? 'Proposed Fix' : 'Rejection Draft'}
                </div>
                
                {/* Edit button for rejection drafts */}
                {task.action_type === 'reject' && task.proposed_changes.draft_message && !editingDraft && (
                  <button
                    onClick={() => setEditingDraft(true)}
                    className="text-xs px-2 py-1 rounded hover:bg-white/5"
                    style={{ color: '#60a5fa' }}
                  >
                    Edit
                  </button>
                )}
              </div>
              
              {task.proposed_changes.error && (
                <div 
                  className="rounded-lg p-3 mb-3 text-sm"
                  style={{ background: 'rgba(239, 68, 68, 0.1)', color: '#f87171' }}
                >
                  Error: {task.proposed_changes.error}
                </div>
              )}

              {task.proposed_changes.message && (
                <p className="text-sm mb-3" style={{ color: 'var(--text-secondary)' }}>
                  {task.proposed_changes.message}
                </p>
              )}

              {/* Editable rejection draft */}
              {task.proposed_changes.draft_message && (
                editingDraft ? (
                  <div className="space-y-2">
                    <textarea
                      value={draftMessage}
                      onChange={(e) => setDraftMessage(e.target.value)}
                      rows={5}
                      className="w-full px-3 py-2 text-sm rounded-lg resize-none"
                      style={{
                        background: 'var(--bg-elevated)',
                        border: '1px solid var(--border-default)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <div className="flex gap-2">
                      <button
                        onClick={handleSaveDraft}
                        disabled={saving}
                        className="px-3 py-1.5 text-xs font-medium rounded-lg"
                        style={{
                          background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
                          color: 'white',
                          opacity: saving ? 0.5 : 1,
                        }}
                      >
                        {saving ? 'Saving...' : 'Save'}
                      </button>
                      <button
                        onClick={() => {
                          setEditingDraft(false);
                          setDraftMessage(task.proposed_changes?.draft_message || '');
                        }}
                        className="px-3 py-1.5 text-xs rounded-lg"
                        style={{
                          background: 'var(--bg-elevated)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                ) : (
                  <div 
                    className="rounded-lg p-3 text-sm whitespace-pre-wrap"
                    style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)' }}
                  >
                    {task.proposed_changes.draft_message}
                  </div>
                )
              )}

              {/* Instructions */}
              {task.proposed_changes.instructions && (
                <pre 
                  className="rounded-lg p-3 text-xs overflow-x-auto whitespace-pre-wrap font-mono mt-3"
                  style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
                >
                  {task.proposed_changes.instructions}
                </pre>
              )}

              {/* Diff with syntax highlighting */}
              {task.proposed_changes.diff && (
                <div className="mt-3">
                  <DiffViewer diff={task.proposed_changes.diff} />
                </div>
              )}

              {/* View Prompt section */}
              {task.proposed_changes.prompt && (
                <div className="mt-3">
                  <button
                    onClick={() => setShowPrompt(!showPrompt)}
                    className="flex items-center gap-2 text-xs px-3 py-1.5 rounded-lg w-full justify-between"
                    style={{
                      background: 'var(--bg-elevated)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    <span>View Agent Prompt</span>
                    <svg 
                      className={`w-3 h-3 transition-transform ${showPrompt ? 'rotate-180' : ''}`}
                      fill="none" 
                      viewBox="0 0 24 24" 
                      stroke="currentColor"
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                    </svg>
                  </button>
                  {showPrompt && (
                    <div className="mt-2 relative">
                      <pre 
                        className="rounded-lg p-3 text-xs overflow-x-auto whitespace-pre-wrap font-mono max-h-64 overflow-y-auto"
                        style={{ background: 'var(--bg-elevated)', color: 'var(--text-secondary)' }}
                      >
                        {task.proposed_changes.prompt}
                      </pre>
                      <button
                        onClick={() => navigator.clipboard.writeText(task.proposed_changes?.prompt || '')}
                        className="absolute top-2 right-2 p-1.5 rounded hover:bg-white/5"
                        style={{ color: 'var(--text-muted)' }}
                        title="Copy to clipboard"
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
                        </svg>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Agent logs for completed tasks (review/done) */}
          {task.status !== 'in_progress' && agentLogs.length > 0 && (
            <div 
              className="rounded-xl p-4"
              style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}
            >
              <button
                onClick={() => setLogsExpanded(!logsExpanded)}
                className="w-full flex items-center justify-between text-xs font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                <div className="flex items-center gap-1.5">
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                  </svg>
                  <span>Agent Execution Log</span>
                  <span 
                    className="px-1.5 py-0.5 rounded text-xs"
                    style={{ background: 'rgba(59, 130, 246, 0.15)', color: '#60a5fa' }}
                  >
                    {agentLogs.length}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  {onClearLogs && (
                    <span
                      onClick={(e) => {
                        e.stopPropagation();
                        onClearLogs(task.id);
                      }}
                      className="text-xs px-2 py-0.5 rounded hover:bg-white/10 cursor-pointer"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      Clear
                    </span>
                  )}
                  <svg 
                    className={`w-3 h-3 transition-transform ${logsExpanded ? 'rotate-180' : ''}`}
                    fill="none" 
                    viewBox="0 0 24 24" 
                    stroke="currentColor"
                  >
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
                  </svg>
                </div>
              </button>
              
              {logsExpanded && (
                <div 
                  ref={logContainerRef}
                  className="mt-3 rounded-lg overflow-hidden font-mono text-xs"
                  style={{ 
                    background: 'rgba(0, 0, 0, 0.4)',
                    border: '1px solid rgba(0, 0, 0, 0.3)',
                    maxHeight: '200px',
                    overflowY: 'auto',
                  }}
                >
                  <div className="p-3 space-y-0.5">
                    {agentLogs.map((log, index) => (
                      <div 
                        key={index}
                        className="leading-relaxed"
                        style={{ 
                          color: log.stream_type === 'stderr' ? '#f87171' : '#a5b4c6',
                          wordBreak: 'break-word',
                        }}
                      >
                        {log.stream_type === 'stderr' && (
                          <span style={{ color: '#ef4444', marginRight: '4px' }}>!</span>
                        )}
                        {log.line}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Commit message input for review status */}
          {task.status === 'review' && task.action_type === 'accept' && (
            <div 
              className="rounded-xl p-4"
              style={{ background: 'var(--bg-tertiary)', border: '1px solid var(--border-subtle)' }}
            >
              <label className="block text-xs mb-2" style={{ color: 'var(--text-muted)' }}>
                Commit Message (optional)
              </label>
              <input
                type="text"
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                placeholder="Auto-generated if empty"
                className="w-full px-3 py-2 text-sm rounded-lg"
                style={{
                  background: 'var(--bg-elevated)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>
          )}

          {/* Commit info */}
          {task.commit_hash && (
            <div 
              className="rounded-xl p-4"
              style={{ background: 'rgba(16, 185, 129, 0.1)', border: '1px solid rgba(16, 185, 129, 0.2)' }}
            >
              <div className="text-xs mb-1 flex items-center gap-1.5" style={{ color: '#34d399' }}>
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                Committed
              </div>
              <code className="text-sm font-mono" style={{ color: '#6ee7b7' }}>{task.commit_hash}</code>
            </div>
          )}
        </div>

        {/* Footer actions */}
        <div 
          className="p-5 space-y-3"
          style={{ borderTop: '1px solid var(--border-subtle)' }}
        >
          {/* Custom reply section for todo and comments */}
          {(task.status === 'todo' || task.status === 'comments') && (
            <div className="space-y-2">
              {showCustomReply ? (
                <div className="space-y-2">
                  <textarea
                    value={customReplyMessage}
                    onChange={(e) => setCustomReplyMessage(e.target.value)}
                    placeholder="Type your reply..."
                    rows={3}
                    className="w-full px-3 py-2 text-sm rounded-lg resize-none"
                    style={{
                      background: 'var(--bg-elevated)',
                      border: '1px solid var(--border-default)',
                      color: 'var(--text-primary)',
                    }}
                    autoFocus
                  />
                  <div className="flex gap-2">
                    <button
                      onClick={handleSendCustomReply}
                      disabled={sendingReply || !customReplyMessage.trim()}
                      className="flex-1 inline-flex items-center justify-center gap-2 py-2 px-4 font-medium rounded-lg transition-all text-sm"
                      style={{
                        background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
                        color: 'white',
                        opacity: sendingReply || !customReplyMessage.trim() ? 0.5 : 1,
                        boxShadow: '0 2px 8px rgba(99, 102, 241, 0.3)',
                      }}
                    >
                      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8" />
                      </svg>
                      {sendingReply ? 'Sending...' : 'Send Reply'}
                    </button>
                    <button
                      onClick={() => {
                        setShowCustomReply(false);
                        setCustomReplyMessage('');
                      }}
                      className="px-4 py-2 text-sm rounded-lg"
                      style={{
                        background: 'var(--bg-elevated)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  onClick={() => setShowCustomReply(true)}
                  className="w-full inline-flex items-center justify-center gap-2 py-2 px-4 font-medium rounded-lg transition-all text-sm"
                  style={{
                    background: 'rgba(99, 102, 241, 0.1)',
                    color: '#818cf8',
                    border: '1px solid rgba(99, 102, 241, 0.2)',
                  }}
                >
                  <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6" />
                  </svg>
                  Reply to Comment
                </button>
              )}
            </div>
          )}

          {/* Main action buttons */}
          <div className="flex gap-3">
          {task.status === 'todo' && (
            <>
              <button
                onClick={() => {
                  onAccept(task.id);
                  onClose();
                }}
                className="flex-1 inline-flex items-center justify-center gap-2 py-2.5 px-4 font-semibold rounded-lg transition-all"
                style={{
                  background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                  color: 'white',
                  boxShadow: '0 2px 12px rgba(16, 185, 129, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
                }}
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                Accept & Fix
              </button>
              <button
                onClick={() => {
                  onReject(task.id);
                  onClose();
                }}
                className="flex-1 inline-flex items-center justify-center gap-2 py-2.5 px-4 font-semibold rounded-lg transition-all"
                style={{
                  background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
                  color: 'white',
                  boxShadow: '0 2px 12px rgba(239, 68, 68, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
                }}
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
                Reject
              </button>
            </>
          )}

          {task.status === 'in_progress' && (
            <div 
              className="flex-1 text-center py-3 rounded-lg flex items-center justify-center gap-2"
              style={{ background: 'rgba(245, 158, 11, 0.1)', color: '#fbbf24' }}
            >
              <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
              </svg>
              Agent is processing...
            </div>
          )}

          {task.status === 'review' && (
            <>
              <button
                onClick={handleApproveAndPush}
                disabled={approving}
                className="flex-1 inline-flex items-center justify-center gap-2 py-2.5 px-4 font-semibold rounded-lg transition-all"
                style={{
                  background: approving 
                    ? 'rgba(59, 130, 246, 0.3)' 
                    : 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
                  color: 'white',
                  boxShadow: approving 
                    ? 'none' 
                    : '0 2px 12px rgba(59, 130, 246, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
                  cursor: approving ? 'not-allowed' : 'pointer',
                }}
              >
                {approving ? (
                  <>
                    <svg className="w-4 h-4 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                    </svg>
                    Pushing...
                  </>
                ) : (
                  <>
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    Approve & Push
                  </>
                )}
              </button>
              <button
                onClick={() => {
                  onSendBack(task.id);
                  onClose();
                }}
                disabled={approving}
                className="flex-1 inline-flex items-center justify-center gap-2 py-2.5 px-4 font-semibold rounded-lg transition-all"
                style={{
                  background: 'rgba(255, 255, 255, 0.06)',
                  color: 'var(--text-secondary)',
                  border: '1px solid rgba(255, 255, 255, 0.1)',
                  opacity: approving ? 0.5 : 1,
                  cursor: approving ? 'not-allowed' : 'pointer',
                }}
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 15l-3-3m0 0l3-3m-3 3h8M3 12a9 9 0 1118 0 9 9 0 01-18 0z" />
                </svg>
                Send Back
              </button>
            </>
          )}

          {task.status === 'done' && (
            <div 
              className="flex-1 text-center py-3 rounded-lg flex items-center justify-center gap-2"
              style={{ background: 'rgba(16, 185, 129, 0.1)', color: '#34d399' }}
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
              </svg>
              Task completed
            </div>
          )}

          {task.status === 'comments' && !showCustomReply && (
            <div 
              className="flex-1 text-center py-3 rounded-lg flex items-center justify-center gap-2"
              style={{ background: 'rgba(139, 92, 246, 0.1)', color: '#a78bfa' }}
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
              </svg>
              Reply-only comment
            </div>
          )}
          </div>
        </div>
      </div>
    </div>
  );
}
