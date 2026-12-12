import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  getPublicBaseUrl,
  getGoogleSiteVerification,
  generateRobotsTxt,
  generateSitemapXml,
  CANONICAL_PUBLIC_ROUTES,
} from "@/lib/seo";
import { buildWebPageJsonLd, publicMeta, serializeJsonLd } from "@/lib/public-meta";
import { pageMetadata } from "@/lib/navigation";
import fs from "node:fs";
import path from "node:path";

const normalizeToLf = (content: string) => content.replace(/\r\n|\r/g, "\n");

describe("SEO Foundation & Metadata", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env["APP_URL"];
    delete process.env["VITE_APP_URL"];
    delete process.env["PUBLIC_SITE_URL"];
    delete process.env["SITE_URL"];
    delete process.env["CF_PAGES_URL"];
    delete process.env["VERCEL_URL"];
    delete process.env["VERCEL_ENV"];
    delete process.env["GOOGLE_SITE_VERIFICATION"];
    delete process.env["VITE_GOOGLE_SITE_VERIFICATION"];
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  describe("Base URL Resolution", () => {
    it("falls back to the production base URL and never localhost", () => {
      const url = getPublicBaseUrl();
      expect(url).toBe("https://www.careflow-ai.app");
      expect(url).not.toContain("localhost");
      expect(url).not.toContain("127.0.0.1");
    });

    it("respects APP_URL environment variable and strips trailing slashes", () => {
      process.env["APP_URL"] = "https://custom-clinic.careflow.app///";
      expect(getPublicBaseUrl()).toBe("https://custom-clinic.careflow.app");
    });

    it("respects VITE_APP_URL if APP_URL is not set", () => {
      process.env["VITE_APP_URL"] = "https://vite-env.careflow.app/";
      expect(getPublicBaseUrl()).toBe("https://vite-env.careflow.app");
    });

    it("respects SITE_URL if APP_URL is not set", () => {
      process.env["SITE_URL"] = "https://site-url.careflow.app";
      expect(getPublicBaseUrl()).toBe("https://site-url.careflow.app");
    });

    it("ignores VERCEL_URL in production and uses it only for non-production deployments", () => {
      process.env["VERCEL_ENV"] = "production";
      process.env["VERCEL_URL"] = "careflow-deploy-xyz.vercel.app";
      expect(getPublicBaseUrl()).toBe("https://www.careflow-ai.app");

      process.env["VERCEL_ENV"] = "preview";
      process.env["VERCEL_URL"] = "careflow-deploy-xyz.vercel.app";
      expect(getPublicBaseUrl()).toBe("https://careflow-deploy-xyz.vercel.app");

      process.env["VERCEL_URL"] = "https://careflow-deploy-abc.vercel.app/";
      expect(getPublicBaseUrl()).toBe("https://careflow-deploy-abc.vercel.app");
    });
  });

  describe("Google Search Console Verification", () => {
    it("returns undefined when no verification token is set", () => {
      expect(getGoogleSiteVerification()).toBeUndefined();
    });

    it("reads GOOGLE_SITE_VERIFICATION from server environment and trims whitespace", () => {
      process.env["GOOGLE_SITE_VERIFICATION"] = "  google-test-token-12345  ";
      expect(getGoogleSiteVerification()).toBe("google-test-token-12345");
    });

    it("reads VITE_GOOGLE_SITE_VERIFICATION as fallback", () => {
      process.env["VITE_GOOGLE_SITE_VERIFICATION"] = "vite-token-67890";
      expect(getGoogleSiteVerification()).toBe("vite-token-67890");
    });
  });

  describe("publicMeta Generation", () => {
    it("creates full page title, description, and Open Graph tags for homepage", () => {
      const { meta, links } = publicMeta(
        "Clinic management for modern practices",
        "CAREFLOW AI brings patients, appointments, queues, consultations and billing together.",
        "/"
      );

      const titleMeta = meta.find((m) => m["title"]);
      expect(titleMeta?.["title"]).toBe("Clinic management for modern practices — CAREFLOW AI");

      const descMeta = meta.find((m) => m["name"] === "description");
      expect(descMeta?.["content"]).toContain("CAREFLOW AI brings patients");

      const ogTitle = meta.find((m) => m["property"] === "og:title");
      expect(ogTitle?.["content"]).toBe("Clinic management for modern practices — CAREFLOW AI");

      const ogUrl = meta.find((m) => m["property"] === "og:url");
      expect(ogUrl?.["content"]).toBe("https://www.careflow-ai.app/");

      const ogSite = meta.find((m) => m["property"] === "og:site_name");
      expect(ogSite?.["content"]).toBe("CAREFLOW AI");

      const twitterCard = meta.find((m) => m["name"] === "twitter:card");
      expect(twitterCard?.["content"]).toBe("summary_large_image");

      const robots = meta.find((m) => m["name"] === "robots");
      expect(robots?.["content"]).toBe("index, follow");

      const canonicalLink = links.find((l) => l["rel"] === "canonical");
      expect(canonicalLink?.["href"]).toBe("https://www.careflow-ai.app/");
    });

    it("handles canonical path for secondary public pages", () => {
      const { meta, links } = publicMeta(
        "About CAREFLOW AI",
        "About the clinic operations platform.",
        "/about"
      );

      const ogUrl = meta.find((m) => m["property"] === "og:url");
      expect(ogUrl?.["content"]).toBe("https://www.careflow-ai.app/about");

      const canonicalLink = links.find((l) => l["rel"] === "canonical");
      expect(canonicalLink?.["href"]).toBe("https://www.careflow-ai.app/about");
    });

    it("applies noindex, follow for thin public pages with canonical link", () => {
      const { meta, links } = publicMeta(
        "Pricing",
        "Subscription plans for CAREFLOW AI.",
        { path: "/pricing", robots: "noindex, follow" }
      );

      const robots = meta.find((m) => m["name"] === "robots");
      expect(robots?.["content"]).toBe("noindex, follow");

      const canonicalLink = links.find((l) => l["rel"] === "canonical");
      expect(canonicalLink?.["href"]).toBe("https://www.careflow-ai.app/pricing");
    });

    it("applies noindex, nofollow for authenticated role pages via pageMetadata", () => {
      const { meta } = pageMetadata("Dashboard", "OWNER");
      const robots = meta.find((m) => m["name"] === "robots");
      expect(robots?.["content"]).toBe("noindex, nofollow");
    });

    it("applies noindex, nofollow for authentication and transient routes", () => {
      const { meta, links } = publicMeta(
        "Sign in",
        "Sign in to your CAREFLOW AI clinic workspace.",
        { noindex: true }
      );

      const robots = meta.find((m) => m["name"] === "robots");
      expect(robots?.["content"]).toBe("noindex, nofollow");
      expect(links).toHaveLength(0);
    });
  });

  describe("Robots.txt Rules", () => {
    it("generates correct directives allowing public pages without blocking noindex HTML routes", () => {
      const robots = generateRobotsTxt("https://www.careflow-ai.app");

      // Allows canonical public routes
      expect(robots).toContain("Allow: /");
      expect(robots).toContain("Allow: /about");
      expect(robots).toContain("Allow: /privacy");
      expect(robots).toContain("Allow: /terms");

      // Disallows API endpoints only (HTML noindex routes remain crawlable so crawlers can read noindex)
      expect(robots).toContain("Disallow: /api/");
      expect(robots).not.toContain("Disallow: /login");
      expect(robots).not.toContain("Disallow: /clinic/");

      // Includes sitemap
      expect(robots).toContain("Sitemap: https://www.careflow-ai.app/sitemap.xml");
    });

    it("matches the static public/robots.txt file", () => {
      const filePath = path.resolve(process.cwd(), "public", "robots.txt");
      const diskContent = fs.readFileSync(filePath, "utf-8");
      const generated = generateRobotsTxt("https://www.careflow-ai.app");
      expect(normalizeToLf(diskContent).trim()).toBe(normalizeToLf(generated).trim());
    });
  });

  describe("Sitemap.xml Rules", () => {
    it("generates valid XML with all canonical public routes and no private or thin routes", () => {
      const sitemap = generateSitemapXml("https://www.careflow-ai.app");

      expect(sitemap).toContain('<?xml version="1.0" encoding="UTF-8"?>');
      expect(sitemap).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');

      for (const route of CANONICAL_PUBLIC_ROUTES) {
        const expectedLoc =
          route.path === "/"
            ? "https://www.careflow-ai.app/"
            : `https://www.careflow-ai.app${route.path}`;
        expect(sitemap).toContain(`<loc>${expectedLoc}</loc>`);
        expect(sitemap).toContain(`<changefreq>${route.changefreq}</changefreq>`);
        expect(sitemap).toContain(`<priority>${route.priority.toFixed(1)}</priority>`);
      }

      // Must exclude private/auth and placeholder thin routes
      expect(sitemap).not.toContain("/pricing");
      expect(sitemap).not.toContain("/contact");
      expect(sitemap).not.toContain("/clinic");
      expect(sitemap).not.toContain("/doctor");
      expect(sitemap).not.toContain("/staff");
      expect(sitemap).not.toContain("/admin");
      expect(sitemap).not.toContain("/patient");
      expect(sitemap).not.toContain("/accept-invitation");
      expect(sitemap).not.toContain("/login");
      expect(sitemap).not.toContain("/signup");
    });

    it("matches the static public/sitemap.xml file", () => {
      const filePath = path.resolve(process.cwd(), "public", "sitemap.xml");
      const diskContent = fs.readFileSync(filePath, "utf-8");
      const generated = generateSitemapXml("https://www.careflow-ai.app");
      expect(normalizeToLf(diskContent).trim()).toBe(normalizeToLf(generated).trim());
    });
  });

  describe("Google OAuth & Privacy Policy Disclosures", () => {
    it("includes required Google OAuth disclosures in Privacy Policy", () => {
      const privacyPath = path.resolve(process.cwd(), "src", "routes", "privacy.tsx");
      const privacyContent = fs.readFileSync(privacyPath, "utf-8");

      // Platform description
      expect(privacyContent).toContain("clinic operations and patient management platform");

      // Scopes requested
      expect(privacyContent).toContain("https://www.googleapis.com/auth/gmail.send");
      expect(privacyContent).toContain("https://www.googleapis.com/auth/userinfo.email");

      // Purpose
      expect(privacyContent).toContain("clinic-initiated invitations");
      expect(privacyContent).toContain("doctors and staff");
      expect(privacyContent).toContain("does not read, index, analyze, search, or retain the contents of your");

      // Storage & encryption
      expect(privacyContent).toContain("AES-256-GCM");

      // Retention & revocation
      expect(privacyContent).toContain("myaccount.google.com/permissions");
      expect(privacyContent).toContain("Google API Services User Data Policy");
      expect(privacyContent).toContain("Limited Use requirements");
    });

    it("includes clinic disclaimer in Terms of Service", () => {
      const termsPath = path.resolve(process.cwd(), "src", "routes", "terms.tsx");
      const termsContent = fs.readFileSync(termsPath, "utf-8");

      expect(termsContent).toContain("clinic operations and patient management");
      expect(termsContent).toContain("Clinical Responsibility & Medical Disclaimer");
      expect(termsContent).toContain("CAREFLOW AI is not a healthcare provider");
    });

    it("links to Privacy Policy and Terms of Service in PublicLayout footer", () => {
      const authUiPath = path.resolve(process.cwd(), "src", "components", "careflow", "auth-ui.tsx");
      const authUiContent = fs.readFileSync(authUiPath, "utf-8");

      expect(authUiContent).toContain('to="/privacy"');
      expect(authUiContent).toContain("Privacy Policy");
      expect(authUiContent).toContain('to="/terms"');
      expect(authUiContent).toContain("Terms of Service");
    });
  });

  describe("Social Preview Image & JSON-LD Structured Data", () => {
    it("serves public/og-image.png and emits canonical Open Graph and Twitter image metadata", () => {
      const ogImagePath = path.resolve(process.cwd(), "public", "og-image.png");
      expect(fs.existsSync(ogImagePath)).toBe(true);

      const { meta, links } = publicMeta(
        "Clinic management for modern practices",
        "CAREFLOW AI brings patients, appointments, queues, consultations and billing together.",
        "/"
      );

      expect(meta.find((m) => m["property"] === "og:image")?.["content"]).toBe(
        "https://www.careflow-ai.app/og-image.png"
      );
      expect(meta.find((m) => m["property"] === "og:image:width")?.["content"]).toBe("1200");
      expect(meta.find((m) => m["property"] === "og:image:height")?.["content"]).toBe("630");
      expect(meta.find((m) => m["property"] === "og:image:alt")?.["content"]).toContain("CAREFLOW AI");
      expect(meta.find((m) => m["name"] === "twitter:image")?.["content"]).toBe(
        "https://www.careflow-ai.app/og-image.png"
      );
      expect(meta.find((m) => m["name"] === "twitter:image:alt")?.["content"]).toContain("CAREFLOW AI");

      const canonicalLinks = links.filter((l) => l["rel"] === "canonical");
      expect(canonicalLinks).toHaveLength(1);
    });

    it("safely serializes JSON-LD and emits valid application/ld+json script entries", () => {
      const serialized = serializeJsonLd({
        "@context": "https://schema.org",
        "@type": "WebPage",
        name: "Test </script> & More",
      });
      expect(serialized).not.toContain("</script>");
      expect(serialized).toContain("\\u003c/script\\u003e");
      expect(JSON.parse(serialized)).toEqual({
        "@context": "https://schema.org",
        "@type": "WebPage",
        name: "Test </script> & More",
      });

      const webPage = buildWebPageJsonLd("About CAREFLOW AI", "About description.", "/about");
      expect(webPage["@type"]).toBe("WebPage");
      expect(webPage["url"]).toBe("https://www.careflow-ai.app/about");

      const result = publicMeta("About CAREFLOW AI", "About description.", {
        path: "/about",
        jsonLd: webPage,
      }) as { scripts?: Array<{ type: string; children: string }> };

      expect(result.scripts).toHaveLength(1);
      expect(result.scripts?.[0]?.type).toBe("application/ld+json");
      const parsed = JSON.parse(result.scripts?.[0]?.children ?? "{}");
      expect(parsed["@context"]).toBe("https://schema.org");
      expect(parsed["url"]).toBe("https://www.careflow-ai.app/about");
    });
  });
});
