import { useState, useEffect } from 'react';
import { 
  rebasePR, 
  syncPRWithMain, 
  cascadeRebaseChain,
  triggerSync 
} from '../api';
import { SquashModal } from './SquashModal';
import { ChainGraphView } from './ChainGraphView';
import { ConflictEditor } from './ConflictEditor';
import { useApp } from '../context/AppContext';
import type { PullRequest, PRChain, RebaseResult } from '../types';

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
  onRebase: (pr: PullRequest) => void;
  onSyncMain: (pr: PullRequest) => void;
  onSquash: (pr: PullRequest) => void;
  isLoading: boolean;
  isChained?: boolean;
  chainDepth?: number;
}

function PRCard({ pr, onRebase, onSyncMain, onSquash, isLoading, isChained, chainDepth = 0 }: PRCardProps) {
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
        </div>
        
        {/* Actions */}
        <div className="flex flex-col gap-2">
          <button
            onClick={() => onSyncMain(pr)}
            disabled={isLoading || pr.rebase_status.in_progress}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            style={{
              background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
              color: 'white',
              boxShadow: '0 2px 8px rgba(59, 130, 246, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
            }}
            onMouseEnter={(e) => {
              if (!isLoading && !pr.rebase_status.in_progress) {
                e.currentTarget.style.background = 'linear-gradient(135deg, #60a5fa 0%, #3b82f6 100%)';
                e.currentTarget.style.boxShadow = '0 4px 16px rgba(59, 130, 246, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
                e.currentTarget.style.transform = 'translateY(-1px)';
              }
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)';
              e.currentTarget.style.boxShadow = '0 2px 8px rgba(59, 130, 246, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
              e.currentTarget.style.transform = 'translateY(0)';
            }}
          >
            Sync with main
          </button>
          <button
            onClick={() => onRebase(pr)}
            disabled={isLoading || !needsRebase || pr.rebase_status.in_progress}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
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
            className="px-3 py-1.5 text-xs font-semibold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed"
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
  onCascadeRebase: (chain: PRChain) => void;
  onRebase: (pr: PullRequest) => void;
  onSyncMain: (pr: PullRequest) => void;
  onSquash: (pr: PullRequest) => void;
  isLoading: boolean;
}

function ChainCard({ chain, onCascadeRebase, onRebase, onSyncMain, onSquash, isLoading }: ChainCardProps) {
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
          {chain.prs.map((pr, index) => (
            <PRCard
              key={pr.id}
              pr={pr}
              onRebase={onRebase}
              onSyncMain={onSyncMain}
              onSquash={onSquash}
              isLoading={isLoading}
              isChained
              chainDepth={index}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function PRRebasePage({ embedded = false, onNavigateBack }: PRManagerContentProps = {}) {
  // Use cached PR data from context
  const { 
    prData, 
    prDataLoading, 
    prDataError, 
    prLastSyncTime, 
    refreshPRData,
    syncStatus,
    settings,
  } = useApp();
  
  const [actionLoading, setActionLoading] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [squashModalPR, setSquashModalPR] = useState<PullRequest | null>(null);
  const [conflictPR, setConflictPR] = useState<{ repoSlug: string; prId: number } | null>(null);
  const [syncing, setSyncing] = useState(false);

  // Load PR data on first mount if not already loaded
  // Skip if embedded - parent component handles loading
  useEffect(() => {
    if (!embedded && prData.length === 0 && !prDataLoading && !prDataError) {
      refreshPRData();
    }
  }, [embedded, prData.length, prDataLoading, prDataError, refreshPRData]);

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
        refreshPRData();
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
      setActionLoading(true);
      setError(null);
      const result = await syncPRWithMain(pr.repo_slug, pr.id);
      if (result.success) {
        setSuccessMessage(`Successfully synced ${pr.source_branch} with main`);
        setTimeout(() => setSuccessMessage(null), 3000);
        refreshPRData();
      } else if (result.conflicts) {
        // Open conflict editor
        setConflictPR({ repoSlug: pr.repo_slug, prId: pr.id });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to sync with main');
    } finally {
      setActionLoading(false);
    }
  };

  const handleCascadeRebase = async (chain: PRChain) => {
    try {
      setActionLoading(true);
      setError(null);
      const rootPr = chain.prs[0];
      const result = await cascadeRebaseChain(rootPr.repo_slug, rootPr.id);
      if (result.success) {
        setSuccessMessage(`Successfully rebased entire chain (${chain.prs.length} PRs)`);
        setTimeout(() => setSuccessMessage(null), 3000);
        refreshPRData();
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
    refreshPRData();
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
    refreshPRData();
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
              <div className="grid grid-cols-4 gap-4">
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
                        onCascadeRebase={handleCascadeRebase}
                        onRebase={handleRebase}
                        onSyncMain={handleSyncMain}
                        onSquash={handleSquash}
                        isLoading={actionLoading}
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
                    {standalone.map(pr => (
                      <PRCard
                        key={pr.id}
                        pr={pr}
                        onRebase={handleRebase}
                        onSyncMain={handleSyncMain}
                        onSquash={handleSquash}
                        isLoading={actionLoading}
                      />
                    ))}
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
            <div className="grid grid-cols-4 gap-4">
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
                      onCascadeRebase={handleCascadeRebase}
                      onRebase={handleRebase}
                      onSyncMain={handleSyncMain}
                      onSquash={handleSquash}
                      isLoading={actionLoading}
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
                  {standalone.map(pr => (
                    <PRCard
                      key={pr.id}
                      pr={pr}
                      onRebase={handleRebase}
                      onSyncMain={handleSyncMain}
                      onSquash={handleSquash}
                      isLoading={actionLoading}
                    />
                  ))}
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
    </div>
  );
}
