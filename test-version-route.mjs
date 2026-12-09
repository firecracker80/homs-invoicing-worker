// /version exists to answer "which commit is live?" -- so it has to be right
// when stamped AND honest when it is not. An unstamped deploy reporting a stale
// SHA would be worse than no route at all, which is what this pins.
import assert from "node:assert";
import worker from "./src/index.js";

const call = (env) => worker.fetch(new Request("https://w.example/version"), env);

{
  const res = await call({ GIT_SHA: "abc1234", GIT_DIRTY: "false", BUILT_AT: "2026-12-09T00:00:00Z" });
  assert.equal(res.status, 200, "stamped /version answers 200");
  const body = await res.json();
  assert.equal(body.sha, "abc1234", "it reports the stamped sha: " + JSON.stringify(body));
  assert.equal(body.builtAt, "2026-12-09T00:00:00Z", "and when it was built");
  assert.ok(!("dirty" in body), "a clean build does not carry a dirty flag: " + JSON.stringify(body));
  assert.ok(!("hint" in body), "and needs no hint");
  console.log("1) a stamped deploy reports its commit");
}

{
  const res = await call({ GIT_SHA: "abc1234", GIT_DIRTY: "true" });
  const body = await res.json();
  assert.equal(body.dirty, true, "a dirty build says so: " + JSON.stringify(body));
  console.log("2) a dirty build is labelled dirty, not passed off as its last commit");
}

{
  // The failure mode that matters: deployed by some other route, no stamp.
  const res = await call({});
  const body = await res.json();
  assert.equal(body.sha, "unstamped", "no stamp means no claim: " + JSON.stringify(body));
  assert.match(body.hint, /npm run deploy/, "and it says how to fix that");
  console.log("3) an unstamped deploy admits it rather than reporting a stale sha");
}

{
  const res = await worker.fetch(new Request("https://w.example/version", { method: "POST" }), {});
  assert.notEqual(res.status, 200, "POST /version is not the version route");
  console.log("4) /version is GET only");
}

console.log("version route: all checks passed");
