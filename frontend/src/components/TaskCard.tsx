import { useMemo, useState } from 'react';
import { Draggable } from '@hello-pangea/dnd';
import { useSwipeable } from 'react-swipeable';
import type { Task, Build, BuildState, PRMetadata, QuickReply } from '../types';
import { getBitbucketPrUrl, getBitbucketCommentUrl } from '../types';

// Format date as relative time (e.g., "2h ago", "3d ago")
function formatRelativeTime(dateString: string | null): string {
  if (!dateString) return '';
  
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSecs = Math.floor(diffMs / 1000);
  const diffMins = Math.floor(diffSecs / 60);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);
  const diffWeeks = Math.floor(diffDays / 7);
  
  if (diffSecs < 60) return 'just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  if (diffWeeks < 4) return `${diffWeeks}w ago`;
  
  // For older dates, show the actual date
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// Extract a clean preview from conversation content
function getConversationPreview(content: string | null): { author: string; preview: string; replyCount: number } {
  if (!content) {
    return { author: '', preview: 'No comment content', replyCount: 0 };
  }

  // Count replies
  const replyMatches = content.match(/\*\*[^*]+\*\*\s*\(Reply\):/gi) || [];
  const replyCount = replyMatches.length;

  // Extract first author and their comment
  const firstCommentMatch = content.match(/\*\*([^*]+)\*\*\s*\(Comment\):\s*/i);
  
  if (firstCommentMatch) {
    const author = firstCommentMatch[1].trim();
    const afterHeader = content.slice(content.indexOf(firstCommentMatch[0]) + firstCommentMatch[0].length);
    
    // Get content until the separator or next message
    const separatorIndex = afterHeader.indexOf('---');
    const rawPreview = separatorIndex > -1 
      ? afterHeader.slice(0, separatorIndex).trim()
      : afterHeader.trim();
    
    // Clean up the preview - remove markdown formatting
    const cleanPreview = rawPreview
      .replace(/\*\*([^*]+)\*\*/g, '$1')  // Remove bold
      .replace(/`([^`]+)`/g, '$1')         // Remove inline code
      .replace(/\n+/g, ' ')                 // Replace newlines with space
      .replace(/\s+/g, ' ')                 // Collapse whitespace
      .trim();
    
    return { author, preview: cleanPreview, replyCount };
  }

  // Fallback: just clean up the raw content
  const cleanContent = content
    .replace(/\*\*([^*]+)\*\*\s*\((Comment|Reply)\):\s*/gi, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/---/g, '')
    .replace(/\n+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return { author: '', preview: cleanContent, replyCount };
}

interface TaskCardProps {
  task: Task;
  index: number;
  builds: Build[];
  metadata?: PRMetadata;
  metadataLoading?: boolean;
  quickReplies?: QuickReply[];
  onAccept: (taskId: string) => void;
  onReject: (taskId: string) => void;
  onApprove: (taskId: string) => void;
  onSendBack: (taskId: string) => void;
  onMoveToComments: (taskId: string) => void;
  onMoveToTodo: (taskId: string) => void;
  onViewDetails: (task: Task) => void;
  onRetry: (taskId: string) => void;
  onQuickReply?: (taskId: string, replyId: string) => void;
  onIgnore?: (taskId: string) => void;
  selectionMode: boolean;
  isSelected: boolean;
  onToggleSelection: (taskId: string) => void;
  isFocused: boolean;
}

const buildStateConfig: Record<BuildState, { bg: string; text: string; icon: string }> = {
  SUCCESSFUL: { bg: 'linear-gradient(135deg, rgba(16, 185, 129, 0.25) 0%, rgba(5, 150, 105, 0.25) 100%)', text: '#34d399', icon: '✓' },
  FAILED: { bg: 'linear-gradient(135deg, rgba(239, 68, 68, 0.25) 0%, rgba(220, 38, 38, 0.25) 100%)', text: '#f87171', icon: '✗' },
  INPROGRESS: { bg: 'linear-gradient(135deg, rgba(245, 158, 11, 0.25) 0%, rgba(217, 119, 6, 0.25) 100%)', text: '#fbbf24', icon: '◌' },
  STOPPED: { bg: 'linear-gradient(135deg, rgba(100, 116, 139, 0.2) 0%, rgba(71, 85, 105, 0.2) 100%)', text: '#94a3b8', icon: '■' },
};

export function TaskCard({
  task,
  index,
  builds,
  metadata,
  metadataLoading = false,
  quickReplies = [],
  onAccept,
  onReject,
  onApprove,
  onSendBack,
  onMoveToComments,
  onMoveToTodo,
  onViewDetails,
  onRetry,
  onQuickReply,
  onIgnore,
  selectionMode,
  isSelected,
  onToggleSelection,
  isFocused,
}: TaskCardProps) {
  const isInline = task.file_path != null;
  const hasConflicts = metadata?.has_conflicts ?? false;
  const isChained = metadata?.is_chained ?? false;
  const chainPosition = metadata?.chain_position ?? 1;
  const chainTotal = metadata?.chain_total ?? 1;
  
  const conversationPreview = useMemo(
    () => getConversationPreview(task.comment_content),
    [task.comment_content]
  );
  
  const hasError = task.proposed_changes?.error != null;
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [showSwipeIndicator, setShowSwipeIndicator] = useState<'left' | 'right' | null>(null);
  
  const handleCardClick = () => {
    if (selectionMode) {
      onToggleSelection(task.id);
    } else {
      onViewDetails(task);
    }
  };

  // Swipe handlers for mobile
  const swipeHandlers = useSwipeable({
    onSwiping: (e) => {
      // Only allow swipes on todo tasks
      if (task.status !== 'todo') return;
      
      const offset = e.deltaX;
      setSwipeOffset(offset);
      
      if (offset > 50) {
        setShowSwipeIndicator('right'); // Accept
      } else if (offset < -50) {
        setShowSwipeIndicator('left'); // Reject
      } else {
        setShowSwipeIndicator(null);
      }
    },
    onSwipedRight: () => {
      if (task.status === 'todo' && swipeOffset > 80) {
        onAccept(task.id);
      }
      setSwipeOffset(0);
      setShowSwipeIndicator(null);
    },
    onSwipedLeft: () => {
      if (task.status === 'todo' && swipeOffset < -80) {
        onReject(task.id);
      }
      setSwipeOffset(0);
      setShowSwipeIndicator(null);
    },
    onTouchEndOrOnMouseUp: () => {
      setSwipeOffset(0);
      setShowSwipeIndicator(null);
    },
    trackMouse: false,
    trackTouch: true,
  });

  return (
    <Draggable draggableId={task.id} index={index} isDragDisabled={selectionMode || Math.abs(swipeOffset) > 10}>
      {(provided, snapshot) => (
        <div
          {...provided.draggableProps}
          {...provided.dragHandleProps}
          {...swipeHandlers}
          ref={(el: HTMLDivElement | null) => {
            provided.innerRef(el);
            swipeHandlers.ref(el);
          }}
          className="rounded-lg p-4 cursor-pointer card-hover animate-fadeIn relative overflow-hidden touch-action-pan-y"
          style={{
            background: 'var(--bg-tertiary)',
            border: snapshot.isDragging 
              ? '1px solid rgba(59, 130, 246, 0.5)' 
              : isFocused
              ? '1px solid rgba(59, 130, 246, 0.5)'
              : isSelected
              ? '1px solid rgba(139, 92, 246, 0.5)'
              : '1px solid var(--border-subtle)',
            boxShadow: snapshot.isDragging 
              ? '0 8px 32px rgba(0, 0, 0, 0.3), 0 0 0 1px rgba(59, 130, 246, 0.2)' 
              : isFocused
              ? '0 0 0 2px rgba(59, 130, 246, 0.4), 0 4px 12px rgba(59, 130, 246, 0.15)'
              : isSelected
              ? '0 0 0 2px rgba(139, 92, 246, 0.3)'
              : 'none',
            transform: `translateX(${swipeOffset * 0.3}px)`,
            ...provided.draggableProps.style,
          }}
          onClick={handleCardClick}
        >
          {/* Loading overlay */}
          {metadataLoading && (
            <div 
              className="absolute inset-0 flex items-center justify-center pointer-events-none z-5"
              style={{
                background: 'rgba(17, 24, 39, 0.6)',
                backdropFilter: 'blur(1px)',
              }}
            >
              <div className="flex items-center gap-2">
                <div 
                  className="w-5 h-5 border-2 rounded-full animate-spin"
                  style={{
                    borderColor: 'rgba(59, 130, 246, 0.2)',
                    borderTopColor: '#3b82f6',
                  }}
                />
                <span className="text-xs font-medium" style={{ color: '#60a5fa' }}>
                  Loading...
                </span>
              </div>
            </div>
          )}
          
          {/* Swipe indicators */}
          {task.status === 'todo' && showSwipeIndicator === 'right' && (
            <div 
              className="absolute inset-0 flex items-center justify-center pointer-events-none z-10"
              style={{
                background: 'linear-gradient(90deg, transparent, rgba(16, 185, 129, 0.3))',
              }}
            >
              <div 
                className="flex items-center gap-2 px-4 py-2 rounded-full"
                style={{ background: 'rgba(16, 185, 129, 0.8)', color: 'white' }}
              >
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                Accept
              </div>
            </div>
          )}
          {task.status === 'todo' && showSwipeIndicator === 'left' && (
            <div 
              className="absolute inset-0 flex items-center justify-center pointer-events-none z-10"
              style={{
                background: 'linear-gradient(-90deg, transparent, rgba(239, 68, 68, 0.3))',
              }}
            >
              <div 
                className="flex items-center gap-2 px-4 py-2 rounded-full"
                style={{ background: 'rgba(239, 68, 68, 0.8)', color: 'white' }}
              >
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
                Reject
              </div>
            </div>
          )}
          
          {/* Header */}
          <div className="flex items-center justify-between mb-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center gap-2">
              {/* Selection checkbox */}
              {selectionMode && (
                <div 
                  className="flex-shrink-0"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleSelection(task.id);
                  }}
                >
                  <div 
                    className="w-5 h-5 rounded border-2 flex items-center justify-center transition-all cursor-pointer"
                    style={{
                      borderColor: isSelected ? '#a78bfa' : 'var(--border-default)',
                      background: isSelected ? 'rgba(139, 92, 246, 0.2)' : 'transparent',
                    }}
                  >
                    {isSelected && (
                      <svg className="w-3 h-3 text-purple-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                      </svg>
                    )}
                  </div>
                </div>
              )}
              <a
                href={getBitbucketPrUrl(task)}
                target="_blank"
                rel="noopener noreferrer"
                className="tag hover:text-blue-400"
              >
                {task.repo_slug}
              </a>
            </div>
            <div className="flex items-center gap-2">
              <a
                href={getBitbucketPrUrl(task)}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs hover:text-blue-400"
                style={{ color: 'var(--text-muted)' }}
                title="Open PR"
              >
                #{task.pr_id}
              </a>
              <a
                href={getBitbucketCommentUrl(task)}
                target="_blank"
                rel="noopener noreferrer"
                className="text-xs opacity-60 hover:opacity-100 hover:text-blue-400"
                title="Go to comment"
              >
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                </svg>
              </a>
              {/* Ignore button - only show for todo and comments status */}
              {onIgnore && (task.status === 'todo' || task.status === 'comments') && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onIgnore(task.id);
                  }}
                  className="text-xs opacity-40 hover:opacity-100 transition-opacity"
                  style={{ color: 'var(--text-muted)' }}
                  title="Ignore (hide from board)"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />
                  </svg>
                </button>
              )}
            </div>
          </div>

          {/* Status badges */}
          {!metadataLoading && (hasConflicts || isChained || builds.length > 0) && (
            <div className="flex items-center gap-1.5 mb-3 flex-wrap" onClick={(e) => e.stopPropagation()}>
              {hasConflicts && (
                <span 
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold"
                  style={{
                    background: 'linear-gradient(135deg, rgba(251, 191, 36, 0.3) 0%, rgba(245, 158, 11, 0.3) 100%)',
                    color: '#fcd34d',
                    boxShadow: '0 0 12px rgba(251, 191, 36, 0.2)',
                    border: '1px solid rgba(251, 191, 36, 0.3)'
                  }}
                >
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                  </svg>
                  Conflicts
                </span>
              )}

              {isChained && (
                <span 
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold"
                  style={{
                    background: 'linear-gradient(135deg, rgba(168, 85, 247, 0.3) 0%, rgba(139, 92, 246, 0.3) 100%)',
                    color: '#c4b5fd',
                    boxShadow: '0 0 12px rgba(139, 92, 246, 0.2)',
                    border: '1px solid rgba(139, 92, 246, 0.3)'
                  }}
                  title={`Chain: ${chainPosition}/${chainTotal}`}
                >
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
                  </svg>
                  {chainPosition}/{chainTotal}
                </span>
              )}

              {builds.slice(0, 2).map((build) => {
                const config = buildStateConfig[build.state] || buildStateConfig.STOPPED;
                return (
                  <a
                    key={build.key}
                    href={build.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium hover:scale-105 transition-transform"
                    style={{ 
                      background: config.bg, 
                      color: config.text,
                      boxShadow: build.state === 'FAILED' ? '0 0 12px rgba(239, 68, 68, 0.25)' :
                                 build.state === 'SUCCESSFUL' ? '0 0 12px rgba(16, 185, 129, 0.2)' :
                                 build.state === 'INPROGRESS' ? '0 0 12px rgba(245, 158, 11, 0.2)' : 'none'
                    }}
                    title={`${build.name}: ${build.state}`}
                  >
                    <span className="text-[11px]">{config.icon}</span>
                    <span className="truncate max-w-[80px]">{build.name}</span>
                  </a>
                );
              })}
              {builds.length > 2 && (
                <span 
                  className="badge"
                  style={{ background: 'var(--bg-elevated)', color: 'var(--text-muted)' }}
                >
                  +{builds.length - 2}
                </span>
              )}
            </div>
          )}

          {/* PR Title */}
          {task.pr_title && (
            <h4 className="text-sm font-medium mb-2 line-clamp-1" style={{ color: 'var(--text-primary)' }}>
              {task.pr_title}
            </h4>
          )}

          {/* Comment preview */}
          <div className="mb-3">
            {/* Author and date row */}
            <div className="flex items-center gap-1.5 mb-1 flex-wrap">
              {/* Use task.comment_author as primary source, fall back to parsed author */}
              {(task.comment_author || conversationPreview.author) && (
                <span 
                  className="text-xs font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {task.comment_author || conversationPreview.author}
                </span>
              )}
              {/* Date */}
              {task.created_at && (
                <span 
                  className="text-xs flex items-center gap-1"
                  style={{ color: 'var(--text-muted)' }}
                  title={new Date(task.created_at).toLocaleString()}
                >
                  <span style={{ color: 'var(--text-muted)', opacity: 0.5 }}>·</span>
                  {formatRelativeTime(task.created_at)}
                </span>
              )}
              {conversationPreview.replyCount > 0 && (
                <span 
                  className="text-xs px-1.5 py-0.5 rounded"
                  style={{ 
                    background: 'rgba(59, 130, 246, 0.1)',
                    color: '#60a5fa'
                  }}
                >
                  +{conversationPreview.replyCount} {conversationPreview.replyCount === 1 ? 'reply' : 'replies'}
                </span>
              )}
            </div>
            <p className="text-sm line-clamp-2" style={{ color: 'var(--text-secondary)' }}>
              {conversationPreview.preview}
            </p>
          </div>

          {/* File location */}
          {isInline && (
            <div 
              className="text-xs mb-3 font-mono truncate flex items-center gap-1.5"
              style={{ color: 'var(--text-muted)' }}
            >
              <svg className="w-3.5 h-3.5 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
              <span className="truncate">{task.file_path}{task.line_number && `:${task.line_number}`}</span>
            </div>
          )}

          {/* Action type indicator */}
          {task.action_type && (
            <div className="flex items-center justify-end text-xs mb-3">
              <span className={`badge ${task.action_type === 'accept' ? 'badge-green' : 'badge-red'}`}>
                {task.action_type}
              </span>
            </div>
          )}

          {/* Action buttons */}
          <div className="flex gap-2" onClick={(e) => e.stopPropagation()}>
            {task.status === 'comments' && (
              <>
                <a
                  href={getBitbucketCommentUrl(task)}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1 text-center text-xs py-2 px-3 font-semibold rounded-lg transition-all"
                  style={{
                    background: 'linear-gradient(135deg, #64748b 0%, #475569 100%)',
                    color: 'white',
                    boxShadow: '0 2px 8px rgba(100, 116, 139, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
                    textDecoration: 'none',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = 'linear-gradient(135deg, #94a3b8 0%, #64748b 100%)';
                    e.currentTarget.style.boxShadow = '0 4px 16px rgba(100, 116, 139, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                    e.currentTarget.style.transform = 'translateY(-1px)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'linear-gradient(135deg, #64748b 0%, #475569 100%)';
                    e.currentTarget.style.boxShadow = '0 2px 8px rgba(100, 116, 139, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
                    e.currentTarget.style.transform = 'translateY(0)';
                  }}
                >
                  Reply
                </a>
                <button
                  onClick={() => onMoveToTodo(task.id)}
                  className="text-xs py-2 px-3 font-semibold rounded-lg transition-all"
                  style={{
                    background: 'rgba(255, 255, 255, 0.06)',
                    color: 'var(--text-secondary)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = 'rgba(59, 130, 246, 0.15)';
                    e.currentTarget.style.borderColor = 'rgba(59, 130, 246, 0.3)';
                    e.currentTarget.style.color = '#60a5fa';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)';
                    e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.1)';
                    e.currentTarget.style.color = 'var(--text-secondary)';
                  }}
                  title="Move to Todo column"
                >
                  To Todo
                </button>
              </>
            )}

            {task.status === 'todo' && hasError && (
              <>
                <div 
                  className="flex-1 text-center text-xs py-2 rounded-lg"
                  style={{ 
                    background: 'rgba(239, 68, 68, 0.1)',
                    color: '#f87171'
                  }}
                >
                  Failed
                </div>
                <button
                  onClick={() => onRetry(task.id)}
                  className="flex-1 text-xs py-2 px-3 font-semibold rounded-lg transition-all"
                  style={{
                    background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
                    color: 'white',
                    boxShadow: '0 2px 8px rgba(245, 158, 11, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = 'linear-gradient(135deg, #fbbf24 0%, #f59e0b 100%)';
                    e.currentTarget.style.boxShadow = '0 4px 16px rgba(245, 158, 11, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                    e.currentTarget.style.transform = 'translateY(-1px)';
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)';
                    e.currentTarget.style.boxShadow = '0 2px 8px rgba(245, 158, 11, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
                    e.currentTarget.style.transform = 'translateY(0)';
                  }}
                >
                  Retry
                </button>
              </>
            )}

            {task.status === 'todo' && !hasError && (
              <div className="flex flex-col gap-2 w-full">
                <div className="flex gap-2">
                  <button
                    onClick={() => onAccept(task.id)}
                    className="flex-1 text-xs py-2 px-3 font-semibold rounded-lg transition-all"
                    style={{
                      background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                      color: 'white',
                      boxShadow: '0 2px 8px rgba(16, 185, 129, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'linear-gradient(135deg, #34d399 0%, #10b981 100%)';
                      e.currentTarget.style.boxShadow = '0 4px 16px rgba(16, 185, 129, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                      e.currentTarget.style.transform = 'translateY(-1px)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'linear-gradient(135deg, #10b981 0%, #059669 100%)';
                      e.currentTarget.style.boxShadow = '0 2px 8px rgba(16, 185, 129, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
                      e.currentTarget.style.transform = 'translateY(0)';
                    }}
                  >
                    Accept
                  </button>
                  <button
                    onClick={() => onReject(task.id)}
                    className="flex-1 text-xs py-2 px-3 font-semibold rounded-lg transition-all"
                    style={{
                      background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
                      color: 'white',
                      boxShadow: '0 2px 8px rgba(239, 68, 68, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'linear-gradient(135deg, #f87171 0%, #ef4444 100%)';
                      e.currentTarget.style.boxShadow = '0 4px 16px rgba(239, 68, 68, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                      e.currentTarget.style.transform = 'translateY(-1px)';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)';
                      e.currentTarget.style.boxShadow = '0 2px 8px rgba(239, 68, 68, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
                      e.currentTarget.style.transform = 'translateY(0)';
                    }}
                  >
                    Reject
                  </button>
                  <button
                    onClick={() => onMoveToComments(task.id)}
                    className="text-xs py-2 px-2 rounded-lg transition-all"
                    style={{
                      background: 'rgba(255, 255, 255, 0.06)',
                      color: 'var(--text-muted)',
                      border: '1px solid rgba(255, 255, 255, 0.1)',
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.background = 'rgba(148, 163, 184, 0.15)';
                      e.currentTarget.style.borderColor = 'rgba(148, 163, 184, 0.3)';
                      e.currentTarget.style.color = '#94a3b8';
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)';
                      e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.1)';
                      e.currentTarget.style.color = 'var(--text-muted)';
                    }}
                    title="Move to Comments (reply-only)"
                  >
                    <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
                    </svg>
                  </button>
                </div>
                {/* Quick Reply buttons */}
                {quickReplies.length > 0 && onQuickReply && (
                  <div className="flex gap-1.5 flex-wrap">
                    {quickReplies.slice(0, 3).map((qr) => (
                      <button
                        key={qr.id}
                        onClick={() => onQuickReply(task.id, qr.id)}
                        className="text-xs py-1 px-2 rounded transition-all"
                        style={{
                          background: 'rgba(139, 92, 246, 0.1)',
                          color: '#a78bfa',
                          border: '1px solid rgba(139, 92, 246, 0.2)',
                        }}
                        onMouseEnter={(e) => {
                          e.currentTarget.style.background = 'rgba(139, 92, 246, 0.2)';
                          e.currentTarget.style.borderColor = 'rgba(139, 92, 246, 0.4)';
                        }}
                        onMouseLeave={(e) => {
                          e.currentTarget.style.background = 'rgba(139, 92, 246, 0.1)';
                          e.currentTarget.style.borderColor = 'rgba(139, 92, 246, 0.2)';
                        }}
                        title={qr.message}
                      >
                        {qr.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {task.status === 'in_progress' && (
              <div 
                className="flex-1 rounded-lg overflow-hidden cursor-pointer"
                style={{ 
                  background: 'rgba(245, 158, 11, 0.1)',
                  border: '1px solid rgba(245, 158, 11, 0.2)',
                }}
                onClick={() => onViewDetails(task)}
              >
                {/* Progress bar */}
                {task.proposed_changes?.progress !== undefined && (
                  <div 
                    className="h-0.5 transition-all duration-500"
                    style={{ 
                      width: `${task.proposed_changes.progress}%`,
                      background: 'linear-gradient(90deg, #fbbf24 0%, #f59e0b 100%)',
                    }}
                  />
                )}
                <div className="flex items-center justify-center gap-2 text-xs py-2 px-3">
                  <svg className="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor" style={{ color: '#fbbf24' }}>
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  <span style={{ color: '#fbbf24' }}>
                    {task.proposed_changes?.stage === 'switching_branch' && 'Preparing...'}
                    {task.proposed_changes?.stage === 'analyzing_context' && 'Analyzing...'}
                    {task.proposed_changes?.stage === 'generating_fix' && 'Generating fix...'}
                    {task.proposed_changes?.stage === 'applying_changes' && 'Applying...'}
                    {!task.proposed_changes?.stage && 'Processing...'}
                  </span>
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" style={{ color: 'var(--text-muted)' }}>
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                  </svg>
                </div>
              </div>
            )}

            {task.status === 'review' && (
              <>
                {/* Show queue status if task is queued for push */}
                {task.proposed_changes?.queue_position !== undefined ? (
                  <div 
                    className="flex-1 rounded-lg overflow-hidden"
                    style={{ 
                      background: 'rgba(249, 115, 22, 0.1)',
                      border: '1px solid rgba(249, 115, 22, 0.2)',
                    }}
                  >
                    <div className="flex items-center justify-center gap-2 text-xs py-2 px-3">
                      <svg className="w-3 h-3 animate-pulse" fill="none" viewBox="0 0 24 24" stroke="currentColor" style={{ color: '#fb923c' }}>
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                      <span style={{ color: '#fb923c' }}>
                        {task.proposed_changes.queue_position === 0 
                          ? 'Pushing...' 
                          : `Queue position: ${task.proposed_changes.queue_position + 1}`}
                      </span>
                    </div>
                  </div>
                ) : (
                  <>
                    <button
                      onClick={() => onApprove(task.id)}
                      className="flex-1 text-xs py-2 px-3 font-semibold rounded-lg transition-all"
                      style={{
                        background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
                        color: 'white',
                        boxShadow: '0 2px 8px rgba(59, 130, 246, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = 'linear-gradient(135deg, #60a5fa 0%, #3b82f6 100%)';
                        e.currentTarget.style.boxShadow = '0 4px 16px rgba(59, 130, 246, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                        e.currentTarget.style.transform = 'translateY(-1px)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)';
                        e.currentTarget.style.boxShadow = '0 2px 8px rgba(59, 130, 246, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
                        e.currentTarget.style.transform = 'translateY(0)';
                      }}
                    >
                      Approve
                    </button>
                    <button
                      onClick={() => onSendBack(task.id)}
                      className="flex-1 text-xs py-2 px-3 font-semibold rounded-lg transition-all"
                      style={{
                        background: 'rgba(255, 255, 255, 0.06)',
                        color: 'var(--text-secondary)',
                        border: '1px solid rgba(255, 255, 255, 0.1)',
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.background = 'rgba(255, 255, 255, 0.12)';
                        e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.2)';
                        e.currentTarget.style.color = 'var(--text-primary)';
                        e.currentTarget.style.transform = 'translateY(-1px)';
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)';
                        e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.1)';
                        e.currentTarget.style.color = 'var(--text-secondary)';
                        e.currentTarget.style.transform = 'translateY(0)';
                      }}
                    >
                      Send Back
                    </button>
                  </>
                )}
              </>
            )}

            {task.status === 'done' && task.commit_hash && (
              <div 
                className="flex-1 text-center text-xs py-2 font-mono rounded-lg flex items-center justify-center gap-2"
                style={{ 
                  background: 'rgba(16, 185, 129, 0.1)',
                  color: '#34d399'
                }}
              >
                <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                {task.commit_hash}
              </div>
            )}
          </div>
        </div>
      )}
    </Draggable>
  );
}
