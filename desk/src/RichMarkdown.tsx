import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import type { Element, Root } from "hast";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { lazyRenderer, createRenderQueue, DiagramRenderTimeout, isChunkLoadError, reportRendererLoadFailure } from "./lazyRenderer";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import "highlight.js/styles/github.css";

for (const [name, definition] of Object.entries({ bash, css, diff, javascript, json, markdown, python, sql, typescript, xml, yaml })) {
  hljs.registerLanguage(name, definition);
}

type Theme = "dark" | "light";

function CopyGlyph({ copied }: { copied: boolean }) {
  return <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {copied ? <path d="M5 12l4 4L19 6" /> : <><rect x="8" y="8" width="12" height="12" rx="2" /><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" /></>}
  </svg>;
}

/** The existing fenced-code surface is also used for invalid Mermaid source. */
function CodeFrame({ children, source }: { children: React.ReactNode; source: string }) {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const reset = useRef<number | null>(null);
  useEffect(() => () => { if (reset.current !== null) window.clearTimeout(reset.current); }, []);
  const copy = async () => {
    if (!navigator.clipboard?.writeText) { setStatus("failed"); return; }
    try {
      await navigator.clipboard.writeText(source);
      setStatus("copied");
      if (reset.current !== null) window.clearTimeout(reset.current);
      reset.current = window.setTimeout(() => { setStatus("idle"); reset.current = null; }, 1500);
    } catch { setStatus("failed"); }
  };
  return <div className="code-frame">
    <button className="copy-code" type="button" aria-label={status === "copied" ? "Code copied" : status === "failed" ? "Copy code failed; try again" : "Copy code"} title={status === "copied" ? "Copied" : status === "failed" ? "Copy failed" : "Copy code"} onClick={() => void copy()}><CopyGlyph copied={status === "copied"} /></button>
    <pre>{children}</pre>
  </div>;
}

let mermaidSerial = 0;
// Mermaid has global theme/diagram state. Bound Desk's wait, not the library's
// underlying non-abortable rendering; a pinned browser import may need Reload.
const queueMermaid = createRenderQueue();
const loadMermaid = () => lazyRenderer("mermaid", () => import("mermaid"));
const loadMath = () => lazyRenderer("katex", () => import("./katexRenderer"));

function MermaidDiagram({ source, theme }: { source: string; theme: Theme }) {
  const id = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ src: string; failure?: "render" | "load" | "timeout" }>({ src: "" });
  useEffect(() => {
    let active = true;
    setResult({ src: "" });
    if (source.length > 20000 || !source.trim()) {
      setResult({ src: "", failure: "render" });
      return () => { active = false; };
    }
    // Avoid queueing a render for every incomplete token of a streamed reply.
    const timer = window.setTimeout(() => {
      if (!active) return;
      void loadMermaid().then(({ default: mermaid }) => queueMermaid(async () => {
        if (!active) return;
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: theme === "dark" ? "dark" : "default",
          flowchart: { htmlLabels: false },
          maxTextSize: 20000,
        });
        const rendered = await mermaid.render("desk-mermaid-" + id + "-" + ++mermaidSerial, source);
        // Display SVG in an inert browser image context, never injected HTML.
        return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(rendered.svg);
      }).then(src => { if (active && src) setResult({ src }); })
        .catch(error => {
          const load = isChunkLoadError(error);
          if (load) reportRendererLoadFailure();
          if (active) setResult({ src: "", failure: load ? "load" : error instanceof DiagramRenderTimeout ? "timeout" : "render" });
        }), () => { if (active) setResult({ src: "", failure: "load" }); });
    }, 180);
    return () => { active = false; window.clearTimeout(timer); };
  }, [source, theme, id, retry]);
  if (result.src) return <figure className="mermaid-frame">
    <img src={result.src} alt="Mermaid diagram" onError={() => setResult({ src: "", failure: "render" })} />
    <details><summary>View diagram source</summary><CodeFrame source={source}><code>{source}</code></CodeFrame></details>
  </figure>;
  return <div className="mermaid-fallback">
    <p>{result.failure === "load" ? "Desk was updated: reload to render diagrams." : result.failure === "timeout" ? "Diagram rendering stalled. Reload or retry." : result.failure ? "Diagram could not be rendered. Source:" : "Rendering diagram…"}</p>
    {result.failure && <button type="button" className="text-action" onClick={() => setRetry(n => n + 1)}>Retry</button>}
    {result.failure === "timeout" && <button type="button" className="text-action" onClick={() => location.reload()}>Reload</button>}
    <CodeFrame source={source}><code>{source}</code></CodeFrame>
  </div>;
}

function MathRenderer({ source, display }: { source: string; display: boolean }) {
  const [retry, setRetry] = useState(0);
  const [result, setResult] = useState<{ source: string; html: string; failed?: boolean }>();
  useEffect(() => {
    let active = true;
    setResult(undefined);
    void loadMath().then(({ renderMath }) => {
      const html = renderMath(source, display);
      if (active) setResult({ source, html });
    }).catch(() => { if (active) setResult({ source, html: "", failed: true }); });
    return () => { active = false; };
  }, [source, display, retry]);
  const content = result?.source === source && result.html
    ? <span dangerouslySetInnerHTML={{ __html: result.html }} />
    : <><code>{source}</code>{result?.source === source && result.failed && <button type="button" className="text-action" onClick={() => setRetry(n => n + 1)} title="Retry rendering maths">Retry</button>}</>;
  return display ? <div className="math-renderer">{content}</div> : <span className="math-renderer">{content}</span>;
}

function imageSource(src: string | undefined): string | null {
  if (!src) return null;
  const value = src.trim();
  if (/^(\/(?!\/)|\.\/|\.\.\/)/.test(value)) return value;
  try { if (new URL(value).protocol === "https:") return value; } catch { /* not an absolute URL */ }
  return null;
}

function SafeImage({ src, alt }: { src?: string; alt?: string }) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const value = imageSource(src);
  if (!value || failedSrc === value) return <span className="image-fallback" role="img" aria-label={alt || "Image unavailable"}>{alt || "Image unavailable"}</span>;
  return <a className="markdown-image-link" href={value} target="_blank" rel="noopener noreferrer">
    <img className="markdown-image" loading="lazy" decoding="async" referrerPolicy="no-referrer" src={value} alt={alt || "Image"} onError={() => setFailedSrc(value)} />
  </a>;
}

// The terminal text block owns the trailing metadata's line box. A table,
// code block, image or other non-text ending uses a separate root-level row.
function appendMessageTail() {
  return (tree: Root) => {
    let parent: Root | Element = tree;
    let target: Root | Element = tree;
    for (;;) {
      const last: Root["children"][number] | undefined = parent.children.slice().reverse().find((child) => child.type !== "text" || child.value.trim());
      if (!last) break;
      if (last.type === "element" && ["p", "ul", "ol", "li", "blockquote", "h1", "h2", "h3", "h4", "h5", "h6"].includes(last.tagName)) {
        parent = last;
        continue;
      }
      if (parent.type === "element" && /^(p|li|h[1-6])$/.test(parent.tagName)
        && (last.type === "text" || (last.type === "element" && ["a", "em", "strong", "del", "code", "span"].includes(last.tagName)
          && !(Array.isArray(last.properties.className) && last.properties.className.includes("katex-display"))))) target = parent;
      break;
    }
    target.children.push({ type: "element", tagName: "desk-message-tail", properties: {}, children: [] });
  };
}

/** Markdown is untrusted; never enable raw HTML, injected SVG or arbitrary scripts. */
export function SafeMarkdown({ text, theme = "light", trailing }: { text: string; theme?: Theme; trailing?: React.ReactNode }) {
  const components = useMemo(() => ({
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
      let safe = false;
      try { safe = Boolean(href) && ["https:", "http:"].includes(new URL(href || "", "https://example.invalid").protocol); } catch { /* malformed */ }
      return safe ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>;
    },
    img: ({ src, alt }: { src?: string; alt?: string }) => <SafeImage src={src} alt={alt} />,
    pre: ({ children }: { children?: React.ReactNode }) => {
      const code = React.Children.toArray(children)[0];
      const props = React.isValidElement<{ className?: string; children?: React.ReactNode }>(code) ? code.props : null;
      const source = props ? String(props.children ?? "").replace(/\n$/, "") : "";
      if (props && /(?:^|\s)(?:math-display|language-math)(?=\s|$)/.test(props.className || "")) return <MathRenderer source={source} display />;
      if (props && /\blanguage-mermaid\b/i.test(props.className || "")) return <MermaidDiagram source={source} theme={theme} />;
      return <CodeFrame source={source}>{children}</CodeFrame>;
    },
    code: ({ className, children, ...props }: { className?: string; children?: React.ReactNode }) => {
      const value = String(children).replace(/\n$/, "");
      if (/\bmath-inline\b/.test(className || "")) return <MathRenderer source={value} display={false} />;
      if (!className) return <code {...props}>{children}</code>;
      const language = /language-(\w+)/.exec(className)?.[1];
      const highlighted = language && hljs.getLanguage(language) ? hljs.highlight(value, { language }).value : hljs.highlightAuto(value).value;
      return <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} />;
    },
    table: ({ children }: { children?: React.ReactNode }) => <div className="table-scroll"><table>{children}</table></div>,
    input: ({ checked, ...props }: React.ComponentProps<"input">) => <input type="checkbox" checked={checked} readOnly aria-label={checked ? "Completed item" : "Incomplete item"} {...props} />,
  }), [theme]);
  const messageComponents = trailing ? {
    ...components,
    "desk-message-tail": () => <span className="message-tail">{trailing}</span>,
  } : components;
  return <ReactMarkdown remarkPlugins={[remarkGfm, remarkMath]}
    rehypePlugins={trailing ? [appendMessageTail] : []}
    components={messageComponents}>{text}</ReactMarkdown>;
}
