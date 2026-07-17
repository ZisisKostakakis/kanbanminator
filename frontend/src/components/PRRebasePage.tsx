import { useState, useEffect, useRef, useCallback } from 'react';
import type { RefObject } from 'react';
import { 
  rebasePR, 
  syncPRWithMain, 
  cascadeRebaseChain,
  triggerSync,
  createWebSocket,
} from '../api';
import { SquashModal } from './SquashModal';
import { ChainGraphView } from './ChainGraphView';
import { ConflictEditor } from './ConflictEditor';
import { useApp } from '../context/AppContext';
import { useAuth } from '../context/AuthContext';
import type { PullRequest, PRChain, RebaseResult, SyncLogEntry, SyncOperationState, Build } from '../types';

// ==================== Exported for use in KanbanBoard ====================

export interface PRManagerContentProps {
  /** Whether to show as embedded tab (no header) or standalone page */
  embedded?: boolean;
  /** Callback when user wants to navigate back to board (for standalone mode) */
  onNavigateBack?: () => void;
}

// Helper to build Bitbucket PR URL
function getBitbucketPrUrl(pr: PullRequest): string {
  // Use workspace from PR data if available
  if (pr.workspace) {
    return `https://bitbucket.org/${pr.workspace}/${pr.repo_slug}/pull-requests/${pr.id}`;
  }
  // Fallback - check if repo_slug contains workspace/repo format
  const parts = pr.repo_slug.split('/');
  if (parts.length === 2) {
    return `https://bitbucket.org/${parts[0]}/${parts[1]}/pull-requests/${pr.id}`;
  }
  // Last fallback
  return `https://bitbucket.org/${pr.repo_slug}/pull-requests/${pr.id}`;
}

// Check if destination branch is a main branch (not a feature branch)
function isMainBranch(branchName: string): boolean {
  const mainBranches = ['main', 'master', 'develop', 'development', 'staging', 'production'];
  return mainBranches.includes(branchName.toLowerCase());
}

// Group PRs into chains based on their chain_info
// A chain requires at least 2 PRs: a feature branch pointing to another feature branch
// A single PR pointing directly to main is NOT a chain
function groupPRsIntoChains(prs: PullRequest[]): { chains: PRChain[]; standalone: PullRequest[] } {
  const chainMap = new Map<string, PullRequest[]>();
  const standalone: PullRequest[] = [];

  for (const pr of prs) {
    // Check if this PR is truly part of a chain:
    // 1. Has an explicit chain_id (part of a known chain), OR
    // 2. Has child PRs pointing to it (other PRs depend on this), OR
    // 3. Points to a feature branch (not main) - meaning it depends on another PR
    const hasExplicitChain = !!pr.chain_info.chain_id;
    const hasChildPRs = pr.chain_info.child_pr_ids.length > 0;
    const pointsToFeatureBranch = !isMainBranch(pr.destination_branch);
    
    // A PR is part of a chain only if it has children OR points to another feature branch
    // Being a "root" alone doesn't make it a chain - it needs related PRs
    const isPartOfChain = hasExplicitChain || hasChildPRs || pointsToFeatureBranch;
    
    if (hasExplicitChain) {
      const existing = chainMap.get(pr.chain_info.chain_id!) || [];
      existing.push(pr);
      chainMap.set(pr.chain_info.chain_id!, existing);
    } else if (isPartOfChain) {
      // Part of a chain but no chain_id yet - use root pr_id as chain_id
      const chainId = `chain_${pr.repo_slug}_${pr.id}`;
      const existing = chainMap.get(chainId) || [];
      existing.push(pr);
      chainMap.set(chainId, existing);
    } else {
      standalone.push(pr);
    }
  }

  // Filter out "chains" that only have 1 PR - they're actually standalone
  const chains: PRChain[] = [];
  for (const [chainId, chainPrs] of chainMap) {
    if (chainPrs.length === 1) {
      // Single PR in a "chain" is actually standalone
      standalone.push(chainPrs[0]);
      continue;
    }
    
    // Sort by chain depth (root first)
    chainPrs.sort((a, b) => a.chain_info.chain_depth - b.chain_info.chain_depth);
    const rootPr = chainPrs.find(p => p.chain_info.is_root) || chainPrs[0];
    
    chains.push({
      id: chainId,
      root_pr_id: rootPr.id,
      prs: chainPrs,
      needs_cascade_rebase: chainPrs.some(p => p.rebase_status.needs_rebase),
    });
  }

  return { chains, standalone };
}

interface PRCardProps {
  pr: PullRequest;
  builds?: Build[];
  onRebase: (pr: PullRequest) => void;
  onSyncMain: (pr: PullRequest) => void;
  onSquash: (pr: PullRequest) => void;
  isLoading: boolean;
  isChained?: boolean;
  chainDepth?: number;
  syncOperation?: SyncOperationState | null;
  onViewSyncLogs?: () => void;
}

// Build status icon component
function BuildStatusIcon({ state }: { state: Build['state'] }) {
  switch (state) {
    case 'SUCCESSFUL':
      return (
        <svg className="w-3.5 h-3.5 text-ok-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
        </svg>
      );
    case 'FAILED':
      return (
        <svg className="w-3.5 h-3.5 text-danger-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M6 18L18 6M6 6l12 12" />
        </svg>
      );
    case 'INPROGRESS':
      return (
        <svg className="w-3.5 h-3.5 animate-spin text-accent-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
        </svg>
      );
    case 'STOPPED':
    default:
      return (
        <svg className="w-3.5 h-3.5 text-ink-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 10a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4z" />
        </svg>
      );
  }
}

const buildBadgeClass: Record<Build['state'], string> = {
  SUCCESSFUL: 'badge-green',
  FAILED: 'badge-red',
  INPROGRESS: 'badge-blue',
  STOPPED: 'badge-neutral',
};

function PRCard({ pr, builds, onRebase, onSyncMain, onSquash, isLoading, isChained, chainDepth = 0, syncOperation, onViewSyncLogs }: PRCardProps) {
  const isSyncing = !!(syncOperation && syncOperation.prId === pr.id && syncOperation.repoSlug === pr.repo_slug &&
    (syncOperation.status === 'starting' || syncOperation.status === 'in_progress'));
  const needsRebase = pr.rebase_status.needs_rebase;
  const hasConflicts = pr.has_conflicts || pr.rebase_status.has_conflicts;
  const prUrl = getBitbucketPrUrl(pr);
  
  return (
    <div
      className={`card p-4 ${
        hasConflicts
          ? 'border-danger/40 border-l-4 border-l-danger'
          : needsRebase
          ? 'border-warn/30 border-l-4 border-l-warn'
          : ''
      }`}
      style={{
        marginLeft: isChained && chainDepth > 0 ? `${chainDepth * 1.5}rem` : undefined,
      }}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <a
              href={prUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="tag hover:text-accent-2 no-underline"
              title="Open in Bitbucket"
            >
              {pr.repo_slug}
            </a>
            <a
              href={prUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-ink-3 hover:text-accent-2 transition-colors no-underline"
              title="Open PR in Bitbucket"
            >
              #{pr.id}
            </a>
            <a
              href={prUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs text-ink-3 opacity-60 hover:opacity-100 hover:text-accent-2 transition-opacity"
              title="Open in Bitbucket"
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
              </svg>
            </a>
            {isChained && (
              <span className="badge badge-purple">
                <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M13.828 10.172a4 4 0 00-5.656 0l-4 4a4 4 0 105.656 5.656l1.102-1.101m-.758-4.899a4 4 0 005.656 0l4-4a4 4 0 00-5.656-5.656l-1.1 1.1" />
                </svg>
                Chain
              </span>
            )}
          </div>

          <a
            href={prUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="font-semibold truncate mb-2 block text-ink hover:text-accent-2 transition-colors no-underline"
          >
            {pr.title}
          </a>

          <div className="flex items-center gap-2 text-xs text-ink-3">
            <span className="flex items-center gap-1">
              <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7l5 5m0 0l-5 5m5-5H6" />
              </svg>
              <span className="font-mono">{pr.source_branch}</span>
            </span>
            <span>→</span>
            <span className="font-mono">{pr.destination_branch}</span>
          </div>

          {/* Status badges */}
          <div className="flex items-center gap-2 mt-3 flex-wrap">
            {hasConflicts && (
              <span className="badge badge-red">
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
                Has Conflicts
              </span>
            )}
            {needsRebase && !hasConflicts && pr.rebase_status.behind_count >= 0 && (
              <span className="badge badge-yellow">
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
                {pr.rebase_status.behind_count} commits behind
              </span>
            )}
            {needsRebase && !hasConflicts && pr.rebase_status.behind_count < 0 && (
              <span className="badge badge-yellow">
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
                Status unknown - sync to check
              </span>
            )}
            {!needsRebase && !hasConflicts && (
              <span className="badge badge-green">
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                Up to date
              </span>
            )}
            {pr.rebase_status.in_progress && (
              <span className="badge badge-blue animate-pulse">
                <svg className="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                </svg>
                Rebase in progress
              </span>
            )}
          </div>

          {/* Build/Pipeline Status */}
          {builds && builds.length > 0 && (
            <div className="flex items-center gap-2 mt-3 flex-wrap">
              <span className="text-xs font-medium text-ink-3">Pipelines:</span>
              {builds.map((build, index) => {
                // Extract job name from URL if available (e.g., /job/unit-tests/123 -> "unit-tests")
                let displayName = build.name;
                if (build.url) {
                  const jobMatch = build.url.match(/\/job\/([^\/]+)/);
                  if (jobMatch && jobMatch[1]) {
                    displayName = jobMatch[1].replace(/-/g, ' ').replace(/_/g, ' ');
                    // Capitalize first letter of each word
                    displayName = displayName.split(' ').map(word =>
                      word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
                    ).join(' ');
                  }
                }

                return (
                  <a
                    key={build.key || index}
                    href={build.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`badge ${buildBadgeClass[build.state] || 'badge-neutral'} hover:brightness-125 transition-[filter] no-underline`}
                    title={build.description || `${displayName} - Click to open in Jenkins`}
                  >
                    <BuildStatusIcon state={build.state} />
                    <span>{displayName}</span>
                    <svg className="w-3 h-3 opacity-70" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                    </svg>
                  </a>
                );
              })}
            </div>
          )}

          {/* Sync Progress Indicator */}
          {isSyncing && syncOperation && (
            <div
              className="mt-3 rounded-lg overflow-hidden cursor-pointer bg-accent/10 border border-accent/20"
              onClick={onViewSyncLogs}
            >
              {/* Progress bar */}
              <div
                className="h-1 transition-all duration-500 bg-accent"
                style={{ width: `${syncOperation.progress}%` }}
              />
              <div className="flex items-center justify-between gap-2 text-xs py-2 px-3">
                <div className="flex items-center gap-2">
                  <svg className="w-3 h-3 animate-spin text-accent" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  <span className="text-accent-2">
                    {syncOperation.status === 'starting' && 'Starting sync...'}
                    {syncOperation.status === 'in_progress' && (syncOperation.stage || 'Syncing with main...')}
                  </span>
                </div>
                <div className="flex items-center gap-2 text-ink-3">
                  <span>{syncOperation.progress}%</span>
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                  </svg>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Actions */}
        <div className="flex flex-col gap-2">
          <button
            onClick={() => onSyncMain(pr)}
            disabled={isLoading || !!pr.rebase_status.in_progress || isSyncing}
            className="btn btn-primary"
          >
            {isSyncing ? 'Syncing...' : 'Sync with main'}
          </button>
          <button
            onClick={() => onRebase(pr)}
            disabled={isLoading || !needsRebase || pr.rebase_status.in_progress}
            className="btn btn-quiet"
          >
            Rebase
          </button>
          <button
            onClick={() => onSquash(pr)}
            disabled={isLoading || pr.rebase_status.in_progress}
            className="btn btn-quiet"
          >
            Squash
          </button>
        </div>
      </div>
    </div>
  );
}

interface ChainCardProps {
  chain: PRChain;
  buildsByPR?: Record<string, Build[]>;
  onCascadeRebase: (chain: PRChain) => void;
  onRebase: (pr: PullRequest) => void;
  onSyncMain: (pr: PullRequest) => void;
  onSquash: (pr: PullRequest) => void;
  isLoading: boolean;
  syncOperation?: SyncOperationState | null;
  onViewSyncLogs?: () => void;
}

function ChainCard({ chain, buildsByPR, onCascadeRebase, onRebase, onSyncMain, onSquash, isLoading, syncOperation, onViewSyncLogs }: ChainCardProps) {
  const [isExpanded, setIsExpanded] = useState(true);
  const [showGraph, setShowGraph] = useState(false);
  
  return (
    <div className="rounded-lg overflow-hidden bg-surface-2 border border-chain/30">
      {/* Chain header */}
      <div
        className="flex items-center justify-between p-4 cursor-pointer bg-chain/10"
        onClick={() => setIsExpanded(!isExpanded)}
      >
        <div className="flex items-center gap-3">
          <svg
            className={`w-4 h-4 transition-transform text-chain-2 ${isExpanded ? 'rotate-90' : ''}`}
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
          <div>
            <h3 className="font-medium text-ink">
              PR Chain ({chain.prs.length} PRs)
            </h3>
            <p className="text-xs text-ink-3">
              {chain.prs[0]?.repo_slug} - Root: {chain.prs[0]?.source_branch}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-3">
          {chain.needs_cascade_rebase && (
            <span className="badge badge-yellow">Needs sync</span>
          )}
          <button
            onClick={(e) => {
              e.stopPropagation();
              setShowGraph(!showGraph);
            }}
            className={`btn ${showGraph ? 'bg-chain/20 border-chain/40 text-chain-2' : 'btn-quiet'}`}
          >
            {showGraph ? 'Hide Graph' : 'Show Graph'}
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onCascadeRebase(chain);
            }}
            disabled={isLoading}
            className="btn bg-chain/15 border-chain/30 text-chain-2 hover:bg-chain/25"
          >
            Cascade Rebase All
          </button>
        </div>
      </div>

      {/* Chain Graph Visualization */}
      {showGraph && (
        <div className="p-4 border-b border-stroke">
          <ChainGraphView
            chain={chain}
            onCascadeRebase={onCascadeRebase}
          />
        </div>
      )}
      
      {/* Chain PRs */}
      {isExpanded && (
        <div className="p-4 space-y-3">
          {chain.prs.map((pr, index) => {
            const prKey = `${pr.repo_slug}_${pr.id}`;
            return (
              <PRCard
                key={pr.id}
                pr={pr}
                builds={buildsByPR?.[prKey]}
                onRebase={onRebase}
                onSyncMain={onSyncMain}
                onSquash={onSquash}
                isLoading={isLoading}
                syncOperation={syncOperation}
                onViewSyncLogs={onViewSyncLogs}
                isChained
                chainDepth={index}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

interface PipelineStats {
  total: number;
  successful: number;
  failed: number;
  inProgress: number;
}

function Notice({ kind, message, onDismiss }: { kind: 'error' | 'success'; message: string; onDismiss: () => void }) {
  const tone = kind === 'error'
    ? 'bg-danger/15 border-danger/40 text-danger-2'
    : 'bg-ok/15 border-ok/40 text-ok-2';
  return (
    <div className="max-w-7xl mx-auto px-4 pt-4">
      <div className={`border px-4 py-3 rounded-lg flex items-center justify-between ${tone}`}>
        <span>{message}</span>
        <button onClick={onDismiss} className="opacity-70 hover:opacity-100 transition-opacity">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
    </div>
  );
}

function StatTiles({ prs, chains, pipelineStats }: { prs: PullRequest[]; chains: PRChain[]; pipelineStats: PipelineStats }) {
  const pipelineTone = pipelineStats.failed > 0
    ? 'text-danger-2'
    : pipelineStats.inProgress > 0
    ? 'text-accent-2'
    : 'text-ok-2';
  const pipelineValue = pipelineStats.failed > 0
    ? pipelineStats.failed
    : pipelineStats.inProgress > 0
    ? pipelineStats.inProgress
    : pipelineStats.successful;
  const pipelineLabel = pipelineStats.failed > 0
    ? 'Failed Pipelines'
    : pipelineStats.inProgress > 0
    ? 'Running Pipelines'
    : pipelineStats.total > 0
    ? 'Pipelines Passing'
    : 'No Pipelines';

  return (
    <div className="grid grid-cols-5 gap-4">
      <div className="card p-4">
        <div className="text-2xl font-bold text-ink">{prs.length}</div>
        <div className="text-sm text-ink-3">Total PRs</div>
      </div>
      <div className="card p-4">
        <div className="text-2xl font-bold text-warn-2">{prs.filter(p => p.rebase_status.needs_rebase).length}</div>
        <div className="text-sm text-ink-3">Need Rebase</div>
      </div>
      <div className="card p-4">
        <div className="text-2xl font-bold text-danger-2">{prs.filter(p => p.has_conflicts).length}</div>
        <div className="text-sm text-ink-3">Has Conflicts</div>
      </div>
      <div className="card p-4">
        <div className="text-2xl font-bold text-chain-2">{chains.length}</div>
        <div className="text-sm text-ink-3">PR Chains</div>
      </div>
      <div className="card p-4">
        <div className="flex items-center gap-2">
          <div className={`text-2xl font-bold ${pipelineTone}`}>{pipelineValue}</div>
          {pipelineStats.total > 0 && (
            <span className="text-xs text-ink-3">/{pipelineStats.total}</span>
          )}
        </div>
        <div className="text-sm text-ink-3">{pipelineLabel}</div>
      </div>
    </div>
  );
}

function SyncLogsModal({
  syncOperation,
  logsRef,
  onClose,
}: {
  syncOperation: SyncOperationState;
  logsRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
}) {
  const statusTone = syncOperation.status === 'error'
    ? { chip: 'bg-danger/10 text-danger-2', bar: 'bg-danger' }
    : syncOperation.status === 'completed'
    ? { chip: 'bg-ok/10 text-ok-2', bar: 'bg-ok' }
    : { chip: 'bg-accent/10 text-accent-2', bar: 'bg-accent' };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
      onClick={onClose}
    >
      <div
        className="w-full max-w-3xl max-h-[80vh] rounded-xl overflow-hidden shadow-2xl bg-surface-1 border border-stroke"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-stroke">
          <div className="flex items-center gap-3">
            <div className={`p-2 rounded-lg ${statusTone.chip}`}>
              {syncOperation.status === 'completed' ? (
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              ) : syncOperation.status === 'error' ? (
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              ) : (
                <svg className="w-5 h-5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
              )}
            </div>
            <div>
              <h3 className="font-semibold text-ink">
                Sync with Main - {syncOperation.repoSlug}
              </h3>
              <p className="text-sm text-ink-3">
                PR #{syncOperation.prId} - {syncOperation.stage}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg hover:bg-white/10 transition-colors text-ink-3"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Progress bar */}
        <div className="h-1 bg-surface-2">
          <div
            className={`h-full transition-all duration-500 ${statusTone.bar}`}
            style={{ width: `${syncOperation.progress}%` }}
          />
        </div>

        {/* Logs */}
        <div
          ref={logsRef}
          className="p-4 overflow-y-auto font-mono text-xs max-h-[400px] bg-base"
        >
          {syncOperation.logs.length === 0 ? (
            <div className="flex items-center gap-2 py-8 justify-center text-ink-3">
              <svg className="w-4 h-4 animate-pulse" fill="currentColor" viewBox="0 0 8 8">
                <circle cx="4" cy="4" r="3" />
              </svg>
              Waiting for agent output...
            </div>
          ) : (
            <div className="space-y-0.5">
              {syncOperation.logs.map((log, index) => (
                <div
                  key={index}
                  className={`leading-relaxed break-words ${log.stream_type === 'stderr' ? 'text-danger-2' : 'text-ink-2'}`}
                >
                  {log.stream_type === 'stderr' && (
                    <span className="text-danger mr-1">!</span>
                  )}
                  {log.line}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-3 border-t border-stroke bg-surface-2">
          <span className="text-xs text-ink-3">
            {syncOperation.logs.length} log entries
          </span>
          <span className={`text-xs font-medium px-2 py-1 rounded ${statusTone.chip}`}>
            {syncOperation.progress}% complete
          </span>
        </div>
      </div>
    </div>
  );
}

export function PRRebasePage({ embedded = false, onNavigateBack }: PRManagerContentProps = {}) {
  // Use cached PR data from context
  const { 
    prData, 
    prBuilds,
    prDataLoading, 
    prDataError, 
    prLastSyncTime, 
    refreshPRData,
    clearPRConflictStatus,
    syncStatus,
    settings,
  } = useApp();
  
  const { isAuthenticated } = useAuth();
  
  const [actionLoading, setActionLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [squashModalPR, setSquashModalPR] = useState<PullRequest | null>(null);
  const [conflictPR, setConflictPR] = useState<{ repoSlug: string; prId: number } | null>(null);
  const [syncing, setSyncing] = useState(false);
  
  // Sync operation state
  const [syncOperation, setSyncOperation] = useState<SyncOperationState | null>(null);
  const [showSyncLogsModal, setShowSyncLogsModal] = useState(false);
  const syncLogsRef = useRef<HTMLDivElement>(null);
  const syncIdRef = useRef<string | null>(null);
  
  // Keep the ref in sync with the current sync operation
  useEffect(() => {
    syncIdRef.current = syncOperation?.syncId || null;
  }, [syncOperation?.syncId]);
  
  // WebSocket for real-time sync updates
  useEffect(() => {
    if (!isAuthenticated) return;
    
    const ws = createWebSocket((data: { type: string; data?: Record<string, unknown>; [key: string]: unknown }) => {
      const currentSyncId = syncIdRef.current;
      
      if (data.type === 'sync_progress') {
        const progressData = data.data as { id?: string; repo_slug?: string; pr_id?: number; status?: string; progress?: number; message?: string };
        if (progressData?.id && currentSyncId === progressData.id) {
          setSyncOperation(prev => prev ? {
            ...prev,
            status: (progressData.status as SyncOperationState['status']) || prev.status,
            progress: progressData.progress ?? prev.progress,
            stage: progressData.message || prev.stage,
          } : null);
        }
      } else if (data.type === 'sync_log') {
        const logData = data.data as { id?: string; line?: string; stream_type?: 'stdout' | 'stderr' };
        if (logData?.id && currentSyncId === logData.id && logData.line) {
          const newLog: SyncLogEntry = {
            line: logData.line,
            stream_type: logData.stream_type || 'stdout',
            timestamp: Date.now(),
          };
          setSyncOperation(prev => prev ? {
            ...prev,
            logs: [...prev.logs, newLog],
          } : null);
        }
      } else if (data.type === 'sync_completed') {
        const completeData = data.data as { id?: string; message?: string; repo_slug?: string; pr_id?: number };
        if (completeData?.id && currentSyncId === completeData.id) {
          setSyncOperation(prev => prev ? {
            ...prev,
            status: 'completed',
            progress: 100,
            stage: completeData.message || 'Sync completed successfully',
          } : null);
          setSuccessMessage(completeData.message || 'Sync completed successfully');
          setTimeout(() => setSuccessMessage(null), 3000);
          
          // Optimistically clear conflict status for this PR immediately
          // This prevents stale Bitbucket API data from showing conflicts after successful sync
          if (completeData.repo_slug && completeData.pr_id) {
            clearPRConflictStatus(completeData.repo_slug, completeData.pr_id);
          }
          
          // Also refresh PR data to get the latest from Bitbucket (with a short delay to allow propagation)
          setTimeout(() => refreshPRData(), 2000);
          
          // Clear sync operation after a short delay
          setTimeout(() => setSyncOperation(null), 2000);
        }
      } else if (data.type === 'sync_error') {
        const errorData = data.data as { id?: string; message?: string; error?: string };
        if (errorData?.id && currentSyncId === errorData.id) {
          setSyncOperation(prev => prev ? {
            ...prev,
            status: 'error',
            stage: errorData.message || errorData.error || 'Sync failed',
          } : null);
          setLocalError(errorData.message || errorData.error || 'Sync failed');
          // Clear sync operation after a delay
          setTimeout(() => setSyncOperation(null), 5000);
        }
      }
    });
    
    return () => ws.close();
  }, [isAuthenticated, refreshPRData]);
  
  // Auto-scroll sync logs
  useEffect(() => {
    if (syncLogsRef.current && showSyncLogsModal) {
      syncLogsRef.current.scrollTop = syncLogsRef.current.scrollHeight;
    }
  }, [syncOperation?.logs.length, showSyncLogsModal]);

  // Note: PR data is NOT loaded automatically on mount.
  // It should only be fetched when:
  // 1. Auto-sync interval triggers (handled by backend WebSocket sync_complete event)
  // 2. User manually clicks the sync/refresh button

  // Combined error state
  const error = localError || prDataError;
  const setError = (err: string | null) => setLocalError(err);
  const loading = prDataLoading && prData.length === 0;
  
  // Use cached data
  const prs = prData;

  const handleRebase = async (pr: PullRequest) => {
    try {
      setActionLoading(true);
      setError(null);
      const result = await rebasePR(pr.repo_slug, pr.id);
      if (result.success) {
        setSuccessMessage(`Successfully rebased ${pr.source_branch}`);
        setTimeout(() => setSuccessMessage(null), 3000);
        // Optimistically clear conflict status
        clearPRConflictStatus(pr.repo_slug, pr.id);
        // Refresh with delay for Bitbucket API propagation
        setTimeout(() => refreshPRData(), 2000);
      } else if (result.conflicts) {
        // Open conflict editor
        setConflictPR({ repoSlug: pr.repo_slug, prId: pr.id });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to rebase');
    } finally {
      setActionLoading(false);
    }
  };

  const handleSyncMain = async (pr: PullRequest) => {
    try {
      setError(null);
      
      // Set immediate visual feedback - show syncing state before API call
      const tempSyncId = `temp_${pr.repo_slug}_${pr.id}_${Date.now()}`;
      setSyncOperation({
        syncId: tempSyncId,
        repoSlug: pr.repo_slug,
        prId: pr.id,
        status: 'starting',
        progress: 5,
        stage: 'Initiating sync with main...',
        message: 'Connecting to server...',
        logs: [],
      });
      
      const result = await syncPRWithMain(pr.repo_slug, pr.id);
      
      if (result.sync_id) {
        // Update with actual sync_id for WebSocket tracking
        setSyncOperation({
          syncId: result.sync_id,
          repoSlug: pr.repo_slug,
          prId: pr.id,
          status: 'in_progress',
          progress: 10,
          stage: result.message || 'Starting sync with main...',
          message: result.message || 'Starting sync...',
          logs: [],
        });
      } else if (result.success) {
        // Immediate success (no background task)
        setSyncOperation(prev => prev ? {
          ...prev,
          status: 'completed',
          progress: 100,
          stage: 'Sync completed successfully',
        } : null);
        setSuccessMessage(`Successfully synced ${pr.source_branch} with main`);
        setTimeout(() => setSuccessMessage(null), 3000);
        
        // Optimistically clear conflict status for this PR immediately
        clearPRConflictStatus(pr.repo_slug, pr.id);
        
        // Refresh PR data with delay to allow Bitbucket API to update
        setTimeout(() => refreshPRData(), 2000);
        
        // Clear sync operation after a short delay
        setTimeout(() => setSyncOperation(null), 1500);
      } else if (result.conflicts) {
        // Clear sync operation and open conflict editor
        setSyncOperation(null);
        setConflictPR({ repoSlug: pr.repo_slug, prId: pr.id });
      } else {
        // No sync_id but also not explicitly success - clear state
        setSyncOperation(null);
      }
    } catch (err) {
      // Show error state briefly then clear
      setSyncOperation(prev => prev ? {
        ...prev,
        status: 'error',
        stage: err instanceof Error ? err.message : 'Failed to sync with main',
      } : null);
      setError(err instanceof Error ? err.message : 'Failed to sync with main');
      setTimeout(() => setSyncOperation(null), 3000);
    }
  };
  
  const handleViewSyncLogs = useCallback(() => {
    setShowSyncLogsModal(true);
  }, []);

  const handleCascadeRebase = async (chain: PRChain) => {
    try {
      setActionLoading(true);
      setError(null);
      const rootPr = chain.prs[0];
      const result = await cascadeRebaseChain(rootPr.repo_slug, rootPr.id);
      if (result.success) {
        setSuccessMessage(`Successfully rebased entire chain (${chain.prs.length} PRs)`);
        setTimeout(() => setSuccessMessage(null), 3000);
        // Optimistically clear conflict status for all PRs in the chain
        for (const pr of chain.prs) {
          clearPRConflictStatus(pr.repo_slug, pr.id);
        }
        // Refresh with delay for Bitbucket API propagation
        setTimeout(() => refreshPRData(), 2000);
      } else if (result.conflicts) {
        // Open conflict editor for the PR that has conflicts
        setConflictPR({ 
          repoSlug: result.conflicts.repo_slug, 
          prId: result.conflicts.pr_id 
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cascade rebase');
    } finally {
      setActionLoading(false);
    }
  };

  const handleConflictResolved = () => {
    setSuccessMessage('Conflicts resolved successfully');
    setTimeout(() => setSuccessMessage(null), 3000);
    // Optimistically clear conflict status for the resolved PR
    if (conflictPR) {
      clearPRConflictStatus(conflictPR.repoSlug, conflictPR.prId);
    }
    // Refresh with delay for Bitbucket API propagation
    setTimeout(() => refreshPRData(), 2000);
  };

  const handleRefresh = async () => {
    try {
      setSyncing(true);
      setError(null);
      await triggerSync();
      // The WebSocket will trigger refreshPRData when sync completes
      setSuccessMessage('Sync triggered - refreshing data...');
      setTimeout(() => setSuccessMessage(null), 3000);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh');
    } finally {
      setSyncing(false);
    }
  };

  const handleSquash = (pr: PullRequest) => {
    setSquashModalPR(pr);
  };

  const handleSquashSuccess = (result: RebaseResult) => {
    setSuccessMessage(result.message || 'Successfully squashed commits');
    setTimeout(() => setSuccessMessage(null), 3000);
    // Optimistically clear conflict status for the PR that was squashed
    if (squashModalPR) {
      clearPRConflictStatus(squashModalPR.repo_slug, squashModalPR.id);
    }
    // Refresh with delay for Bitbucket API propagation
    setTimeout(() => refreshPRData(), 2000);
  };

  const navigateToBoard = () => {
    if (onNavigateBack) {
      onNavigateBack();
    } else {
      window.history.pushState({}, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    }
  };

  const { chains, standalone } = groupPRsIntoChains(prs);
  
  // Calculate pipeline stats
  const pipelineStats = {
    total: 0,
    successful: 0,
    failed: 0,
    inProgress: 0,
  };
  
  Object.values(prBuilds).forEach(builds => {
    builds.forEach(build => {
      pipelineStats.total++;
      if (build.state === 'SUCCESSFUL') pipelineStats.successful++;
      else if (build.state === 'FAILED') pipelineStats.failed++;
      else if (build.state === 'INPROGRESS') pipelineStats.inProgress++;
    });
  });

  // Shared between embedded (tab) and standalone modes
  const content = (
    <>
      {/* Notifications */}
      {error && <Notice kind="error" message={error} onDismiss={() => setError(null)} />}
      {successMessage && <Notice kind="success" message={successMessage} onDismiss={() => setSuccessMessage(null)} />}

      {/* Main content */}
      <main className="max-w-7xl mx-auto px-4 py-6">
        {loading ? (
          <div className="flex items-center justify-center py-20">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-accent"></div>
          </div>
        ) : prs.length === 0 ? (
          <div className="text-center py-20">
            <svg className="w-16 h-16 mx-auto text-ink-3 mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
            </svg>
            <h2 className="text-xl font-medium text-ink mb-2">No Open PRs</h2>
            <p className="text-ink-3">You don't have any open pull requests to manage.</p>
          </div>
        ) : (
          <div className="space-y-6">
            <StatTiles prs={prs} chains={chains} pipelineStats={pipelineStats} />

            {/* PR Chains */}
            {chains.length > 0 && (
              <section>
                <h2 className="text-lg font-semibold text-ink mb-4">PR Chains</h2>
                <div className="space-y-4">
                  {chains.map(chain => (
                    <ChainCard
                      key={chain.id}
                      chain={chain}
                      buildsByPR={prBuilds}
                      onCascadeRebase={handleCascadeRebase}
                      onRebase={handleRebase}
                      onSyncMain={handleSyncMain}
                      onSquash={handleSquash}
                      isLoading={actionLoading}
                      syncOperation={syncOperation}
                      onViewSyncLogs={handleViewSyncLogs}
                    />
                  ))}
                </div>
              </section>
            )}

            {/* Standalone PRs */}
            {standalone.length > 0 && (
              <section>
                <h2 className="text-lg font-semibold text-ink mb-4">
                  {chains.length > 0 ? 'Standalone PRs' : 'Pull Requests'}
                </h2>
                <div className="space-y-3">
                  {standalone.map(pr => {
                    const prKey = `${pr.repo_slug}_${pr.id}`;
                    return (
                      <PRCard
                        key={pr.id}
                        pr={pr}
                        builds={prBuilds[prKey]}
                        onRebase={handleRebase}
                        onSyncMain={handleSyncMain}
                        onSquash={handleSquash}
                        isLoading={actionLoading}
                        syncOperation={syncOperation}
                        onViewSyncLogs={handleViewSyncLogs}
                      />
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )}
      </main>

      {/* Squash Modal */}
      {squashModalPR && (
        <SquashModal
          pr={squashModalPR}
          isOpen={!!squashModalPR}
          onClose={() => setSquashModalPR(null)}
          onSuccess={handleSquashSuccess}
          onError={(err) => setError(err)}
        />
      )}

      {/* Conflict Editor */}
      {conflictPR && (
        <ConflictEditor
          repoSlug={conflictPR.repoSlug}
          prId={conflictPR.prId}
          isOpen={!!conflictPR}
          onClose={() => setConflictPR(null)}
          onResolved={handleConflictResolved}
          onError={(err) => setError(err)}
        />
      )}

      {/* Sync Logs Modal */}
      {showSyncLogsModal && syncOperation && (
        <SyncLogsModal
          syncOperation={syncOperation}
          logsRef={syncLogsRef}
          onClose={() => setShowSyncLogsModal(false)}
        />
      )}
    </>
  );

  // Embedded mode (tab): no page wrapper or header
  if (embedded) {
    return <div className="flex-1 overflow-auto">{content}</div>;
  }

  // Standalone page mode
  return (
    <div className="min-h-screen bg-base">
      {/* Header */}
      <header className="sticky top-0 z-50 bg-surface-1 border-b border-stroke">
        <div className="max-w-7xl mx-auto px-4 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-4">
              <button
                onClick={navigateToBoard}
                className="flex items-center gap-2 transition-colors text-ink-3 hover:text-ink"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
                </svg>
                Back to Board
              </button>
              <div className="w-px h-6 bg-stroke" />
              <h1 className="text-xl font-semibold text-ink">PR Rebase Manager</h1>
            </div>

            <div className="flex items-center gap-3">
              <button
                onClick={handleRefresh}
                disabled={loading || actionLoading || syncing}
                className="btn btn-primary text-sm px-4"
              >
                <svg className={`w-4 h-4 ${syncing || prDataLoading ? 'animate-spin' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
                {syncing ? 'Syncing...' : 'Sync'}
              </button>
            </div>
          </div>
        </div>

        {/* Sync status indicator */}
        {(prLastSyncTime || syncStatus?.last_sync_time) && (
          <div className="px-4 py-1 text-xs flex items-center gap-2 bg-base border-t border-stroke text-ink-3">
            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
            </svg>
            Last synced: {prLastSyncTime
              ? prLastSyncTime.toLocaleTimeString()
              : syncStatus?.last_sync_time
                ? new Date(syncStatus.last_sync_time).toLocaleTimeString()
                : 'Never'
            }
            {settings.sync_enabled && syncStatus?.next_sync_time && (
              <span> · Next: {new Date(syncStatus.next_sync_time).toLocaleTimeString()}</span>
            )}
            {settings.sync_enabled && (
              <span className="badge badge-green">
                <span className="w-1.5 h-1.5 rounded-full bg-ok-2 animate-pulse" />
                Auto-sync
              </span>
            )}
          </div>
        )}
      </header>

      {content}
    </div>
  );
}
