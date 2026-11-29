import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(
  new URL("../src/video/caption-scheduler.js", import.meta.url),
  "utf8",
);
const createProvider = (engine) => {
  const calls = { legacyPretranslate: [], batches: [], baseline: 0 };
  const provider = {
    engine,
    to: "zh-CN",
    current: 0,
    pretransFailedAt: 0,
    lines: Array.from({ length: 20 }, (_, idx) => ({ idx })),
    load() {},
    needTranslate: () => true,
    drivePretranslate() {
      this.pretranslate(0);
    },
    pretranslate(index) {
      calls.legacyPretranslate.push(index);
      return this.dispatchTranslate(this.lines.slice(index, index + 12));
    },
    dispatchTranslate(lines) {
      calls.batches.push([...lines].map((line) => line.idx));
    },
    backfillBaseline() {
      calls.baseline++;
    },
  };
  vm.runInNewContext(source, {
    window: { captionProvider: provider, addEventListener() {}, postMessage() {} },
    crypto: { randomUUID: () => "test-request" },
  });
  return { provider, calls };
};

for (const engine of [
  { _id: "google-translate", model: "google-translate", provider: "Google" },
  { _id: "google-translate", model: "google-translate", providerId: "google-translate" },
  { _id: "microsoft-translate", model: "microsoft-translate", provider: "Microsoft" },
]) {
  const { provider, calls } = createProvider(engine);
  provider.drivePretranslate();
  assert.deepEqual(calls.legacyPretranslate, [0], `${engine._id} must use machine-translation prefetch`);
  assert.equal(calls.batches[0].length, 12);
  assert.equal(provider.aiInflightRequests, 0);
  assert.equal(calls.baseline, 0, "MT must not schedule an extra AI baseline request");
}

const { provider, calls } = createProvider({
  _id: "byok-gemini",
  model: "gemini",
  provider: "Google",
});
provider.seekFirstBatch = true;
provider.drivePretranslate();
assert.deepEqual(calls.legacyPretranslate, []);
assert.deepEqual(calls.batches, [[0, 1, 2]]);
assert.equal(calls.baseline, 1);
assert.equal(provider.aiInflightRequests, 1);
await Promise.resolve();
provider.pretranslate(4);
assert.deepEqual(calls.batches.at(-1), [4, 5], "Playback batches must not spend capacity on earlier lines");
await Promise.resolve();

// A pending batch can complete after a seek starts another batch for the same index.
provider.translatingIdx = [0];
const oldBatch = provider.dispatchTranslate([provider.lines[0]]);
provider.lastPretransCurrent = 1000;
provider.current = 6000;
provider.drivePretranslate();
provider.translatingIdx = [0];
await oldBatch;
assert.deepEqual(provider.translatingIdx, [0], "Old completion must not unlock the new batch");
assert.equal(provider.aiRetryCounts.size, 0);

provider.lines[0].message = "upstream error";
for (let i = 0; i < 3; i++) await provider.dispatchTranslate([provider.lines[0]]);
assert.equal(provider.hasExhaustedTranslation(provider.lines[0]), true);
provider.to = "fr";
provider.drivePretranslate();
assert.equal(provider.hasExhaustedTranslation(provider.lines[0]), false, "New target language gets a fresh retry budget");
console.log("Caption scheduler: MT and AI routing, playback priority, stale completion and retry scope passed.");
