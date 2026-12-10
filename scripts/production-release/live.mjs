import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const origin = "https://nawo.to/";
const routes = [
  ["", "index.html"],
  ["about/", "about/index.html"],
  ["sitemap-index.xml", "sitemap-index.xml"],
];
const marker = "factory-release.json";
const digest = (data) => createHash("sha256").update(data).digest("hex");
const [mode, folder, sha] = process.argv.slice(2);

function verifyFolder() {
  assert.equal(readFileSync(join(folder, "CNAME"), "utf8").trim(), "nawo.to");
  return routes.map(([route, file]) => [
    route,
    digest(readFileSync(join(folder, file))),
  ]);
}

async function verifyLive(expected, attempts) {
  let last = "not checked";
  for (let n = 1; n <= attempts; n++) {
    try {
      await Promise.all(
        expected.map(async ([route, hash]) => {
          const url = new URL(route, origin);
          url.searchParams.set("factory_probe", String(Date.now()) + "-" + n);
          const response = await fetch(url, {
            redirect: "error",
            cache: "no-store",
            signal: AbortSignal.timeout(7000),
          });
          assert.equal(response.status, 200, "HTTP on " + url.pathname);
          assert.equal(
            digest(Buffer.from(await response.arrayBuffer())),
            hash,
            "Bytes differ on " + url.pathname,
          );
        }),
      );
      console.log(
        "Production smoke passed: " + expected.length + " exact responses",
      );
      return;
    } catch (error) {
      last = error.message;
      console.error("Production smoke " + n + "/" + attempts + ": " + last);
      if (n < attempts) await setTimeout(10000);
    }
  }
  throw new Error(last);
}

if (mode === "prepare") {
  verifyFolder();
  assert.match(sha ?? "", /^[0-9a-f]{40}$/);
  writeFileSync(
    join(folder, marker),
    JSON.stringify({ repository: "nawoto/nawo.to", sha }) + "\n",
    { flag: "wx" },
  );
  writeFileSync(join(folder, ".nojekyll"), "");
} else if (mode === "verify-release") {
  assert.match(sha ?? "", /^[0-9a-f]{40}$/);
  const file = readFileSync(join(folder, marker));
  assert.deepEqual(JSON.parse(file), { repository: "nawoto/nawo.to", sha });
  await verifyLive([...verifyFolder(), [marker, digest(file)]], 9);
} else if (mode === "verify-snapshot") {
  await verifyLive(verifyFolder(), 2);
} else if (mode === "verify-restored") {
  await verifyLive(verifyFolder(), 9);
} else {
  throw new Error(
    "Expected prepare|verify-release|verify-snapshot|verify-restored <tree> [sha]",
  );
}
