// What ONBOARD_KEY can and cannot do.
//
// WHY THIS EXISTS. "New Client Ready for Provisioning" held a literal bearer
// token in two webhook headers. Reading a workflow definition returns those
// literals in plain text, so any token placed in a GHL workflow should be
// assumed readable by anyone who can read the workflow. PROVISION_KEY can
// rewrite a client account's entire configuration and mint its secrets, so it
// must not be the token in that header.
//
// ONBOARD_KEY is the narrow replacement. The security property is ONE-WAY and
// this file pins both halves of it:
//
//   ONBOARD_KEY opens   -> /api/onboarding/quiz, /api/onboarding/configure/plan
//                          (a dry run: writes nothing, anywhere)
//   ONBOARD_KEY is shut -> /api/onboarding/configure/apply, /api/provision
//                          (both rewrite a live account)
//
// The reverse is NOT a property worth having. PROVISION_KEY is accepted on the
// narrow routes too: refusing a stronger credential where a weaker one suffices
// breaks every existing caller and buys nothing. The first version of the gate
// did refuse it, and test-configure-account and test-quiz-first caught it.
import assert from "node:assert";

const HOMS = "dytwzgmOP5v0Jh7gop4y";
const CLIENT = "ZghxU8I60bEm39JUbtCm";

const store = {
  [HOMS]: { label: "HOMS", kind: "vendor", ghlPitSecretName: "GHL_PIT_HOMS" },
  [CLIENT]: { label: "DEMO-HOMS", kind: "client", ghlPitSecretName: "GHL_PIT_DEMO_HOMS" },
};

const env = {
  ADMIN_KEY: "admin",
  PROVISION_KEY: "prov",
  ONBOARD_KEY: "onb",
  GHL_PIT_HOMS: "pit",
  GHL_PIT_DEMO_HOMS: "pit",
  ONBOARDING_SURVEY_ID: "survey1",
  DASHBOARD_TENANTS: {
    put: async (k, v) => { store[k] = JSON.parse(v); },
    get: async (k, opt) => (store[k] == null ? null : (opt?.type === "json" ? store[k] : JSON.stringify(store[k]))),
  },
};

// Every upstream call returns something harmless. These cases only ever assert
// on the status the GATE produces, and a gate that lets a request through is
// proved by it reaching the handler -- which then complains about arguments
// (400/404), never about credentials (401).
globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => "{}" });

const { default: worker } = await import("./src/index.js");

const post = (path, key) =>
  worker.fetch(
    new Request("https://d.dev" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: "Bearer " + key } : {}) },
      body: JSON.stringify({ locationId: CLIENT, contactId: "c1", brandName: "DEMO-HOMS" }),
    }),
    env,
  );

const NARROW = ["/api/onboarding/quiz", "/api/onboarding/configure/plan"];
const PRIVILEGED = ["/api/onboarding/configure/apply", "/api/provision"];

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`  ok  ${name}`); };

// --- the half that matters: ONBOARD_KEY cannot reconfigure an account ------

const privilegedWithOnboard = [];
for (const path of PRIVILEGED) privilegedWithOnboard.push([path, (await post(path, "onb")).status]);

check("1. ONBOARD_KEY is refused on every route that writes to a live account", () => {
  for (const [path, status] of privilegedWithOnboard) {
    assert.strictEqual(status, 401, `${path} must reject ONBOARD_KEY, got ${status}`);
  }
});

// --- the narrow routes open for both keys ---------------------------------

const narrowWithOnboard = [];
const narrowWithProvision = [];
for (const path of NARROW) {
  narrowWithOnboard.push([path, (await post(path, "onb")).status]);
  narrowWithProvision.push([path, (await post(path, "prov")).status]);
}

check("2. ONBOARD_KEY passes the gate on the dry-run routes", () => {
  for (const [path, status] of narrowWithOnboard) {
    assert.notStrictEqual(status, 401, `${path} must accept ONBOARD_KEY`);
    assert.notStrictEqual(status, 500, `${path} must not report a misconfigured server`);
  }
});

check("3. PROVISION_KEY still passes there too - a stronger key is not refused", () => {
  for (const [path, status] of narrowWithProvision) {
    assert.notStrictEqual(status, 401, `${path} must still accept PROVISION_KEY`);
  }
});

// --- the other credentials -------------------------------------------------

const adminOnNarrow = [];
const noneOnNarrow = [];
const wrongOnNarrow = [];
for (const path of NARROW) {
  adminOnNarrow.push([path, (await post(path, "admin")).status]);
  noneOnNarrow.push([path, (await post(path, null)).status]);
  wrongOnNarrow.push([path, (await post(path, "guessed")).status]);
}

check("4. the dashboard key opens none of these - a browser session must not drive them", () => {
  for (const [path, status] of adminOnNarrow) {
    assert.strictEqual(status, 401, `${path} accepted ADMIN_KEY, got ${status}`);
  }
});

check("5. no token and a wrong token both give 401, not 500", () => {
  for (const [path, status] of [...noneOnNarrow, ...wrongOnNarrow]) {
    assert.strictEqual(status, 401, `${path} gave ${status}`);
  }
});

console.log(`\n${passed}/5 onboard-key scope cases passed`);
