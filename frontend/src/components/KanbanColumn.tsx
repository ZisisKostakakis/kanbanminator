import { useState, useMemo } from 'react';
import { Droppable } from '@hello-pangea/dnd';
import { TaskCard } from './TaskCard';
import type { Task, ColumnKey, BuildsByPR, PRMetadataByPR, QuickReply } from '../types';
import { useApp } from '../context/AppContext';

interface KanbanColumnProps {
  id: ColumnKey;
  title: string;
  color: string;
  tasks: Task[];
  builds: BuildsByPR;
  prMetadata: PRMetadataByPR;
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
  selectedTaskIds: Set<string>;
  onToggleSelection: (taskId: string) => void;
  focusedTaskId: string | null;
}

const colorConfig: Record<string, { dot: string; count: string; text: string; dragOver: string }> = {
  gray: { dot: 'bg-slate-400', count: 'badge-neutral', text: 'text-ink-2', dragOver: 'bg-white/[0.03]' },
  blue: { dot: 'bg-accent', count: 'badge-blue', text: 'text-accent-2', dragOver: 'bg-accent/5' },
  yellow: { dot: 'bg-warn', count: 'badge-yellow', text: 'text-warn-2', dragOver: 'bg-warn/5' },
  purple: { dot: 'bg-chain', count: 'badge-purple', text: 'text-chain-2', dragOver: 'bg-chain/5' },
  green: { dot: 'bg-ok', count: 'badge-green', text: 'text-ok-2', dragOver: 'bg-ok/5' },
};

export function KanbanColumn({
  id,
  title,
  color,
  tasks,
  builds,
  prMetadata,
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
  selectedTaskIds,
  onToggleSelection,
  focusedTaskId,
}: KanbanColumnProps) {
  const colors = colorConfig[color] || colorConfig.blue;
  const { groupBy } = useApp();
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  // Group tasks by the selected field
  interface GroupInfo {
    key: string;
    displayName: string;
    prTitle?: string | null;
    prId?: number;
    repoSlug?: string;
    tasks: Task[];
  }
  
  const groupedTasks = useMemo((): GroupInfo[] | null => {
    if (groupBy === 'none') {
      return null;
    }

    const groups = new Map<string, GroupInfo>();
    
    for (const task of tasks) {
      let key: string;
      let displayName: string;
      
      if (groupBy === 'repo_slug') {
        key = task.repo_slug;
        displayName = task.repo_slug;
      } else if (groupBy === 'pr_id') {
        key = `${task.repo_slug}_${task.pr_id}`;
        displayName = `${task.repo_slug} #${task.pr_id}`;
      } else {
        key = 'Other';
        displayName = 'Other';
      }
      
      if (!groups.has(key)) {
        groups.set(key, {
          key,
          displayName,
          prTitle: task.pr_title,
          prId: task.pr_id,
          repoSlug: task.repo_slug,
          tasks: [],
        });
      }
      groups.get(key)!.tasks.push(task);
    }
    
    // Sort groups by most recent task (newest first)
    return Array.from(groups.values()).sort((a, b) => {
      const aDate = a.tasks[0]?.created_at || '';
      const bDate = b.tasks[0]?.created_at || '';
      // Sort descending (newest first)
      return bDate.localeCompare(aDate);
    });
  }, [tasks, groupBy]);

  const toggleGroup = (groupKey: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      return next;
    });
  };

  const collapseAll = () => {
    if (groupedTasks) {
      setCollapsedGroups(new Set(groupedTasks.map(g => g.key)));
    }
  };

  const expandAll = () => {
    setCollapsedGroups(new Set());
  };

  const allCollapsed = groupedTasks ? groupedTasks.every(g => collapsedGroups.has(g.key)) : false;
  const allExpanded = collapsedGroups.size === 0;

  // Track overall index for drag-and-drop
  let globalIndex = 0;

  return (
    <div className="flex flex-col w-80 min-w-[320px] shrink-0 rounded-xl overflow-hidden bg-surface-1 border border-stroke">
      {/* Column header */}
      <div className="flex items-center gap-3 px-4 py-3 border-b border-stroke">
        <div className={`w-2 h-2 rounded-full ${colors.dot}`} />
        <h3 className="text-sm font-semibold text-ink">{title}</h3>
        
        {/* Collapse/Expand buttons - only show when grouped and has tasks */}
        {groupedTasks && groupedTasks.length > 0 && (
          <div className="flex items-center gap-1 ml-auto">
            <button
              onClick={expandAll}
              disabled={allExpanded}
              className="p-1 rounded transition-colors disabled:opacity-30 text-ink-2 hover:text-ink"
              title="Expand all groups"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 8V4m0 0h4M4 4l5 5m11-1V4m0 0h-4m4 0l-5 5M4 16v4m0 0h4m-4 0l5-5m11 5l-5-5m5 5v-4m0 4h-4" />
              </svg>
            </button>
            <button
              onClick={collapseAll}
              disabled={allCollapsed}
              className="p-1 rounded transition-colors disabled:opacity-30 text-ink-2 hover:text-ink"
              title="Collapse all groups"
            >
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 9V4.5M9 9H4.5M9 9L3.75 3.75M9 15v4.5M9 15H4.5M9 15l-5.25 5.25M15 9h4.5M15 9V4.5M15 9l5.25-5.25M15 15h4.5M15 15v4.5m0-4.5l5.25 5.25" />
              </svg>
            </button>
          </div>
        )}
        
        <span className={`badge ${colors.count} ${groupedTasks && groupedTasks.length > 0 ? '' : 'ml-auto'}`}>
          {tasks.length}
        </span>
      </div>

      {/* Droppable area */}
      <Droppable droppableId={id}>
        {(provided, snapshot) => (
          <div
            ref={provided.innerRef}
            {...provided.droppableProps}
            className={`flex-1 p-3 overflow-y-auto min-h-[200px] transition-colors duration-200 ${
              snapshot.isDraggingOver ? colors.dragOver : ''
            }`}
          >
            {tasks.length === 0 ? (
              <div className="flex flex-col items-center justify-center py-12 px-4 text-ink-3">
                <svg className="w-10 h-10 mb-3 opacity-30" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                </svg>
                <span className="text-sm">No tasks</span>
              </div>
            ) : groupedTasks ? (
              // Grouped view
              <div className="space-y-4">
                {groupedTasks.map((group) => {
                  const isCollapsed = collapsedGroups.has(group.key);
                  const firstTask = group.tasks[0];
                  const prUrl = group.prId && group.repoSlug && firstTask
                    ? `https://bitbucket.org/${firstTask.workspace}/${group.repoSlug}/pull-requests/${group.prId}`
                    : null;
                  
                  return (
                    <div key={group.key} className="space-y-2">
                      {/* Group header */}
                      <div className="w-full rounded-lg overflow-hidden bg-surface-3 border border-stroke">
                        <button
                          onClick={() => toggleGroup(group.key)}
                          className="w-full flex items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-white/5"
                        >
                          <svg
                            className={`w-3 h-3 flex-shrink-0 transition-transform text-ink-3 ${isCollapsed ? '' : 'rotate-90'}`}
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                          >
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                          </svg>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2">
                              <span className={`text-xs font-medium ${colors.text}`}>
                                {group.displayName}
                              </span>
                              {prUrl && (
                                <a
                                  href={prUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  className="text-xs text-ink-3 opacity-60 hover:opacity-100 hover:text-accent-2"
                                  title="Open PR in Bitbucket"
                                >
                                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                                  </svg>
                                </a>
                              )}
                            </div>
                            {group.prTitle && (
                              <p className="text-xs truncate mt-0.5 text-ink-3">
                                {group.prTitle}
                              </p>
                            )}
                          </div>
                          <span className={`badge ${colors.count} flex-shrink-0`}>
                            {group.tasks.length} {group.tasks.length === 1 ? 'comment' : 'comments'}
                          </span>
                        </button>
                      </div>
                      
                      {/* Group tasks */}
                      {!isCollapsed && (
                        <div className="space-y-3 ml-3">
                          {group.tasks.map((task) => {
                            const prKey = `${task.repo_slug}_${task.pr_id}`;
                            const taskIndex = globalIndex++;
                            return (
                              <TaskCard
                                key={task.id}
                                task={task}
                                index={taskIndex}
                                builds={builds[prKey] || []}
                                metadata={prMetadata[prKey]}
                                metadataLoading={metadataLoading}
                                quickReplies={quickReplies}
                                onAccept={onAccept}
                                onReject={onReject}
                                onApprove={onApprove}
                                onSendBack={onSendBack}
                                onMoveToComments={onMoveToComments}
                                onMoveToTodo={onMoveToTodo}
                                onViewDetails={onViewDetails}
                                onRetry={onRetry}
                                onQuickReply={onQuickReply}
                                onIgnore={onIgnore}
                                selectionMode={selectionMode}
                                isSelected={selectedTaskIds.has(task.id)}
                                onToggleSelection={onToggleSelection}
                                isFocused={focusedTaskId === task.id}
                              />
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              // Flat view
              <div className="space-y-3">
                {tasks.map((task, index) => {
                  const prKey = `${task.repo_slug}_${task.pr_id}`;
                  return (
                    <TaskCard
                      key={task.id}
                      task={task}
                      index={index}
                      builds={builds[prKey] || []}
                      metadata={prMetadata[prKey]}
                      metadataLoading={metadataLoading}
                      quickReplies={quickReplies}
                      onAccept={onAccept}
                      onReject={onReject}
                      onApprove={onApprove}
                      onSendBack={onSendBack}
                      onMoveToComments={onMoveToComments}
                      onMoveToTodo={onMoveToTodo}
                      onViewDetails={onViewDetails}
                      onRetry={onRetry}
                      onQuickReply={onQuickReply}
                      onIgnore={onIgnore}
                      selectionMode={selectionMode}
                      isSelected={selectedTaskIds.has(task.id)}
                      onToggleSelection={onToggleSelection}
                      isFocused={focusedTaskId === task.id}
                    />
                  );
                })}
              </div>
            )}
            {provided.placeholder}
          </div>
        )}
      </Droppable>
    </div>
  );
}
