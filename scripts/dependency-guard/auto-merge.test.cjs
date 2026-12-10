"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  run,
  validateNpm,
  reasonForPr,
  reasonForCommit,
  latestWorkflow,
  hasStrictRules,
} = require("./auto-merge.cjs");

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const TREE = "e".repeat(40);
const REPO = 123;
const DEV = "prettier";

function fixtures(name = DEV, versions = ["3.0.1", "3.0.2"]) {
  return versions.flatMap((v, i) => {
    const devDependencies = { [name]: `^${v}`, other: "^1.2.3" };
    const manifest = {
      dependencies: { astro: "^7.0.0" },
      devDependencies,
      scripts: { build: "astro build" },
    };
    const lock = {
      lockfileVersion: 3,
      packages: {
        "": { devDependencies, dependencies: manifest.dependencies },
        [`node_modules/${name}`]: {
          version: v,
          resolved: `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${v}.tgz`,
          integrity: `sha512-${(i ? "G" : "A").repeat(86)}==`,
          dev: true,
        },
        "node_modules/other": { version: "1.2.3" },
      },
    };
    return [manifest, lock];
  });
}
function verdict(f) {
  return validateNpm(f[0], f[2], f[1], f[3]);
}

test("allowlists one stable npm dev patch and preserves exact package metadata", () => {
  assert.deepEqual(verdict(fixtures()), {
    name: DEV,
    before: "3.0.1",
    after: "3.0.2",
  });
  assert.equal(verdict(fixtures("@types/node")).name, "@types/node");
});
test("holds even patch candidates for Astro, sharp and non-allowlisted dependencies", () => {
  for (const name of [
    "astro",
    "sharp",
    "react",
    "typescript",
    "@astrojs/react",
    "eslint",
  ]) {
    assert.match(verdict(fixtures(name)).reason, /allowlisted/);
  }
});
test("rejects major/minor/downgrade/prerelease/deceptive versions", () => {
  for (const version of [
    "4.0.1",
    "3.1.0",
    "3.0.0",
    "3.0.2-beta.1",
    "3.00.20",
    "3.0.2 || *",
  ]) {
    assert.match(
      verdict(fixtures(DEV, ["3.0.1", version])).reason,
      /stable patch/,
    );
  }
});
test("rejects edited scripts, group changes, and transitive lock changes", () => {
  const script = fixtures();
  script[2].scripts.build = "exit 0";
  assert.match(verdict(script).reason, /metadata changed/);
  const grouped = fixtures();
  grouped[2].devDependencies.other = "^1.2.4";
  assert.match(verdict(grouped).reason, /single/);
  const transitive = fixtures();
  transitive[3].packages["node_modules/other"].version = "1.2.4";
  assert.match(verdict(transitive).reason, /Transitive/);
});
test("rejects lock package lifecycle and nonofficial resolution", () => {
  for (const unwanted of [
    (entry) => {
      entry.hasInstallScript = true;
    },
    (entry) => {
      entry.dev = false;
    },
    (entry) => {
      entry.integrity = "sha1-abc";
    },
    (entry) => {
      entry.resolved = "https://example.com/package.tgz";
    },
    (entry) => {
      entry.dependencies = { other: "*" };
    },
  ]) {
    const f = fixtures();
    unwanted(f[3].packages["node_modules/prettier"]);
    assert.match(verdict(f).reason, /official npm/);
  }
});
function pr() {
  return {
    number: 91,
    state: "open",
    draft: false,
    merged: false,
    labels: [],
    commits: 1,
    changed_files: 2,
    user: { login: "dependabot[bot]", type: "Bot" },
    head: {
      ref: "dependabot/npm_and_yarn/prettier-3.0.2",
      repo: { id: REPO },
      sha: B,
    },
    base: { ref: "main", repo: { id: REPO }, sha: A },
    mergeable: true,
    mergeable_state: "clean",
  };
}
function commit() {
  return {
    sha: B,
    commit: { verification: { verified: true }, tree: { sha: TREE } },
    author: { login: "dependabot[bot]", type: "Bot" },
    parents: [{ sha: A }],
    files: [
      { filename: "package.json", status: "modified" },
      { filename: "package-lock.json", status: "modified" },
    ],
  };
}
test("requires exact single signed Dependabot commit and no review holds", () => {
  assert.equal(reasonForPr(pr(), REPO, B, A), null);
  assert.equal(reasonForCommit(commit(), B, A), null);
  for (const unwanted of [
    (p) => {
      p.labels.push({ name: "Do-Not-Merge" });
    },
    (p) => {
      p.head.repo.id = 999;
    },
    (p) => {
      p.head.sha = C;
    },
    (p) => {
      p.base.sha = C;
    },
    (p) => {
      p.user.login = "dependabot-fake";
    },
    (p) => {
      p.mergeable_state = "blocked";
    },
    (p) => {
      p.draft = true;
    },
  ]) {
    const p = pr();
    unwanted(p);
    assert.ok(reasonForPr(p, REPO, B, A));
  }
  for (const unwanted of [
    (c) => {
      c.commit.verification.verified = false;
    },
    (c) => {
      c.parents[0].sha = C;
    },
    (c) => {
      c.files.push({
        filename: ".github/workflows/lint.yml",
        status: "modified",
      });
    },
  ]) {
    const c = commit();
    unwanted(c);
    assert.ok(reasonForCommit(c, B, A));
  }
});
const strictRules = [
  {
    type: "required_status_checks",
    parameters: {
      strict_required_status_checks_policy: true,
      required_status_checks: ["lint", "build-and-deploy", "compare"].map(
        (context) => ({
          context,
        }),
      ),
    },
  },
];
test("requires an active strict rule for all expected gate job contexts", () => {
  assert.equal(hasStrictRules(strictRules), true);
  assert.equal(hasStrictRules([]), false);
  const loose = structuredClone(strictRules);
  loose[0].parameters.strict_required_status_checks_policy = false;
  assert.equal(hasStrictRules(loose), false);
  const incomplete = structuredClone(strictRules);
  incomplete[0].parameters.required_status_checks.pop();
  assert.equal(hasStrictRules(incomplete), false);
});
function sampleRun(file = "lint.yml") {
  return {
    id: 12345,
    path: `.github/workflows/${file}`,
    head_sha: B,
    repository: { id: REPO },
    head_repository: { id: REPO },
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    run_number: 1,
    run_attempt: 1,
  };
}
test("latest exact pull_request run only; no fallback to an earlier green run", () => {
  const lint = { file: "lint.yml" };
  const green = sampleRun();
  const failed = { ...green, run_number: 2, conclusion: "failure" };
  assert.equal(latestWorkflow([green, failed], lint, B, REPO), null);
  assert.equal(latestWorkflow([green], lint, B, REPO), green);
  assert.equal(latestWorkflow([green], lint, C, REPO), null);
  assert.equal(
    latestWorkflow([{ ...green, event: "push" }], lint, B, REPO),
    null,
  );
  assert.equal(
    latestWorkflow([{ ...green, head_repository: { id: 405 } }], lint, B, REPO),
    null,
  );
});
function mocks({
  rules = strictRules,
  apply = true,
  latestGuard = "success",
  moved = false,
  wrongTree = false,
  workflowPath = "lint.yml",
  reviews = [],
  finalReviews = reviews,
} = {}) {
  const seen = { merge: [], notices: [], outputs: [] };
  const f = fixtures();
  const jobs = {
    "lint.yml": "lint",
    "deploy.yml": "build-and-deploy",
    "dependency-guard.yml": "compare",
  };
  const jobIds = { "lint.yml": 1, "deploy.yml": 2, "dependency-guard.yml": 3 };
  let reads = 0;
  let reviewReads = 0;
  const github = {
    request: async (url) => {
      assert.match(url, /rules\/branches/);
      return { data: rules };
    },
    rest: {
      git: {
        getRef: async () => ({
          data: {
            object: {
              sha: (++reads > 1 && moved) || seen.merge.length ? C : A,
            },
          },
        }),
      },
      pulls: {
        list: async () => ({ data: [pr()] }),
        get: async () => ({ data: pr() }),
        listReviews: async () => ({
          data: ++reviewReads === 1 ? reviews : finalReviews,
        }),
        merge: async (m) => {
          seen.merge.push(m);
          return { data: { merged: true, sha: C } };
        },
      },
      repos: {
        getCommit: async ({ ref }) => {
          if (ref === B) return { data: commit() };
          assert.equal(ref, C);
          return { data: { commit: { tree: { sha: wrongTree ? A : TREE } } } };
        },
        getContent: async ({ path, ref }) => {
          const payload = JSON.stringify(
            f[(ref === A ? 0 : 2) + (path === "package.json" ? 0 : 1)],
          );
          return {
            data: {
              type: "file",
              encoding: "base64",
              sha: TREE,
              size: payload.length,
              content: Buffer.from(payload).toString("base64"),
            },
          };
        },
      },
      actions: {
        listWorkflowRuns: async ({ head_sha, event, workflow_id }) => {
          assert.equal(head_sha, B);
          assert.equal(event, "pull_request");
          return {
            data: {
              workflow_runs: [
                { ...sampleRun(workflow_id), id: jobIds[workflow_id] },
              ],
            },
          };
        },
        listJobsForWorkflowRun: async ({ run_id }) => {
          const workflow = Object.keys(jobIds).find(
            (file) => jobIds[file] === run_id,
          );
          return {
            data: {
              jobs: [
                {
                  name: jobs[workflow],
                  status: "completed",
                  conclusion: run_id === 3 ? latestGuard : "success",
                },
              ],
            },
          };
        },
      },
    },
  };
  const context = {
    repo: { owner: "nawoto", repo: "nawo.to" },
    ref: "refs/heads/main",
    eventName: "workflow_run",
    payload: {
      repository: { id: REPO },
      workflow_run: sampleRun(workflowPath),
    },
  };
  const core = {
    notice: (s) => seen.notices.push(s),
    setOutput: (...args) => seen.outputs.push(args),
  };
  return { args: { github, context, core, apply }, seen };
}
test("smoke: eligible, enabled, rule-enforced flow squashes exact head and emits verified release SHA", async () => {
  const { args, seen } = mocks();
  await run(args);
  assert.equal(seen.merge[0].sha, B);
  assert.equal(seen.merge[0].merge_method, "squash");
  assert.deepEqual(seen.outputs, [["release-sha", C]]);
});
test("smoke: missing rules, skipped gate, moved base and unknown trigger never merge", async () => {
  for (const opts of [
    { rules: [] },
    { latestGuard: "skipped" },
    { moved: true },
    { workflowPath: "spurious.yml" },
  ]) {
    const { args, seen } = mocks(opts);
    await run(args);
    assert.deepEqual(seen.merge, []);
    assert.deepEqual(seen.outputs, []);
    assert.ok(
      seen.notices.some((line) => line.includes("Automatic merge skipped")),
    );
  }
});
test("smoke: unexpected merged tree blocks production dispatch", async () => {
  const { args, seen } = mocks({ wrongTree: true });
  await assert.rejects(run(args), /exact tested tree/);
  assert.deepEqual(seen.outputs, []);
});

const ownerRequest = {
  id: 30,
  user: { id: 21 },
  author_association: "OWNER",
  state: "CHANGES_REQUESTED",
};
test("smoke: full read-only evaluation emits eligibility but never requests mutation", async () => {
  const { args, seen } = mocks({ apply: false });
  await run(args);
  assert.deepEqual(seen.outputs, [["eligible", "true"]]);
  assert.deepEqual(seen.merge, []);
});
test("smoke: unresolved trusted change request (including a late review) blocks mutation", async () => {
  for (const opts of [
    { reviews: [ownerRequest] },
    { finalReviews: [ownerRequest] },
  ]) {
    const { args, seen } = mocks(opts);
    await run(args);
    assert.deepEqual(seen.merge, []);
    assert.deepEqual(seen.outputs, []);
  }
});
test("smoke: later trusted approval clears change request; outside reviews cannot block", async () => {
  const { args, seen } = mocks({
    reviews: [
      { ...ownerRequest, id: 31, state: "APPROVED" },
      ownerRequest,
      {
        ...ownerRequest,
        id: 32,
        user: { id: 101 },
        author_association: "NONE",
      },
    ],
  });
  await run(args);
  assert.deepEqual(seen.outputs, [["release-sha", C]]);
});
