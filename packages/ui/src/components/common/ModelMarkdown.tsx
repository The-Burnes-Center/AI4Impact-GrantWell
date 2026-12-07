import ReactMarkdown, { type Components, type Options, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { isGrantPdfHref, linkLabel, textOf } from "./model-links";

const modelUrlTransform: UrlTransform = (url) =>
  /^(?:https|mailto):/i.test(url) || isGrantPdfHref(url) ? url : null;

const SAFE_COMPONENTS: Components = {
  img({ alt }) {
    return alt ? <>{alt}</> : null;
  },
  a({ href, title, children }) {
    if (!href) return <>{children}</>;
    const label = linkLabel(textOf(children), href);
    return (
      <a href={href} title={title} target="_blank" rel="noopener noreferrer">
        {label && "replace" in label ? label.replace : children}
        {label && "append" in label && ` (${label.append})`}
        {(/^https:/i.test(href) || isGrantPdfHref(href)) && <span className="visually-hidden"> (opens in new tab)</span>}
      </a>
    );
  },
};

interface ModelMarkdownProps {
  children: string;
  className?: string;
  components?: Components;
  remarkPlugins?: Options["remarkPlugins"];
}

/**
 * Markdown written by the model. Its text can echo grant documents and uploads, so it never
 * loads images (an image URL can carry data out) and links only to https: or mailto: addresses,
 * or to the app's own /grant-pdf page for the grant's original document.
 * Bare-URL and "click here" link text is rewritten to name the site and file (WCAG 2.4.4).
 */
export default function ModelMarkdown({ children, className, components, remarkPlugins = [] }: ModelMarkdownProps) {
  return (
    <ReactMarkdown
      className={className}
      remarkPlugins={[remarkGfm, ...remarkPlugins]}
      urlTransform={modelUrlTransform}
      components={{ ...components, ...SAFE_COMPONENTS }}
    >
      {children}
    </ReactMarkdown>
  );
}
