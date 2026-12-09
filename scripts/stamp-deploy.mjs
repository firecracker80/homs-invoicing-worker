// Deploy, stamping the commit into the Worker so /version can answer
// "which commit is live?" without guessing.
//
// Why this exists: Cloudflare records no commit against a Worker version --
// `wrangler versions list` shows every one as `Source: version_upload` with an
// empty Tag and Message. On 2026-12-08 the only way to answer whether a commit
// was deployed was to compare GitHub's pushed_at against the version timestamp
// and infer from a 46-second gap. That is not proof, and it produced a wrong
// answer first time round.
//
// A dirty tree is stamped as such rather than silently reported as its last
// commit: deploying uncommitted work and labelling it with a clean SHA is the
// one failure mode that would make /version actively misleading.
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();

let sha, dirty;
try {
  sha = git("rev-parse", "--short", "HEAD");
  dirty = git("status", "--porcelain") !== "";
} catch {
  console.error("Not a git checkout - refusing to deploy an unidentifiable build.");
  process.exit(1);
}

if (dirty) {
  console.warn(`WARNING: working tree is dirty. Deploying anyway, stamped dirty=true on ${sha}.`);
}

const args = [
  "deploy",
  "--var", `GIT_SHA:${sha}`,
  "--var", `GIT_DIRTY:${dirty}`,
  "--var", `BUILT_AT:${new Date().toISOString()}`,
  ...process.argv.slice(2),
];

console.log(`Deploying ${sha}${dirty ? " (dirty)" : ""} ...`);
execFileSync("npx", ["wrangler", ...args], { stdio: "inherit", shell: process.platform === "win32" });
