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
  selectionMode: boolean;
  selectedTaskIds: Set<string>;
  onToggleSelection: (taskId: string) => void;
  focusedTaskId: string | null;
}

const colorConfig: Record<string, { dot: string; dotShadow: string; accent: string; glow: string; textColor: string }> = {
  gray: { 
    dot: 'bg-slate-400', 
    dotShadow: '0 0 8px rgba(148, 163, 184, 0.6)',
    accent: 'linear-gradient(135deg, rgba(148, 163, 184, 0.15) 0%, rgba(100, 116, 139, 0.15) 100%)',
    glow: 'rgba(148, 163, 184, 0.08)',
    textColor: '#94a3b8'
  },
  blue: { 
    dot: 'bg-blue-500', 
    dotShadow: '0 0 8px rgba(59, 130, 246, 0.6)',
    accent: 'linear-gradient(135deg, rgba(59, 130, 246, 0.15) 0%, rgba(37, 99, 235, 0.15) 100%)',
    glow: 'rgba(59, 130, 246, 0.08)',
    textColor: '#60a5fa'
  },
  yellow: { 
    dot: 'bg-amber-500', 
    dotShadow: '0 0 8px rgba(245, 158, 11, 0.6)',
    accent: 'linear-gradient(135deg, rgba(251, 191, 36, 0.15) 0%, rgba(245, 158, 11, 0.15) 100%)',
    glow: 'rgba(245, 158, 11, 0.08)',
    textColor: '#fbbf24'
  },
  purple: { 
    dot: 'bg-purple-500', 
    dotShadow: '0 0 8px rgba(139, 92, 246, 0.6)',
    accent: 'linear-gradient(135deg, rgba(168, 85, 247, 0.15) 0%, rgba(139, 92, 246, 0.15) 100%)',
    glow: 'rgba(139, 92, 246, 0.08)',
    textColor: '#a78bfa'
  },
  green: { 
    dot: 'bg-emerald-500', 
    dotShadow: '0 0 8px rgba(16, 185, 129, 0.6)',
    accent: 'linear-gradient(135deg, rgba(16, 185, 129, 0.15) 0%, rgba(5, 150, 105, 0.15) 100%)',
    glow: 'rgba(16, 185, 129, 0.08)',
    textColor: '#34d399'
  },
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
  selectionMode,
  selectedTaskIds,
  onToggleSelection,
  focusedTaskId,
}: KanbanColumnProps) {
  const colors = colorConfig[color] || colorConfig.blue;
  const { groupBy } = useApp();
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  // Group tasks by the selected field
  const groupedTasks = useMemo(() => {
    if (groupBy === 'none') {
      return null;
    }

    const groups = new Map<string, Task[]>();
    
    for (const task of tasks) {
      let key: string;
      if (groupBy === 'repo_slug') {
        key = task.repo_slug;
      } else if (groupBy === 'pr_id') {
        key = `${task.repo_slug}#${task.pr_id}`;
      } else {
        key = 'Other';
      }
      
      if (!groups.has(key)) {
        groups.set(key, []);
      }
      groups.get(key)!.push(task);
    }
    
    // Sort groups by name
    return Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0]));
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

  // Track overall index for drag-and-drop
  let globalIndex = 0;

  return (
    <div 
      className="flex flex-col w-80 min-w-[320px] rounded-xl overflow-hidden"
      style={{ 
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border-subtle)'
      }}
    >
      {/* Column header */}
      <div 
        className="flex items-center gap-3 px-4 py-3"
        style={{ borderBottom: '1px solid var(--border-subtle)' }}
      >
        <div 
          className={`w-2.5 h-2.5 rounded-full ${colors.dot}`} 
          style={{ boxShadow: colors.dotShadow }}
        />
        <h3 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>{title}</h3>
        <span 
          className="ml-auto text-xs font-semibold px-2.5 py-1 rounded-full"
          style={{ 
            background: colors.accent,
            color: colors.textColor,
            boxShadow: `0 0 10px ${colors.glow}`
          }}
        >
          {tasks.length}
        </span>
      </div>

      {/* Droppable area */}
      <Droppable droppableId={id}>
        {(provided, snapshot) => (
          <div
            ref={provided.innerRef}
            {...provided.droppableProps}
            className="flex-1 p-3 overflow-y-auto min-h-[200px]"
            style={{
              background: snapshot.isDraggingOver ? colors.glow : 'transparent',
              transition: 'background 200ms ease'
            }}
          >
            {tasks.length === 0 ? (
              <div 
                className="flex flex-col items-center justify-center py-12 px-4"
                style={{ color: 'var(--text-muted)' }}
              >
                <svg className="w-10 h-10 mb-3 opacity-30" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
                </svg>
                <span className="text-sm">No tasks</span>
              </div>
            ) : groupedTasks ? (
              // Grouped view
              <div className="space-y-4">
                {groupedTasks.map(([groupKey, groupTasks]) => {
                  const isCollapsed = collapsedGroups.has(groupKey);
                  return (
                    <div key={groupKey} className="space-y-2">
                      {/* Group header */}
                      <button
                        onClick={() => toggleGroup(groupKey)}
                        className="w-full flex items-center gap-2 px-3 py-2 rounded-lg text-left transition-colors"
                        style={{ 
                          background: 'var(--bg-elevated)',
                          border: '1px solid var(--border-subtle)',
                        }}
                      >
                        <svg 
                          className={`w-3 h-3 transition-transform ${isCollapsed ? '' : 'rotate-90'}`}
                          style={{ color: 'var(--text-muted)' }}
                          fill="none" 
                          viewBox="0 0 24 24" 
                          stroke="currentColor"
                        >
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
                        </svg>
                        <span className="text-xs font-medium flex-1" style={{ color: 'var(--text-primary)' }}>
                          {groupKey}
                        </span>
                        <span 
                          className="text-xs px-2 py-0.5 rounded-full"
                          style={{ 
                            background: colors.accent,
                            color: colors.textColor,
                          }}
                        >
                          {groupTasks.length}
                        </span>
                      </button>
                      
                      {/* Group tasks */}
                      {!isCollapsed && (
                        <div className="space-y-3 ml-3">
                          {groupTasks.map((task) => {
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
