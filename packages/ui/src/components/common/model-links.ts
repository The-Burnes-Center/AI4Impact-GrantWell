import { Children, isValidElement, type ReactNode } from "react";

const GENERIC_LINK_TEXT = new Set([
  "here", "click here", "this", "this link", "link", "here link", "more", "read more", "learn more",
  "more info", "more information", "details", "website", "this website", "site", "page", "this page",
  "source", "document", "this document", "url", "download", "click", "go", "view", "email", "email us",
  "contact", "contact us", "email them", "contact them",
]);

export function textOf(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") return String(child);
      if (isValidElement<{ children?: ReactNode }>(child)) return textOf(child.props.children);
      return "";
    })
    .join("");
}

const GRANT_PDF_HREF = /^\/grant-pdf\?grant=[^\s#]+$/;
const REQUIREMENTS_HREF = /^\/requirements\/[^\s#?/]+$/;

export function isGrantPdfHref(href: string): boolean {
  return GRANT_PDF_HREF.test(href);
}

/** The app's own pages for the grant (its original document, or its Requirements page when it has none): the only relative links the model may write. */
export function isAppGrantHref(href: string): boolean {
  return GRANT_PDF_HREF.test(href) || REQUIREMENTS_HREF.test(href);
}

/** "grants.gov: HRSA-25-012.pdf" for a file, "grants.gov" for a page, the address for mailto, "grant document" for the grant's own document. */
export function describeHref(href: string): string | null {
  if (isGrantPdfHref(href)) return "grant document";
  if (REQUIREMENTS_HREF.test(href)) return "Requirements page";
  if (/^mailto:/i.test(href)) return href.replace(/^mailto:/i, "").split("?")[0] || null;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./i, "");
  const last = url.pathname.split("/").filter(Boolean).pop() ?? "";
  let file = "";
  try {
    file = decodeURIComponent(last);
  } catch {
    file = last;
  }
  return /\.[a-z0-9]{2,5}$/i.test(file) ? `${host}: ${file}` : host;
}

export function linkLabel(text: string, href: string): { replace: string } | { append: string } | null {
  const plain = text.trim();
  const description = describeHref(href);
  if (!description) return null;
  if (!plain || plain === href || /^(?:https?:\/\/|www\.)\S+$/i.test(plain)) return { replace: description };
  const normalized = plain.toLowerCase().replace(/[.:!?,]+$/, "").replace(/\s+/g, " ");
  return GENERIC_LINK_TEXT.has(normalized) ? { append: description } : null;
}
