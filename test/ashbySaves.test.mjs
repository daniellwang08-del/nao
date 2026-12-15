import assert from "node:assert/strict";
import { test } from "node:test";

await import("../content/engine/ashby-saves.js");
const { createGuard, SAVE_RE } = globalThis.__NAO_ashbySaves;

const URL_SAVE = "https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiSetFormValue";
const body = (path, value, form = "f1") => ({ method: "POST", body: JSON.stringify({ variables: { formRenderIdentifier: form, path, value } }) });

function fakeFetch(statuses) {
  const calls = [];
  const fn = async (input, init) => {
    calls.push(JSON.parse(init.body).variables);
    const status = statuses.length ? statuses.shift() : 200;
    return new Response(JSON.stringify({ data: { ok: status } }), { status });
  };
  fn.calls = calls;
  return fn;
}
const instant = { sleep: async () => {}, gapMs: 0 };

test("only Ashby answer saves are guarded", () => {
  assert.ok(SAVE_RE.test(URL_SAVE));
  assert.ok(!SAVE_RE.test("https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiSetFormValueToFile"));
  assert.ok(!SAVE_RE.test("https://jobs.ashbyhq.com/api/non-user-graphql?op=ApiSubmitSingleApplicationFormAction"));
});

test("the same answer committed three times (onBlur, blur, focusout) is saved once", async () => {
  const f = fakeFetch([]);
  const g = createGuard({ fetchImpl: f, ...instant });
  const res = await Promise.all([1, 2, 3].map(() => g.handle(URL_SAVE, body("email", "a@b.co"))));
  assert.equal(f.calls.length, 1);
  assert.deepEqual(res.map((r) => r.status), [200, 200, 200]);
  for (const r of res) assert.equal((await r.json()).data.ok, 200); // every caller can read its own body
  assert.equal(g.state().ok, 1);
});

test("a changed answer is saved again, and changing back is not mistaken for a duplicate", async () => {
  const f = fakeFetch([]);
  const g = createGuard({ fetchImpl: f, ...instant });
  await g.handle(URL_SAVE, body("city", "A"));
  await g.handle(URL_SAVE, body("city", "B"));
  await g.handle(URL_SAVE, body("city", "A"));
  assert.deepEqual(f.calls.map((c) => c.value), ["A", "B", "A"]);
});

test("a rate-limited save is retried until Ashby stores it", async () => {
  const f = fakeFetch([429, 429, 200]);
  const g = createGuard({ fetchImpl: f, ...instant });
  const res = await g.handle(URL_SAVE, body("phone", "2065550123"));
  assert.equal(res.status, 200);
  assert.equal(f.calls.length, 3);
  const st = g.state();
  assert.equal(st.rateLimited, 2);
  assert.deepEqual(st.failed, []);
});

test("a save that never lands is reported, and retryFailed sends it again", async () => {
  const f = fakeFetch([429, 429, 429]);
  const g = createGuard({ fetchImpl: f, ...instant, maxTries: 3 });
  const res = await g.handle(URL_SAVE, body("title", "Engineer"));
  assert.equal(res.status, 429);
  assert.deepEqual(g.state().failed, ["title"]);
  assert.equal(g.retryFailed(), 1);
  assert.equal(g.state().pending, 1);
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(g.state().failed, []);
  assert.equal(g.state().ok, 1);
});

test("a newer answer stops the retries of the one it replaced", async () => {
  let release;
  const gate = new Promise((r) => (release = r));
  const calls = [];
  const f = async (input, init) => {
    const v = JSON.parse(init.body).variables.value;
    calls.push(v);
    if (v === "old") return new Response("", { status: 429 });
    return new Response("{}", { status: 200 });
  };
  const g = createGuard({ fetchImpl: f, gapMs: 0, sleep: () => gate });
  const old = g.handle(URL_SAVE, body("q", "old"));
  await new Promise((r) => setTimeout(r, 0));
  await g.handle(URL_SAVE, body("q", "new"));
  release();
  await old;
  assert.deepEqual(calls, ["old", "new"]);
  assert.deepEqual(g.state().failed, []);
});

test("a rejected answer (4xx other than 429) is not retried", async () => {
  const f = fakeFetch([400]);
  const g = createGuard({ fetchImpl: f, ...instant });
  const res = await g.handle(URL_SAVE, body("x", "bad"));
  assert.equal(res.status, 400);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(g.state().failed, ["x"]);
});

test("saves leave one at a time, spaced apart", async () => {
  let t = 0;
  const starts = [];
  const f = async () => {
    starts.push(t);
    return new Response("{}", { status: 200 });
  };
  const g = createGuard({ fetchImpl: f, gapMs: 150, now: () => t, sleep: async (ms) => { t += ms; } });
  await Promise.all(["a", "b", "c"].map((p) => g.handle(URL_SAVE, body(p, "v"))));
  assert.deepEqual(starts, [0, 150, 300]);
});

test("each save response tells which fields Ashby's server still has no value for", async () => {
  const form = (vals) => ({ data: { setFormValue: { sections: [{ fieldEntries: Object.entries(vals).map(([path, value]) => ({ field: { path }, fieldValue: value == null ? null : { value } })) }] } } });
  const f = async () => new Response(JSON.stringify(form({ name: "Ann", url: null, tags: [] })), { status: 200 });
  const g = createGuard({ fetchImpl: f, ...instant });
  await g.handle(URL_SAVE, body("name", "Ann"));
  assert.deepEqual(g.state().emptyOnServer.sort(), ["tags", "url"]);
});
