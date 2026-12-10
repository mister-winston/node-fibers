// Deoptimising a function while it is suspended in fibers (Maglev and Turbofan frames).
//
// not calibrated: checks that the scenario works.

import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCleanExit, runChild } from "./helpers.mjs";

test("a function deoptimised while suspended in 20 fibers resumes with correct results", async () => {
	const result = await runChild("fixture-native-deopt.mjs", {
		flags: ["--allow-natives-syntax"],
	});
	assertCleanExit(result);
	assert.deepEqual(result.reports, [{ maglev: true, turbofan: true }]);
});
