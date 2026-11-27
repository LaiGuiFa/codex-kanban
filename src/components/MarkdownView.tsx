import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'

export function isSafeMarkdownUrl(url?: string): boolean {
  if (!url) return false
  const trimmed = url.trim()
  if (!trimmed) return false
  try {
    // 不传 base，拒绝相对路径（如 /api/...）与协议相对地址（//evil.com），仅放行显式绝对白名单协议。
    const parsed = new URL(trimmed)
    return ['http:', 'https:', 'mailto:'].includes(parsed.protocol)
  } catch {
    return false
  }
}

export function MarkdownView({ content }: { content: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={(url) => (isSafeMarkdownUrl(url) ? url : '')}
      components={{
        p: ({ children }) => <p className="supervisor-md-para">{children}</p>,
        h1: ({ children }) => <p className="supervisor-md-heading">{children}</p>,
        h2: ({ children }) => <p className="supervisor-md-heading">{children}</p>,
        h3: ({ children }) => <p className="supervisor-md-heading">{children}</p>,
        h4: ({ children }) => <p className="supervisor-md-heading">{children}</p>,
        ul: ({ children }) => <ul className="supervisor-md-list">{children}</ul>,
        ol: ({ children }) => <ol className="supervisor-md-list is-ordered">{children}</ol>,
        blockquote: ({ children }) => <blockquote className="supervisor-md-quote">{children}</blockquote>,
        hr: () => <hr className="supervisor-md-hr" />,
        img: ({ alt }) => (
          <span className="supervisor-md-unsafe-link">[图片：{alt?.trim() || '已拦截外部图片加载'}]</span>
        ),
        table: ({ children }) => (
          <div className="supervisor-md-table-wrap">
            <table className="supervisor-md-table">{children}</table>
          </div>
        ),
        a: ({ href, children }) => {
          if (!isSafeMarkdownUrl(href)) {
            return <span className="supervisor-md-unsafe-link">{children}</span>
          }
          return (
            <a className="supervisor-md-link" href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          )
        },
        pre: ({ children }) => <pre className="supervisor-code-block">{children}</pre>,
        code: ({ className, children, ...props }) => {
          const isBlock = Boolean(className && className.startsWith('language-'))
          if (isBlock) {
            const lang = className!.replace(/^language-/, '')
            return (
              <>
                {lang && <span className="supervisor-code-lang">{lang}</span>}
                <code className={className} {...props}>{children}</code>
              </>
            )
          }
          return <code className="supervisor-inline-code" {...props}>{children}</code>
        },
      }}
    >
      {content}
    </ReactMarkdown>
  )
}
