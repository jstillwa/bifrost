// Offline checks on the model router wiring generator: run with
//   node --test tests/e2e/api/runners/build-model-router-wiring.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const GENERATOR = join(HERE, "build-model-router-wiring.mjs");
const COMMITTED = join(HERE, "..", "collections", "bifrost-model-router-wiring.postman_collection.json");

function generate() {
  const out = join(mkdtempSync(join(tmpdir(), "mr-wiring-")), "collection.json");
  execFileSync(process.execPath, [GENERATOR, "--out", out], { stdio: "ignore" });
  return { path: out, collection: JSON.parse(readFileSync(out, "utf8")) };
}

const { path: generatedPath, collection } = generate();
const scenarios = collection.item.filter((folder) => folder.id !== "setup-clear-providers");
// A create meant to succeed is judged by mutationTest, which accepts a list of statuses; a create
// sent to prove a refusal asserts its status instead and creates nothing to tear down.
const succeeds = (i) => (i.event || []).some((e) => e.listen === "test" && e.script.exec.some((line) => line.startsWith("var acceptable = ")));
const requestsOf = (folder) => folder.item.map((i) => ({ name: i.name, method: i.request.method, path: i.request.url.path.join("/"), body: i.request.body?.raw, headers: i.request.header || [], succeeds: succeeds(i) }));

test("the committed collection is what the generator writes", () => {
  assert.equal(readFileSync(generatedPath, "utf8"), readFileSync(COMMITTED, "utf8"), "regenerate with node tests/e2e/api/runners/build-model-router-wiring.mjs");
});

test("every router a scenario creates reads its own run-scoped header, so it never takes another scenario's requests", () => {
  for (const folder of scenarios) {
    for (const r of requestsOf(folder).filter((r) => r.method === "POST" && r.path === "api/routing/model-routers")) {
      const body = JSON.parse(r.body);
      assert.ok(body.routing.cel_expression.startsWith(`headers["x-mr-case"] == "${folder.id}-{{run_id}}"`) || body.routing.cel_expression === "model ==",
        `${folder.id}: router ${body.id} reads ${body.routing.cel_expression}`);
    }
  }
});

test("every scenario tears down each router and provider it creates", () => {
  for (const folder of scenarios) {
    const requests = requestsOf(folder);
    const createdRouters = requests.filter((r) => r.method === "POST" && r.path === "api/routing/model-routers" && r.succeeds).map((r) => JSON.parse(r.body).id);
    const createdProviders = requests.filter((r) => r.method === "POST" && r.path === "api/providers").map((r) => JSON.parse(r.body).provider);
    const cleanups = requests.filter((r) => r.name.startsWith("cleanup:"));
    for (const id of createdRouters) assert.ok(cleanups.some((c) => c.method === "DELETE" && c.path === `api/routing/model-routers/${id}`), `${folder.id}: router ${id} is not torn down`);
    for (const name of createdProviders) assert.ok(cleanups.some((c) => c.method === "DELETE" && c.path === `api/providers/${name}`), `${folder.id}: provider ${name} is not torn down`);
    assert.ok(cleanups.length > 0 && folder.item.at(-1).name.startsWith("cleanup"), `${folder.id}: teardown is not last`);
  }
});

test("only the removed-routes scenario calls the routing rule and Complexity Router routes", () => {
  for (const folder of scenarios) {
    for (const r of requestsOf(folder)) {
      const old = /(^api\/routing\/rules)|(^api\/governance\/routing-rules)|complexity-analyzer/.test(r.path);
      assert.equal(old, folder.id === "removed-routes" && old, `${folder.id}: ${r.method} ${r.path}`);
    }
  }
});

test("every inference request carries the scenario's header unless it is sent to prove a router passes it", () => {
  for (const folder of scenarios) {
    for (const r of requestsOf(folder).filter((r) => r.path.startsWith("v1/"))) {
      const gate = r.headers.find((h) => h.key === "x-mr-case");
      if (gate) assert.equal(gate.value, `${folder.id}-{{run_id}}`, `${folder.id}: ${r.name}`);
      else assert.match(r.name, /without the header/, `${folder.id}: ${r.name} sends no x-mr-case header`);
    }
  }
});

test("every generated script parses", () => {
  const walk = (items) => items.flatMap((i) => (i.item ? walk(i.item) : (i.event || []).map((e) => ({ name: i.name, listen: e.listen, source: e.script.exec.join("\n") }))));
  for (const script of [...walk(collection.item), ...(collection.event || []).map((e) => ({ name: "collection", listen: e.listen, source: e.script.exec.join("\n") }))]) {
    assert.doesNotThrow(() => new Function(script.source), `${script.name} (${script.listen})`);
  }
});
