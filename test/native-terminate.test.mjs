// TerminateExecution inside a fiber reaches its caller (native/fibers.cc, RunFiber and
// ReleaseAndRun): worker.terminate(), process.exit() and vm timeouts that hit a fiber.
//
// Calibration (Node 26, 2026-11-24): without the re-raise (tl_terminate_pending never set),
// this file failed 10 of 10 runs.

import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCleanExit, runChild } from "./helpers.mjs";

test("worker.terminate() and process.exit() hitting a worker's fiber stop the worker", async () => {
	const result = await runChild("fixture-native-terminate.mjs", {
		caseName: "workers",
	});
	assertCleanExit(result);
	assert.deepEqual(result.reports, [
		{
			exits: { terminate: 1, "terminate-caught": 1, exit: 7 },
			after: "ok",
		},
	]);
});

test("a vm timeout in a fiber stops the vm script that started it, and only that", async () => {
	const result = await runChild("fixture-native-terminate.mjs", {
		caseName: "vm",
	});
	assertCleanExit(result);
	assert.deepEqual(result.reports, [
		{
			outerCode: "ERR_SCRIPT_EXECUTION_TIMEOUT",
			outerFast: true,
			innerCode: "ERR_SCRIPT_EXECUTION_TIMEOUT",
			after: "ok",
		},
	]);
});

test("process.exit() inside a fiber of the main thread exits", async () => {
	const result = await runChild("fixture-native-terminate.mjs", {
		caseName: "exit",
	});
	assertCleanExit(result);
	assert.deepEqual(result.reports, [{ before: true }]);
});
