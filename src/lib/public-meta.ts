import { getPublicBaseUrl } from "./seo";

export interface PublicMetaOptions {
  path?: string;
  noindex?: boolean;
  robots?: string;
  ogType?: "website" | "article";
  image?: string;
  imageAlt?: string;
  jsonLd?: Record<string, unknown> | Array<Record<string, unknown>>;
}

const DEFAULT_OG_IMAGE_ALT =
  "CAREFLOW AI — Clinic Operations & Patient Management Platform";

/**
 * Safely serializes JSON-LD data for embedding in a <script type="application/ld+json"> tag.
 * Escapes HTML-significant characters to prevent script tag breakout.
 */
export function serializeJsonLd(data: Record<string, unknown>): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026");
}

/**
 * Builds a factual schema.org WebPage JSON-LD object for a public page.
 */
export function buildWebPageJsonLd(
  name: string,
  description: string,
  path: string
): Record<string, unknown> {
  const baseUrl = getPublicBaseUrl();
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = normalizedPath === "/" ? `${baseUrl}/` : `${baseUrl}${normalizedPath}`;

  return {
    "@context": "https://schema.org",
    "@type": "WebPage",
    name,
    description,
    url,
    isPartOf: {
      "@type": "WebSite",
      name: "CAREFLOW AI",
      url: `${baseUrl}/`,
    },
  };
}

/**
 * Generates comprehensive, production-ready SEO head metadata for public and auth pages.
 * Compatible with TanStack Router route head definitions.
 *
 * Includes canonical URLs, Open Graph tags, Twitter Cards, robots directives,
 * optional JSON-LD structured data, and site branding.
 */
export function publicMeta(
  title: string,
  description: string,
  optionsOrPath?: string | PublicMetaOptions
) {
  const options: PublicMetaOptions =
    typeof optionsOrPath === "string" ? { path: optionsOrPath } : optionsOrPath ?? {};

  const siteName = "CAREFLOW AI";
  const fullTitle = title.includes(siteName) ? title : `${title} — ${siteName}`;
  const baseUrl = getPublicBaseUrl();
  const canonicalPath = options.path ? (options.path.startsWith("/") ? options.path : `/${options.path}`) : "";
  const canonicalUrl = canonicalPath === "/" ? `${baseUrl}/` : `${baseUrl}${canonicalPath}`;
  const ogType = options.ogType ?? "website";
  const ogImage = options.image ?? `${baseUrl}/og-image.png`;
  const ogImageAlt = options.imageAlt ?? DEFAULT_OG_IMAGE_ALT;
  const robotsDirective =
    options.robots ?? (options.noindex ? "noindex, nofollow" : "index, follow");

  const meta: Array<Record<string, string>> = [
    { title: fullTitle },
    { name: "description", content: description },
    { name: "robots", content: robotsDirective },
    { property: "og:title", content: fullTitle },
    { property: "og:description", content: description },
    { property: "og:type", content: ogType },
    { property: "og:site_name", content: siteName },
    { name: "twitter:card", content: "summary_large_image" },
    { name: "twitter:title", content: fullTitle },
    { name: "twitter:description", content: description },
  ];

  if (canonicalPath) {
    meta.push({ property: "og:url", content: canonicalUrl });
  }

  if (ogImage) {
    meta.push({ property: "og:image", content: ogImage });
    if (!options.image) {
      meta.push({ property: "og:image:width", content: "1200" });
      meta.push({ property: "og:image:height", content: "630" });
    }
    meta.push({ property: "og:image:alt", content: ogImageAlt });
    meta.push({ name: "twitter:image", content: ogImage });
    meta.push({ name: "twitter:image:alt", content: ogImageAlt });
  }

  const links: Array<Record<string, string>> = [];
  if (canonicalPath) {
    links.push({ rel: "canonical", href: canonicalUrl });
  }

  const jsonLdItems = options.jsonLd
    ? Array.isArray(options.jsonLd)
      ? options.jsonLd
      : [options.jsonLd]
    : [];

  const scripts = jsonLdItems.map((item) => ({
    type: "application/ld+json",
    children: serializeJsonLd(item),
  }));

  return scripts.length > 0 ? { meta, links, scripts } : { meta, links };
}
