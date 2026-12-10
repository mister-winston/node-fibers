// Past crash: after the first fiber, a thread with more JS stack than a fiber (a worker, or the
// main thread with --stack-size) aborted with "Check failed: IsOnCentralStack()" on a garbage
// collection (Node 24 and 26) or a throw (Node 26) deep in its own stack; on Node 24 a throw
// there made the next call from wasm into JS crash. See SetFiberStackLimit in native/fibers.cc.
//
// Calibration (Node 24.21.0 and 26.13.1, 2026-11-27): against the native core of 0.1.0 both
// tests fail, with the child killed by SIGTRAP.
import "./helpers.mjs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertCleanExit, runChild } from "./helpers.mjs";

const FIXTURE = "fixture-native-central-stack.mjs";

// A fiber gets 1 MiB of JS stack, and V8 allowed 40 KB below that.
const BEYOND_A_FIBER = 1.2 * 1024 * 1024;

function checkDeep({ max, depth, collected, caught, wasm, wasmDeep }, kb) {
	assert.deepEqual(
		{ collected, caught, wasm, wasmDeep },
		{ collected: 0, caught: 0, wasm: 100, wasmDeep: 100 },
	);
	// The frames of descend() take the whole stack at `max`, so `depth` is this many bytes down.
	const bytesDown = (depth / max) * kb * 1024;
	assert.ok(
		bytesDown > BEYOND_A_FIBER,
		`went ${Math.round(bytesDown / 1024)} KB down (depth ${depth} of ${max}), beyond a fiber's stack`,
	);
}

describe("native: a deeper stack than a fiber's still works after a fiber ran", () => {
	test("the main thread with --stack-size=4000: GC, throw and wasm deep in its stack", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "main",
			flags: ["--expose-gc", "--stack-size=4000"],
		});
		assertCleanExit(result, "main");
		checkDeep(result.reports[0], 4000);
	});

	test("a worker: GC, throw and wasm deep in its stack", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "worker",
			flags: ["--expose-gc"],
		});
		assertCleanExit(result, "worker");
		const [{ exitCode, ...deep }] = result.reports;
		assert.equal(exitCode, 0);
		// A worker has 4 MB of stack, less 192 KB that Node keeps.
		checkDeep(deep, 4 * 1024 - 192);
	});
});
