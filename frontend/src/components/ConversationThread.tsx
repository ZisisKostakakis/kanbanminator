import { useMemo, type JSX } from 'react';

interface ConversationMessage {
  author: string;
  type: 'comment' | 'reply';
  content: string;
}

interface ConversationThread {
  messages: ConversationMessage[];
}

interface ConversationThreadProps {
  content: string;
  fallbackAuthor?: string | null;  // Used when parsing fails
}

// Parse the raw conversation content into structured threads
function parseConversation(content: string): ConversationThread[] {
  const threads: ConversationThread[] = [];
  
  // Split by double newlines that precede a quoted section (each quoted block is a thread)
  // The format uses "**Name** (Comment/Reply):" pattern
  const threadBlocks = content.split(/\n\s*"\s*\n/).filter(Boolean);
  
  // If no quoted blocks, try parsing as a single block
  if (threadBlocks.length <= 1) {
    const singleThread = parseThreadBlock(content);
    if (singleThread.messages.length > 0) {
      threads.push(singleThread);
    }
    return threads;
  }
  
  for (const block of threadBlocks) {
    const cleanBlock = block.replace(/^"|"$/g, '').trim();
    if (cleanBlock) {
      const thread = parseThreadBlock(cleanBlock);
      if (thread.messages.length > 0) {
        threads.push(thread);
      }
    }
  }
  
  return threads;
}

function parseThreadBlock(block: string): ConversationThread {
  const messages: ConversationMessage[] = [];
  
  // Clean up the block - remove leading/trailing quotes
  let cleanBlock = block.replace(/^"|"$/g, '').trim();
  
  // Split by the horizontal rule separator (---)
  const parts = cleanBlock.split(/\n\s*---\s*\n/);
  
  for (const part of parts) {
    const trimmedPart = part.trim();
    if (!trimmedPart) continue;
    
    // Match pattern: **Name** (Comment/Reply):
    const headerMatch = trimmedPart.match(/^\*\*([^*]+)\*\*\s*\((Comment|Reply)\):\s*/i);
    
    if (headerMatch) {
      const author = headerMatch[1].trim();
      const type = headerMatch[2].toLowerCase() as 'comment' | 'reply';
      const content = trimmedPart.slice(headerMatch[0].length).trim();
      
      messages.push({ author, type, content });
    } else {
      // If no header match, check if it's continuation of content or a new message
      // Try alternative patterns
      const altMatch = trimmedPart.match(/^([A-Za-z\s]+)\s*\((Comment|Reply)\):\s*/i);
      if (altMatch) {
        const author = altMatch[1].trim();
        const type = altMatch[2].toLowerCase() as 'comment' | 'reply';
        const content = trimmedPart.slice(altMatch[0].length).trim();
        messages.push({ author, type, content });
      } else if (messages.length === 0) {
        // If no messages yet, treat the whole thing as a comment
        messages.push({
          author: 'Unknown',
          type: 'comment',
          content: trimmedPart
        });
      }
    }
  }
  
  return { messages };
}

// Generate consistent color for an author
function getAuthorColor(author: string): string {
  const colors = [
    '#3b82f6', // blue
    '#10b981', // green
    '#f59e0b', // amber
    '#8b5cf6', // purple
    '#ec4899', // pink
    '#06b6d4', // cyan
    '#f97316', // orange
    '#6366f1', // indigo
  ];
  
  let hash = 0;
  for (let i = 0; i < author.length; i++) {
    hash = author.charCodeAt(i) + ((hash << 5) - hash);
  }
  return colors[Math.abs(hash) % colors.length];
}

// Get initials from author name
function getInitials(author: string): string {
  return author
    .split(' ')
    .map(word => word[0])
    .join('')
    .toUpperCase()
    .slice(0, 2);
}

// Format markdown-like content for display
function formatContent(content: string): JSX.Element[] {
  const lines = content.split('\n');
  const elements: JSX.Element[] = [];
  let inList = false;
  let listItems: string[] = [];
  
  const flushList = () => {
    if (listItems.length > 0) {
      elements.push(
        <ul key={`list-${elements.length}`} className="list-disc list-inside space-y-1 my-2 ml-2">
          {listItems.map((item, i) => (
            <li key={i} className="text-sm" style={{ color: 'var(--text-secondary)' }}>
              {formatInlineText(item)}
            </li>
          ))}
        </ul>
      );
      listItems = [];
    }
    inList = false;
  };
  
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmedLine = line.trim();
    
    // Check for list items
    if (trimmedLine.startsWith('* ') || trimmedLine.startsWith('- ')) {
      inList = true;
      listItems.push(trimmedLine.slice(2));
      continue;
    }
    
    // Flush list if we're no longer in a list
    if (inList && !trimmedLine.startsWith('* ') && !trimmedLine.startsWith('- ')) {
      flushList();
    }
    
    // Skip empty lines but add spacing
    if (!trimmedLine) {
      if (elements.length > 0) {
        elements.push(<div key={`spacer-${i}`} className="h-2" />);
      }
      continue;
    }
    
    // Regular paragraph
    elements.push(
      <p key={i} className="text-sm leading-relaxed" style={{ color: 'var(--text-primary)' }}>
        {formatInlineText(trimmedLine)}
      </p>
    );
  }
  
  // Flush any remaining list items
  flushList();
  
  return elements;
}

// Format inline text (bold, code, etc.)
function formatInlineText(text: string): (string | JSX.Element)[] {
  const result: (string | JSX.Element)[] = [];
  let remaining = text;
  let keyIndex = 0;
  
  while (remaining) {
    // Check for inline code
    const codeMatch = remaining.match(/`([^`]+)`/);
    // Check for bold
    const boldMatch = remaining.match(/\*\*([^*]+)\*\*/);
    
    // Find which comes first
    const codeIndex = codeMatch ? remaining.indexOf(codeMatch[0]) : Infinity;
    const boldIndex = boldMatch ? remaining.indexOf(boldMatch[0]) : Infinity;
    
    if (codeIndex === Infinity && boldIndex === Infinity) {
      result.push(remaining);
      break;
    }
    
    if (codeIndex < boldIndex) {
      if (codeIndex > 0) {
        result.push(remaining.slice(0, codeIndex));
      }
      result.push(
        <code 
          key={`code-${keyIndex++}`}
          className="px-1.5 py-0.5 rounded text-xs font-mono"
          style={{ background: 'var(--bg-elevated)', color: '#60a5fa' }}
        >
          {codeMatch![1]}
        </code>
      );
      remaining = remaining.slice(codeIndex + codeMatch![0].length);
    } else {
      if (boldIndex > 0) {
        result.push(remaining.slice(0, boldIndex));
      }
      result.push(
        <strong key={`bold-${keyIndex++}`} style={{ color: 'var(--text-primary)' }}>
          {boldMatch![1]}
        </strong>
      );
      remaining = remaining.slice(boldIndex + boldMatch![0].length);
    }
  }
  
  return result;
}

export function ConversationThread({ content, fallbackAuthor }: ConversationThreadProps) {
  const threads = useMemo(() => parseConversation(content), [content]);
  
  // Replace "Unknown" authors with fallbackAuthor if provided
  const processedThreads = useMemo(() => {
    if (!fallbackAuthor) return threads;
    return threads.map(thread => ({
      ...thread,
      messages: thread.messages.map((msg, idx) => ({
        ...msg,
        // Only use fallback for the first message if author is Unknown
        author: (msg.author === 'Unknown' && idx === 0) ? fallbackAuthor : msg.author
      }))
    }));
  }, [threads, fallbackAuthor]);
  
  // If parsing didn't work well and no fallback author, fall back to raw display
  const hasUnknownAuthor = processedThreads.length === 1 && 
    processedThreads[0].messages.length === 1 && 
    processedThreads[0].messages[0].author === 'Unknown';
  
  if (processedThreads.length === 0 || hasUnknownAuthor) {
    return (
      <p className="text-sm leading-relaxed whitespace-pre-wrap" style={{ color: 'var(--text-primary)' }}>
        {content}
      </p>
    );
  }
  
  return (
    <div className="space-y-4">
      {processedThreads.map((thread, threadIndex) => (
        <div 
          key={threadIndex}
          className="rounded-lg overflow-hidden"
          style={{ 
            background: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)'
          }}
        >
          {thread.messages.map((message, messageIndex) => {
            const authorColor = getAuthorColor(message.author);
            const isReply = message.type === 'reply';
            
            return (
              <div 
                key={messageIndex}
                className={`p-3 ${isReply ? 'pl-10' : ''}`}
                style={{ 
                  borderTop: messageIndex > 0 ? '1px solid var(--border-subtle)' : undefined,
                  background: isReply ? 'rgba(255, 255, 255, 0.02)' : undefined
                }}
              >
                <div className="flex items-start gap-3">
                  {/* Avatar */}
                  <div 
                    className="flex-shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-xs font-semibold"
                    style={{ 
                      background: `${authorColor}20`,
                      color: authorColor
                    }}
                  >
                    {getInitials(message.author)}
                  </div>
                  
                  {/* Content */}
                  <div className="flex-1 min-w-0">
                    {/* Author and type */}
                    <div className="flex items-center gap-2 mb-1.5">
                      <span 
                        className="font-semibold text-sm"
                        style={{ color: authorColor }}
                      >
                        {message.author}
                      </span>
                      <span 
                        className={`text-xs px-1.5 py-0.5 rounded ${
                          isReply 
                            ? 'bg-blue-500/10 text-blue-400' 
                            : 'bg-purple-500/10 text-purple-400'
                        }`}
                      >
                        {isReply ? 'Reply' : 'Comment'}
                      </span>
                    </div>
                    
                    {/* Message content */}
                    <div className="space-y-1">
                      {formatContent(message.content)}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
