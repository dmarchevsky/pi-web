import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { readForkFeatures, writeForkFeatures, onForkFeaturesChanged, isForkFeatureEnabled } = await jiti.import("./fork-features.ts");

function tempPath(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-features-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, "pi-web-features.json") };
}

test("no file: every feature is on", (t) => {
  const { path } = tempPath(t);
  assert.deepEqual(readForkFeatures(path), { contextMap: true, schedules: true, sessionPriority: true });
});

test("a switch is stored, read back and announced; the others stay on", async (t) => {
  const { path } = tempPath(t);
  let calls = 0;
  const off = onForkFeaturesChanged(() => { calls += 1; });
  t.after(off);
  assert.deepEqual(await writeForkFeatures({ schedules: false }, path), { contextMap: true, schedules: false, sessionPriority: true });
  assert.equal(isForkFeatureEnabled("schedules", path), false);
  assert.equal(isForkFeatureEnabled("contextMap", path), true);
  assert.equal(calls, 1);
  await writeForkFeatures({ schedules: false }, path); // no change: no write, no announcement
  assert.equal(calls, 1);
  await writeForkFeatures({ schedules: true }, path);
  assert.equal(isForkFeatureEnabled("schedules", path), true);
  assert.equal(calls, 2);
});

test("a file that cannot be parsed reads as all on and is set aside, not overwritten in place", async (t) => {
  const { dir, path } = tempPath(t);
  writeFileSync(path, "{ not json");
  assert.deepEqual(readForkFeatures(path), { contextMap: true, schedules: true, sessionPriority: true });
  assert.equal(readFileSync(path, "utf8"), "{ not json");
  await writeForkFeatures({ contextMap: false }, path);
  assert.ok(readdirSync(dir).some((name) => name.startsWith("pi-web-features.json.corrupt-")));
  assert.equal(isForkFeatureEnabled("contextMap", path), false);
  assert.ok(existsSync(path));
});
