import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  capabilityStatuses,
  productCapabilities,
} from "../content/product-capabilities.mjs";
import { createPreviewServer } from "../scripts/preview-server.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path) => readFileSync(join(root, path), "utf8");
const readBytes = (path) => readFileSync(join(root, path));
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const htmlPages = readdirSync(root)
  .filter((path) => path.endsWith(".html"))
  .sort();
const baaHtmlPages = new Set(["baa.html", "baa-v2-2.html", "baa-v2-3.html"]);

const publicFiles = new Map([
  ["/", "index.html"],
  ["/404", "404.html"],
  ["/baa", "baa.html"],
  ["/baa.pdf", "baa.pdf"],
  ["/baa-v2-2", "baa-v2-2.html"],
  ["/baa-v2-2.pdf", "baa-v2-2.pdf"],
  ["/baa-v2-3", "baa-v2-3.html"],
  ["/baa-v2-3.pdf", "baa-v2-3.pdf"],
  ["/catholic", "catholic.html"],
  ["/company", "company.html"],
  ["/cosmabot", "cosmabot.html"],
  ["/cosmabot.css", "cosmabot.css"],
  ["/cosmabot.js", "cosmabot.js"],
  ["/bot-visit-prep.png", "bot-visit-prep.png"],
  ["/bot-scribe.png", "bot-scribe.png"],
  ["/bot-follow-up.png", "bot-follow-up.png"],
  ["/bot-chief.png", "bot-chief.png"],
  ["/bot-research.png", "bot-research.png"],
  ["/bot-billing.png", "bot-billing.png"],

  ["/mcd", "mcd.html"],
  ["/privacy", "privacy.html"],
  ["/success", "success.html"],
  ["/terms", "terms.html"],
  ["/apple-touch-icon.png", "apple-touch-icon.png"],
  ["/channel-links.js", "channel-links.js"],
  ["/favicon.svg", "favicon.svg"],
  ["/og.png", "og.png"],
  ["/robots.txt", "robots.txt"],
  ["/sitemap.xml", "sitemap.xml"],
  ["/styles.css", "styles.css"],
]);

function changeBudgetScript() {
  const source = read(".github/workflows/change-budget.yml");
  const marker = "        run: |\n";
  const start = source.indexOf(marker);

  assert.notEqual(start, -1, "change-budget workflow must contain an inline script");
  return source
    .slice(start + marker.length)
    .split("\n")
    .map((line) => line.replace(/^ {10}/, ""))
    .join("\n");
}

function runChangeBudget({ additions, deletions, changedFiles }) {
  const directory = mkdtempSync(join(tmpdir(), "cosmaneura-change-budget-"));
  const environment = {
    ...process.env,
    ADDITIONS: additions,
    DELETIONS: deletions,
    CHANGED_FILES: changedFiles,
    MAX_CHANGED_LINES: "2000",
    MAX_CHANGED_FILES: "50",
    GITHUB_STEP_SUMMARY: join(directory, "summary.md"),
  };

  for (const name of ["ADDITIONS", "DELETIONS", "CHANGED_FILES"]) {
    if (environment[name] === undefined) delete environment[name];
  }

  try {
    return spawnSync("bash", ["-c", changeBudgetScript()], {
      cwd: root,
      encoding: "utf8",
      env: environment,
    });
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

function hrefs(html) {
  return [...html.matchAll(/\bhref="([^"]+)"/g)].map((match) => match[1]);
}

function buildSite() {
  const build = spawnSync(process.execPath, [join(root, "scripts/build-site.mjs")], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(build.status, 0, build.stderr);
  return join(root, "dist");
}

function artifactManifest(output) {
  return readdirSync(output)
    .sort()
    .map((path) => `${path}:${sha256(readFileSync(join(output, path)))}`);
}

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}

function relativeLuminance(hex) {
  const channels = hex
    .match(/[a-f\d]{2}/gi)
    .map((value) => Number.parseInt(value, 16) / 255)
    .map((value) =>
      value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4,
    );
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(foreground, background) {
  const lighter = Math.max(
    relativeLuminance(foreground),
    relativeLuminance(background),
  );
  const darker = Math.min(
    relativeLuminance(foreground),
    relativeLuminance(background),
  );
  return (lighter + 0.05) / (darker + 0.05);
}

function themeColors(css, token) {
  return [...css.matchAll(new RegExp(`--${token}:\\s*(#[a-f\\d]{6})`, "gi"))].map(
    (match) => match[1],
  );
}

test("Cloudflare Pages has an explicit, non-indexed 404 document", () => {
  const notFound = read("404.html");

  assert.match(notFound, /<title>Page not found — Cosmas<\/title>/);
  assert.match(notFound, /<meta name="robots" content="noindex">/);
  assert.match(notFound, /<a href="\/" class="btn btn-primary">Return to Cosmas<\/a>/);
  assert.doesNotMatch(notFound, /rel="canonical"/);
});

test("internal links and same-origin assets resolve to checked-in files", () => {
  for (const page of htmlPages) {
    const html = read(page);

    for (const href of hrefs(html)) {
      if (/^(?:https?:|mailto:|tel:)/.test(href)) continue;

      if (href.startsWith("#")) {
        const id = href.slice(1);
        assert.match(html, new RegExp(`\\bid="${id}"`), `${page}: ${href}`);
        continue;
      }

      const pathname = href.split(/[?#]/, 1)[0];
      const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
      const target = publicFiles.get(normalized);

      assert.ok(target, `${page}: unrecognized internal link ${href}`);
      assert.ok(existsSync(join(root, target)), `${page}: missing ${target}`);
      assert.doesNotMatch(href, /\.html(?:[?#]|$)/, `${page}: use the pretty URL`);
      assert.doesNotMatch(href, /^\/api\//, `${page}: retired API path`);
    }
  }
});

test("three-door app links preserve the source channel", () => {
  const expectedChannels = new Map([
    ["index.html", "direct"],
    ["catholic.html", "catholic"],
    ["mcd.html", "mcd"],
    ["company.html", "direct"],
    ["cosmabot.html", "direct"],
    ["privacy.html", "direct"],
    ["terms.html", "direct"],
    ["success.html", "direct"],
  ]);

  for (const [page, expectedChannel] of expectedChannels) {
    const appLinks = hrefs(read(page)).filter((href) =>
      href.startsWith("https://app.cosmaneura.com/sign-"),
    );

    assert.ok(appLinks.length > 0, `${page}: expected at least one app link`);
    for (const href of appLinks) {
      const destination = new URL(href);
      assert.equal(destination.origin, "https://app.cosmaneura.com", href);
      assert.ok(
        ["/sign-in", "/sign-up"].includes(destination.pathname),
        `${page}: unexpected production app route ${destination.pathname}`,
      );
      assert.deepEqual([...destination.searchParams.keys()], ["channel"], href);
      assert.equal(destination.searchParams.get("channel"), expectedChannel, href);
      assert.equal(destination.hash, "", href);
    }
  }

  const success = read("success.html");
  const channelScript = read("channel-links.js");
  assert.match(success, /data-preserve-channel/);
  assert.match(channelScript, /\["direct", "catholic", "mcd"\]/);
  assert.doesNotMatch(channelScript, /location\.search\s*\+/);
});

test("CosmaBot account discovery preserves planned-role and email-consent boundaries", () => {
  const intro = read("cosmabot.html");
  const roles = [...intro.matchAll(/<article class="provider-role"[^>]+>([\s\S]*?)<\/article>/g)];
  assert.equal(roles.length, 6);
  for (const [, role] of roles) {
    assert.match(role, /<h3>[^<]+<\/h3>/);
    assert.match(role, /<p>[^<]+<\/p>/);
    assert.doesNotMatch(role, /\bhidden\b/);
  }
  assert.match(intro, /Creating a Cosmas practice account does not unlock CosmaBot/);
  assert.match(intro, /CosmaBot signup starts on/);
  assert.match(intro, /https:\/\/cosmas\.ai\/\?source=cosmaneura/);
  assert.doesNotMatch(intro, /Account signup starts with Cosmas/);
  assert.doesNotMatch(intro, /<form\b|\/api\/|CosmasOS/);
  const graph = JSON.parse(intro.match(/<script type="application\/ld\+json">([^<]+)<\/script>/)[1])["@graph"];
  assert.equal(graph.find(item => item["@type"] === "Brand")["@id"], "https://cosmas.ai/#brand");
  assert.equal(graph.find(item => item["@type"] === "Organization")["@id"], "https://cosmaneura.com/#organization");
  const home = read("index.html");
  assert.match(home, /id="cosmabot-heading"/);
  assert.match(home, /href="\/cosmabot"/);
  const script = read("cosmabot.js");
  assert.doesNotMatch(script, /fetch\(|XMLHttpRequest|localStorage|document\.cookie|location\./);
});

test("public pages expose one main landmark and visible keyboard focus", () => {
  for (const page of htmlPages.filter((path) => !baaHtmlPages.has(path))) {
    const html = read(page);
    assert.equal((html.match(/<main\b/g) ?? []).length, 1, page);
    assert.equal((html.match(/<h1\b/g) ?? []).length, 1, page);

    if (html.includes("<nav")) {
      assert.match(html, /<nav aria-label="Primary">/, page);
      assert.match(html, /<a class="skip-link" href="#main-content">/, page);
      assert.match(html, /<body(?: class="[^"]+")?>\s*<a class="skip-link" href="#main-content">/, page);
    }
    if (html.includes("<footer")) {
      assert.match(html, /<nav class="foot-links" aria-label="Footer">/, page);
    }
  }

  const css = read("styles.css");
  assert.match(css, /:focus-visible/);
  assert.match(css, /\.skip-link:focus/);
});

test("every editable-page link has an accessible name", () => {
  for (const page of htmlPages.filter((path) => !baaHtmlPages.has(path))) {
    const html = read(page);
    const anchors = [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)];
    assert.ok(anchors.length > 0, page);

    for (const [, attributes, body] of anchors) {
      const ariaLabel = attributes.match(/\baria-label="([^"]+)"/)?.[1] ?? "";
      const visibleText = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      assert.ok(ariaLabel.trim() || visibleText, `${page}: unnamed link ${attributes}`);
    }
  }
});

test("the home-page keyboard order starts with skip, navigation, and primary CTA", () => {
  const home = read("index.html");
  const body = home.slice(home.search(/<body\b/));
  assert.deepEqual(hrefs(body).slice(0, 7), [
    "#main-content",
    "/",
    "#tools",
    "#pricing",
    "/catholic",
    "/cosmabot",
    "https://app.cosmaneura.com/sign-up?channel=direct",
  ]);
});

test("foreground, button, and focus colors meet WCAG contrast thresholds", () => {
  const css = read("styles.css");
  const tokens = Object.fromEntries(
    [
      "paper",
      "surface",
      "panel",
      "heading",
      "ink-soft",
      "blue",
      "blue-deep",
      "button-bg",
      "focus-ring",
    ].map((token) => [token, themeColors(css, token)]),
  );

  for (const [token, values] of Object.entries(tokens)) {
    assert.equal(values.length, 2, `${token} must define light and dark values`);
  }

  const themes = [0, 1].map((index) => ({
    paper: tokens.paper[index],
    surface: tokens.surface[index],
    panel: tokens.panel[index],
    heading: tokens.heading[index],
    softText: tokens["ink-soft"][index],
    blue: tokens.blue[index],
    text: tokens["blue-deep"][index],
    button: tokens["button-bg"][index],
    focus: tokens["focus-ring"][index],
  }));

  for (const theme of themes) {
    assert.ok(contrast(theme.text, theme.paper) >= 4.5, theme);
    assert.ok(contrast(theme.text, theme.surface) >= 4.5, theme);
    assert.ok(contrast(theme.heading, theme.paper) >= 4.5, theme);
    assert.ok(contrast(theme.softText, theme.paper) >= 4.5, theme);
    assert.ok(contrast(theme.softText, theme.surface) >= 4.5, theme);
    assert.ok(contrast(theme.softText, theme.panel) >= 4.5, theme);
    assert.ok(contrast(theme.blue, theme.panel) >= 3, theme);
    assert.ok(contrast("#FFFFFF", theme.button) >= 4.5, theme);
    assert.ok(contrast(theme.focus, theme.paper) >= 3, theme);
    assert.ok(contrast(theme.focus, theme.surface) >= 3, theme);
  }
});

test("canonical metadata, sitemap, and robots cover the indexable pages", () => {
  const indexablePages = new Map([
    ["index.html", "https://cosmaneura.com/"],
    ["catholic.html", "https://cosmaneura.com/catholic"],
    ["mcd.html", "https://cosmaneura.com/mcd"],
    ["company.html", "https://cosmaneura.com/company"],
    ["cosmabot.html", "https://cosmaneura.com/cosmabot"],
    ["baa.html", "https://cosmaneura.com/baa"],
    ["privacy.html", "https://cosmaneura.com/privacy"],
    ["terms.html", "https://cosmaneura.com/terms"],
  ]);

  for (const [page, canonical] of indexablePages) {
    const html = read(page);
    assert.match(html, /<meta name="description" content="[^"]+">/, page);
    assert.ok(html.includes(`<link rel="canonical" href="${canonical}">`), page);
    assert.ok(html.includes(`<meta property="og:url" content="${canonical}">`), page);
    assert.match(html, /<meta property="og:image" content="https:\/\/cosmaneura\.com\/og\.png">/, page);
    assert.match(html, /<meta name="twitter:card" content="summary_large_image">/, page);
  }

  const sitemap = read("sitemap.xml");
  const sitemapUrls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)]
    .map((match) => match[1])
    .sort();
  assert.deepEqual(sitemapUrls, [...indexablePages.values()].sort());
  const sitemapDates = new Map(
    [...sitemap.matchAll(/<url><loc>([^<]+)<\/loc><lastmod>([^<]+)<\/lastmod><\/url>/g)]
      .map(([, location, lastModified]) => [location, lastModified]),
  );
  assert.deepEqual(sitemapDates, new Map([
    ["https://cosmaneura.com/", "2026-10-07"],
    ["https://cosmaneura.com/catholic", "2026-08-27"],
    ["https://cosmaneura.com/mcd", "2026-08-27"],
    ["https://cosmaneura.com/company", "2026-08-27"],
    ["https://cosmaneura.com/cosmabot", "2026-10-07"],
    ["https://cosmaneura.com/baa", "2026-08-29"],
    ["https://cosmaneura.com/privacy", "2026-08-21"],
    ["https://cosmaneura.com/terms", "2026-08-21"],
  ]));

  const robots = read("robots.txt");
  assert.doesNotMatch(robots, /^Disallow: \/success$/m);
  assert.match(robots, /^Sitemap: https:\/\/cosmaneura\.com\/sitemap\.xml$/m);
  assert.match(read("success.html"), /<meta name="robots" content="noindex">/);
  assert.doesNotMatch(read("success.html"), /rel="canonical"/);
  for (const [page, canonical] of [
    ["baa-v2-2.html", "https://cosmaneura.com/baa-v2-2"],
    ["baa-v2-3.html", "https://cosmaneura.com/baa-v2-3"],
  ]) {
    const html = read(page);
    assert.match(html, /<meta name="robots" content="noindex">/, page);
    assert.ok(html.includes(`<link rel="canonical" href="${canonical}">`), page);
    assert.ok(html.includes(`<meta property="og:url" content="${canonical}">`), page);
  }
});

test("the marketing site stays static and functions-free", () => {
  assert.equal(existsSync(join(root, "functions")), false);
  assert.equal(existsSync(join(root, "_worker.js")), false);
  assert.equal(existsSync(join(root, "wrangler.toml")), false);
  assert.equal(existsSync(join(root, "wrangler.json")), false);
  assert.equal(existsSync(join(root, "wrangler.jsonc")), false);
  assert.equal(existsSync(join(root, ".dev.vars.example")), false);

  const gitignore = read(".gitignore");
  for (const ignored of [
    ".DS_Store",
    "node_modules/",
    ".dev.vars",
    ".wrangler/",
    "dist/",
    ".env",
    ".env.*",
  ]) {
    assert.ok(gitignore.split("\n").includes(ignored), ignored);
  }

  const readme = read("README.md");
  assert.match(readme, /requires no Pages Functions,\s+Worker, or runtime/);
  assert.match(readme, /retired `\/api\/\*` paths/);
});

test("the public build contains only the reviewed asset allowlist", () => {
  assert.match(read("scripts/build-site.mjs"), /lstat\(source\)/);
  assert.match(read("scripts/build-site.mjs"), /sourceStat\.isSymbolicLink\(\)/);
  const output = join(root, "dist");

  try {
    buildSite();
    assert.deepEqual(readdirSync(output).sort(), [
      "404.html",
      "_headers",
      "_redirects",
      "apple-touch-icon.png",
      "baa-v2-2.html",
      "baa-v2-2.pdf",
      "baa-v2-3.html",
      "baa-v2-3.pdf",
      "baa.html",
      "baa.pdf",
      "bot-billing.png",
      "bot-chief.png",
      "bot-follow-up.png",
      "bot-research.png",
      "bot-scribe.png",
      "bot-visit-prep.png",
      "catholic.html",
      "channel-links.js",
      "company.html",
      "cosmabot.css",
      "cosmabot.html",
      "cosmabot.js",
      "favicon.svg",
      "index.html",
      "mcd.html",
      "og.png",
      "privacy.html",
      "robots.txt",
      "sitemap.xml",
      "styles.css",
      "success.html",
      "terms.html",
    ]);
    for (const forbidden of [
      ".git",
      ".github",
      "AGENTS.md",
      "CLAUDE.md",
      "README.md",
      "content",
      "scripts",
      "tests",
    ]) {
      assert.equal(existsSync(join(output, forbidden)), false, forbidden);
    }
    assert.equal(
      readdirSync(output).some((path) => path.startsWith(".") || path.endsWith(".map")),
      false,
    );
    const firstManifest = artifactManifest(output);
    buildSite();
    assert.deepEqual(artifactManifest(output), firstManifest);
  } finally {
    rmSync(output, { force: true, recursive: true });
  }
});

test("the built preview returns real 404 responses for non-public paths", async () => {
  const output = join(root, "dist");
  const server = createPreviewServer({ artifactRoot: buildSite() });

  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "127.0.0.1", resolveListen);
    });
    const address = server.address();
    assert.equal(typeof address, "object");
    const origin = `http://127.0.0.1:${address.port}`;

    for (const path of ["/", "/catholic", "/mcd", "/privacy", "/terms"]) {
      assert.equal((await fetch(`${origin}${path}`)).status, 200, path);
    }

    for (const path of [
      "/README.md",
      "/CLAUDE.md",
      "/.git/config",
      "/.github/workflows/site-readiness.yml",
      "/tests/site-readiness.test.mjs",
      "/styles.css.map",
      "/api/checkout",
      "/api/webhook",
      "/api/book-demo",
      "/not-a-public-route",
    ]) {
      const response = await fetch(`${origin}${path}`);
      assert.equal(response.status, 404, path);
      assert.match(await response.text(), /Page not found — Cosmas/, path);
    }
  } finally {
    await closeServer(server);
    rmSync(output, { force: true, recursive: true });
  }
});

test("automatic Cloudflare production builds fail closed before creating dist", () => {
  const output = join(root, "dist");
  const buildScript = join(root, "scripts/build-site.mjs");
  const cleanEnvironment = { ...process.env };
  delete cleanEnvironment.CF_PAGES;
  delete cleanEnvironment.CF_PAGES_BRANCH;
  delete cleanEnvironment.CF_PAGES_COMMIT_SHA;
  delete cleanEnvironment.CF_PAGES_URL;

  try {
    rmSync(output, { force: true, recursive: true });
    const blocked = spawnSync(process.execPath, [buildScript], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...cleanEnvironment,
        CF_PAGES: "1",
        CF_PAGES_BRANCH: "main",
        CF_PAGES_COMMIT_SHA: "a".repeat(40),
      },
    });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /Automatic Cloudflare Pages production builds are disabled/);
    assert.equal(existsSync(output), false);

    const missingBranch = spawnSync(process.execPath, [buildScript], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...cleanEnvironment,
        CF_PAGES: "1",
        CF_PAGES_COMMIT_SHA: "b".repeat(40),
      },
    });
    assert.notEqual(missingBranch.status, 0);
    assert.equal(existsSync(output), false);

    const preview = spawnSync(process.execPath, [buildScript], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...cleanEnvironment,
        CF_PAGES: "1",
        CF_PAGES_BRANCH: "codex/manual-production-promotion",
        CF_PAGES_COMMIT_SHA: "c".repeat(40),
      },
    });
    assert.equal(preview.status, 0, preview.stderr);
    assert.ok(existsSync(output));
  } finally {
    rmSync(output, { force: true, recursive: true });
  }
});

test("pull requests run readiness checks without exhausting the uptime budget", () => {
  const readiness = read(".github/workflows/site-readiness.yml");
  const uptime = read(".github/workflows/uptime.yml");

  assert.match(readiness, /^\s*pull_request:/m);
  assert.match(readiness, /node --test tests\/site-readiness\.test\.mjs/);
  assert.match(readiness, /node --check channel-links\.js/);
  assert.match(readiness, /node --check scripts\/build-site\.mjs/);
  assert.match(readiness, /node scripts\/build-site\.mjs/);
  assert.match(readiness, /node --check scripts\/smoke-live\.mjs/);
  assert.match(uptime, /cron: "17 \*\/6 \* \* \*"/);
  assert.doesNotMatch(uptime, /\*\/15/);
});

test("change budget uses trusted metadata with fixed, waiver-free limits", () => {
  const workflow = read(".github/workflows/change-budget.yml");
  const trigger = workflow.slice(0, workflow.indexOf("permissions:"));

  assert.match(trigger, /^\s*pull_request_target:/m);
  assert.doesNotMatch(trigger, /^\s*pull_request:/m);
  assert.doesNotMatch(trigger, /workflow_dispatch/);
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.match(
    workflow,
    /^\s*ADDITIONS: \$\{\{ github\.event\.pull_request\.additions \}\}$/m,
  );
  assert.match(
    workflow,
    /^\s*DELETIONS: \$\{\{ github\.event\.pull_request\.deletions \}\}$/m,
  );
  assert.match(
    workflow,
    /^\s*CHANGED_FILES: \$\{\{ github\.event\.pull_request\.changed_files \}\}$/m,
  );
  assert.match(workflow, /^\s*MAX_CHANGED_LINES: '2000'$/m);
  assert.match(workflow, /^\s*MAX_CHANGED_FILES: '50'$/m);
  assert.doesNotMatch(workflow, /^\s*uses:/m);
  assert.doesNotMatch(workflow, /checkout|github\.event\.pull_request\.head/i);
  assert.doesNotMatch(workflow, /\bsecrets\./);

  for (const waiver of ["label", "checkbox", "admin", "continue-on-error"]) {
    assert.doesNotMatch(workflow, new RegExp(waiver, "i"));
  }
});

test("change budget accepts the exact line and file boundaries", () => {
  for (const metrics of [
    { additions: "2000", deletions: "0", changedFiles: "50" },
    { additions: "1000", deletions: "1000", changedFiles: "50" },
    { additions: "0", deletions: "0", changedFiles: "0" },
  ]) {
    const result = runChangeBudget(metrics);
    assert.equal(result.status, 0, result.stderr);
  }
});

test("change budget rejects changes above either limit", () => {
  for (const metrics of [
    { additions: "2001", deletions: "0", changedFiles: "50" },
    { additions: "1000", deletions: "1001", changedFiles: "50" },
    { additions: "2000", deletions: "0", changedFiles: "51" },
  ]) {
    const result = runChangeBudget(metrics);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /too large for one reliable review/);
  }
});

test("change budget fails closed on missing, malformed, or negative metrics", () => {
  const valid = {
    additions: "1",
    deletions: "1",
    changedFiles: "1",
  };

  for (const field of Object.keys(valid)) {
    for (const invalidValue of [undefined, "not-a-number", "-1"]) {
      const metrics = { ...valid, [field]: invalidValue };
      const result = runChangeBudget(metrics);

      assert.notEqual(result.status, 0, `${field}=${invalidValue}`);
      assert.match(result.stdout, /Missing or invalid pull-request metric/);
    }
  }
});

test("production promotion is manual, founder-only, reviewed, and commit-bound", () => {
  const workflow = read(".github/workflows/promote-production.yml");
  const promotion = read("docs/PRODUCTION_PROMOTION.md");

  assert.match(workflow, /^\s*workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s*(?:push|pull_request|schedule):/m);
  assert.match(workflow, /test "\$ACTOR" = "JohnClem"/);
  assert.match(workflow, /test "\$TRIGGERING_ACTOR" = "JohnClem"/);
  assert.match(workflow, /test "\$WORKFLOW_REF" = "refs\/heads\/main"/);
  assert.match(workflow, /Independent agent review: PASS/);
  assert.match(workflow, /Reviewed commit: \$RELEASE_SHA/);
  assert.match(workflow, /git\/ref\/heads\/main/);
  assert.equal((workflow.match(/git\/ref\/heads\/main/g) ?? []).length, 2);
  assert.match(workflow, /preCommands:/);
  assert.match(workflow, /api\.cloudflare\.com\/client\/v4\/accounts/);
  assert.match(workflow, /\.result\.production_branch == "main"/);
  assert.match(workflow, /cloudflare\/wrangler-action@[0-9a-f]{40}/);
  assert.match(workflow, /--commit-hash=\$\{\{ inputs\.release_sha \}\}/);
  assert.match(promotion, /Agent review is evidence, not a\s+GitHub approval/);
  assert.match(promotion, /environment is an audit boundary, not a claim/);
  assert.match(promotion, /deployment\s+branches to `main`/);
  assert.match(promotion, /publish and hash-verify the immutable versioned web assets before Core/);
  assert.match(promotion, /then move the canonical `\/baa` and `\/baa\.pdf`/);
  assert.match(promotion, /Do not skip or reorder those\s+hold points/);
  assert.match(read("baa.html"), /data-version="2\.3"/);
  assert.doesNotMatch(read("baa.html"), /claims preparation and submission support/i);
  assert.doesNotMatch(read("baa-v2-3.html"), /claims preparation and submission support/i);
});

test("Cloudflare Pages configuration adds safe headers without rewrites", () => {
  const headers = read("_headers");
  const redirects = read("_redirects");
  const redirectRules = redirects
    .split("\n")
    .filter((line) => line.trim() && !line.trim().startsWith("#"))
    .join("\n");

  assert.match(headers, /Content-Security-Policy:/);
  assert.match(
    headers,
    /script-src 'self' 'sha256-dc8cPV\/R6wgeX0EBprDm\/tVcIthSDl9kg\/lB0FFEsXs='/,
  );
  assert.doesNotMatch(headers, /script-src[^;]*'unsafe-inline'/);
  assert.match(headers, /frame-ancestors 'none'/);
  assert.match(headers, /Permissions-Policy:/);
  assert.match(headers, /Referrer-Policy: strict-origin-when-cross-origin/);
  assert.match(headers, /Strict-Transport-Security: max-age=31536000/);
  assert.match(
    headers,
    /\/baa\n\s+Cache-Control: public, max-age=0, must-revalidate, no-transform/,
  );
  for (const path of ["baa-v2-2", "baa-v2-2.pdf", "baa-v2-3", "baa-v2-3.pdf"]) {
    assert.match(
      headers,
      new RegExp(
        `/${path.replace(".", "\\.")}\\n\\s+Cache-Control: public, max-age=31536000, immutable, no-transform`,
      ),
      path,
    );
  }
  assert.match(headers, /X-Content-Type-Options: nosniff/);
  assert.match(headers, /X-Frame-Options: DENY/);
  assert.doesNotMatch(redirectRules, /\s200(?:\s|$)/m);
  assert.doesNotMatch(redirectRules, /\.html\s/m);
});

test("README identifies the canonical BAA without calling it a draft", () => {
  const readme = read("README.md");

  assert.match(readme, /Counsel-approved CN-BAA-CUST-CW v2\.3/);
  assert.doesNotMatch(readme, /Draft BAA \(UX; counsel must ratify\)/);
  assert.match(readme, /must not be edited in\s+place/);
});

test("repository guidance reflects the static, app-owned billing architecture", () => {
  const guidance = read("CLAUDE.md");

  assert.match(guidance, /cosmaneura-architecture/);
  assert.match(guidance, /no Pages Functions, Worker, runtime secrets/);
  assert.match(guidance, /main `cosmaneura` application/);
  assert.match(guidance, /Never\s+edit canonical agreement bytes in place/);
  assert.match(guidance, /Cloudflare Web Analytics\s+Automatic Setup/);
  assert.match(guidance, /PostHog or any broader measurement requires/);
  assert.doesNotMatch(guidance, /subscriber.*console\.log/i);
  assert.doesNotMatch(guidance, /functions\/api\/checkout/);
});

test("public copy no longer calls the counsel-approved BAA a draft", () => {
  for (const page of ["index.html", "company.html", "baa.html"]) {
    assert.doesNotMatch(read(page), /draft BAA/i, page);
  }
});

test("public copy does not promise unverified or inactive features", () => {
  const publicCopy = [
    ...["index.html", "catholic.html", "mcd.html", "company.html"].map(read),
    ...productCapabilities.map(({ description }) => description),
  ].join("\n");

  assert.doesNotMatch(publicCopy, /2\.4 hrs/i);
  assert.doesNotMatch(publicCopy, /English, Spanish & Mandarin/i);
  assert.doesNotMatch(publicCopy, /coding queue|queues coding/i);
  assert.doesNotMatch(publicCopy, /cancel anytime/i);
  assert.doesNotMatch(publicCopy, /invite-only|MCD invite/i);
  assert.doesNotMatch(publicCopy, /MCD has on file/i);
  assert.doesNotMatch(publicCopy, /parish (?:correspondence|pathways)/i);
  assert.doesNotMatch(publicCopy, /NFP and fertility/i);
  assert.doesNotMatch(publicCopy, /\$99/i);
  assert.doesNotMatch(publicCopy, /captures? the visit/i);
  assert.doesNotMatch(
    publicCopy,
    /\b(?:(?:can|will|may)\s+(?:submit|file|transmit)|(?:Cosmas|CAB|we)\s+(?:submits?|files?|transmits?))\s+(?:insurance\s+)?claims?\b/i,
  );
  assert.doesNotMatch(
    publicCopy,
    /\b(?:claim submission|837P generation|clearinghouse enrollment)\b.{0,40}\b(?:available|included|supported|coming soon|planned)\b/i,
  );
  assert.doesNotMatch(
    publicCopy,
    /\b(?:(?:can|will|may)\s+(?:generate|create)|(?:Cosmas|CAB|we)\s+(?:generates?|creates?))\s+837P\b/i,
  );
  assert.doesNotMatch(
    publicCopy,
    /\b(?:(?:can|will|may)\s+enroll|(?:Cosmas|CAB|we)\s+enrolls?)\b.{0,60}\bclearinghouse\b/i,
  );
  assert.match(read("mcd.html"), /Limited Cosmas rollout for MyCatholicDoctor work-email users/);
});

test("home lead and platform copy mark draft SOAP note and visit prep available today", () => {
  const home = read("index.html");
  const lead = home.match(/<p class="lead">([\s\S]*?)<\/p>/);
  assert.ok(lead, "index.html: missing hero lead");
  assert.match(
    lead[1],
    /Today: the draft SOAP note and visit prep are available/i,
  );
  assert.match(lead[1], /Next: agents for intake and billing support, in development/i);
  assert.doesNotMatch(lead[1], /Next: agents for visit prep/i);

  const platform = home.match(
    /<section class="block" id="platform"[^>]*>([\s\S]*?)<\/section>/,
  );
  assert.ok(platform, "index.html: missing platform section");
  assert.match(
    platform[1],
    /The draft note and visit prep are available today\. The rest are in development and are not offered today/i,
  );
  assert.doesNotMatch(
    platform[1],
    /The draft note is the first one available\. The rest are in development and are not offered today/i,
  );

  const visitPrep = platform[1].match(
    /<div class="feat"><h3>Visit prep<\/h3><p>([\s\S]*?)<\/p><\/div>/,
  );
  assert.ok(visitPrep, "index.html: missing Visit prep feature");
  assert.match(visitPrep[1], /^Available today\./i);

  const developmentFeatures = platform[1].match(
    /<div class="features reveal">\s*<div class="feat"><h3>Intake<\/h3>[\s\S]*?<h3>Billing support<\/h3>[\s\S]*?<\/div>\s*<\/div>/,
  );
  assert.ok(
    developmentFeatures,
    "index.html: Intake and Billing support should remain the in-development feature list",
  );
  assert.doesNotMatch(developmentFeatures[0], /Visit prep/i);
});

test("public pricing copy states $89, 14-day trial, and card at Cosmas checkout", () => {
  for (const page of ["index.html", "catholic.html"]) {
    const html = read(page);
    const pricing = html.match(/<section class="block" id="pricing">[\s\S]*?<\/section>/);
    assert.ok(pricing, `${page}: missing pricing section`);
    assert.match(pricing[0], /\$89/, page);
    assert.match(pricing[0], /per active clinician \/ month/, page);
    assert.match(pricing[0], /20 active clinician seats per practice/i, page);
    assert.match(
      pricing[0],
      /<strong>Pricing:<\/strong> \$89 per active clinician per month/i,
      page,
    );
    assert.match(
      pricing[0],
      /Cosmas checkout starts a 14-day trial and asks for a card/i,
      page,
    );
    assert.match(
      pricing[0],
      /This site does not offer checkout or create a paid plan; checkout happens in Cosmas/i,
      page,
    );
    assert.match(
      pricing[0],
      /There is no charge during the 14-day trial; the card is charged after the trial unless cancelled/i,
      page,
    );
    assert.doesNotMatch(html.replace(pricing[0], ""), /\$89/, page);
    assert.doesNotMatch(html, /No 14-day trial begins at checkout/i, page);
    assert.doesNotMatch(html, /no card is collected during onboarding/i, page);
    assert.doesNotMatch(html, /Continuing to Cosmas does not charge you/i, page);
    assert.match(
      html,
      /practice controls workforce membership/i,
      page,
    );
    assert.match(html, /not credential or licensure review/i, page);
  }

  const success = read("success.html");
  assert.match(success, /\$89 per active clinician per month/i);
  assert.match(success, /Checkout starts a 14-day trial and asks for a card/i);
  assert.match(
    success,
    /There is no charge during the 14-day trial; the card is charged after the trial unless cancelled/i,
  );
  assert.doesNotMatch(success, /No 14-day trial begins at checkout/i);
  assert.doesNotMatch(success, /no card is collected during onboarding/i);
  assert.match(success, /practice controls workforce membership/i);
  assert.match(success, /not credential or licensure review/i);

  const publicCopy = htmlPages
    .map(read)
    .join("\n");
  assert.doesNotMatch(publicCopy, /\$60\b/);
  for (const page of htmlPages) {
    const html = read(page);
    assert.doesNotMatch(html, /href="[^"]*checkout/i, page);
    assert.doesNotMatch(html, /<form\b[^>]*action="[^"]*checkout/i, page);
    assert.doesNotMatch(
      html,
      /<input\b[^>]*(?:value|aria-label)="[^"]*(?:checkout|buy now|subscribe|start (?:a )?(?:free|trial))/i,
      page,
    );
    for (const [, , attributes, body] of html.matchAll(
      /<(a|button)\b([^>]*)>([\s\S]*?)<\/\1>/gi,
    )) {
      const text = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      assert.doesNotMatch(
        `${attributes}\n${text}`,
        /\b(?:checkout|buy now|subscribe|start (?:a )?(?:free|trial))\b/i,
        page,
      );
    }
  }
  assert.doesNotMatch(
    publicCopy,
    /before credential approval|credential[- ]pending|locked until credential|credential approval is pending/i,
  );
});

test("initial signup and onboarding do not collect or rely on NPI", () => {
  const entryPages = ["index.html", "catholic.html", "mcd.html", "success.html"];

  for (const page of entryPages) {
    const html = read(page);
    assert.match(html, /No NPI is requested or required during signup or onboarding/i, page);
    assert.equal((html.match(/\bNPI\b/g) ?? []).length, 1, `${page}: keep NPI copy concise`);
    assert.doesNotMatch(html, /payer-facing|identity, account security|credential proof/i, page);
  }

  const publicHtml = htmlPages.map(read).join("\n");
  assert.doesNotMatch(
    publicHtml,
    /<(?:input|select|textarea)\b[^>]*(?:\bnpi\b|national provider identifier)/i,
  );
  assert.doesNotMatch(
    publicHtml,
    /<form\b[\s\S]*?(?:\bnpi\b|national provider identifier)[\s\S]*?<\/form>/i,
  );
  assert.doesNotMatch(
    publicHtml,
    /\b(?:NPI|National Provider Identifier)\s+(?:is|serves as|acts as)\s+(?:an?\s+)?(?:identity|security|credential)\s+(?:check|proof|verification)/i,
  );

  const internalGuidance = ["AGENTS.md", "README.md", "docs/PRODUCTION_PROMOTION.md"]
    .map(read)
    .join("\n");
  assert.match(internalGuidance, /NPI collection is\s+app-owned and just-in-time/i);
  assert.match(internalGuidance, /NPI is\s+not identity, security, or credential proof/i);
  assert.match(
    internalGuidance,
    /enabled payer-facing transaction or integration\s+that actually requires it/i,
  );
  assert.match(
    internalGuidance,
    /claim submission, 837P generation, clearinghouse enrollment, and EHR writeback\s+are not on the roadmap/i,
  );
});

test("the internal capability catalog distinguishes the live workflow from unoffered work", () => {
  assert.deepEqual(
    productCapabilities.map(({ key }) => key),
    ["soap_note", "intake_prep", "session_prep", "scribe", "cab"],
  );
  assert.deepEqual(
    productCapabilities.map(({ status }) => status),
    [
      "available",
      "not_offered",
      "available",
      "not_offered",
      "not_offered",
    ],
  );
  assert.deepEqual(Object.keys(capabilityStatuses), ["available", "not_offered"]);
  assert.equal(
    new Set(productCapabilities.map(({ key }) => key)).size,
    productCapabilities.length,
  );
  for (const capability of productCapabilities) {
    assert.ok(capabilityStatuses[capability.status], capability.key);
  }

  const soapNote = productCapabilities.find(({ key }) => key === "soap_note");
  const sessionPrep = productCapabilities.find(({ key }) => key === "session_prep");
  const intake = productCapabilities.find(({ key }) => key === "intake_prep");
  const available = productCapabilities.filter(({ status }) => status === "available");
  const notOffered = productCapabilities.filter(({ status }) => status === "not_offered");
  assert.deepEqual(available.map(({ key }) => key), ["soap_note", "session_prep"]);
  assert.match(soapNote.description, /Upload a visit recording/i);
  assert.match(soapNote.description, /review and edit the draft SOAP note/i);
  assert.match(soapNote.description, /copy and paste/i);
  assert.equal(sessionPrep.status, "available");
  assert.match(sessionPrep.description, /visit brief/i);
  assert.match(sessionPrep.description, /review it before you walk in/i);
  assert.equal(intake.status, "not_offered");

  const forbiddenUnpublishedClaims =
    /ambient|two[- ]week|14[- ]day|trial|card|checkout|voice learning|in[- ]person|zoom(?:[- ]bot)?|SOC\s*2|EHR\s+write[- ]?back|\$\d+/i;
  for (const capability of notOffered) {
    const catalogEntry = [
      capability.name,
      capabilityStatuses[capability.status],
      capability.description,
    ].join("\n");
    assert.match(capability.description, /Not offered as a public Cosmas product/i);
    assert.doesNotMatch(catalogEntry, forbiddenUnpublishedClaims, capability.key);
  }

  assert.doesNotMatch(
    [
      ...Object.entries(capabilityStatuses).flat(),
      ...productCapabilities.flatMap((capability) => Object.values(capability)),
    ].join("\n"),
    /paid[- ]pilot|coming soon/i,
  );

  const output = join(root, "dist");
  try {
    buildSite();
    const builtHome = readFileSync(join(output, "index.html"), "utf8");
    const sourceHome = read("index.html");
    const catalog = builtHome.match(
      /<template id="unpublished-capability-catalog">([\s\S]*?)<\/template>/,
    );
    assert.ok(catalog, "built homepage retains the inert catalog boundary");
    assert.doesNotMatch(builtHome, /PRODUCT_CAPABILITY_CATALOG/);
    assert.equal((catalog[1].match(/data-capability="soap_note"/g) ?? []).length, 1);
    assert.equal((catalog[1].match(/data-capability="session_prep"/g) ?? []).length, 1);
    assert.ok(catalog[1].includes(soapNote.name));
    assert.ok(catalog[1].includes(sessionPrep.name));
    assert.ok(catalog[1].includes(capabilityStatuses[soapNote.status]));
    assert.ok(catalog[1].includes(capabilityStatuses[sessionPrep.status]));
    assert.ok(catalog[1].includes(soapNote.description));
    assert.ok(catalog[1].includes(sessionPrep.description));
    assert.doesNotMatch(
      catalog[1].replace(/<[^>]+>/g, " "),
      forbiddenUnpublishedClaims,
    );
    for (const capability of notOffered) {
      assert.doesNotMatch(
        catalog[1],
        new RegExp(`data-capability="${capability.key}"`),
        capability.key,
      );
      assert.equal(catalog[1].includes(capability.name), false, capability.name);
    }

    const [sourceBeforeCatalog, sourceAfterCatalog] = sourceHome.split(
      "<!-- PRODUCT_CAPABILITY_CATALOG -->",
    );
    assert.ok(builtHome.startsWith(sourceBeforeCatalog));
    assert.ok(builtHome.endsWith(sourceAfterCatalog));
    assert.match(
      builtHome,
      /<strong>Pricing:<\/strong> \$89 per active clinician per month/i,
    );
    assert.match(
      builtHome,
      /Cosmas checkout starts a 14-day trial and asks for a card/i,
    );
    assert.doesNotMatch(builtHome, /\$60\b/);
    assert.doesNotMatch(builtHome, /href="[^"]*checkout/i);
  } finally {
    rmSync(output, { force: true, recursive: true });
  }
});

test("marketing pages retain all three legal destinations", () => {
  for (const page of ["index.html", "catholic.html", "mcd.html", "company.html"]) {
    const destinations = new Set(hrefs(read(page)));
    for (const legalPath of ["/baa", "/privacy", "/terms"]) {
      assert.ok(destinations.has(legalPath), `${page}: missing ${legalPath}`);
    }
  }
});

test("the pastoral pack is clearly presented as unavailable and coming soon", () => {
  const catholic = read("catholic.html");

  assert.match(catholic, /<h3>Pastoral pack<\/h3>/);
  assert.match(catholic, /<strong>Coming soon\.<\/strong>/);
  assert.match(catholic, /not available today/i);
  assert.doesNotMatch(catholic, /pastoral pack is (?:on|available)/i);
  assert.doesNotMatch(catholic, /pastoral pack is an entitlement you turn on/i);
});

test("the custom-numbered MCD rollout retains list semantics", () => {
  assert.match(read("mcd.html"), /<ol class="rollout" role="list">/);
  assert.match(read("index.html"), /<ul class="price-feats" role="list">/);
});

test("canonical BAA HTML, article, and PDF bytes remain pinned", () => {
  const baaHtml = read("baa.html");
  const article = baaHtml.match(
    /<article class="cn-baa"[^>]*>[\s\S]*?<\/article>/,
  );

  assert.ok(article, "canonical BAA article is present");
  assert.equal(
    sha256(readBytes("baa.html")),
    "cc83a9b6eb6ff49bd6e700a40009a8ce70ce996f71d795bcaaa0a610e9dd3371",
  );
  assert.equal(
    sha256(article[0]),
    "efbb1266cdc54836f158c48c6926c11a10076cd06c9fa8308c0533c86f30ff18",
  );
  assert.equal(
    sha256(readBytes("baa.pdf")),
    "94da2fc53777922e23ed542a034a12ffce65e10f1436754b7421c8d35544eacc",
  );
});

test("versioned BAA assets are pinned and v2.3 has the approved scope", () => {
  const baaV22 = read("baa-v2-2.html");
  const baaV23 = read("baa-v2-3.html");
  const baaV23Article = baaV23.match(
    /<article class="cn-baa"[^>]*>[\s\S]*?<\/article>/,
  );

  assert.equal(
    sha256(readBytes("baa-v2-2.html")),
    "e312e78c880650bc7dc5df7f0208a427dce37879a17e3b05f311e8b4f5888be7",
  );
  assert.equal(
    sha256(readBytes("baa-v2-2.pdf")),
    "43fe893059cf4fbd3db364e30632b35aa5716dc1a5a6759299f5cf039aceabcc",
  );
  assert.equal(
    sha256(readBytes("baa-v2-3.html")),
    "afca61339b3c944b4fedf309ee73f5ee5fda3cd9a9d8aaa53a886f712ed05c12",
  );
  assert.ok(baaV23Article, "canonical v2.3 BAA article is present");
  assert.equal(
    sha256(baaV23Article[0]),
    "efbb1266cdc54836f158c48c6926c11a10076cd06c9fa8308c0533c86f30ff18",
  );
  assert.equal(
    sha256(readBytes("baa-v2-3.pdf")),
    "94da2fc53777922e23ed542a034a12ffce65e10f1436754b7421c8d35544eacc",
  );
  assert.match(baaV22, /claims preparation and submission support/i);
  assert.match(baaV23, /data-version="2\.3"/);
  assert.match(
    baaV23,
    /Billing and revenue-cycle support, including charge capture and remittance and payment-posting support;/,
  );
  assert.doesNotMatch(baaV23, /claims preparation and submission support/i);
});
