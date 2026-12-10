// Fibers in worker threads: per-thread state, AsyncLocalStorage, a disposed isolate's address
// reused by a new worker, and the main thread after workers with fibers have ended.
//
// Not calibrated: checks that the scenario works.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertCleanExit, runChild } from "./helpers.mjs";

const fixture = "fixture-native-workers.mjs";

describe("native: fibers in workers", () => {
	test("workers one after another, each with AsyncLocalStorage and 200 fibers x 5 rounds", async () => {
		const result = await runChild(fixture, {
			caseName: "als-sequential",
			timeout: 60_000,
		});
		assertCleanExit(result);
		assert.deepEqual(result.reports, [
			{ exits: [0, 0, 0, 0], good: [1000, 1000, 1000, 1000] },
		]);
	});

	test("each thread has its own fibers and refused-await handler", async () => {
		const result = await runChild(fixture, { caseName: "parallel" });
		assertCleanExit(result);
		const [{ exits, workers, liveMain, mainResults, mainSeen }] =
			result.reports;
		assert.deepEqual(exits, [0, 0, 0, 0]);
		assert.equal(liveMain, 7, "main thread live counts only its own fibers");
		assert.deepEqual(mainResults, Array(7).fill("main"));
		assert.deepEqual(mainSeen, [], "main handler gets no worker's refusals");
		for (const [index, worker] of workers.entries()) {
			assert.equal(worker.index, index);
			assert.equal(worker.liveWhileSuspended, index + 1);
			assert.deepEqual(
				worker.results,
				Array.from({ length: index + 1 }, (_, i) => index * 10 + i),
			);
			assert.deepEqual(worker.seen, [`worker ${index}`]);
			assert.equal(worker.liveAfter, 0);
		}
	});

	test("main thread fibers work after workers ended with fibers suspended", async () => {
		const result = await runChild(fixture, { caseName: "main-after" });
		assertCleanExit(result);
		assert.deepEqual(result.reports, [
			{ sums: Array(9).fill(1225), value: "main ok", live: 0 },
		]);
	});

	test("pool size: per thread, and a worker starts with its creator's", async () => {
		const result = await runChild(fixture, { caseName: "pool-size" });
		assertCleanExit(result);
		assert.deepEqual(result.reports, [
			{
				code: 0,
				worker: {
					inherited: 33,
					pooled: 7,
					released: 13,
					nestedInherited: 7,
				},
				main: { poolSize: 33, released: 0 },
			},
		]);
	});
});
