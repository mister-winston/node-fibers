// Breakpoints, debugger attach/detach and Sparkplug frames with fibers suspended, and the CPU
// profiler while fibers run and suspend.
//
// Not calibrated: checks that the scenario works.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertCleanExit, observed, runChild } from "./helpers.mjs";

const fixture = "fixture-native-debugger.mjs";

for (const flags of [[], ["--always-sparkplug"]]) {
	describe(`native: debugger with fibers suspended${flags.length ? ` (${flags})` : ""}`, () => {
		test("attach, break in each resumed fiber, clear and disable", async () => {
			const result = await runChild(fixture, {
				caseName: "breakpoints",
				flags,
			});
			assertCleanExit(result);
			const [
				{
					breakpointLine,
					results,
					pauses,
					resultsAfterDisable,
					strayPauses,
					stack,
				},
			] = result.reports;
			assert.ok(breakpointLine > 0);
			assert.deepEqual(
				results,
				[0, 1, 2, 3, 4].map((i) => i * 2 + 100),
				"fibers resumed with the right values after the debugger attached",
			);
			assert.equal(
				pauses.length,
				5,
				"the breakpoint is hit in each resumed fiber",
			);
			for (const pause of pauses) {
				assert.equal(pause.fn, "work");
				assert.equal(pause.line, breakpointLine);
				assert.ok(pause.frames.includes("work"), pause.frames.join(" <- "));
			}
			assert.deepEqual(
				resultsAfterDisable,
				[0, 1, 2, 3, 4].map((i) => i * 2 + 1),
				"fibers resumed after breakpoints were cleared and the debugger disabled",
			);
			assert.equal(strayPauses, 0, "no pauses after Debugger.disable");
			assert.match(stack, /at .*fixture-native-debugger\.mjs/);
		});
	});
}

describe("native: CPU profiler while fibers run and suspend", () => {
	test("50 fibers x 20 suspends under the profiler", async () => {
		const result = await runChild(fixture, { caseName: "profile" });
		assertCleanExit(result);
		const [{ sums, samples, nodes }] = result.reports;
		assert.equal(sums, 1, "every fiber computed the same sum");
		// The sample count depends on the OS timer and stress flags.
		observed.equal(
			samples > 0 && nodes > 1,
			true,
			`profile: ${samples} samples, ${nodes} nodes`,
		);
	});
});
