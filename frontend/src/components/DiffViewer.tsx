import { useMemo } from 'react';

interface DiffViewerProps {
  diff: string;
  viewType?: 'split' | 'unified';
}

interface DiffLine {
  type: 'add' | 'remove' | 'context' | 'header' | 'range';
  content: string;
  oldLineNo?: number;
  newLineNo?: number;
}

// Parse a unified diff string into structured lines
function parseDiff(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  const rawLines = diff.split('\n');
  
  let oldLineNo = 0;
  let newLineNo = 0;
  
  for (const line of rawLines) {
    if (line.startsWith('diff --git') || line.startsWith('index ')) {
      lines.push({ type: 'header', content: line });
    } else if (line.startsWith('---') || line.startsWith('+++')) {
      lines.push({ type: 'header', content: line });
    } else if (line.startsWith('@@')) {
      // Parse the range header: @@ -1,5 +1,6 @@
      const match = line.match(/@@ -(\d+),?\d* \+(\d+),?\d* @@/);
      if (match) {
        oldLineNo = parseInt(match[1], 10) - 1;
        newLineNo = parseInt(match[2], 10) - 1;
      }
      lines.push({ type: 'range', content: line });
    } else if (line.startsWith('+')) {
      newLineNo++;
      lines.push({ 
        type: 'add', 
        content: line.slice(1),
        newLineNo,
      });
    } else if (line.startsWith('-')) {
      oldLineNo++;
      lines.push({ 
        type: 'remove', 
        content: line.slice(1),
        oldLineNo,
      });
    } else if (line.startsWith(' ') || line === '') {
      oldLineNo++;
      newLineNo++;
      lines.push({ 
        type: 'context', 
        content: line.slice(1) || '',
        oldLineNo,
        newLineNo,
      });
    }
  }
  
  return lines;
}

export function DiffViewer({ diff, viewType = 'unified' }: DiffViewerProps) {
  const lines = useMemo(() => parseDiff(diff), [diff]);
  
  if (!diff.trim()) {
    return (
      <div 
        className="p-4 rounded-lg text-sm text-center"
        style={{ background: 'var(--bg-tertiary)', color: 'var(--text-muted)' }}
      >
        No changes to display
      </div>
    );
  }

  return (
    <div 
      className="rounded-lg overflow-hidden text-xs font-mono"
      style={{ 
        background: 'var(--bg-tertiary)',
        border: '1px solid var(--border-subtle)',
      }}
    >
      {/* Header */}
      <div 
        className="px-4 py-2 text-xs font-medium"
        style={{ 
          background: 'var(--bg-secondary)',
          borderBottom: '1px solid var(--border-subtle)',
          color: 'var(--text-muted)',
        }}
      >
        Diff Preview
      </div>
      
      {/* Diff content */}
      <div className="overflow-x-auto">
        <table className="w-full">
          <tbody>
            {lines.map((line, index) => {
              let bgColor = 'transparent';
              let textColor = 'var(--text-secondary)';
              let gutterBg = 'rgba(255, 255, 255, 0.03)';
              let prefix = '';
              
              if (line.type === 'add') {
                bgColor = 'rgba(52, 211, 153, 0.1)';
                textColor = '#34d399';
                gutterBg = 'rgba(52, 211, 153, 0.15)';
                prefix = '+';
              } else if (line.type === 'remove') {
                bgColor = 'rgba(248, 113, 113, 0.1)';
                textColor = '#f87171';
                gutterBg = 'rgba(248, 113, 113, 0.15)';
                prefix = '-';
              } else if (line.type === 'header') {
                bgColor = 'rgba(96, 165, 250, 0.05)';
                textColor = '#60a5fa';
              } else if (line.type === 'range') {
                bgColor = 'rgba(139, 92, 246, 0.1)';
                textColor = '#a78bfa';
              }
              
              return (
                <tr key={index} style={{ background: bgColor }}>
                  {/* Line numbers */}
                  {(line.type === 'add' || line.type === 'remove' || line.type === 'context') && (
                    <>
                      <td 
                        className="px-2 py-0.5 select-none text-right w-10"
                        style={{ 
                          background: gutterBg,
                          color: 'var(--text-muted)',
                          borderRight: '1px solid var(--border-subtle)',
                        }}
                      >
                        {line.type !== 'add' && line.oldLineNo}
                      </td>
                      <td 
                        className="px-2 py-0.5 select-none text-right w-10"
                        style={{ 
                          background: gutterBg,
                          color: 'var(--text-muted)',
                          borderRight: '1px solid var(--border-subtle)',
                        }}
                      >
                        {line.type !== 'remove' && line.newLineNo}
                      </td>
                    </>
                  )}
                  
                  {/* Content */}
                  <td 
                    className="px-3 py-0.5 whitespace-pre"
                    style={{ color: textColor }}
                    colSpan={line.type === 'header' || line.type === 'range' ? 3 : 1}
                  >
                    {prefix && <span className="select-none mr-2">{prefix}</span>}
                    {line.content}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
