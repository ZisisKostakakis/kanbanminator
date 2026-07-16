// API client for PR Kanban backend

import type { 
  User, 
  QuickReply, 
  QuickReplyCreate, 
  QuickReplyUpdate,
  PullRequest,
  Commit,
  ConflictState,
  RebaseResult,
} from './types';

const API_BASE = import.meta.env.VITE_API_URL || 'http://localhost:8000';

// Token management
let authToken: string | null = localStorage.getItem('auth_token');

export function setAuthToken(token: string | null) {
  authToken = token;
  if (token) {
    localStorage.setItem('auth_token', token);
  } else {
    localStorage.removeItem('auth_token');
  }
}

export function getAuthToken(): string | null {
  return authToken;
}

// Helper to get auth headers
function getAuthHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (authToken) {
    headers['Authorization'] = `Bearer ${authToken}`;
  }
  return headers;
}

// Helper for authenticated fetch with 401 handling
async function authFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const headers = {
    ...getAuthHeaders(),
    ...options.headers,
  };
  
  const response = await fetch(url, { ...options, headers });
  
  // Handle 401 - redirect to login
  if (response.status === 401) {
    setAuthToken(null);
    window.location.href = '/login';
    throw new Error('Unauthorized');
  }
  
  return response;
}

// ============== AUTH API ==============

export function getLoginUrl(): string {
  return `${API_BASE}/api/auth/login`;
}

export async function fetchCurrentUser(): Promise<User> {
  const response = await authFetch(`${API_BASE}/api/auth/me`);
  if (!response.ok) throw new Error('Failed to fetch current user');
  return response.json();
}

export async function updateCurrentUser(updates: { bitbucket_author_filter?: string }): Promise<User> {
  const response = await authFetch(`${API_BASE}/api/auth/me`, {
    method: 'PUT',
    body: JSON.stringify(updates),
  });
  if (!response.ok) throw new Error('Failed to update user');
  return response.json();
}

export async function logout(): Promise<void> {
  await authFetch(`${API_BASE}/api/auth/logout`, { method: 'POST' });
  setAuthToken(null);
}

// ============== BITBUCKET OAUTH API ==============

export interface BitbucketStatus {
  connected: boolean;
  username: string | null;
  account_id: string | null;
  oauth_configured: boolean;
}

export async function fetchBitbucketStatus(): Promise<BitbucketStatus> {
  const response = await authFetch(`${API_BASE}/api/bitbucket/status`);
  if (!response.ok) throw new Error('Failed to fetch Bitbucket status');
  return response.json();
}

export async function getBitbucketConnectUrl(): Promise<string> {
  const response = await authFetch(`${API_BASE}/api/bitbucket/connect`);
  if (!response.ok) throw new Error('Failed to get Bitbucket connect URL');
  const data = await response.json();
  return data.authorization_url;
}

export async function disconnectBitbucket(): Promise<void> {
  const response = await authFetch(`${API_BASE}/api/bitbucket/disconnect`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to disconnect Bitbucket');
}

// ============== QUICK REPLIES API ==============

export async function fetchQuickReplies(): Promise<QuickReply[]> {
  const response = await authFetch(`${API_BASE}/api/quick-replies`);
  if (!response.ok) throw new Error('Failed to fetch quick replies');
  return response.json();
}

export async function createQuickReply(data: QuickReplyCreate): Promise<QuickReply> {
  const response = await authFetch(`${API_BASE}/api/quick-replies`, {
    method: 'POST',
    body: JSON.stringify(data),
  });
  if (!response.ok) throw new Error('Failed to create quick reply');
  return response.json();
}

export async function updateQuickReply(id: string, data: QuickReplyUpdate): Promise<QuickReply> {
  const response = await authFetch(`${API_BASE}/api/quick-replies/${id}`, {
    method: 'PUT',
    body: JSON.stringify(data),
  });
  if (!response.ok) throw new Error('Failed to update quick reply');
  return response.json();
}

export async function deleteQuickReply(id: string): Promise<void> {
  const response = await authFetch(`${API_BASE}/api/quick-replies/${id}`, {
    method: 'DELETE',
  });
  if (!response.ok) throw new Error('Failed to delete quick reply');
}

export async function applyQuickReply(taskId: string, replyId: string): Promise<void> {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/quick-reply/${replyId}`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to apply quick reply');
}

export async function postCustomReply(taskId: string, message: string): Promise<void> {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/custom-reply`, {
    method: 'POST',
    body: JSON.stringify({ message }),
  });
  if (!response.ok) throw new Error('Failed to post custom reply');
}

// ============== UNDO API ==============

export async function undoTask(taskId: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/undo`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to undo task');
  return response.json();
}

// ============== TASKS API ==============

export async function fetchTasks(includeIgnored: boolean = false) {
  const url = includeIgnored 
    ? `${API_BASE}/api/tasks?include_ignored=true`
    : `${API_BASE}/api/tasks`;
  const response = await authFetch(url);
  if (!response.ok) throw new Error('Failed to fetch tasks');
  return response.json();
}

export async function ignoreTask(taskId: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/ignore`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to ignore task');
  return response.json();
}

export async function unignoreTask(taskId: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/unignore`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to unignore task');
  return response.json();
}

export async function fetchIgnoredCount(): Promise<{ count: number }> {
  const response = await authFetch(`${API_BASE}/api/tasks/ignored/count`);
  if (!response.ok) throw new Error('Failed to fetch ignored count');
  return response.json();
}

export async function acceptTask(taskId: string, customInstructions?: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/accept`, {
    method: 'POST',
    body: JSON.stringify({ custom_instructions: customInstructions }),
  });
  if (!response.ok) throw new Error('Failed to accept task');
  return response.json();
}

export async function rejectTask(taskId: string, reason?: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/reject`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
  if (!response.ok) throw new Error('Failed to reject task');
  return response.json();
}

export async function approveTask(taskId: string, commitMessage?: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/approve`, {
    method: 'POST',
    body: JSON.stringify({ commit_message: commitMessage }),
  });
  if (!response.ok) throw new Error('Failed to approve task');
  return response.json();
}

export async function sendBackTask(taskId: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/send-back`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to send back task');
  return response.json();
}

export async function moveToComments(taskId: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/move-to-comments`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to move task to comments');
  return response.json();
}

export async function moveToTodo(taskId: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/move-to-todo`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to move task to todo');
  return response.json();
}

export async function triggerSync() {
  const response = await authFetch(`${API_BASE}/api/sync`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to trigger sync');
  return response.json();
}

export async function clearAllTasks() {
  const response = await authFetch(`${API_BASE}/api/tasks`, {
    method: 'DELETE',
  });
  if (!response.ok) throw new Error('Failed to clear tasks');
  return response.json();
}

export async function getTaskDiff(taskId: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/diff`);
  if (!response.ok) throw new Error('Failed to get task diff');
  return response.json();
}

export async function fetchBuilds() {
  const response = await authFetch(`${API_BASE}/api/builds`);
  if (!response.ok) throw new Error('Failed to fetch builds');
  return response.json();
}

export async function fetchPRMetadata() {
  const response = await authFetch(`${API_BASE}/api/pr-metadata`);
  if (!response.ok) throw new Error('Failed to fetch PR metadata');
  return response.json();
}

export async function fetchApiStats() {
  const response = await authFetch(`${API_BASE}/api/stats`);
  if (!response.ok) throw new Error('Failed to fetch API stats');
  return response.json();
}

export async function resetApiStats() {
  const response = await authFetch(`${API_BASE}/api/stats/reset`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to reset API stats');
  return response.json();
}

export async function fetchConfig() {
  const response = await authFetch(`${API_BASE}/api/config`);
  if (!response.ok) throw new Error('Failed to fetch config');
  return response.json();
}

// ============== SETTINGS API ==============

export async function fetchSettings() {
  const response = await authFetch(`${API_BASE}/api/settings`);
  if (!response.ok) throw new Error('Failed to fetch settings');
  return response.json();
}

export async function updateSettings(updates: Record<string, unknown>) {
  const response = await authFetch(`${API_BASE}/api/settings`, {
    method: 'PUT',
    body: JSON.stringify(updates),
  });
  if (!response.ok) throw new Error('Failed to update settings');
  return response.json();
}

export async function fetchSyncStatus() {
  const response = await authFetch(`${API_BASE}/api/sync/status`);
  if (!response.ok) throw new Error('Failed to fetch sync status');
  return response.json();
}

export async function updateSyncConfig(config: { sync_enabled?: boolean; sync_interval_minutes?: number }) {
  const response = await authFetch(`${API_BASE}/api/sync/config`, {
    method: 'PUT',
    body: JSON.stringify(config),
  });
  if (!response.ok) throw new Error('Failed to update sync config');
  return response.json();
}

// ============== BULK ACTIONS API ==============

export async function bulkAction(
  taskIds: string[],
  action: 'accept' | 'reject' | 'move_to_comments' | 'move_to_todo' | 'archive' | 'ignore' | 'unignore',
  options?: { custom_instructions?: string; reason?: string }
) {
  const response = await authFetch(`${API_BASE}/api/tasks/bulk`, {
    method: 'POST',
    body: JSON.stringify({
      task_ids: taskIds,
      action,
      ...options,
    }),
  });
  if (!response.ok) throw new Error('Failed to perform bulk action');
  return response.json();
}

// ============== RETRY & CANCEL API ==============

export async function retryTask(taskId: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/retry`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to retry task');
  return response.json();
}

export async function cancelTask(taskId: string) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/cancel`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to cancel task');
  return response.json();
}

// ============== EDIT TASK API ==============

export async function editProposedChanges(taskId: string, proposedChanges: Record<string, unknown>) {
  const response = await authFetch(`${API_BASE}/api/tasks/${taskId}/edit`, {
    method: 'PUT',
    body: JSON.stringify({ proposed_changes: proposedChanges }),
  });
  if (!response.ok) throw new Error('Failed to edit proposed changes');
  return response.json();
}

// ============== REPO STATUS API ==============

export async function fetchRepoStatus() {
  const response = await authFetch(`${API_BASE}/api/repos/status`);
  if (!response.ok) throw new Error('Failed to fetch repo status');
  return response.json();
}

// ============== DEMO RESET API ==============

export async function resetDemo(): Promise<void> {
  const response = await authFetch(`${API_BASE}/api/demo/reset`, { method: 'POST' });
  if (!response.ok) throw new Error('Failed to reset demo');
}

// ============== WEBSOCKET WITH RECONNECTION ==============

const WS_URL = (import.meta.env.VITE_WS_URL || 'ws://localhost:8000') + '/ws';

// Serverless hosts (Lambda + API Gateway) can't hold a WebSocket open, so demo
// deployments poll GET /api/events instead. All subscribers share one poller.
const POLLING_MODE =
  import.meta.env.VITE_DEMO_MODE === 'true' || import.meta.env.VITE_POLLING_MODE === 'true';
const POLL_INTERVAL_MS = 4000;

interface WebSocketWithRetry {
  close: () => void;
  send: (data: string) => void;
}

export interface WebSocketMessage {
  type: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

type ConnectionStatus = 'connected' | 'connecting' | 'disconnected';

interface PollSubscriber {
  onMessage: (data: WebSocketMessage) => void;
  onStatusChange?: (status: ConnectionStatus) => void;
}

const pollSubscribers = new Set<PollSubscriber>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollCursor = -1;
let pollStatus: ConnectionStatus = 'connecting';

function setPollStatus(status: ConnectionStatus) {
  if (pollStatus === status) return;
  pollStatus = status;
  pollSubscribers.forEach((sub) => sub.onStatusChange?.(status));
}

async function pollEvents() {
  try {
    const response = await authFetch(`${API_BASE}/api/events?after=${pollCursor}`);
    if (!response.ok) throw new Error(`Poll failed: ${response.status}`);
    const { latest_seq, events, reset } = await response.json();
    pollCursor = latest_seq;
    setPollStatus('connected');
    if (reset) {
      // Server restarted or we fell behind — tell consumers to refetch everything
      pollSubscribers.forEach((sub) => sub.onMessage({ type: 'sync_complete', data: {} }));
      return;
    }
    for (const event of events ?? []) {
      pollSubscribers.forEach((sub) => sub.onMessage({ type: event.type, data: event.data }));
    }
  } catch (e) {
    console.error('Event polling error:', e);
    setPollStatus('disconnected');
  }
}

function subscribeToPolling(subscriber: PollSubscriber): WebSocketWithRetry {
  pollSubscribers.add(subscriber);
  subscriber.onStatusChange?.(pollStatus);
  if (!pollTimer) {
    pollEvents();
    pollTimer = setInterval(pollEvents, POLL_INTERVAL_MS);
  }
  return {
    close: () => {
      pollSubscribers.delete(subscriber);
      if (pollSubscribers.size === 0 && pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
        pollCursor = -1;
        pollStatus = 'connecting';
      }
    },
    send: () => {},
  };
}

export function createWebSocket(
  onMessage: (data: WebSocketMessage) => void,
  onStatusChange?: (status: 'connected' | 'connecting' | 'disconnected') => void
): WebSocketWithRetry {
  if (POLLING_MODE) {
    return subscribeToPolling({ onMessage, onStatusChange });
  }
  let ws: WebSocket | null = null;
  let retries = 0;
  const maxRetries = 5;
  let closed = false;
  let reconnectTimeout: ReturnType<typeof setTimeout> | null = null;
  
  const connect = () => {
    if (closed) return;
    
    onStatusChange?.('connecting');
    ws = new WebSocket(WS_URL);
    
    ws.onopen = () => {
      retries = 0;
      onStatusChange?.('connected');
    };
    
    ws.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data);
        onMessage(data);
      } catch (e) {
        console.error('Failed to parse WebSocket message', e);
      }
    };
    
    ws.onerror = (error) => {
      console.error('WebSocket error:', error);
    };
    
    ws.onclose = () => {
      if (closed) return;
      
      onStatusChange?.('disconnected');
      
      if (retries < maxRetries) {
        const delay = Math.min(Math.pow(2, retries) * 1000, 30000);
        console.log(`WebSocket reconnecting in ${delay}ms (attempt ${retries + 1}/${maxRetries})`);
        reconnectTimeout = setTimeout(() => {
          retries++;
          connect();
        }, delay);
      } else {
        console.error('WebSocket max retries reached');
      }
    };
  };
  
  connect();
  
  return {
    close: () => {
      closed = true;
      if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
      }
      ws?.close();
    },
    send: (data: string) => {
      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(data);
      }
    },
  };
}

// ============== PR REBASE API ==============

export async function fetchPullRequests(): Promise<PullRequest[]> {
  const response = await authFetch(`${API_BASE}/api/prs`);
  if (!response.ok) throw new Error('Failed to fetch pull requests');
  return response.json();
}

export async function fetchPRCommits(repoSlug: string, prId: number): Promise<Commit[]> {
  const response = await authFetch(`${API_BASE}/api/prs/${repoSlug}/${prId}/commits`);
  if (!response.ok) throw new Error('Failed to fetch PR commits');
  return response.json();
}

export async function rebasePR(repoSlug: string, prId: number): Promise<RebaseResult> {
  const response = await authFetch(`${API_BASE}/api/rebase/${repoSlug}/${prId}`, {
    method: 'POST',
  });
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.detail || 'Failed to rebase PR');
  }
  return response.json();
}

export async function squashRebasePR(
  repoSlug: string, 
  prId: number, 
  squashMessage: string,
  commitHashes?: string[]
): Promise<RebaseResult> {
  const response = await authFetch(`${API_BASE}/api/rebase/${repoSlug}/${prId}/squash`, {
    method: 'POST',
    body: JSON.stringify({ 
      squash_message: squashMessage,
      commit_hashes: commitHashes,
    }),
  });
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.detail || 'Failed to squash rebase PR');
  }
  return response.json();
}

export async function syncPRWithMain(repoSlug: string, prId: number): Promise<RebaseResult> {
  const response = await authFetch(`${API_BASE}/api/rebase/${repoSlug}/${prId}/sync-main`, {
    method: 'POST',
  });
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.detail || 'Failed to sync PR with main');
  }
  return response.json();
}

export async function cascadeRebaseChain(repoSlug: string, prId: number): Promise<RebaseResult> {
  const response = await authFetch(`${API_BASE}/api/rebase/chain/${repoSlug}/${prId}`, {
    method: 'POST',
  });
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.detail || 'Failed to cascade rebase chain');
  }
  return response.json();
}

export async function getConflictState(repoSlug: string, prId: number): Promise<ConflictState> {
  const response = await authFetch(`${API_BASE}/api/conflicts/${repoSlug}/${prId}`);
  if (!response.ok) throw new Error('Failed to get conflict state');
  return response.json();
}

export async function resolveConflicts(
  repoSlug: string, 
  prId: number, 
  resolutions: { path: string; content: string }[]
): Promise<RebaseResult> {
  const response = await authFetch(`${API_BASE}/api/conflicts/${repoSlug}/${prId}/resolve`, {
    method: 'POST',
    body: JSON.stringify({ resolutions }),
  });
  if (!response.ok) {
    const error = await response.json();
    throw new Error(error.detail || 'Failed to resolve conflicts');
  }
  return response.json();
}

export async function abortRebase(repoSlug: string, prId: number): Promise<{ success: boolean }> {
  const response = await authFetch(`${API_BASE}/api/conflicts/${repoSlug}/${prId}/abort`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error('Failed to abort rebase');
  return response.json();
}
