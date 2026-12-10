import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./compare.mjs", import.meta.url));
const link = '<a href="/about/#target">About</a>';
const page = (contents) =>
  "<!doctype html><title>Fixture</title><main>" + contents + "</main>";

test(
  "compares clean, structural, and visual-only build pairs",
  { timeout: 90000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "nawo-guard-test-"));
    try {
      const dirs = [join(root, "baseline"), join(root, "candidate")];
      for (const dir of dirs) {
        await mkdir(join(dir, "about"), { recursive: true });
        await writeFile(join(dir, "index.html"), page(link));
        await writeFile(
          join(dir, "about/index.html"),
          page('<h1 id="target">About</h1>'),
        );
      }
      const run = async (id, code) => {
        const out = join(root, id);
        const result = spawnSync(process.execPath, [script, ...dirs, out], {
          encoding: "utf8",
        });
        assert.equal(result.status, code, result.stderr + "\n" + result.stdout);
        return JSON.parse(await readFile(join(out, "report.json"), "utf8"));
      };

      const clean = await run("clean", 0);
      assert.equal(clean.structuralFailure, false);
      assert.equal(clean.visualReview, false);

      const [, candidate] = dirs;
      await writeFile(
        join(candidate, "index.html"),
        page(link.replace("#target", "#gone")),
      );
      const structural = await run("broken-link", 1);
      assert.equal(structural.structuralFailure, true);
      assert.equal(structural.newBroken.length, 1);
      assert.deepEqual(structural.changedLinks, ["/"]);

      await writeFile(join(candidate, "index.html"), page(link));
      await writeFile(
        join(candidate, "about/index.html"),
        page('<h1 id="target" style="color:red">About</h1>'),
      );
      const visual = await run("visual-only", 2);
      assert.equal(visual.structuralFailure, false);
      assert.equal(visual.visualReview, true);
      assert.equal(
        visual.screenshots.filter(({ changed }) => changed).length,
        2,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
