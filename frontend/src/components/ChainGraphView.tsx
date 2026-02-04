import { useMemo } from 'react';
import type { PullRequest, PRChain } from '../types';

interface ChainGraphViewProps {
  chain: PRChain;
  onPRClick?: (pr: PullRequest) => void;
  onCascadeRebase?: (chain: PRChain) => void;
}

interface GraphNode {
  pr: PullRequest;
  x: number;
  y: number;
  level: number;
}

interface GraphEdge {
  from: GraphNode;
  to: GraphNode;
}

export function ChainGraphView({ chain, onPRClick, onCascadeRebase }: ChainGraphViewProps) {
  const { nodes, edges, width, height } = useMemo(() => {
    const nodeWidth = 200;
    const nodeHeight = 80;
    const horizontalGap = 60;
    const verticalGap = 40;
    
    // Sort PRs by chain depth
    const sortedPRs = [...chain.prs].sort(
      (a, b) => a.chain_info.chain_depth - b.chain_info.chain_depth
    );
    
    // Create nodes
    const graphNodes: GraphNode[] = sortedPRs.map((pr, index) => ({
      pr,
      x: 20 + index * (nodeWidth + horizontalGap),
      y: 20,
      level: pr.chain_info.chain_depth,
    }));
    
    // Create edges
    const graphEdges: GraphEdge[] = [];
    for (let i = 0; i < graphNodes.length - 1; i++) {
      graphEdges.push({
        from: graphNodes[i],
        to: graphNodes[i + 1],
      });
    }
    
    const totalWidth = Math.max(400, graphNodes.length * (nodeWidth + horizontalGap) + 40);
    const totalHeight = nodeHeight + 60;
    
    return {
      nodes: graphNodes,
      edges: graphEdges,
      width: totalWidth,
      height: totalHeight,
    };
  }, [chain.prs]);

  const getStatusColor = (pr: PullRequest) => {
    if (pr.has_conflicts || pr.rebase_status.has_conflicts) return '#ef4444'; // red
    if (pr.rebase_status.needs_rebase) return '#eab308'; // yellow
    return '#22c55e'; // green
  };

  const getStatusText = (pr: PullRequest) => {
    if (pr.has_conflicts || pr.rebase_status.has_conflicts) return 'Conflicts';
    if (pr.rebase_status.needs_rebase) return `${pr.rebase_status.behind_count} behind`;
    return 'Up to date';
  };

  return (
    <div 
      className="rounded-lg p-4"
      style={{
        background: 'var(--bg-secondary)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      {/* Header */}
      <div className="flex items-center justify-between mb-4">
        <div>
          <h3 className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>Chain Dependency Graph</h3>
          <p className="text-xs" style={{ color: 'var(--text-muted)' }}>
            {chain.prs.length} PRs in chain - Arrows show "depends on" relationship
          </p>
        </div>
        {onCascadeRebase && (
          <button
            onClick={() => onCascadeRebase(chain)}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg transition-all"
            style={{
              background: 'linear-gradient(135deg, #a855f7 0%, #7c3aed 100%)',
              color: 'white',
              boxShadow: '0 2px 8px rgba(139, 92, 246, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.background = 'linear-gradient(135deg, #c084fc 0%, #a855f7 100%)';
              e.currentTarget.style.boxShadow = '0 4px 16px rgba(139, 92, 246, 0.5), inset 0 1px 0 rgba(255, 255, 255, 0.2)';
              e.currentTarget.style.transform = 'translateY(-1px)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.background = 'linear-gradient(135deg, #a855f7 0%, #7c3aed 100%)';
              e.currentTarget.style.boxShadow = '0 2px 8px rgba(139, 92, 246, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.15)';
              e.currentTarget.style.transform = 'translateY(0)';
            }}
          >
            Cascade Rebase All
          </button>
        )}
      </div>

      {/* Graph */}
      <div className="overflow-x-auto">
        <svg
          width={width}
          height={height}
          className="min-w-full"
          style={{ minHeight: height }}
        >
          <defs>
            {/* Arrow marker - points left (showing "depends on" relationship) */}
            <marker
              id="arrowhead"
              markerWidth="10"
              markerHeight="7"
              refX="1"
              refY="3.5"
              orient="auto"
            >
              <polygon
                points="10 0, 0 3.5, 10 7"
                fill="var(--text-muted)"
              />
            </marker>
          </defs>

          {/* Edges - arrows point from child to parent (showing dependency) */}
          {edges.map((edge, index) => {
            // Draw line from child (right) to parent (left)
            // Arrow starts at child's left edge and points to parent's right edge
            const fromX = edge.to.x;  // Child's left edge
            const fromY = edge.to.y + 40;
            const toX = edge.from.x + 200;  // Parent's right edge
            const toY = edge.from.y + 40;
            
            return (
              <g key={`edge-${index}`}>
                <line
                  x1={fromX}
                  y1={fromY}
                  x2={toX + 10}
                  y2={toY}
                  stroke="var(--text-muted)"
                  strokeWidth="2"
                  markerEnd="url(#arrowhead)"
                />
              </g>
            );
          })}

          {/* Nodes */}
          {nodes.map((node, index) => (
            <g
              key={`node-${node.pr.id}`}
              transform={`translate(${node.x}, ${node.y})`}
              className="cursor-pointer"
              onClick={() => onPRClick?.(node.pr)}
            >
              {/* Node background */}
              <rect
                width="200"
                height="80"
                rx="8"
                fill="var(--bg-primary)"
                stroke={getStatusColor(node.pr)}
                strokeWidth="2"
                className="transition-all hover:stroke-[3px]"
              />
              
              {/* Root badge */}
              {node.pr.chain_info.is_root && (
                <g transform="translate(8, 8)">
                  <rect
                    width="40"
                    height="16"
                    rx="4"
                    fill="rgba(168, 85, 247, 0.2)"
                  />
                  <text
                    x="20"
                    y="12"
                    textAnchor="middle"
                    fill="#a855f7"
                    fontSize="10"
                    fontWeight="500"
                  >
                    ROOT
                  </text>
                </g>
              )}
              
              {/* PR number and repo */}
              <text
                x="10"
                y="35"
                fill="var(--text-primary)"
                fontSize="12"
                fontWeight="600"
              >
                #{node.pr.id} - {node.pr.repo_slug}
              </text>
              
              {/* Branch name */}
              <text
                x="10"
                y="52"
                fill="var(--text-muted)"
                fontSize="10"
                fontFamily="monospace"
              >
                {node.pr.source_branch.length > 25
                  ? node.pr.source_branch.slice(0, 22) + '...'
                  : node.pr.source_branch}
              </text>
              
              {/* Status indicator */}
              <g transform="translate(10, 60)">
                <circle
                  cx="5"
                  cy="5"
                  r="5"
                  fill={getStatusColor(node.pr)}
                />
                <text
                  x="15"
                  y="9"
                  fill={getStatusColor(node.pr)}
                  fontSize="10"
                >
                  {getStatusText(node.pr)}
                </text>
              </g>
              
              {/* Position indicator */}
              <text
                x="190"
                y="75"
                textAnchor="end"
                fill="var(--text-muted)"
                fontSize="10"
              >
                {index + 1}/{nodes.length}
              </text>
            </g>
          ))}

          {/* Legend */}
          <g transform={`translate(${width - 180}, ${height - 25})`}>
            <text x="0" y="10" fill="var(--text-muted)" fontSize="10">Legend:</text>
            <circle cx="50" cy="6" r="4" fill="#22c55e" />
            <text x="58" y="10" fill="var(--text-muted)" fontSize="9">OK</text>
            <circle cx="85" cy="6" r="4" fill="#eab308" />
            <text x="93" y="10" fill="var(--text-muted)" fontSize="9">Behind</text>
            <circle cx="130" cy="6" r="4" fill="#ef4444" />
            <text x="138" y="10" fill="var(--text-muted)" fontSize="9">Conflict</text>
          </g>
        </svg>
      </div>

      {/* Chain summary */}
      <div className="mt-4 pt-4" style={{ borderTop: '1px solid var(--border-subtle)' }}>
        <div className="flex items-center gap-6 text-xs" style={{ color: 'var(--text-muted)' }}>
          <div>
            <span className="font-medium" style={{ color: 'var(--text-primary)' }}>Root:</span>{' '}
            {chain.prs[0]?.source_branch}
          </div>
          <div>
            <span className="font-medium" style={{ color: 'var(--text-primary)' }}>Target:</span>{' '}
            {chain.prs[0]?.destination_branch}
          </div>
          <div>
            <span className="font-medium" style={{ color: 'var(--text-primary)' }}>Status:</span>{' '}
            {chain.needs_cascade_rebase ? (
              <span style={{ color: '#fbbf24' }}>Needs sync</span>
            ) : (
              <span style={{ color: '#34d399' }}>Synced</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
