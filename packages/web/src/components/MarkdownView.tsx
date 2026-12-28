import { memo, useMemo, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  detectUnclosedCodeFence,
  sanitizeImageUrl,
  sanitizeMarkdownUrl,
  tokenizeCodeLine,
} from "../markdown";

export type MarkdownVariant = "assistant" | "user" | "thinking";

interface HastLikeNode {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastLikeNode[];
  position?: {
    start?: { line?: number };
    end?: { line?: number };
  };
}

function extractNodeText(node: HastLikeNode | undefined): string {
  if (!node) return "";
  if (typeof node.value === "string") return node.value;
  if (!Array.isArray(node.children)) return "";
  return node.children.map((child) => extractNodeText(child)).join("");
}

function extractLanguage(codeNode: HastLikeNode | undefined): string {
  const cls = codeNode?.properties?.className;
  const list = Array.isArray(cls) ? cls : typeof cls === "string" ? [cls] : [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const m = item.match(/(?:^|\s)language-([^\s]+)/);
    if (m) return m[1];
  }
  return "";
}

function mergeClassName(base: string, extra?: string): string {
  return extra ? `${base} ${extra}` : base;
}

function fallbackCopyText(text: string): boolean {
  if (typeof document === "undefined") return false;
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function CodeBlock({ lang, code, closed }: { lang: string; code: string; closed: boolean }) {
  const [copied, setCopied] = useState(false);
  const lines = useMemo(() => code.split("\n"), [code]);

  async function copy() {
    let ok: boolean;
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
        ok = true;
      } else {
        ok = fallbackCopyText(code);
      }
    } catch {
      ok = fallbackCopyText(code);
    }
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  }

  return (
    <div className={`md-code-block${closed ? "" : " streaming"}`}>
      <div className="md-code-head">
        <span className="md-code-lang">
          {lang || "text"}
          {closed ? "" : " · 输入中…"}
        </span>
        <button
          type="button"
          className={`md-copy-btn${copied ? " copied" : ""}`}
          onClick={() => void copy()}
        >
          {copied ? "✓ 已复制" : "复制"}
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
                  <span key={ti} className={`tok-${tok.kind}`}>
                    {tok.text}
                  </span>
                )
              )}
            </div>
          ))}
        </code>
      </pre>
    </div>
  );
}

const MarkdownView = memo(function MarkdownView({
  content,
  variant = "assistant",
}: {
  content: string;
  variant?: MarkdownVariant;
}) {
  const { hasUnclosedFence, totalLines } = useMemo(
    () => ({
      hasUnclosedFence: detectUnclosedCodeFence(content),
      totalLines: content.replace(/\r\n/g, "\n").split("\n").length,
    }),
    [content]
  );

  const components = useMemo<Components>(
    () => ({
      pre({ node, children }) {
        const hastNode = node as unknown as HastLikeNode | undefined;
        const codeNode = hastNode?.children?.find(
          (child) => child.type === "element" && child.tagName === "code"
        );
        if (!codeNode) {
          return <pre className="md-pre">{children}</pre>;
        }
        const lang = extractLanguage(codeNode);
        const raw = extractNodeText(codeNode);
        const code = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
        const isStreaming =
          hasUnclosedFence && hastNode?.position?.end?.line === totalLines;
        return <CodeBlock lang={lang} code={code} closed={!isStreaming} />;
      },
      code({ className, children }) {
        return (
          <code className={mergeClassName("md-inline-code", className)}>
            {children}
          </code>
        );
      },
      table({ children }) {
        return (
          <div className="md-table-wrap">
            <table className="md-table">{children}</table>
          </div>
        );
      },
      a({ href, children }) {
        const safe = sanitizeMarkdownUrl(href);
        if (!safe) {
          return <span className="md-link-disabled">{children}</span>;
        }
        return (
          <a
            href={safe}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
          >
            {children}
          </a>
        );
      },
      img({ src, alt }) {
        const safe = sanitizeImageUrl(typeof src === "string" ? src : undefined);
        if (!safe) {
          return <span>{alt || ""}</span>;
        }
        return <img src={safe} alt={alt ?? ""} loading="lazy" className="md-img" />;
      },
      h1({ children }) {
        return <h1 className="md-h1">{children}</h1>;
      },
      h2({ children }) {
        return <h2 className="md-h2">{children}</h2>;
      },
      h3({ children }) {
        return <h3 className="md-h3">{children}</h3>;
      },
      h4({ children }) {
        return <h4 className="md-h4">{children}</h4>;
      },
      h5({ children }) {
        return <h5 className="md-h5">{children}</h5>;
      },
      h6({ children }) {
        return <h6 className="md-h6">{children}</h6>;
      },
      p({ children }) {
        return <p className="md-p">{children}</p>;
      },
      blockquote({ children }) {
        return <blockquote className="md-quote">{children}</blockquote>;
      },
      ul({ className, children }) {
        return <ul className={mergeClassName("md-list", className)}>{children}</ul>;
      },
      ol({ className, children }) {
        return <ol className={mergeClassName("md-list", className)}>{children}</ol>;
      },
      li({ className, children }) {
        return <li className={mergeClassName("md-li", className)}>{children}</li>;
      },
      hr() {
        return <hr className="md-hr" />;
      },
      del({ children }) {
        return <del className="md-del">{children}</del>;
      },
      input({ type, checked }) {
        if (type !== "checkbox") return null;
        return (
          <input
            type="checkbox"
            checked={Boolean(checked)}
            readOnly
            disabled
            className="md-checkbox"
          />
        );
      },
    }),
    [hasUnclosedFence, totalLines]
  );

  return (
    <div className={`md-body md-${variant}`}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => url}
        components={components}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});

export default MarkdownView;
