// README: Limits. The bullets and where each is checked:
// - A fiber always runs to completion (never-settles): here.
// - Memory per fiber (2 memory mappings per live fiber): cleanup.test.mjs (case maps). The
//   ~30,000-fiber RangeError is not checked here: it needs a lowered vm.max_map_count, and its
//   error path is the one error-codes.test.mjs reaches with ERR_FIBER_STACK_ALLOC.
// - Stacks keep their address: native-release.test.mjs and cleanup.test.mjs (case maps).
// - Process exit (finally blocks of suspended fibers don't run): here.
// - CPU profiles: not checked; it documents a gap, not a promise.
// - Wasm code memory is not reclaimed: env.test.mjs (FIBERS_WASM_CODE_GC) and
//   native-wasm-gc.test.mjs.
// - No JSPI: here. The garbage collector's crash with JSPI next to fibers is not checked: it
//   corrupts the heap, so what the process does then differs from run to run. The abort when two
//   fibers wait inside promising calls is: case jspi-early-contexts runs it if a vm context made
//   before loading still has JSPI.
// - C++ state across a suspending callback: native-shared-state.test.mjs.
import "./helpers.mjs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertCleanExit, observed, runChild } from "./helpers.mjs";

const FIXTURE = "fixture-limits.mjs";

function resultLine(stdout) {
	const line = stdout.split("\n").find((l) => l.startsWith("RESULT "));
	assert.ok(line, `the exit handler ran:\n${stdout}`);
	return JSON.parse(line.slice("RESULT ".length));
}

describe("Limits", () => {
	test("a fiber awaiting a promise that never settles stays live, with what it references", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "never-settles",
			flags: ["--expose-gc"],
		});
		assertCleanExit(result, "never-settles");
		assert.deepEqual(result.reports, [{ live: 1, stillReachable: true }]);
	});

	for (const [how, exitCode] of [
		["drain", 0],
		["exit", 3],
		["throw", 1],
	]) {
		test(`process exit with suspended fibers (${how}): exit code ${exitCode}, finally blocks don't run`, async () => {
			const result = await runChild(FIXTURE, {
				caseName: "exit-suspended",
				args: [how],
			});
			assert.equal(result.signal, null, `no signal\nstderr:\n${result.stderr}`);
			assert.equal(result.code, exitCode, `stderr:\n${result.stderr}`);
			const { finallyRan, live } = resultLine(result.stdout);
			assert.equal(finallyRan, 0, "finally blocks of suspended fibers");
			assert.equal(live, 20, "the fibers were still suspended at exit");
			if (how === "throw") {
				assert.match(result.stderr, /boom/);
			}
		});
	}

	test("no JSPI: loading the package removes WebAssembly.promising and WebAssembly.Suspending, also in vm contexts", async (t) => {
		const result = await runChild(FIXTURE, { caseName: "no-jspi" });
		assertCleanExit(result, "no-jspi");
		const [{ before, after, inVm, plainWasm }] = result.reports;
		const none = {
			promising: "undefined",
			Suspending: "undefined",
			inWebAssembly: false,
		};
		assert.deepEqual(after, none);
		assert.deepEqual(inVm, {
			createContext: none,
			runInNewContext: none,
			scriptRunInNewContext: none,
			compileFunction: none,
		});
		assert.equal(plainWasm, 42, "WebAssembly without JSPI works in a fiber");
		// Node 24.15.0 (Meteor 3.5.3's) has no JSPI at all; Node 24.21.0 and 26 have it.
		if (before.inWebAssembly) {
			observed.deepEqual(
				before,
				{ promising: "function", Suspending: "function", inWebAssembly: true },
				"this Node has JSPI before the package loads",
			);
		} else {
			assert.deepEqual(before, none, "this Node has no JSPI");
			t.diagnostic(
				`Node ${process.version} has no JSPI before the package loads`,
			);
		}
		// In this process too: helpers.mjs loaded the package.
		assert.equal(typeof WebAssembly.promising, "undefined");
		assert.equal(typeof WebAssembly.Suspending, "undefined");
	});

	test("no JSPI in vm contexts made before the package loaded, once handed to vm.compileFunction, vm.SourceTextModule, vm.SyntheticModule or Module#evaluate", async () => {
		const result = await runChild(FIXTURE, {
			caseName: "jspi-early-contexts",
			flags: ["--experimental-vm-modules", "--no-warnings"],
		});
		assertCleanExit(result, "jspi-early-contexts");
		const [{ crash, ...contexts }] = result.reports;
		const none = {
			promising: "undefined",
			Suspending: "undefined",
			inWebAssembly: false,
		};
		assert.deepEqual(contexts, {
			compileFunction: none,
			sourceTextModule: none,
			syntheticModule: none,
			evaluate: none,
		});
		assert.equal(crash, "no JSPI");
	});
});
