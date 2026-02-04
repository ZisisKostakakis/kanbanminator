// Task types matching backend schemas

export type TaskStatus = 'comments' | 'todo' | 'in_progress' | 'review' | 'done' | 'archived';
export type ActionType = 'accept' | 'reject';

// Build status from Bitbucket pipelines
export type BuildState = 'SUCCESSFUL' | 'FAILED' | 'INPROGRESS' | 'STOPPED';

export interface Build {
  key: string;
  name: string;
  state: BuildState;
  url: string;
  description: string;
}

// Map of {repo_slug}_{pr_id} -> builds
export type BuildsByPR = Record<string, Build[]>;

// PR metadata including conflicts and chain info
export interface PRMetadata {
  has_conflicts: boolean;
  source_branch: string;
  destination_branch: string;
  is_chained: boolean;
  chain_position: number;
  chain_total: number;
  depends_on: string[];
  depended_by: string[];
}

// Map of {repo_slug}_{pr_id} -> metadata
export type PRMetadataByPR = Record<string, PRMetadata>;

// State history entry for tracking task transitions
export interface StateHistoryEntry {
  state: TaskStatus;
  from_state: TaskStatus | null;
  timestamp: string;
  trigger: string | null;
}

// Agent processing stages
export type AgentStage = 
  | 'switching_branch'
  | 'analyzing_context' 
  | 'generating_fix'
  | 'applying_changes'
  | 'completed';

// Agent log entry for streaming output
export interface AgentLogEntry {
  line: string;
  stream_type: 'stdout' | 'stderr';
  timestamp: number;
}

// Agent logs by task ID (for real-time monitoring)
export type AgentLogsByTask = Record<string, AgentLogEntry[]>;

export interface Task {
  id: string;
  workspace: string;
  repo_slug: string;
  pr_id: number;
  pr_title: string | null;
  pr_branch: string | null;
  comment_id: number;
  comment_author: string | null;
  comment_content: string | null;
  comment_resolved: boolean;
  file_path: string | null;
  line_number: number | null;
  code_context: string | null;
  status: TaskStatus;
  action_type: ActionType | null;
  ignored: boolean;
  state_history: StateHistoryEntry[];
  proposed_changes: ProposedChanges | null;
  commit_hash: string | null;
  created_at: string | null;
  updated_at: string | null;
}

// Helper to build Bitbucket URLs
export function getBitbucketPrUrl(task: Task): string {
  return `https://bitbucket.org/${task.workspace}/${task.repo_slug}/pull-requests/${task.pr_id}`;
}

export function getBitbucketCommentUrl(task: Task): string {
  return `https://bitbucket.org/${task.workspace}/${task.repo_slug}/pull-requests/${task.pr_id}#comment-${task.comment_id}`;
}

export interface ProposedChanges {
  type: 'code_fix' | 'rejection';
  status: string;
  message?: string;
  draft_message?: string;
  diff?: string;
  error?: string;
  instructions?: string;
  prompt?: string;
  // Agent progress tracking
  stage?: AgentStage;
  progress?: number; // 0-100
}

// Column keys for the Kanban board (excludes 'archived')
export type ColumnKey = 'comments' | 'todo' | 'in_progress' | 'review' | 'done';

export interface TasksByColumn {
  comments: Task[];  // Reply-only comments (no resolve button in Bitbucket)
  todo: Task[];
  in_progress: Task[];
  review: Task[];
  done: Task[];
}

export interface Column {
  id: ColumnKey;
  title: string;
  color: string;
  tasks: Task[];
}

// ============== SETTINGS TYPES ==============

export interface AppSettings {
  sync_enabled: boolean;
  sync_interval_minutes: number;
  repositories: string[];
  author_filter: string;
  collapsed_columns: string[];
  theme: 'dark' | 'light';
  notifications_enabled: boolean;
}

export interface SyncStatus {
  sync_enabled: boolean;
  sync_interval_minutes: number;
  last_sync_time: string | null;
  next_sync_time: string | null;
  is_syncing: boolean;
}

export interface SyncConfig {
  sync_enabled: boolean;
  sync_interval_minutes: number;
}

// ============== BULK ACTION TYPES ==============

export interface BulkActionRequest {
  task_ids: string[];
  action: 'accept' | 'reject' | 'move_to_comments' | 'move_to_todo' | 'archive' | 'ignore' | 'unignore';
  custom_instructions?: string;
  reason?: string;
}

export interface BulkActionResponse {
  success: boolean;
  processed: number;
  failed: number;
  errors: string[];
}

// ============== CONFIG TYPES ==============

export interface AppConfig {
  repositories: string[];
  author_filter: string;
  available_repositories: string[];
  config_help: string;
}

// ============== REPO STATUS TYPES ==============

export interface RepoStatus {
  connected: boolean;
  open_prs: number;
  last_sync: string | null;
  error?: string;
}

export type RepoStatusMap = Record<string, RepoStatus>;

// ============== USER TYPES ==============

export interface User {
  id: string;
  email: string;
  name: string;
  picture: string | null;
  bitbucket_author_filter: string | null;
  created_at: string | null;
  last_login: string | null;
}

// ============== QUICK REPLY TYPES ==============

export interface QuickReply {
  id: string;
  user_id: string;
  label: string;
  message: string;
  action: 'reply_only' | 'reply_and_resolve';
  order: number;
}

export interface QuickReplyCreate {
  label: string;
  message: string;
  action: 'reply_only' | 'reply_and_resolve';
  order?: number;
}

export interface QuickReplyUpdate {
  label?: string;
  message?: string;
  action?: 'reply_only' | 'reply_and_resolve';
  order?: number;
}
