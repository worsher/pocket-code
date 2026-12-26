import { useMemo, useState, type ReactNode } from "react";
import { parseInlineTokens, parseMarkdownBlocks, tokenizeCodeLine } from "../markdown";

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  return parseInlineTokens(text).map((tok, i) => {
    const key = `${keyPrefix}-${i}`;
    switch (tok.type) {
      case "code":
        return <code key={key} className="md-inline-code">{tok.text}</code>;
      case "bold":
        return <strong key={key}>{tok.text}</strong>;
      case "italic":
        return <em key={key}>{tok.text}</em>;
      case "link":
        return (
          <a key={key} href={tok.href} target="_blank" rel="noopener noreferrer" className="md-link">
            {tok.label}
          </a>
        );
      default:
        return <span key={key}>{tok.text}</span>;
    }
  });
}

function CodeBlock({ lang, code, closed }: { lang: string; code: string; closed: boolean }) {
  const [copied, setCopied] = useState(false);
  const lines = useMemo(() => code.split("\n"), [code]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* ignore clipboard error on insecure origin */
    }
  }

  return (
    <div className={`md-code-block${closed ? "" : " streaming"}`}>
      <div className="md-code-head">
        <span className="md-code-lang">{lang || "text"}{closed ? "" : " · 输入中…"}</span>
        <button type="button" className="md-copy-btn" onClick={() => void copy()}>
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre>
        <code>
          {lines.map((line, idx) => (
            <div key={idx} className="md-code-line">
              {tokenizeCodeLine(line, lang).map((tok, ti) =>
                tok.kind === "plain" ? (
                  <span key={ti}>{tok.text}</span>
                ) : (
                  <span key={ti} className={`tok-${tok.kind}`}>{tok.text}</span>
                )
              )}
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}

export default function MarkdownView({ content }: { content: string }) {
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content]);
  return (
    <div className="md-body">
      {blocks.map((block, i) => {
        switch (block.type) {
          case "code":
            return <CodeBlock key={i} lang={block.lang} code={block.code} closed={block.closed} />;
          case "heading": {
            const Tag = `h${block.level}` as "h1" | "h2" | "h3" | "h4";
            return <Tag key={i} className={`md-h${block.level}`}>{renderInline(block.text, `h-${i}`)}</Tag>;
          }
          case "blockquote":
            return (
              <blockquote key={i} className="md-quote">
                {renderInline(block.text, `q-${i}`)}
              </blockquote>
            );
          case "list": {
            const ListTag = block.ordered ? "ol" : "ul";
            return (
              <ListTag key={i} className="md-list">
                {block.items.map((item, j) => (
                  <li key={j}>{renderInline(item, `li-${i}-${j}`)}</li>
                ))}
              </ListTag>
            );
          }
          case "hr":
            return <hr key={i} className="md-hr" />;
          case "paragraph":
            return (
              <p key={i} className="md-p">
                {renderInline(block.text, `p-${i}`)}
              </p>
            );
        }
      })}
    </div>
  );
}
