// Many suspended fibers under GC: objects reachable only from suspended stacks survive, and
// every fiber resumes with the right values.
//
// Not calibrated: checks that the scenario works.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertCleanExit, runChild } from "./helpers.mjs";

const fixture = "fixture-native-many.mjs";

async function run(caseName) {
	const result = await runChild(fixture, {
		caseName,
		flags: ["--expose-gc"],
		timeout: 60_000,
	});
	assertCleanExit(result, caseName);
	assert.equal(result.reports.length, 1);
	return result.reports[0];
}

describe("native: many suspended fibers under GC", () => {
	test("200 fibers keep objects only their suspended stacks reach through major and minor GC", async () => {
		assert.deepEqual(await run("parked-gc"), { good: 200, live: 0 });
	});

	test("10,000 fibers suspended at once, GC, then all resumed", async () => {
		const { liveSuspended, good, stats } = await run("ten-thousand");
		assert.equal(liveSuspended, 10_000);
		assert.equal(good, 10_000);
		assert.equal(stats.live, 0);
		assert.equal(stats.fibersCreated, stats.pooled + stats.released);
	});

	test("10,000 fibers x 3 switches with allocation", async () => {
		assert.deepEqual(await run("marking"), { good: 10_000 });
	});

	test("50 fibers x 200 awaits with allocation and GC", async () => {
		assert.deepEqual(await run("churn"), { sum: 10_000 });
	});
});
