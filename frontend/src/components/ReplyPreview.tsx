import Markdown from 'react-markdown';

interface ReplyPreviewProps {
  content: string;
  onEdit?: () => void;
  onPost?: () => void;
}

export function ReplyPreview({ content, onEdit, onPost }: ReplyPreviewProps) {
  if (!content.trim()) {
    return (
      <div 
        className="p-4 rounded-lg text-sm text-center"
        style={{ background: 'var(--bg-tertiary)', color: 'var(--text-muted)' }}
      >
        No reply content
      </div>
    );
  }

  return (
    <div 
      className="rounded-xl overflow-hidden"
      style={{ 
        background: 'var(--bg-tertiary)', 
        border: '1px solid var(--border-subtle)' 
      }}
    >
      {/* Preview header */}
      <div 
        className="flex items-center justify-between px-4 py-2"
        style={{ 
          background: 'var(--bg-secondary)',
          borderBottom: '1px solid var(--border-subtle)',
        }}
      >
        <span className="text-xs font-medium" style={{ color: 'var(--text-muted)' }}>
          Reply Preview
        </span>
        <div className="flex items-center gap-2">
          {onEdit && (
            <button
              onClick={onEdit}
              className="text-xs px-2 py-1 rounded hover:bg-white/5"
              style={{ color: '#60a5fa' }}
            >
              Edit
            </button>
          )}
          {onPost && (
            <button
              onClick={onPost}
              className="text-xs px-3 py-1 rounded-lg font-medium"
              style={{
                background: 'linear-gradient(135deg, #3b82f6 0%, #2563eb 100%)',
                color: 'white',
              }}
            >
              Post
            </button>
          )}
        </div>
      </div>

      {/* Preview content - styled like Bitbucket */}
      <div 
        className="p-4"
        style={{ background: 'var(--bg-elevated)' }}
      >
        <div 
          className="prose prose-sm prose-invert max-w-none"
          style={{ color: 'var(--text-primary)' }}
        >
          <Markdown
            components={{
              p: ({ children }) => (
                <p className="mb-2 last:mb-0" style={{ color: 'var(--text-primary)' }}>
                  {children}
                </p>
              ),
              code: ({ children, className }) => {
                const isBlock = className?.includes('language-');
                if (isBlock) {
                  return (
                    <pre 
                      className="p-3 rounded-lg overflow-x-auto my-2"
                      style={{ background: 'var(--bg-tertiary)' }}
                    >
                      <code className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                        {children}
                      </code>
                    </pre>
                  );
                }
                return (
                  <code 
                    className="px-1.5 py-0.5 rounded text-sm"
                    style={{ background: 'var(--bg-tertiary)', color: '#f87171' }}
                  >
                    {children}
                  </code>
                );
              },
              a: ({ children, href }) => (
                <a 
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline"
                  style={{ color: '#60a5fa' }}
                >
                  {children}
                </a>
              ),
              ul: ({ children }) => (
                <ul className="list-disc list-inside my-2 space-y-1" style={{ color: 'var(--text-secondary)' }}>
                  {children}
                </ul>
              ),
              ol: ({ children }) => (
                <ol className="list-decimal list-inside my-2 space-y-1" style={{ color: 'var(--text-secondary)' }}>
                  {children}
                </ol>
              ),
              blockquote: ({ children }) => (
                <blockquote 
                  className="border-l-2 pl-3 my-2"
                  style={{ borderColor: 'var(--border-default)', color: 'var(--text-muted)' }}
                >
                  {children}
                </blockquote>
              ),
            }}
          >
            {content}
          </Markdown>
        </div>
      </div>
    </div>
  );
}
