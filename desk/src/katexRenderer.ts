import katex from "katex";
import css from "katex/dist/katex.min.css?inline";

// Keep the renderer and its stylesheet atomic: a failed Vite CSS preload
// must not become a successful but unstyled module on Retry. Vite transforms
// font URLs to its hashed assets; the existing Desk CSP allows inline styles.
if (typeof document !== "undefined") {
  const style = document.createElement("style");
  style.textContent = css;
  document.head.append(style);
}

export function renderMath(source: string, displayMode: boolean): string {
  return katex.renderToString(source, { trust: false, throwOnError: false, displayMode });
}
