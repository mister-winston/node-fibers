// Interrupts (GC, and JS run by the inspector) arriving while a regexp runs in a fiber.
//
// not calibrated: checks that the scenario works.

import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCleanExit, runChild } from "./helpers.mjs";

test("inspector interrupts with GC mid-regexp in fibers: correct results, no crash", async () => {
	const result = await runChild("fixture-native-interrupts.mjs", {
		flags: ["--expose-gc"],
	});
	assertCleanExit(result);
	const [r] = result.reports;
	assert.equal(r.resultsCorrect, true);
	assert.deepEqual(r.inspectorErrors, []);
	// Otherwise the scenario didn't happen and the test checked nothing.
	assert.ok(
		r.probesMidRegexInFiber > 0,
		"no interrupt ran while a fiber was inside the regexp",
	);
});
