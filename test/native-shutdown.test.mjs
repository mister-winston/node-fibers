// Suspended fibers are ended when the environment shuts down (main thread and workers).
//
// Calibration (Node 26, 2026-11-24): with Teardown's ending of suspended fibers switched off
// (the parked list left empty), this file still passed 10 of 10 runs. Exit with suspended fibers
// doesn't crash without it, so these tests check that the scenario works, not the workaround.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertCleanExit, runChild } from "./helpers.mjs";

const fixture = "fixture-native-shutdown.mjs";

describe("native: shutdown with fibers suspended", () => {
	test("the event loop drains with 20 fibers suspended", async () => {
		const result = await runChild(fixture, { caseName: "main-drain" });
		assertCleanExit(result);
		assert.deepEqual(result.reports, [{ live: 20 }]);
	});

	test("process.exit(0) with 20 fibers suspended", async () => {
		const result = await runChild(fixture, { caseName: "main-exit" });
		assertCleanExit(result);
		assert.deepEqual(result.reports, [{ live: 20 }]);
	});

	test("workers end by process.exit, terminate() and draining, with fibers suspended", async () => {
		const result = await runChild(fixture, { caseName: "worker-modes" });
		assertCleanExit(result);
		const [{ results }] = result.reports;
		assert.equal(results.length, 15);
		for (const { mode, sum, live, code } of results) {
			assert.equal(sum, 1225, `${mode}: fibers in the worker ran`);
			assert.equal(live, 20, `${mode}: 20 fibers suspended at the end`);
			// terminate() gives 1, unless the worker's event loop drained first (0).
			if (mode === "terminate") {
				assert.ok(code === 0 || code === 1, `terminate: exit code ${code}`);
			} else {
				assert.equal(code, 0, `${mode}: exit code`);
			}
		}
	});

	// Calibration (Node 24.21.0 and 26.13.1, 2026-11-27): against the native core of 0.1.0, all
	// 20 fibers ran on in each of the three modes.
	test("no code runs after a Fiber.await that the shutdown ended, also in optimised code", async () => {
		const result = await runChild(fixture, { caseName: "after-await" });
		assertCleanExit(result);
		const [{ results }] = result.reports;
		assert.deepEqual(
			results.map(({ mode }) => mode),
			["exit", "terminate", "natural"],
		);
		for (const { mode, sum, live, ranOn } of results) {
			assert.equal(sum, 200_000, `${mode}: the warm-up awaits returned`);
			assert.equal(live, 20, `${mode}: 20 fibers suspended at the end`);
			assert.equal(
				ranOn,
				0,
				`${mode}: fibers that ran on after a Fiber.await that never returned`,
			);
		}
	});
});
