import { Streamdown } from 'streamdown/core'
import type { Components } from 'streamdown'

const markdownComponents: Components = {
  a: ({ children }) => <span>{children}</span>,
  img: ({ alt }) => alt ? <span>{alt}</span> : null,
  table: ({ children }) => <div className="table-scroll" tabIndex={0} role="region" aria-label="表格"><table>{children}</table></div>,
}

export function Markdown({ content, streaming = false }: { content: string; streaming?: boolean }) {
  return <div className="markdown"><Streamdown mode={streaming ? 'streaming' : 'static'} isAnimating={streaming}
    components={markdownComponents} controls={false} skipHtml urlTransform={() => ''}>{content}</Streamdown></div>
}
