import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";
import { renderPwaHtml } from "#serve/pwa.js";

const ROOT = process.cwd();

function readRootFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function collectFiles(dir: string, exts: Set<string>): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectFiles(full, exts));
    } else if (exts.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

describe("Wave 9 Flagship Polish (Brand SVGs, 5s README, portfolio.json, iPhone Safe-Area)", () => {
  it("ships BOSS-branded square assets/logo.svg and 1280x640 assets/social-preview.svg with zero external assets", () => {
    const logo = readRootFile("assets/logo.svg");
    const social = readRootFile("assets/social-preview.svg");

    // Square logo SVG
    const logoVb = logo.match(/viewBox="0 0 (\d+) (\d+)"/);
    assert.ok(logoVb, "assets/logo.svg must define a numeric viewBox");
    assert.equal(logoVb[1], logoVb[2], "assets/logo.svg viewBox must be square");
    assert.ok(logo.includes("#05070B"), "logo.svg must use Obsidian #05070B");
    assert.ok(logo.includes("#00E5FF"), "logo.svg must use Electric Cyan #00E5FF");
    assert.ok(logo.includes("#8B5CF6"), "logo.svg must use Hollow Purple #8B5CF6");
    const stripXmlns = (s: string) => s.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, "");
    assert.ok(!/@import|fonts\.googleapis|<image\b|https?:\/\//i.test(stripXmlns(logo)), "logo.svg must have zero external assets");

    // 1280x640 social preview SVG
    assert.ok(social.includes('viewBox="0 0 1280 640"'), "social-preview.svg must have exact 1280x640 viewBox");
    assert.ok(social.includes("#05070B"), "social-preview.svg must use Obsidian #05070B");
    assert.ok(social.includes("#00E5FF"), "social-preview.svg must use Electric Cyan #00E5FF");
    assert.ok(social.includes("#8B5CF6"), "social-preview.svg must use Hollow Purple #8B5CF6");
    assert.ok(social.includes("QuotaVane"), "social-preview.svg must include QuotaVane title");
    assert.ok(social.includes("Zero Deps"), "social-preview.svg must include Zero Deps pill");
    assert.ok(
      social.includes("&lt;16 KB Mini-PWA") || social.includes("<16 KB Mini-PWA"),
      "social-preview.svg must include <16 KB Mini-PWA pill",
    );
    assert.ok(social.includes("100% Read-Only"), "social-preview.svg must include 100% Read-Only pill");
    assert.ok(social.includes("github.com/ixboss/quotavane"), "social-preview.svg must include repo URL");
    assert.ok(!/@import|fonts\.googleapis|<image\b|https?:\/\//i.test(stripXmlns(social)), "social-preview.svg must have zero external assets");
  });

  it("ships a flagship 5-second README.md with 1-command install, portfolio link, and explicit security guarantees", () => {
    const readme = readRootFile("README.md");

    assert.ok(readme.includes("assets/logo.svg"), "README must embed assets/logo.svg");
    assert.ok(
      readme.includes("https://ixboss.vercel.app/?project=quotavane"),
      "README must link to ixboss portfolio project page",
    );
    assert.ok(
      readme.includes("npm i -g github:ixboss/quotavane"),
      "README must include 1-command global install",
    );
    assert.ok(readme.includes("qvane serve"), "README must include qvane serve quick start");
    assert.ok(readme.includes("/quota"), "README must include OpenCode 2 /quota quick start");
    assert.ok(readme.includes("0600"), "README must document 0600 config permissions");
    assert.ok(readme.includes("timingSafeEqual"), "README must document timingSafeEqual bearer auth");
    assert.ok(readme.includes("usage-queue"), "README must document zero usage-queue calls");
  });

  it("ships valid root portfolio.json matching ixboss portfolio manifest conventions", () => {
    const raw = readRootFile("portfolio.json");
    const manifest = JSON.parse(raw) as Record<string, unknown>;

    assert.equal(manifest.slug, "quotavane");
    assert.equal(typeof manifest.title, "string");
    assert.ok((manifest.title as string).length > 0);
    assert.equal(typeof manifest.tagline, "string");
    assert.ok((manifest.tagline as string).length > 0);
    assert.equal(manifest.installCmd, "npm i -g github:ixboss/quotavane");
    assert.equal(manifest.homepage, "https://ixboss.vercel.app/?project=quotavane");
    assert.equal(manifest.repoUrl, "https://github.com/ixboss/quotavane");
  });

  it("applies iPhone safe-area top (+24px) and bottom (+28px) clearance while keeping Mini-PWA <=16 KB with 0 SW", () => {
    const html = renderPwaHtml();
    const rawBytes = Buffer.byteLength(html, "utf8");
    const gzipBytes = zlib.gzipSync(html).byteLength;

    assert.ok(
      html.includes("calc(env(safe-area-inset-top) + 24px)"),
      "Mini-PWA must use calc(env(safe-area-inset-top) + 24px)",
    );
    assert.ok(
      html.includes("calc(env(safe-area-inset-bottom) + 28px)"),
      "Mini-PWA must use calc(env(safe-area-inset-bottom) + 28px)",
    );
    assert.ok(rawBytes <= 16 * 1024, `Mini-PWA raw HTML exceeded 16 KB: ${rawBytes} B`);
    assert.ok(rawBytes < 15 * 1024, `Mini-PWA raw HTML exceeded 15 KB: ${rawBytes} B`);
    assert.ok(gzipBytes <= 16 * 1024, `Mini-PWA gzip HTML exceeded 16 KB: ${gzipBytes} B`);
    assert.ok(!/serviceWorker|navigator\.serviceWorker|sw\.js/i.test(html), "Zero Service Worker allowed");
    assert.ok(!/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i.test(html), "Zero external assets allowed");
  });

  it("preserves 0 runtime npm dependencies and 0 secret/Tailscale IP/usage-queue leaks", () => {
    const pkg = JSON.parse(readRootFile("package.json")) as {
      dependencies?: Record<string, string>;
    };
    assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0, "package.json must have 0 runtime dependencies");

    const tsFiles = collectFiles(path.join(ROOT, "src"), new Set([".ts"]));
    for (const file of tsFiles) {
      const content = fs.readFileSync(file, "utf8");
      assert.ok(
        !content.includes("/v0/management/usage-queue"),
        `Forbidden usage-queue endpoint in ${file}`,
      );
    }

    const scanFiles = [
      ...tsFiles,
      ...collectFiles(path.join(ROOT, "assets"), new Set([".svg"])),
      path.join(ROOT, "README.md"),
      path.join(ROOT, "portfolio.json"),
    ];
    const tailscaleIpRe = /\b100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/;
    const secretRe = /\b(sk-or-v1-[a-zA-Z0-9]{16,}|sk-ant-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,})\b/;

    for (const file of scanFiles) {
      const content = fs.readFileSync(file, "utf8");
      assert.ok(!tailscaleIpRe.test(content), `Potential Tailscale IP leak in ${file}`);
      assert.ok(!secretRe.test(content), `Potential secret leak in ${file}`);
    }
  });
});
