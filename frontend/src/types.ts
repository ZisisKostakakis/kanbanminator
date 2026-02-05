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
  // Push queue tracking
  queue_position?: number;
  queued_at?: string;
  cancelled?: boolean;
  cancelled_at?: string;
  approval_error?: string;
  resolve_warning?: string;
}

// ============== PUSH QUEUE TYPES ==============

export type QueueItemStatus = 
  | 'queued'
  | 'processing'
  | 'committing'
  | 'pushing'
  | 'rebasing'
  | 'resolving'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface QueueItem {
  task_id: string;
  user_id: string;
  repo_slug: string;
  branch: string;
  commit_message: string | null;
  action_type: string;
  status: QueueItemStatus;
  error: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  position: number;
  commit_hash: string | null;
}

export interface QueueStatus {
  queues: Array<{
    repo_slug: string;
    branch: string;
    pending: number;
    processing: boolean;
  }>;
  items: QueueItem[];
  total_pending: number;
  total_processing: number;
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
  status_poll_interval_seconds: number;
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
  action: 'accept' | 'reject' | 'approve' | 'move_to_comments' | 'move_to_todo' | 'archive' | 'ignore' | 'unignore';
  custom_instructions?: string;
  reason?: string;
  commit_message?: string;
}

export interface BulkActionResponse {
  success: boolean;
  processed: number;
  failed: number;
  errors: string[];
  queued?: Array<{ task_id: string; position: number; branch: string }>;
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

// ============== PR REBASE TYPES ==============

export interface Commit {
  hash: string;
  message: string;
  author: string;
  date: string;
}

export interface ChainInfo {
  is_root: boolean;
  parent_pr_id: number | null;
  child_pr_ids: number[];
  chain_depth: number;
  chain_id: string | null;
}

export interface RebaseStatus {
  needs_rebase: boolean;
  behind_count: number;
  has_conflicts: boolean;
  conflict_files?: string[];
  in_progress: boolean;
}

export interface PullRequest {
  id: number;
  repo_slug: string;
  workspace?: string;  // Bitbucket workspace for URL generation
  title: string;
  source_branch: string;
  destination_branch: string;
  author: string;
  state: 'OPEN' | 'MERGED' | 'DECLINED';
  has_conflicts: boolean;
  chain_info: ChainInfo;
  rebase_status: RebaseStatus;
  commits: Commit[];
  created_on: string;
  updated_on: string;
}

export interface ConflictFile {
  path: string;
  ours: string;
  theirs: string;
  base: string;
  resolved?: string;
}

export interface ConflictState {
  pr_id: number;
  repo_slug: string;
  in_progress: boolean;
  files: ConflictFile[];
  current_step: number;
  total_steps: number;
}

export interface RebaseOperation {
  pr_id: number;
  repo_slug: string;
  operation: 'rebase' | 'squash' | 'cascade' | 'sync_main';
  squash_message?: string;
  onto_branch?: string;
}

export interface RebaseResult {
  success: boolean;
  message: string;
  new_commit_hash?: string;
  conflicts?: ConflictState;
  error?: string;
  sync_id?: string;
  status?: string;
}

// Sync operation tracking
export interface SyncLogEntry {
  line: string;
  stream_type: 'stdout' | 'stderr';
  timestamp: number;
}

export interface SyncOperationState {
  syncId: string;
  repoSlug: string;
  prId: number;
  status: 'starting' | 'in_progress' | 'completed' | 'error';
  progress: number;
  stage: string;
  message: string;
  logs: SyncLogEntry[];
}

export interface PRChain {
  id: string;
  root_pr_id: number;
  prs: PullRequest[];
  needs_cascade_rebase: boolean;
}
