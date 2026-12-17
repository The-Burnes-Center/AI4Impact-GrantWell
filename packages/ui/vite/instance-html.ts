import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import type { Plugin } from "vite";
import type { OutputAsset, OutputBundle } from "rollup";
import { renderToStaticMarkup } from "react-dom/server";
import { filterNotes, noteConditions, parseReleaseNotes, type NotesInstance } from "../src/common/release-notes-parse";
import { notesMarkdown } from "../src/components/whats-new/notes-markdown";
import { MARKETING_TAGLINE } from "../src/pages/landing/marketing-copy";
import { resolveHome } from "../src/common/home-copy";
import type { Branding } from "../src/common/branding";
import { brandColorVars, brandTintsCss, TINTS_STYLE_ID } from "../src/common/brand-style";
import { stateFallback } from "../src/pages/landing/state-fallback";
import type { Seo } from "../src/common/instance";

export interface Staged extends NotesInstance {
  siteUrl?: string;
  seo?: Seo;
  branding: Branding;
  states?: { name: string }[];
}

const attr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const tag = (name: string, attrs: Record<string, string>) =>
  `<${name} ${Object.entries(attrs).map(([k, v]) => `${k}="${attr(v)}"`).join(" ")} />`;

/**
 * branding.fonts.stylesheet as a preconnect and a stylesheet that loads without holding up the first paint:
 * text shows in the fallback fonts, then swaps (the kit's font-display). Without script, the noscript copy loads it.
 */
export function fontStylesheetTags(fonts: Branding["fonts"]): string[] {
  if (!fonts?.stylesheet) return [];
  const href = fonts.stylesheet;
  return [
    tag("link", { rel: "preconnect", href: new URL(href).origin, crossorigin: "" }),
    `<link rel="stylesheet" href="${attr(href)}" media="print" onload="this.media='all'" />`,
    `<noscript>${tag("link", { rel: "stylesheet", href })}</noscript>`,
  ];
}

function headTags(staged: Staged | undefined, publicDir: string): Promise<string[]> | string[] {
  if (!staged?.seo || !staged.siteUrl) {
    return [`<title>GrantWell</title>`, tag("meta", { name: "robots", content: "noindex, nofollow" })];
  }
  const { siteUrl, seo, branding } = staged;
  const home = `${siteUrl}/`;
  const tags = [
    `<title>${attr(seo.title)}</title>`,
    tag("meta", { name: "description", content: seo.description }),
    ...(seo.indexable ? [] : [tag("meta", { name: "robots", content: "noindex, nofollow" })]),
    tag("link", { rel: "canonical", href: home }),
    tag("meta", { name: "theme-color", content: branding.colors.primary }),
    tag("meta", { property: "og:type", content: "website" }),
    tag("meta", { property: "og:site_name", content: branding.appName }),
    tag("meta", { property: "og:url", content: home }),
    tag("meta", { property: "og:title", content: seo.title }),
    tag("meta", { property: "og:description", content: seo.description }),
  ];
  const image = seo.ogImage ? `${siteUrl}${seo.ogImage.path}` : undefined;
  const jsonLd = () =>
    `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Organization",
          "@id": `${home}#organization`,
          name: branding.orgName,
          email: branding.supportEmail,
          address: branding.postalAddress,
        },
        {
          "@type": "WebApplication",
          "@id": `${home}#app`,
          name: branding.appName,
          url: home,
          description: seo.description,
          applicationCategory: "BusinessApplication",
          operatingSystem: "Web browser",
          isAccessibleForFree: true,
          offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
          ...(image ? { image } : {}),
          provider: { "@id": `${home}#organization` },
        },
      ],
    }).replace(/</g, "\\u003c")}</script>`;

  if (!seo.ogImage || !image) {
    return [...tags, tag("meta", { name: "twitter:card", content: "summary" }), jsonLd()];
  }
  const { alt } = seo.ogImage;
  // X falls back to og:* for title, description and image.
  return sharp(path.join(publicDir, seo.ogImage.path)).metadata().then(({ width, height }) => [
    ...tags,
    tag("meta", { property: "og:image", content: image }),
    tag("meta", { property: "og:image:width", content: String(width) }),
    tag("meta", { property: "og:image:height", content: String(height) }),
    tag("meta", { property: "og:image:alt", content: alt }),
    tag("meta", { name: "twitter:card", content: "summary_large_image" }),
    jsonLd(),
  ]);
}

const ARROW =
  '<svg class="marketing__omni-arrow" aria-hidden="true" viewBox="0 0 14 14" fill="none" xmlns="http://www.w3.org/2000/svg">' +
  '<path d="M3.5 10.5L10.5 3.5M10.5 3.5H4.5M10.5 3.5V9.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"></path></svg>';

/** Same markup as OmniHeader, so React's swap of the fallback doesn't move the page. */
type PageBranding = Pick<Branding, "appName" | "logo" | "favicon" | "omniPartners" | "home"> & {
  colors: Pick<Branding["colors"], "primary">;
};

/** Matches defaultBranding for builds with nothing staged. */
const UNSTAGED: PageBranding = { appName: "GrantWell", logo: "", favicon: "", omniPartners: [], colors: { primary: "#23776C" } };

const ICON_TYPES: Record<string, string> = { svg: "image/svg+xml", png: "image/png", ico: "image/x-icon" };

/** The favicon's MIME type from its extension; undefined for anything else. */
export const iconType = (href: string): string | undefined =>
  ICON_TYPES[href.split(/[?#]/)[0].split(".").pop()?.toLowerCase() ?? ""];

export function iconLink(favicon: string): string {
  // "data:," asks the browser for no favicon at all, instead of a /favicon.ico 404.
  if (!favicon) return tag("link", { rel: "icon", href: "data:," });
  const type = iconType(favicon);
  return tag("link", { rel: "icon", href: favicon, ...(type ? { type } : {}) });
}

function omniHeader(branding: PageBranding): string {
  if (branding.omniPartners.length === 0) return "";
  const links = branding.omniPartners.map(
    (p) =>
      `<a class="marketing__omni-link" href="${attr(p.href)}" target="_blank" rel="noreferrer noopener">${ARROW}<span>${attr(p.label)}</span><span class="visually-hidden"> (opens in new tab)</span></a>`
  );
  return `<aside class="marketing__omni" aria-label="Partner organizations (top)"><span class="marketing__omni-label">This is a tool by:</span>${links.join("")}</aside>`;
}

function heroLogo(branding: PageBranding): string {
  return branding.logo
    ? `<img class="marketing__hero-wordmark" src="${attr(branding.logo)}" alt="${attr(branding.appName)}" />`
    : `<span class="marketing__hero-wordmark">${attr(branding.appName)}</span>`;
}

/** The page CloudFront serves for an unknown path: static, branded, no scripts. */
export function notFoundHtml(branding: Pick<PageBranding, "appName" | "colors">): string {
  const name = attr(branding.appName);
  const primary = /^#[0-9a-f]{3,8}$/i.test(branding.colors.primary) ? branding.colors.primary : UNSTAGED.colors.primary;
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <title>Page not found – ${name}</title>
    <style>
      body { margin: 0; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #1f1f1f; background: #ffffff; border-top: 6px solid ${primary}; }
      main { max-width: 560px; margin: 15vh auto; padding: 0 24px; line-height: 1.5; }
      h1 { font-size: 28px; margin: 0 0 12px; color: ${primary}; }
      a { color: ${primary}; font-weight: 600; }
    </style>
  </head>
  <body>
    <main>
      <h1>Page not found</h1>
      <p>This page doesn't exist on ${name}.</p>
      <p><a href="/">Go to the ${name} home page</a></p>
    </main>
  </body>
</html>
`;
}

/** True when chrome/index.tsx ships its own public home, the slot the app checks as CHROME.PublicHome. */
export function chromeHasPublicHome(source: string): boolean {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  return /\bPublicHome\b/.test(code);
}

/**
 * Starts the runtime config download with the page instead of after the app's JavaScript. Added after
 * Vite's HTML pass, which would otherwise inline a local aws-exports.json into the page.
 */
export const CONFIG_PRELOAD = tag("link", { rel: "preload", href: "/aws-exports.json", as: "fetch", crossorigin: "anonymous" });

/**
 * index.html in the brand's colours from the first paint, set exactly as BrandingProvider sets them
 * (inline on <html>, tints in the core layer), so React applying them changes nothing.
 */
export function withBrandColors(html: string, colors: Branding["colors"]): string {
  const vars = brandColorVars(colors).map(([name, color]) => `${name}: ${color}`).join("; ");
  const tints = brandTintsCss(colors.primary);
  return html
    .replace(/<html lang="en">/, `<html lang="en" style="${attr(vars)}">`)
    .replace("</head>", `${tints ? `  <style id="${TINTS_STYLE_ID}">${tints}</style>
  ` : ""}</head>`);
}

/** Preloads for the instance's own upright web fonts, which theme.css would otherwise request late. */
export function instanceFontPreloads(bundle: OutputBundle | undefined, base: string): string[] {
  return Object.values(bundle ?? {})
    .filter((file): file is OutputAsset => file.type === "asset" && file.fileName.endsWith(".woff2"))
    .filter((file) => file.originalFileNames.some((name) => name.includes("instance-chrome/")) && !/italic/i.test(file.fileName))
    .map((file) => tag("link", { rel: "preload", href: `${base}${file.fileName}`, as: "font", type: "font/woff2", crossorigin: "anonymous" }));
}

/** index.html with #root's landing fallback replaced by `inner`, keeping the route script whats-new.html relies on. */
function withRootFallback(indexHtml: string, inner: string): string {
  const rootStart = indexHtml.indexOf('<div id="root">');
  const scriptStart = indexHtml.lastIndexOf("<script>", indexHtml.indexOf(LANDING_ONLY_SCRIPT));
  if (rootStart < 0 || scriptStart < 0) throw new Error("index.html no longer has the #root fallback");
  return indexHtml.slice(0, rootStart) + `<div id="root">${inner}</div>\n    ` + indexHtml.slice(scriptStart);
}

const WHATS_NEW_TITLE = "What's new – GrantWell";
const WHATS_NEW_DESCRIPTION = "New features and improvements in each GrantWell release.";
const LANDING_ONLY_SCRIPT = '// Only "/" is the landing page';

/**
 * index.html retitled for /whats-new, with its own canonical and the release notes pre-rendered
 * into #root, so crawlers index the notes rather than a copy of the home page.
 */
export function whatsNewHtml(indexHtml: string, releaseNotes: string, siteUrl?: string, omni = "", instance?: NotesInstance): string {
  const rootStart = indexHtml.indexOf('<div id="root">');
  const marker = indexHtml.indexOf(LANDING_ONLY_SCRIPT);
  if (rootStart < 0 || marker < 0) throw new Error("whats-new.html: index.html no longer has the #root fallback");
  const scriptEnd = indexHtml.indexOf("</script>", marker) + "</script>".length;
  const notes = parseReleaseNotes(filterNotes(releaseNotes, noteConditions(instance)))
    .map((r) => `<section>${renderToStaticMarkup(notesMarkdown(r.markdown))}</section>`)
    .join("");
  const body =
    `<div id="root"><div class="marketing"><a href="#main-content" class="marketing__skip-nav">Skip to main content</a>${omni}<main id="main-content" tabindex="-1">` +
    `<div class="whats-new"><h1>What&#x27;s new</h1>${notes}</div></main></div></div>\n    <script>\n` +
    `      // whats-new.html is only served for /whats-new; any other route would flash these notes.\n` +
    `      if (location.pathname !== "/whats-new") document.getElementById("root").replaceChildren();\n    </script>`;
  const url = siteUrl ? `${siteUrl}/whats-new` : undefined;
  let html = indexHtml.slice(0, rootStart) + body + indexHtml.slice(scriptEnd);
  html = html
    .replace(/<title>[^<]*<\/title>/, `<title>${attr(WHATS_NEW_TITLE)}</title>`)
    .replace(/(<meta name="description" content=")[^"]*"/, `$1${attr(WHATS_NEW_DESCRIPTION)}"`)
    .replace(/(<meta property="og:title" content=")[^"]*"/, `$1${attr(WHATS_NEW_TITLE)}"`)
    .replace(/(<meta property="og:description" content=")[^"]*"/, `$1${attr(WHATS_NEW_DESCRIPTION)}"`)
    .replace(/\s*<script type="application\/ld\+json">[\s\S]*?<\/script>/, "");
  if (url) {
    html = html
      .replace(/(<link rel="canonical" href=")[^"]*"/, `$1${attr(url)}"`)
      .replace(/(<meta property="og:url" content=")[^"]*"/, `$1${attr(url)}"`);
  }
  return html;
}

/** A deployment with its own public home (a chrome PublicHome) must not flash GrantWell's landing before React mounts. */
export function withoutLandingFallback(indexHtml: string): string {
  return withRootFallback(indexHtml, "");
}

/**
 * The static #root for "/": empty when chrome ships a PublicHome, the state page's copy when the
 * resolved layout is "state", otherwise the marketing fallback already in index.html.
 */
export function landingFallback(indexHtml: string, staged: Staged | undefined, chromePublicHome: boolean): string {
  if (chromePublicHome) return withoutLandingFallback(indexHtml);
  if (!staged) return indexHtml;
  const single = staged.tenancy === "single" ? staged.states?.[0]?.name ?? null : null;
  const home = resolveHome(staged.branding, single);
  return home.layout === "state" ? withRootFallback(indexHtml, stateFallback(staged.branding, home)) : indexHtml;
}

/** Fills index.html from the instance core staged at synth: favicon, head tags, JSON-LD and the static landing fallback. */
export function instanceHtml(stagedInstancePath: string): Plugin {
  let publicDir = "";
  let root = "";
  let outDir = "";
  let base = "/";
  return {
    name: "instance-html",
    configResolved(config) {
      base = config.base;
      publicDir = config.publicDir;
      root = config.root;
      outDir = path.resolve(config.root, config.build.outDir);
    },
    writeBundle() {
      const staged: Staged | undefined = fs.existsSync(stagedInstancePath)
        ? JSON.parse(fs.readFileSync(stagedInstancePath, "utf8"))
        : undefined;
      const index = fs.readFileSync(path.join(outDir, "index.html"), "utf8");
      const notes = fs.readFileSync(path.join(root, "RELEASE_NOTES.md"), "utf8");
      fs.writeFileSync(path.join(outDir, "whats-new.html"), whatsNewHtml(index, notes, staged?.siteUrl, omniHeader(staged?.branding ?? UNSTAGED), staged));
      fs.writeFileSync(path.join(outDir, "404.html"), notFoundHtml(staged?.branding ?? UNSTAGED));
    },
    async transformIndexHtml(html, ctx) {
      const staged: Staged | undefined = fs.existsSync(stagedInstancePath)
        ? JSON.parse(fs.readFileSync(stagedInstancePath, "utf8"))
        : undefined;
      const branding: PageBranding = staged?.branding ?? UNSTAGED;
      const head = [
        CONFIG_PRELOAD,
        ...(await headTags(staged, publicDir)),
        ...instanceFontPreloads(ctx.bundle, base),
        ...fontStylesheetTags(staged?.branding?.fonts),
      ];
      const chromeIndex = path.join(root, "src", "instance-chrome", "index.tsx");
      const chromePublicHome = fs.existsSync(chromeIndex) && chromeHasPublicHome(fs.readFileSync(chromeIndex, "utf8"));
      return withBrandColors(landingFallback(html, staged, chromePublicHome), branding.colors)
        .replace("<!-- %GW_ICON% -->", iconLink(branding.favicon))
        .replace("<!-- %GW_HEAD% -->", head.join("\n    "))
        .replace("%GW_OMNI%", omniHeader(branding))
        .replace("%GW_HERO_LOGO%", heroLogo(branding))
        .replace("%GW_TAGLINE%", attr(branding.home?.tagline ?? MARKETING_TAGLINE))
        .replaceAll("%GW_APP_NAME%", attr(branding.appName));
    },
  };
}
