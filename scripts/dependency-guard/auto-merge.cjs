"use strict";

const { isDeepStrictEqual } = require("node:util");

const TARGET = "nawoto/nawo.to";
const BASE = "main";
// Deliberately excludes Astro, sharp, all runtime deps and any unreviewed categories.
const ALLOWLIST = new Set([
  "@types/node",
  "eslint-config-prettier",
  "jscpd",
  "prettier",
]);
const FILES = ["package-lock.json", "package.json"];
const WORKFLOWS = [
  { file: "lint.yml", name: "Lint Check", job: "lint" },
  {
    file: "deploy.yml",
    name: "Deploy to GitHub Pages",
    job: "build-and-deploy",
  },
  { file: "dependency-guard.yml", name: "Dependency Guard", job: "compare" },
];
const TRUSTED_REVIEWERS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const HOLD = new Set([
  "hold",
  "do-not-merge",
  "no-automerge",
  "dependencies:manual",
]);
const SHA = /^[a-f0-9]{40}$/;
const CLEAN_VERSION = /^([~^]?)(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function omit(o, ...keys) {
  return Object.fromEntries(
    Object.entries(o).filter(([k]) => !keys.includes(k)),
  );
}

function record(o) {
  return o !== null && typeof o === "object" && !Array.isArray(o);
}

function reasonForPr(pr, repoId, head, base) {
  if (pr.state !== "open" || pr.draft || pr.merged)
    return "PR not open and ready";
  if (pr.user?.login !== "dependabot[bot]" || pr.user?.type !== "Bot")
    return "PR author is not Dependabot";
  if (pr.head?.repo?.id !== repoId || pr.base?.repo?.id !== repoId)
    return "PR head or base is outside this repository";
  if (pr.base.ref !== BASE || pr.base.sha !== base || pr.head.sha !== head)
    return "PR head or base changed";
  if (!/^dependabot\/npm_and_yarn\/[a-zA-Z0-9._/@+-]+$/.test(pr.head.ref ?? ""))
    return "Not a Dependabot npm branch";
  if (pr.labels?.some(({ name }) => HOLD.has(name.toLowerCase())))
    return "PR held by a label";
  if (pr.commits !== 1 || pr.changed_files !== FILES.length)
    return "Requires one commit and exactly package.json and package-lock.json";
  if (pr.mergeable !== true || pr.mergeable_state !== "clean")
    return "PR not cleanly mergeable";
  return null;
}

function reasonForCommit(commit, head, base) {
  if (commit.sha !== head || !SHA.test(commit.commit?.tree?.sha ?? ""))
    return "Expected immutable head commit unavailable";
  if (commit.parents?.length !== 1 || commit.parents[0]?.sha !== base)
    return "Head is not exactly one commit ahead of current main";
  if (
    commit.author?.login !== "dependabot[bot]" ||
    commit.author?.type !== "Bot"
  )
    return "Head author is not Dependabot";
  if (commit.commit?.verification?.verified !== true)
    return "Dependabot head is not signed and verified by GitHub";
  if (
    !Array.isArray(commit.files) ||
    !isDeepStrictEqual(commit.files.map((f) => f.filename).sort(), FILES) ||
    !commit.files.every((f) => f.status === "modified" && !f.previous_filename)
  ) {
    return "Change includes files or operations outside the two npm metadata files";
  }
  return null;
}

function patch(oldSpec, newSpec) {
  if (typeof oldSpec !== "string" || typeof newSpec !== "string") return null;
  const a = oldSpec.match(CLEAN_VERSION);
  const b = newSpec.match(CLEAN_VERSION);
  if (!a || !b || a.slice(1, 4).join(".") !== b.slice(1, 4).join("."))
    return null;
  if (BigInt(b[4]) <= BigInt(a[4])) return null;
  return { before: a.slice(2).join("."), after: b.slice(2).join(".") };
}

function packageEntry(entry, name, version) {
  if (
    !record(entry) ||
    entry.version !== version ||
    entry.dev !== true ||
    entry.devOptional ||
    entry.optional ||
    entry.link ||
    entry.hasInstallScript ||
    entry.inBundle
  )
    return false;
  const archive = name.split("/").at(-1) + "-" + version + ".tgz";
  return (
    entry.resolved === `https://registry.npmjs.org/${name}/-/${archive}` &&
    typeof entry.integrity === "string" &&
    /^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity)
  );
}

function validateNpm(oldManifest, manifest, oldLock, lock) {
  if (![oldManifest, manifest, oldLock, lock].every(record))
    return { reason: "Invalid npm metadata" };
  if (!record(oldManifest.devDependencies) || !record(manifest.devDependencies))
    return { reason: "Missing devDependencies" };
  if (
    !isDeepStrictEqual(
      omit(manifest, "devDependencies"),
      omit(oldManifest, "devDependencies"),
    )
  )
    return { reason: "Runtime dependencies or package metadata changed" };
  const oldDeps = oldManifest.devDependencies;
  const newDeps = manifest.devDependencies;
  if (
    !isDeepStrictEqual(Object.keys(oldDeps).sort(), Object.keys(newDeps).sort())
  )
    return { reason: "Dev dependency added or removed" };
  const changes = Object.keys(newDeps).filter(
    (name) => oldDeps[name] !== newDeps[name],
  );
  if (changes.length !== 1 || !ALLOWLIST.has(changes[0]))
    return { reason: "Not a single allowlisted dev-only dependency update" };
  const [name] = changes;
  const versions = patch(oldDeps[name], newDeps[name]);
  if (!versions)
    return {
      reason: "Not a stable patch update with unchanged version range style",
    };

  if (
    oldLock.lockfileVersion !== 3 ||
    lock.lockfileVersion !== 3 ||
    !record(oldLock.packages) ||
    !record(lock.packages) ||
    !record(oldLock.packages[""]) ||
    !record(lock.packages[""]) ||
    !isDeepStrictEqual(omit(lock, "packages"), omit(oldLock, "packages"))
  ) {
    return { reason: "Unexpected lockfile metadata or structure" };
  }
  const oldRoot = oldLock.packages[""];
  const root = lock.packages[""];
  if (
    !isDeepStrictEqual(oldRoot.devDependencies, oldDeps) ||
    !isDeepStrictEqual(root.devDependencies, newDeps) ||
    !isDeepStrictEqual(
      omit(root, "devDependencies"),
      omit(oldRoot, "devDependencies"),
    )
  ) {
    return {
      reason:
        "Root lockfile metadata disagrees or changed outside the approved patch",
    };
  }

  const key = `node_modules/${name}`;
  if (
    !isDeepStrictEqual(
      omit(lock.packages, "", key),
      omit(oldLock.packages, "", key),
    )
  )
    return {
      reason: "Transitive dependencies or unrelated lockfile entries changed",
    };
  const a = oldLock.packages[key];
  const b = lock.packages[key];
  if (
    !packageEntry(a, name, versions.before) ||
    !packageEntry(b, name, versions.after) ||
    a.integrity === b.integrity ||
    !isDeepStrictEqual(
      omit(a, "version", "resolved", "integrity"),
      omit(b, "version", "resolved", "integrity"),
    )
  ) {
    return {
      reason:
        "Lock resolution is not a dev-only official npm patch with stable metadata",
    };
  }
  return { name, ...versions };
}

function hasStrictRules(rules) {
  if (!Array.isArray(rules)) return false;
  return rules.some(
    (rule) =>
      rule.type === "required_status_checks" &&
      rule.parameters?.strict_required_status_checks_policy === true &&
      WORKFLOWS.every(({ job }) =>
        rule.parameters.required_status_checks?.some(
          ({ context }) => context === job,
        ),
      ),
  );
}

function latestWorkflow(runs, workflow, head, repoId) {
  const matching = runs
    .filter(
      (run) =>
        run.head_sha === head &&
        run.event === "pull_request" &&
        run.repository?.id === repoId &&
        run.head_repository?.id === repoId &&
        run.path === `.github/workflows/${workflow.file}`,
    )
    .sort(
      (a, b) => b.run_number - a.run_number || b.run_attempt - a.run_attempt,
    );
  const run = matching[0];
  return run?.status === "completed" && run.conclusion === "success"
    ? run
    : null;
}

async function readJson(github, repo, path, ref) {
  const { data } = await github.rest.repos.getContent({ ...repo, path, ref });
  if (
    data.type !== "file" ||
    data.encoding !== "base64" ||
    typeof data.content !== "string" ||
    data.size > 1024 * 1024 ||
    !SHA.test(data.sha ?? "")
  )
    throw new Error("Unable to read complete trusted npm metadata via GitHub");
  return JSON.parse(Buffer.from(data.content, "base64").toString("utf8"));
}

async function hasSuccessfulCi(github, repo, head, repoId) {
  for (const workflow of WORKFLOWS) {
    const { data } = await github.rest.actions.listWorkflowRuns({
      ...repo,
      workflow_id: workflow.file,
      event: "pull_request",
      head_sha: head,
      per_page: 20,
    });
    const run = latestWorkflow(data.workflow_runs, workflow, head, repoId);
    if (!run) return false;
    const { data: jobs } = await github.rest.actions.listJobsForWorkflowRun({
      ...repo,
      run_id: run.id,
      filter: "latest",
      per_page: 100,
    });
    if (
      !jobs.jobs.some(
        (job) =>
          job.name === workflow.job &&
          job.status === "completed" &&
          job.conclusion === "success",
      )
    )
      return false;
  }
  return true;
}

async function hasOpenReviewHold(github, repo, pull_number) {
  const { data: reviews } = await github.rest.pulls.listReviews({
    ...repo,
    pull_number,
    per_page: 100,
  });
  if (!Array.isArray(reviews) || reviews.length >= 100) return true;
  const substantive = new Set(["CHANGES_REQUESTED", "APPROVED", "DISMISSED"]);
  const latest = new Map();
  for (const review of [...reviews].sort((a, b) => a.id - b.id)) {
    if (
      !TRUSTED_REVIEWERS.has(review.author_association) ||
      !substantive.has(review.state)
    )
      continue;
    if (!Number.isSafeInteger(review.user?.id)) return true;
    latest.set(review.user.id, review.state);
  }
  return [...latest.values()].includes("CHANGES_REQUESTED");
}

async function readStrictRules(github, repo) {
  // This endpoint returns active rules applying to this branch without requiring Admin permissions.
  // If unavailable, do not merge rather than assuming strictness from a generic check.
  const { data } = await github.request(
    "GET /repos/{owner}/{repo}/rules/branches/{branch}",
    {
      ...repo,
      branch: BASE,
    },
  );
  return hasStrictRules(data);
}

async function run({ github, context, core, apply }) {
  const payloadRepo = context.payload.repository;
  const trigger = context.payload.workflow_run;
  const { owner, repo: repoName } = context.repo;
  const repo = { owner, repo: repoName };
  const repoId = payloadRepo?.id;
  const head = trigger?.head_sha;
  const skip = (reason) => core.notice(`Automatic merge skipped: ${reason}`);

  if (
    `${owner}/${repoName}` !== TARGET ||
    context.ref !== `refs/heads/${BASE}` ||
    context.eventName !== "workflow_run" ||
    trigger?.head_repository?.id !== repoId ||
    trigger?.event !== "pull_request" ||
    trigger?.conclusion !== "success" ||
    !WORKFLOWS.some(
      ({ file }) => trigger.path === `.github/workflows/${file}`,
    ) ||
    !SHA.test(head ?? "")
  )
    return skip("Not an eligible production pull-request CI event");

  const getBase = async () =>
    (await github.rest.git.getRef({ ...repo, ref: `heads/${BASE}` })).data
      .object.sha;
  const base = await getBase();
  if (!SHA.test(base ?? "")) throw new Error("Cannot identify current main");
  const { data: open } = await github.rest.pulls.list({
    ...repo,
    state: "open",
    base: BASE,
    per_page: 100,
  });
  const matches = open.filter(
    (pr) => pr.head.sha === head && pr.head.repo?.id === repoId,
  );
  if (matches.length !== 1)
    return skip("No unique open pull request for this revision");
  const pull_number = matches[0].number;
  const getPr = async () =>
    (await github.rest.pulls.get({ ...repo, pull_number })).data;
  const pr = await getPr();
  const prReason = reasonForPr(pr, repoId, head, base);
  if (prReason) return skip(prReason);
  if (await hasOpenReviewHold(github, repo, pull_number))
    return skip(
      "Unresolved Changes Requested review or incomplete review history",
    );

  const getCommit = async (ref) =>
    (await github.rest.repos.getCommit({ ...repo, ref })).data;
  const commit = await getCommit(head);
  const commitReason = reasonForCommit(commit, head, base);
  if (commitReason) return skip(commitReason);

  const npm = validateNpm(
    ...(await Promise.all([
      readJson(github, repo, "package.json", base),
      readJson(github, repo, "package.json", head),
      readJson(github, repo, "package-lock.json", base),
      readJson(github, repo, "package-lock.json", head),
    ])),
  );
  if (npm.reason) return skip(npm.reason);

  if (!(await hasSuccessfulCi(github, repo, head, repoId)))
    return skip(
      "Latest lint, build and Dependency Guard jobs must all succeed on this head",
    );

  core.notice(
    `PR #${pull_number}: ${npm.name} ${npm.before} → ${npm.after} passed dependency policy and CI`,
  );
  if (!(await readStrictRules(github, repo)))
    return skip(
      "Enforced strict main ruleset with all three required checks is missing",
    );

  if (!apply) {
    core.setOutput("eligible", "true");
    core.notice(
      "Read-only evaluation passed; the merge job still requires explicit enablement",
    );
    return;
  }

  const result = reasonForPr(await getPr(), repoId, head, base);
  if (result) return skip(result);
  if (await hasOpenReviewHold(github, repo, pull_number))
    return skip("PR review state changed or review history is incomplete");
  if ((await getBase()) !== base)
    return skip("Main advanced; wait for Dependabot to rebase and repeat CI");

  // GitHub enforces the exact head and the strict up-to-date base required by the ruleset.
  // No direct branch updates, force pushes, review overrides, or protection bypasses.
  const { data: merged } = await github.rest.pulls.merge({
    ...repo,
    pull_number,
    merge_method: "squash",
    sha: head,
  });
  if (!merged.merged || !SHA.test(merged.sha ?? ""))
    throw new Error("GitHub did not confirm the exact tested PR was merged");

  // An independently enforced last check before dispatching production release.
  const landed = await getCommit(merged.sha);
  if (
    landed.commit.tree.sha !== commit.commit.tree.sha ||
    (await getBase()) !== merged.sha
  )
    throw new Error(
      "PR merged, but main is not the exact tested tree; production dispatch withheld",
    );
  core.setOutput("release-sha", merged.sha);
  core.notice(
    `Merged Dependabot PR #${pull_number} at ${merged.sha}; ready to dispatch deployment`,
  );
}

module.exports = {
  run,
  validateNpm,
  reasonForPr,
  reasonForCommit,
  latestWorkflow,
  hasStrictRules,
};
