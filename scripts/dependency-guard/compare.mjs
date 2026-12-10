import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { parse } from "parse5";
import { chromium } from "playwright";

const origin = "https://nawo.to";
const representative = ["/", "/about/", "/texts/", "/backtrace/", "/mentions/"];
const media = new Set([
  ".webp",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".avif",
  ".ico",
]);
const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css",
  ".js": "application/javascript",
  ".json": "application/json",
  ".xml": "application/xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
};
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const pathDiff = (a, b) => [...a].filter((path) => !b.has(path)).sort();
const htmlRoute = (file) => file.replace(/\/index\.html$/u, "/");

async function inventory(dir) {
  dir = resolve(dir);
  assert((await lstat(dir)).isDirectory(), "dist directory required");
  const files = new Map();
  async function walk(abs) {
    for (const entry of await readdir(abs, { withFileTypes: true })) {
      const path = join(abs, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) files.set("/" + relative(dir, path), path);
      else throw new Error("Non-regular build output: " + relative(dir, path));
    }
  }
  await walk(dir);
  assert(files.has("/index.html"), "dist does not contain index.html");
  return files;
}

function decodePath(path) {
  const decoded = decodeURIComponent(path);
  assert(
    !decoded
      .split("/")
      .some((p) => p === "." || p === ".." || /[\\\0]/u.test(p)),
  );
  return decoded;
}

function resolvePath(files, path) {
  const suffix = path.endsWith("/") ? "index.html" : "/index.html";
  return [path, path + suffix, path.replace(/\/$/u, "") + ".html"].find((x) =>
    files.has(x),
  );
}

function internalUrl(href, route) {
  if (typeof href !== "string") return null;
  const url = new URL(href, origin + route);
  return url.origin === origin ? url : null;
}

async function structure(files) {
  const pages = new Map();
  const metadata = new Map();
  for (const [name, abs] of [...files].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (/^\/(?:rss|sitemap[^/]*)\.xml$/u.test(name)) {
      // Ignore only conventional generation timestamps, not dates inside RSS items.
      const content = (await readFile(abs, "utf8")).replace(
        /<lastBuildDate>[^<]*<\/lastBuildDate>/gu,
        "",
      );
      metadata.set(name, sha(content));
    }
    if (!name.endsWith(".html")) continue;
    const links = [],
      anchors = new Set(),
      images = new Set();
    const route = htmlRoute(name);
    const walk = (node) => {
      const attrs = Object.fromEntries(
        (node.attrs ?? []).map(({ name, value }) => [name, value]),
      );
      if (attrs.id) anchors.add(attrs.id);
      if (node.tagName === "a" && attrs.name) anchors.add(attrs.name);
      if (["a", "area"].includes(node.tagName) && attrs.href !== undefined)
        links.push({ kind: node.tagName, target: attrs.href });
      if (
        node.tagName === "link" &&
        /^(canonical|alternate)$/u.test(attrs.rel) &&
        attrs.href
      )
        links.push({ kind: attrs.rel, target: attrs.href });
      if (["img", "source"].includes(node.tagName)) {
        const candidates = [
          attrs.src,
          ...(attrs.srcset ?? "").matchAll(/(?:^|,\s*)([^,\s]+)/gu),
        ].map((x) => (Array.isArray(x) ? x[1] : x));
        for (const x of candidates) {
          try {
            const u = internalUrl(x, route);
            if (u) images.add(decodePath(u.pathname));
          } catch {}
        }
      }
      for (const child of node.childNodes ?? []) walk(child);
    };
    walk(parse(await readFile(abs, "utf8")));
    pages.set(name, { route, links, anchors, images });
  }

  const broken = new Set();
  for (const [name, { route, links }] of pages) {
    for (const { kind, target } of links) {
      try {
        const url = internalUrl(target, route);
        if (!url) continue;
        const file = resolvePath(files, decodePath(url.pathname));
        assert(file, "missing file");
        if (
          url.hash.length > 1 &&
          !url.hash.includes(":~:text=") &&
          pages.has(file)
        )
          assert(
            pages.get(file).anchors.has(decodeURIComponent(url.hash.slice(1))),
            "missing anchor",
          );
      } catch (error) {
        broken.add(
          JSON.stringify({ page: name, kind, target, reason: error.message }),
        );
      }
    }
  }
  return { pages, metadata, broken };
}

async function mediaChanges(a, b) {
  const keys = new Set([...a.keys(), ...b.keys()]);
  const result = [];
  for (const file of [...keys].filter((x) => media.has(extname(x))).sort()) {
    if (!a.has(file)) result.push({ file, status: "added" });
    else if (!b.has(file)) result.push({ file, status: "removed" });
    else if (!(await readFile(a.get(file))).equals(await readFile(b.get(file))))
      result.push({ file, status: "bytes-changed" });
  }
  return result;
}

async function captured(browser, files, route, viewport, fullPage) {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 1,
    colorScheme: "light",
    reducedMotion: "reduce",
    locale: "ja-JP",
    timezoneId: "Asia/Tokyo",
    serviceWorkers: "block",
  });
  const errors = new Set();
  try {
    await context.routeWebSocket("**/*", (ws) => ws.close());
    await context.route("**/*", async (request) => {
      const req = request.request();
      const url = new URL(req.url());
      if (url.origin !== origin || !["GET", "HEAD"].includes(req.method()))
        return request.abort();
      try {
        const file = resolvePath(files, decodePath(url.pathname));
        if (file)
          return request.fulfill({
            path: files.get(file),
            contentType: mime[extname(file)] ?? "application/octet-stream",
          });
      } catch {}
      if (url.pathname !== "/favicon.ico")
        errors.add("missing browser resource " + url.pathname);
      return request.fulfill({ status: 404, body: "Missing build output" });
    });
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.add(e.message));
    const response = await page.goto(origin + route, {
      waitUntil: "load",
      timeout: 15000,
    });
    assert.equal(response?.status(), 200, "Unexpected status at " + route);
    await page.evaluate(async () => {
      await document.fonts.ready;
      for (const image of document.images) image.loading = "eager";
      await Promise.race([
        Promise.allSettled([...document.images].map((image) => image.decode())),
        new Promise((done) => setTimeout(done, 3000)),
      ]);
    });
    const screenshot = await page.screenshot({
      fullPage,
      animations: "disabled",
      caret: "hide",
      timeout: 15000,
    });
    return { screenshot, errors };
  } finally {
    await context.close();
  }
}

const [baseDir, prDir, outDir] = process.argv.slice(2);
assert(
  outDir && baseDir && prDir,
  "usage: node scripts/dependency-guard/compare.mjs BASE_DIST PR_DIST REPORT_DIR",
);
await mkdir(outDir, { recursive: true });
const [base, candidate] = await Promise.all([
  inventory(baseDir),
  inventory(prDir),
]);
const [a, b] = await Promise.all([structure(base), structure(candidate)]);
const [removedPages, addedPages] = [
  pathDiff(a.pages.keys(), b.pages),
  pathDiff(b.pages.keys(), a.pages),
];
const changedLinks = [...a.pages]
  .filter(
    ([name, page]) =>
      b.pages.has(name) &&
      JSON.stringify(page.links) !== JSON.stringify(b.pages.get(name).links),
  )
  .map(([name]) => htmlRoute(name));
const changedFeeds = [...new Set([...a.metadata.keys(), ...b.metadata.keys()])]
  .filter((name) => a.metadata.get(name) !== b.metadata.get(name))
  .sort();
const newBroken = pathDiff(b.broken, a.broken).map(JSON.parse);
const changedMedia = await mediaChanges(base, candidate);
const changedMediaPaths = new Set(changedMedia.map(({ file }) => file));
const affectedRoutes = [
  ...new Set(
    [...a.pages.values(), ...b.pages.values()]
      .filter((p) => [...p.images].some((x) => changedMediaPaths.has(x)))
      .map((p) => p.route),
  ),
].sort();
const targets = [
  ...new Set([
    ...representative.filter(
      (r) => resolvePath(base, r) || resolvePath(candidate, r),
    ),
    ...affectedRoutes.slice(0, 12),
  ]),
];
const screenshots = [];
const browser = await chromium.launch({
  executablePath: process.env.GUARD_CHROMIUM_EXECUTABLE || undefined,
});
try {
  for (const route of targets) {
    if (!resolvePath(base, route) || !resolvePath(candidate, route)) {
      screenshots.push({ route, skipped: "not present in both builds" });
      continue;
    }
    for (const [device, viewport] of Object.entries({
      desktop: { width: 1440, height: 960 },
      mobile: { width: 390, height: 844 },
    })) {
      const result = [
        await captured(
          browser,
          base,
          route,
          viewport,
          affectedRoutes.includes(route),
        ),
        await captured(
          browser,
          candidate,
          route,
          viewport,
          affectedRoutes.includes(route),
        ),
      ];
      const changed = !result[0].screenshot.equals(result[1].screenshot);
      let files;
      if (changed) {
        const slug = device + "-" + sha(route).substring(0, 10);
        files = [slug + "-baseline.png", slug + "-candidate.png"];
        await Promise.all(
          files.map((f, i) => writeFile(join(outDir, f), result[i].screenshot)),
        );
      }
      screenshots.push({
        route,
        device,
        changed,
        files,
        newRuntimeErrors: pathDiff(result[1].errors, result[0].errors),
      });
    }
  }
} finally {
  await browser.close();
}
const structuralFailure = Boolean(
  removedPages.length ||
  addedPages.length ||
  changedLinks.length ||
  changedFeeds.length ||
  newBroken.length ||
  screenshots.some((x) => x.newRuntimeErrors?.length),
);
const visualReview = Boolean(
  changedMedia.length || screenshots.some((x) => x.changed),
);
const report = {
  pages: {
    baseline: a.pages.size,
    candidate: b.pages.size,
    removed: removedPages,
    added: addedPages,
  },
  changedLinks,
  changedFeeds,
  newBroken,
  existingBrokenCount: a.broken.size,
  changedMedia,
  affectedRoutes,
  screenshots,
  screenshotTargetLimit: 12,
  structuralFailure,
  visualReview,
};
await writeFile(
  join(outDir, "report.json"),
  JSON.stringify(report, null, 2) + "\n",
);
console.log(JSON.stringify(report, null, 2));
process.exitCode = structuralFailure ? 1 : visualReview ? 2 : 0;
