// CpedGcGuard (native/fibers.cc): minor GCs while fibers with AsyncLocalStorage are suspended.
//
// Calibration (Node 26, 2026-11-24): with CpedGcGuard::Prologue returning at once, this file
// failed 10 of 10 runs at the counts below. The old test (test-cped-gc.mjs, the same 200 fibers x 10 rounds) crashed "within a few
// runs" without the guard on Node 24 and 26.

import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCleanExit, runChild } from "./helpers.mjs";

test("minor GCs with AsyncLocalStorage and suspended fibers keep every store", async () => {
	const result = await runChild("fixture-native-cped-gc.mjs", {
		flags: ["--expose-gc"],
	});
	assertCleanExit(result);
	assert.deepEqual(result.reports, [
		{ rounds: 10, fibersPerRound: 200, wrongStores: 0 },
	]);
});
