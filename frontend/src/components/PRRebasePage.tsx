import { useState, useEffect, useRef, useCallback } from 'react';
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
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" style={{ color: '#34d399' }}>
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 13l4 4L19 7" />
        </svg>
      );
    case 'FAILED':
      return (
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" style={{ color: '#f87171' }}>
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M6 18L18 6M6 6l12 12" />
        </svg>
      );
    case 'INPROGRESS':
      return (
        <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor" style={{ color: '#60a5fa' }}>
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
        </svg>
      );
    case 'STOPPED':
    default:
      return (
        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" style={{ color: 'var(--text-muted)' }}>
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 10a1 1 0 011-1h4a1 1 0 011 1v4a1 1 0 01-1 1h-4a1 1 0 01-1-1v-4z" />
        </svg>
      );
  }
}

// Get build status styling
function getBuildStatusStyle(state: Build['state']): { bg: string; text: string; border: string } {
  switch (state) {
    case 'SUCCESSFUL':
      return {
        bg: 'rgba(16, 185, 129, 0.15)',
        text: '#34d399',
        border: 'rgba(16, 185, 129, 0.3)',
      };
    case 'FAILED':
      return {
        bg: 'rgba(239, 68, 68, 0.15)',
        text: '#f87171',
        border: 'rgba(239, 68, 68, 0.3)',
      };
    case 'INPROGRESS':
      return {
        bg: 'rgba(59, 130, 246, 0.15)',
        text: '#60a5fa',
        border: 'rgba(59, 130, 246, 0.3)',
      };
    case 'STOPPED':
    default:
      return {
        bg: 'rgba(156, 163, 175, 0.15)',
        text: 'var(--text-muted)',
        border: 'rgba(156, 163, 175, 0.3)',
      };
  }
}

function PRCard({ pr, builds, onRebase, onSyncMain, onSquash, isLoading, isChained, chainDepth = 0, syncOperation, onViewSyncLogs }: PRCardProps) {
  const isSyncing = !!(syncOperation && syncOperation.prId === pr.id && syncOperation.repoSlug === pr.repo_slug &&
    (syncOperation.status === 'starting' || syncOperation.status === 'in_progress'));
  const needsRebase = pr.rebase_status.needs_rebase;
  const hasConflicts = pr.has_conflicts || pr.rebase_status.has_conflicts;
  const prUrl = getBitbucketPrUrl(pr);
  
  return (
    <div 
      className="rounded-lg p-4"
      style={{
        background: 'var(--bg-tertiary)',
        border: hasConflicts 
          ? '1px solid rgba(239, 68, 68, 0.4)' 
          : needsRebase 
          ? '1px solid rgba(251, 191, 36, 0.3)' 
          : '1px solid var(--border-subtle)',
        borderLeft: hasConflicts 
          ? '4px solid #ef4444' 
          : needsRebase 
          ? '4px solid #fbbf24' 
          : undefined,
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
              className="text-xs font-mono px-2 py-0.5 rounded hover:opacity-80 transition-opacity"
              style={{ 
                background: 'var(--bg-primary)', 
                color: 'var(--text-muted)',
                textDecoration: 'none',
              }}
              title="Open in Bitbucket"
            >
              {pr.repo_slug}
            </a>
            <a
              href={prUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs hover:text-blue-400 transition-colors"
              style={{ color: 'var(--text-muted)', textDecoration: 'none' }}
              title="Open PR in Bitbucket"
            >
              #{pr.id}
            </a>
            <a
              href={prUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs opacity-60 hover:opacity-100 hover:text-blue-400 transition-all"
              title="Open in Bitbucket"
            >
              <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
              </svg>
            </a>
            {isChained && (
              <span 
                className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-xs font-medium"
                style={{
                  background: 'linear-gradient(135deg, rgba(168, 85, 247, 0.25) 0%, rgba(139, 92, 246, 0.25) 100%)',
                  color: '#c4b5fd',
                  border: '1px solid rgba(139, 92, 246, 0.3)',
                }}
              >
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
            className="font-medium truncate mb-2 block hover:text-blue-400 transition-colors"
            style={{ color: 'var(--text-primary)', textDecoration: 'none' }}
          >
            {pr.title}
          </a>
          
          <div className="flex items-center gap-4 text-xs" style={{ color: 'var(--text-muted)' }}>
            <span className="flex items-center gap-1">
              <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 7l5 5m0 0l-5 5m5-5H6" />
              </svg>
              <span className="font-mono">{pr.source_branch}</span>
            </span>
            <span style={{ color: 'var(--text-muted)' }}>→</span>
            <span className="font-mono">{pr.destination_branch}</span>
          </div>
          
          {/* Status badges */}
          <div className="flex items-center gap-2 mt-3 flex-wrap">
            {hasConflicts && (
              <span 
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold"
                style={{
                  background: 'linear-gradient(135deg, rgba(239, 68, 68, 0.25) 0%, rgba(220, 38, 38, 0.25) 100%)',
                  color: '#f87171',
                  boxShadow: '0 0 12px rgba(239, 68, 68, 0.2)',
                  border: '1px solid rgba(239, 68, 68, 0.3)'
                }}
              >
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
                Has Conflicts
              </span>
            )}
            {needsRebase && !hasConflicts && pr.rebase_status.behind_count >= 0 && (
              <span 
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold"
                style={{
                  background: 'linear-gradient(135deg, rgba(251, 191, 36, 0.25) 0%, rgba(245, 158, 11, 0.25) 100%)',
                  color: '#fcd34d',
                  boxShadow: '0 0 12px rgba(251, 191, 36, 0.2)',
                  border: '1px solid rgba(251, 191, 36, 0.3)'
                }}
              >
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
                {pr.rebase_status.behind_count} commits behind
              </span>
            )}
            {needsRebase && !hasConflicts && pr.rebase_status.behind_count < 0 && (
              <span 
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold"
                style={{
                  background: 'linear-gradient(135deg, rgba(251, 191, 36, 0.25) 0%, rgba(245, 158, 11, 0.25) 100%)',
                  color: '#fcd34d',
                  boxShadow: '0 0 12px rgba(251, 191, 36, 0.2)',
                  border: '1px solid rgba(251, 191, 36, 0.3)'
                }}
              >
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
                Status unknown - sync to check
              </span>
            )}
            {!needsRebase && !hasConflicts && (
              <span 
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold"
                style={{
                  background: 'linear-gradient(135deg, rgba(16, 185, 129, 0.25) 0%, rgba(5, 150, 105, 0.25) 100%)',
                  color: '#34d399',
                  boxShadow: '0 0 12px rgba(16, 185, 129, 0.2)',
                  border: '1px solid rgba(16, 185, 129, 0.3)'
                }}
              >
                <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
                Up to date
              </span>
            )}
            {pr.rebase_status.in_progress && (
              <span 
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold animate-pulse"
                style={{
                  background: 'linear-gradient(135deg, rgba(59, 130, 246, 0.25) 0%, rgba(37, 99, 235, 0.25) 100%)',
                  color: '#60a5fa',
                  boxShadow: '0 0 12px rgba(59, 130, 246, 0.2)',
                  border: '1px solid rgba(59, 130, 246, 0.3)'
                }}
              >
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
              <span className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>Pipelines:</span>
              {builds.map((build, index) => {
                const style = getBuildStatusStyle(build.state);
                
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
                    className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-semibold transition-all hover:scale-105 hover:shadow-lg"
                    style={{
                      background: style.bg,
                      color: style.text,
                      border: `1px solid ${style.border}`,
                      textDecoration: 'none',
                      boxShadow: `0 2px 8px ${style.border}`,
                    }}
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
              className="mt-3 rounded-lg overflow-hidden cursor-pointer"
              style={{ 
                background: 'rgba(59, 130, 246, 0.1)',
                border: '1px solid rgba(59, 130, 246, 0.2)',
              }}
              onClick={onViewSyncLogs}
            >
              {/* Progress bar */}
              <div 
                className="h-1 transition-all duration-500"
                style={{ 
                  width: `${syncOperation.progress}%`,
                  background: 'linear-gradient(90deg, #3b82f6 0%, #2563eb 100%)',
                }}
              />
              <div className="flex items-center justify-between gap-2 text-xs py-2 px-3">
                <div className="flex items-center gap-2">
                  <svg className="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24" stroke="currentColor" style={{ color: '#3b82f6' }}>
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                  </svg>
                  <span style={{ color: '#60a5fa' }}>
                    {syncOperation.status === 'starting' && 'Starting sync...'}
                    {syncOperation.status === 'in_progress' && (syncOperation.stage || 'Syncing with main...')}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span style={{ color: 'var(--text-muted)' }}>{syncOperation.progress}%</span>
                  <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" style={{ color: 'var(--text-muted)' }}>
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
            className="px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            style={{
              background: isSyncing 
                ? 'rgba(59, 130, 246, 0.2)' 
                : 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
              color: isSyncing ? '#60a5fa' : 'white',
              boxShadow: isSyncing 
                ? 'none' 
                : '0 2px 8px rgba(59, 130, 246, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
            }}
            onMouseEnter={(e) => {
              if (!isLoading && !pr.rebase_status.in_progress && !isSyncing) {
                e.currentTarget.style.background = 'linear-gradient(135deg, #60a5fa 0%, #3b82f6 100%)';
                e.currentTarget.style.boxShadow = '0 4px 16px rgba(59, 130, 246, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }
            }}
            onMouseLeave={(e) => {
              if (!isSyncing) {
                e.currentTarget.style.background = 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)';
                e.currentTarget.style.boxShadow = '0 2px 8px rgba(59, 130, 246, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
                e.currentTarget.style.transform = 'translateY(0)';
              }
            }}
          >
            {isSyncing ? 'Syncing...' : 'Sync with main'}
          </button>
          <button
            onClick={() => onRebase(pr)}
            disabled={isLoading || !needsRebase || pr.rebase_status.in_progress}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            style={{
              background: 'rgba(255, 255, 255, 0.06)',
              color: 'var(--text-secondary)',
              border: '1px solid rgba(255, 255, 255, 0.1)',
            }}
            onMouseEnter={(e) => {
              if (!isLoading && needsRebase && !pr.rebase_status.in_progress) {
                e.currentTarget.style.background = 'rgba(255, 255, 255, 0.12)';
                e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.2)';
                e.currentTarget.style.color = 'var(--text-primary)';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)';
              e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.1)';
              e.currentTarget.style.color = 'var(--text-secondary)';
              e.currentTarget.style.transform = 'translateY(0)';
            }}
          >
            Rebase
          </button>
          <button
            onClick={() => onSquash(pr)}
            disabled={isLoading || pr.rebase_status.in_progress}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            style={{
              background: 'linear-gradient(135deg, #f59e0b 0%, #d97706 100%)',
              color: 'white',
              boxShadow: '0 2px 8px rgba(245, 158, 11, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
            }}
            onMouseEnter={(e) => {
              if (!isLoading && !pr.rebase_status.in_progress) {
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
    <div 
      className="rounded-lg overflow-hidden"
      style={{
        background: 'var(--bg-tertiary)',
        border: '1px solid rgba(139, 92, 246, 0.3)',
      }}
    >
      {/* Chain header */}
      <div 
        className="flex items-center justify-between p-4 cursor-pointer"
        style={{
          background: 'linear-gradient(135deg, rgba(168, 85, 247, 0.1) 0%, rgba(139, 92, 246, 0.1) 100%)',
        }}
        onClick={() => setIsExpanded(!isExpanded)}
      >
        <div className="flex items-center gap-3">
          <svg 
            className={`w-4 h-4 transition-transform ${isExpanded ? 'rotate-90' : ''}`}
            style={{ color: '#a78bfa' }}
            fill="none" 
            stroke="currentColor" 
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
          <div>
            <h3 className="font-medium" style={{ color: 'var(--text-primary)' }}>
              PR Chain ({chain.prs.length} PRs)
            </h3>
            <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
              {chain.prs[0]?.repo_slug} - Root: {chain.prs[0]?.source_branch}
            </p>
          </div>
        </div>
        
        <div className="flex items-center gap-3">
          {chain.needs_cascade_rebase && (
            <span 
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold"
              style={{
                background: 'linear-gradient(135deg, rgba(251, 191, 36, 0.25) 0%, rgba(245, 158, 11, 0.25) 100%)',
                color: '#fcd34d',
                border: '1px solid rgba(251, 191, 36, 0.3)'
              }}
            >
              Needs sync
            </span>
          )}
          <button
            onClick={(e) => {
              e.stopPropagation();
              setShowGraph(!showGraph);
            }}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg transition-all"
            style={{
              background: showGraph 
                ? 'linear-gradient(135deg, rgba(168, 85, 247, 0.3) 0%, rgba(139, 92, 246, 0.3) 100%)' 
                : 'rgba(255, 255, 255, 0.06)',
              color: showGraph ? '#c4b5fd' : 'var(--text-secondary)',
              border: showGraph 
                ? '1px solid rgba(139, 92, 246, 0.4)' 
                : '1px solid rgba(255, 255, 255, 0.1)',
            }}
            onMouseEnter={(e) => {
              if (!showGraph) {
                e.currentTarget.style.background = 'rgba(255, 255, 255, 0.12)';
                e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.2)';
                e.currentTarget.style.color = 'var(--text-primary)';
              }
            }}
            onMouseLeave={(e) => {
              if (!showGraph) {
                e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)';
                e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.1)';
                e.currentTarget.style.color = 'var(--text-secondary)';
              }
            }}
          >
            {showGraph ? 'Hide Graph' : 'Show Graph'}
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onCascadeRebase(chain);
            }}
            disabled={isLoading}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            style={{
              background: 'linear-gradient(135deg, #a855f7 0%, #7c3aed 100%)',
              color: 'white',
              boxShadow: '0 2px 8px rgba(139, 92, 246, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
            }}
            onMouseEnter={(e) => {
              if (!isLoading) {
                e.currentTarget.style.background = 'linear-gradient(135deg, #c084fc 0%, #a855f7 100%)';
                e.currentTarget.style.boxShadow = '0 4px 16px rgba(139, 92, 246, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'linear-gradient(135deg, #a855f7 0%, #7c3aed 100%)';
              e.currentTarget.style.boxShadow = '0 2px 8px rgba(139, 92, 246, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
              e.currentTarget.style.transform = 'translateY(0)';
            }}
          >
            Cascade Rebase All
          </button>
        </div>
      </div>
      
      {/* Chain Graph Visualization */}
      {showGraph && (
        <div className="p-4 border-b border-[var(--border-subtle)]">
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

  // For embedded mode (tab), render without the page wrapper and header
  if (embedded) {
    return (
      <div className="flex-1 overflow-auto">
        {/* Notifications */}
        {error && (
          <div className="max-w-7xl mx-auto px-4 pt-4">
            <div className="bg-red-500/20 border border-red-500/50 text-red-400 px-4 py-3 rounded-lg flex items-center justify-between">
              <span>{error}</span>
              <button onClick={() => setError(null)} className="text-red-400 hover:text-red-300">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>
        )}
        
        {successMessage && (
          <div className="max-w-7xl mx-auto px-4 pt-4">
            <div className="bg-green-500/20 border border-green-500/50 text-green-400 px-4 py-3 rounded-lg flex items-center justify-between">
              <span>{successMessage}</span>
              <button onClick={() => setSuccessMessage(null)} className="text-green-400 hover:text-green-300">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
          </div>
        )}

        {/* Main content */}
        <main className="max-w-7xl mx-auto px-4 py-6">
          {loading ? (
            <div className="flex items-center justify-center py-20">
              <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500"></div>
            </div>
          ) : prs.length === 0 ? (
            <div className="text-center py-20">
              <svg className="w-16 h-16 mx-auto text-[var(--text-muted)] mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
              </svg>
              <h2 className="text-xl font-medium text-[var(--text-primary)] mb-2">No Open PRs</h2>
              <p className="text-[var(--text-muted)]">You don't have any open pull requests to manage.</p>
            </div>
          ) : (
            <div className="space-y-6">
              {/* Summary stats */}
              <div className="grid grid-cols-5 gap-4">
                <div 
                  className="rounded-lg p-4"
                  style={{
                    background: 'var(--bg-tertiary)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  <div className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>{prs.length}</div>
                  <div className="text-sm" style={{ color: 'var(--text-muted)' }}>Total PRs</div>
                </div>
                <div 
                  className="rounded-lg p-4"
                  style={{
                    background: 'var(--bg-tertiary)',
                    border: '1px solid rgba(251, 191, 36, 0.2)',
                  }}
                >
                  <div className="text-2xl font-bold" style={{ color: '#fbbf24' }}>{prs.filter(p => p.rebase_status.needs_rebase).length}</div>
                  <div className="text-sm" style={{ color: 'var(--text-muted)' }}>Need Rebase</div>
                </div>
                <div 
                  className="rounded-lg p-4"
                  style={{
                    background: 'var(--bg-tertiary)',
                    border: '1px solid rgba(239, 68, 68, 0.2)',
                  }}
                >
                  <div className="text-2xl font-bold" style={{ color: '#f87171' }}>{prs.filter(p => p.has_conflicts).length}</div>
                  <div className="text-sm" style={{ color: 'var(--text-muted)' }}>Has Conflicts</div>
                </div>
                <div 
                  className="rounded-lg p-4"
                  style={{
                    background: 'var(--bg-tertiary)',
                    border: '1px solid rgba(139, 92, 246, 0.2)',
                  }}
                >
                  <div className="text-2xl font-bold" style={{ color: '#a78bfa' }}>{chains.length}</div>
                  <div className="text-sm" style={{ color: 'var(--text-muted)' }}>PR Chains</div>
                </div>
                <div 
                  className="rounded-lg p-4"
                  style={{
                    background: 'var(--bg-tertiary)',
                    border: pipelineStats.failed > 0 
                      ? '1px solid rgba(239, 68, 68, 0.3)' 
                      : pipelineStats.inProgress > 0
                      ? '1px solid rgba(59, 130, 246, 0.3)'
                      : '1px solid rgba(16, 185, 129, 0.2)',
                  }}
                >
                  <div className="flex items-center gap-2">
                    <div 
                      className="text-2xl font-bold" 
                      style={{ 
                        color: pipelineStats.failed > 0 
                          ? '#f87171' 
                          : pipelineStats.inProgress > 0
                          ? '#60a5fa'
                          : '#34d399'
                      }}
                    >
                      {pipelineStats.failed > 0 
                        ? pipelineStats.failed 
                        : pipelineStats.inProgress > 0 
                        ? pipelineStats.inProgress 
                        : pipelineStats.successful}
                    </div>
                    {pipelineStats.total > 0 && (
                      <span className="text-xs" style={{ color: 'var(--text-muted)' }}>/{pipelineStats.total}</span>
                    )}
                  </div>
                  <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
                    {pipelineStats.failed > 0 
                      ? 'Failed Pipelines' 
                      : pipelineStats.inProgress > 0 
                      ? 'Running Pipelines' 
                      : pipelineStats.total > 0 
                      ? 'Pipelines Passing'
                      : 'No Pipelines'}
                  </div>
                </div>
              </div>

              {/* PR Chains */}
              {chains.length > 0 && (
                <section>
                  <h2 className="text-lg font-semibold text-[var(--text-primary)] mb-4">PR Chains</h2>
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
                  <h2 className="text-lg font-semibold text-[var(--text-primary)] mb-4">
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
          <div 
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
            onClick={() => setShowSyncLogsModal(false)}
          >
            <div 
              className="w-full max-w-3xl max-h-[80vh] rounded-xl overflow-hidden shadow-2xl"
              style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-subtle)' }}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Modal Header */}
              <div 
                className="flex items-center justify-between px-6 py-4"
                style={{ borderBottom: '1px solid var(--border-subtle)' }}
              >
                <div className="flex items-center gap-3">
                  <div 
                    className="p-2 rounded-lg"
                    style={{ 
                      background: syncOperation.status === 'error' 
                        ? 'rgba(239, 68, 68, 0.1)' 
                        : syncOperation.status === 'completed'
                        ? 'rgba(16, 185, 129, 0.1)'
                        : 'rgba(59, 130, 246, 0.1)' 
                    }}
                  >
                    {syncOperation.status === 'completed' ? (
                      <svg className="w-5 h-5" style={{ color: '#10b981' }} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                      </svg>
                    ) : syncOperation.status === 'error' ? (
                      <svg className="w-5 h-5" style={{ color: '#ef4444' }} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                      </svg>
                    ) : (
                      <svg className="w-5 h-5 animate-spin" style={{ color: '#3b82f6' }} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                      </svg>
                    )}
                  </div>
                  <div>
                    <h3 className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                      Sync with Main - {syncOperation.repoSlug}
                    </h3>
                    <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                      PR #{syncOperation.prId} - {syncOperation.stage}
                    </p>
                  </div>
                </div>
                <button 
                  onClick={() => setShowSyncLogsModal(false)}
                  className="p-2 rounded-lg hover:bg-white/10 transition-colors"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
              
              {/* Progress bar */}
              <div 
                className="h-1"
                style={{ background: 'var(--bg-tertiary)' }}
              >
                <div 
                  className="h-full transition-all duration-500"
                  style={{ 
                    width: `${syncOperation.progress}%`,
                    background: syncOperation.status === 'error' 
                      ? '#ef4444'
                      : syncOperation.status === 'completed'
                      ? '#10b981'
                      : 'linear-gradient(90deg, #3b82f6 0%, #2563eb 100%)',
                  }}
                />
              </div>
              
              {/* Logs */}
              <div 
                ref={syncLogsRef}
                className="p-4 overflow-y-auto font-mono text-xs"
                style={{ 
                  maxHeight: '400px',
                  background: 'var(--bg-primary)',
                }}
              >
                {syncOperation.logs.length === 0 ? (
                  <div 
                    className="flex items-center gap-2 py-8 justify-center"
                    style={{ color: 'var(--text-muted)' }}
                  >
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
                )}
              </div>
              
              {/* Footer */}
              <div 
                className="flex items-center justify-between px-6 py-3"
                style={{ borderTop: '1px solid var(--border-subtle)', background: 'var(--bg-tertiary)' }}
              >
                <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                  {syncOperation.logs.length} log entries
                </span>
                <span 
                  className="text-xs font-medium px-2 py-1 rounded"
                  style={{ 
                    background: syncOperation.status === 'error' 
                      ? 'rgba(239, 68, 68, 0.1)' 
                      : syncOperation.status === 'completed'
                      ? 'rgba(16, 185, 129, 0.1)'
                      : 'rgba(59, 130, 246, 0.1)',
                    color: syncOperation.status === 'error' 
                      ? '#f87171' 
                      : syncOperation.status === 'completed'
                      ? '#34d399'
                      : '#60a5fa',
                  }}
                >
                  {syncOperation.progress}% complete
                </span>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // Standalone page mode (original)
  return (
    <div className="min-h-screen bg-[var(--bg-primary)]">
      {/* Header */}
      <header className="sticky top-0 z-50" style={{ background: 'var(--bg-secondary)', borderBottom: '1px solid var(--border-subtle)' }}>
        <div className="max-w-7xl mx-auto px-4 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-4">
              <button
                onClick={navigateToBoard}
                className="flex items-center gap-2 transition-colors"
                style={{ color: 'var(--text-muted)' }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.color = 'var(--text-primary)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.color = 'var(--text-muted)';
                }}
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
                </svg>
                Back to Board
              </button>
              <div className="w-px h-6" style={{ background: 'var(--border-subtle)' }} />
              <h1 className="text-xl font-semibold" style={{ color: 'var(--text-primary)' }}>PR Rebase Manager</h1>
            </div>
            
            <div className="flex items-center gap-3">
              <button
                onClick={handleRefresh}
                disabled={loading || actionLoading || syncing}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                style={{
                  background: syncing 
                    ? 'rgba(59, 130, 246, 0.2)' 
                    : 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
                  color: syncing ? '#60a5fa' : 'white',
                  boxShadow: syncing 
                    ? 'none' 
                    : '0 2px 12px rgba(59, 130, 246, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
                }}
                onMouseEnter={(e) => {
                  if (!loading && !actionLoading && !syncing) {
                    e.currentTarget.style.background = 'linear-gradient(135deg, #60a5fa 0%, #3b82f6 100%)';
                    e.currentTarget.style.boxShadow = '0 4px 20px rgba(59, 130, 246, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                    e.currentTarget.style.transform = 'translateY(-1px)';
                  }
                }}
                onMouseLeave={(e) => {
                  if (!syncing) {
                    e.currentTarget.style.background = 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)';
                    e.currentTarget.style.boxShadow = '0 2px 12px rgba(59, 130, 246, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
                    e.currentTarget.style.transform = 'translateY(0)';
                  }
                }}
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
          <div 
            className="px-4 py-1 text-xs flex items-center gap-2"
            style={{ background: 'var(--bg-primary)', borderTop: '1px solid var(--border-subtle)', color: 'var(--text-muted)' }}
          >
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
              <span 
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs"
                style={{ background: 'rgba(16, 185, 129, 0.15)', color: '#34d399' }}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-green-400 animate-pulse" />
                Auto-sync
              </span>
            )}
          </div>
        )}
      </header>

      {/* Notifications */}
      {error && (
        <div className="max-w-7xl mx-auto px-4 pt-4">
          <div className="bg-red-500/20 border border-red-500/50 text-red-400 px-4 py-3 rounded-lg flex items-center justify-between">
            <span>{error}</span>
            <button onClick={() => setError(null)} className="text-red-400 hover:text-red-300">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>
      )}
      
      {successMessage && (
        <div className="max-w-7xl mx-auto px-4 pt-4">
          <div className="bg-green-500/20 border border-green-500/50 text-green-400 px-4 py-3 rounded-lg flex items-center justify-between">
            <span>{successMessage}</span>
            <button onClick={() => setSuccessMessage(null)} className="text-green-400 hover:text-green-300">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>
      )}

      {/* Main content */}
      <main className="max-w-7xl mx-auto px-4 py-6">
        {loading ? (
          <div className="flex items-center justify-center py-20">
            <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-500"></div>
          </div>
        ) : prs.length === 0 ? (
          <div className="text-center py-20">
            <svg className="w-16 h-16 mx-auto text-[var(--text-muted)] mb-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
            </svg>
            <h2 className="text-xl font-medium text-[var(--text-primary)] mb-2">No Open PRs</h2>
            <p className="text-[var(--text-muted)]">You don't have any open pull requests to manage.</p>
          </div>
        ) : (
          <div className="space-y-6">
            {/* Summary stats */}
            <div className="grid grid-cols-5 gap-4">
              <div 
                className="rounded-lg p-4"
                style={{
                  background: 'var(--bg-tertiary)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <div className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>{prs.length}</div>
                <div className="text-sm" style={{ color: 'var(--text-muted)' }}>Total PRs</div>
              </div>
              <div 
                className="rounded-lg p-4"
                style={{
                  background: 'var(--bg-tertiary)',
                  border: '1px solid rgba(251, 191, 36, 0.2)',
                }}
              >
                <div className="text-2xl font-bold" style={{ color: '#fbbf24' }}>{prs.filter(p => p.rebase_status.needs_rebase).length}</div>
                <div className="text-sm" style={{ color: 'var(--text-muted)' }}>Need Rebase</div>
              </div>
              <div 
                className="rounded-lg p-4"
                style={{
                  background: 'var(--bg-tertiary)',
                  border: '1px solid rgba(239, 68, 68, 0.2)',
                }}
              >
                <div className="text-2xl font-bold" style={{ color: '#f87171' }}>{prs.filter(p => p.has_conflicts).length}</div>
                <div className="text-sm" style={{ color: 'var(--text-muted)' }}>Has Conflicts</div>
              </div>
              <div 
                className="rounded-lg p-4"
                style={{
                  background: 'var(--bg-tertiary)',
                  border: '1px solid rgba(139, 92, 246, 0.2)',
                }}
              >
                <div className="text-2xl font-bold" style={{ color: '#a78bfa' }}>{chains.length}</div>
                <div className="text-sm" style={{ color: 'var(--text-muted)' }}>PR Chains</div>
              </div>
              <div 
                className="rounded-lg p-4"
                style={{
                  background: 'var(--bg-tertiary)',
                  border: pipelineStats.failed > 0 
                    ? '1px solid rgba(239, 68, 68, 0.3)' 
                    : pipelineStats.inProgress > 0
                    ? '1px solid rgba(59, 130, 246, 0.3)'
                    : '1px solid rgba(16, 185, 129, 0.2)',
                }}
              >
                <div className="flex items-center gap-2">
                  <div 
                    className="text-2xl font-bold" 
                    style={{ 
                      color: pipelineStats.failed > 0 
                        ? '#f87171' 
                        : pipelineStats.inProgress > 0
                        ? '#60a5fa'
                        : '#34d399'
                    }}
                  >
                    {pipelineStats.failed > 0 
                      ? pipelineStats.failed 
                      : pipelineStats.inProgress > 0 
                      ? pipelineStats.inProgress 
                      : pipelineStats.successful}
                  </div>
                  {pipelineStats.total > 0 && (
                    <span className="text-xs" style={{ color: 'var(--text-muted)' }}>/{pipelineStats.total}</span>
                  )}
                </div>
                <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
                  {pipelineStats.failed > 0 
                    ? 'Failed Pipelines' 
                    : pipelineStats.inProgress > 0 
                    ? 'Running Pipelines' 
                    : pipelineStats.total > 0 
                    ? 'Pipelines Passing'
                    : 'No Pipelines'}
                </div>
              </div>
            </div>

            {/* PR Chains */}
            {chains.length > 0 && (
              <section>
                <h2 className="text-lg font-semibold text-[var(--text-primary)] mb-4">PR Chains</h2>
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
                <h2 className="text-lg font-semibold text-[var(--text-primary)] mb-4">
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
        <div 
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
          onClick={() => setShowSyncLogsModal(false)}
        >
          <div 
            className="w-full max-w-3xl max-h-[80vh] rounded-xl overflow-hidden shadow-2xl"
            style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border-subtle)' }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div 
              className="flex items-center justify-between px-6 py-4"
              style={{ borderBottom: '1px solid var(--border-subtle)' }}
            >
              <div className="flex items-center gap-3">
                <div 
                  className="p-2 rounded-lg"
                  style={{ 
                    background: syncOperation.status === 'error' 
                      ? 'rgba(239, 68, 68, 0.1)' 
                      : syncOperation.status === 'completed'
                      ? 'rgba(16, 185, 129, 0.1)'
                      : 'rgba(59, 130, 246, 0.1)' 
                  }}
                >
                  {syncOperation.status === 'completed' ? (
                    <svg className="w-5 h-5" style={{ color: '#10b981' }} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    </svg>
                  ) : syncOperation.status === 'error' ? (
                    <svg className="w-5 h-5" style={{ color: '#ef4444' }} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                  ) : (
                    <svg className="w-5 h-5 animate-spin" style={{ color: '#3b82f6' }} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                    </svg>
                  )}
                </div>
                <div>
                  <h3 className="font-semibold" style={{ color: 'var(--text-primary)' }}>
                    Sync with Main - {syncOperation.repoSlug}
                  </h3>
                  <p className="text-sm" style={{ color: 'var(--text-muted)' }}>
                    PR #{syncOperation.prId} - {syncOperation.stage}
                  </p>
                </div>
              </div>
              <button 
                onClick={() => setShowSyncLogsModal(false)}
                className="p-2 rounded-lg hover:bg-white/10 transition-colors"
                style={{ color: 'var(--text-muted)' }}
              >
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            
            {/* Progress bar */}
            <div 
              className="h-1"
              style={{ background: 'var(--bg-tertiary)' }}
            >
              <div 
                className="h-full transition-all duration-500"
                style={{ 
                  width: `${syncOperation.progress}%`,
                  background: syncOperation.status === 'error' 
                    ? '#ef4444'
                    : syncOperation.status === 'completed'
                    ? '#10b981'
                    : 'linear-gradient(90deg, #3b82f6 0%, #2563eb 100%)',
                }}
              />
            </div>
            
            {/* Logs */}
            <div 
              ref={syncLogsRef}
              className="p-4 overflow-y-auto font-mono text-xs"
              style={{ 
                maxHeight: '400px',
                background: 'var(--bg-primary)',
              }}
            >
              {syncOperation.logs.length === 0 ? (
                <div 
                  className="flex items-center gap-2 py-8 justify-center"
                  style={{ color: 'var(--text-muted)' }}
                >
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
              )}
            </div>
            
            {/* Footer */}
            <div 
              className="flex items-center justify-between px-6 py-3"
              style={{ borderTop: '1px solid var(--border-subtle)', background: 'var(--bg-tertiary)' }}
            >
              <span className="text-xs" style={{ color: 'var(--text-muted)' }}>
                {syncOperation.logs.length} log entries
              </span>
              <span 
                className="text-xs font-medium px-2 py-1 rounded"
                style={{ 
                  background: syncOperation.status === 'error' 
                    ? 'rgba(239, 68, 68, 0.1)' 
                    : syncOperation.status === 'completed'
                    ? 'rgba(16, 185, 129, 0.1)'
                    : 'rgba(59, 130, 246, 0.1)',
                  color: syncOperation.status === 'error' 
                    ? '#f87171' 
                    : syncOperation.status === 'completed'
                    ? '#34d399'
                    : '#60a5fa',
                }}
              >
                {syncOperation.progress}% complete
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
