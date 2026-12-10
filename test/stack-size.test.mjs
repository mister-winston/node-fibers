// Fiber.setStackSize and the fiber stack (README: API, Fiber.setStackSize). Every case runs in
// its own child: the stack size is process-wide and locked by the first fiber.
import "./helpers.mjs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	assertCleanExit,
	expectReported,
	observed,
	runChild,
} from "./helpers.mjs";

const FIXTURE = "fixture-stack-size.mjs";

async function run(caseName, options = {}) {
	const result = await runChild(FIXTURE, { caseName, ...options });
	assertCleanExit(result, caseName);
	return result.reports;
}

describe("Fiber.setStackSize", () => {
	test("default 2 MiB stack: a fiber recurses about as deep as the main thread", async () => {
		const [{ root, fiber }] = await run("default-depth");
		assert.ok(
			fiber > root * 0.5 && fiber < root * 2,
			`fiber depth ${fiber} is within 0.5–2× the main thread's ${root}`,
		);
		observed.equal(
			fiber > root * 0.9 && fiber < root * 1.2,
			true,
			`fiber depth ${fiber} within 0.9–1.2× of the main thread's ${root}`,
		);
	});

	test("the minimum, 2 MiB, is accepted and is the default", async () => {
		const [{ fiber: min }] = await run("min");
		const [{ fiber: byDefault }] = await run("default-depth");
		assert.ok(
			Math.abs(min - byDefault) <= byDefault * 0.1,
			`setStackSize(2 MiB) depth ${min} equals the default's ${byDefault} (±10%)`,
		);
	});

	test("a bigger stack gives deeper recursion (JS gets all but 1 MiB)", async () => {
		const [{ fiber: big, stackSize }] = await run("bigger");
		assert.equal(stackSize, 4 * 1024 * 1024, "stats().stackSize");
		const [{ fiber: byDefault }] = await run("default-depth");
		// 4 MiB leaves 3 MiB for JS, against 1 MiB by default.
		assert.ok(
			big > byDefault * 2,
			`4 MiB depth ${big} vs 2 MiB depth ${byDefault}`,
		);
	});

	test("below 2 MiB: RangeError without a code, from the caller", async () => {
		const [rejected, after] = await run("too-small");
		expectReported(rejected, {
			code: undefined,
			name: "RangeError",
			from: "setTooSmall",
		});
		assert.ok(after.fiber > 0, "the size can still be set afterwards");
		assert.equal(after.stackSize, 3 * 1024 * 1024, "stats().stackSize");
	});

	test("above 1 GiB, also Infinity: RangeError without a code, from the caller", async () => {
		const reports = await run("too-large");
		assert.equal(reports.length, 4);
		for (const rejected of reports.slice(0, 3)) {
			expectReported(rejected, {
				code: undefined,
				name: "RangeError",
				from: "setTooLarge",
			});
		}
		assert.ok(reports[3].fiber > 0, "1 GiB is accepted, and a size after it");
	});

	test("after the first Fiber.run: ERR_FIBER_STACK_SIZE_LOCKED", async () => {
		const [locked] = await run("locked");
		expectReported(locked, {
			code: "ERR_FIBER_STACK_SIZE_LOCKED",
			name: "Error",
			from: "setAfterRun",
		});
		assert.equal(
			locked.stackSize,
			2 * 1024 * 1024,
			"stats().stackSize unchanged",
		);
		observed.equal(
			locked.error.message,
			"Fiber.setStackSize: call it before the first Fiber.run",
		);
	});

	test("a fiber started in a worker locks it in the main thread too", async () => {
		const [locked] = await run("locked-by-worker");
		expectReported(locked, {
			code: "ERR_FIBER_STACK_SIZE_LOCKED",
			name: "Error",
			from: "setAfterRun",
		});
	});

	test("--stack-size does not apply to fibers", async () => {
		const [withFlag] = await run("default-depth", {
			flags: ["--stack-size=500"],
		});
		const [without] = await run("default-depth");
		assert.ok(
			Math.abs(withFlag.fiber - without.fiber) <= without.fiber * 0.1,
			`fiber depth with --stack-size=500 (${withFlag.fiber}) within ±10% of without (${without.fiber})`,
		);
		observed.equal(
			withFlag.root < without.root,
			true,
			`--stack-size=500 lowers the main thread's depth (${withFlag.root} vs ${without.root})`,
		);
	});

	test("unbounded recursion in a fiber is a RangeError, not a crash", async () => {
		const [{ caught }] = await run("deep-recursion");
		assert.equal(caught?.name, "RangeError");
		observed.match(caught.message, /Maximum call stack size exceeded/);
	});
});
