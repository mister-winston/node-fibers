// Fiber.wrap (README: API, Fiber.wrap; Usage, Wrap async APIs once).

import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { expectError, Fiber, observed, sleep } from "./helpers.mjs";

describe("Fiber.wrap", () => {
	test("returns what Fiber.await(fn(...args)) returns", async () => {
		const value = {};
		const wrapped = Fiber.wrap((ms) => sleep(ms, value));
		assert.equal(await Fiber.run(() => wrapped(1)), value);

		const readText = Fiber.wrap(readFile);
		const text = await Fiber.run(() =>
			readText(fileURLToPath(import.meta.url), "utf8"),
		);
		assert.match(text, /returns what Fiber\.await/);
	});

	test("throws what Fiber.await(fn(...args)) throws, the same object", async () => {
		const reason = new RangeError("rejected");
		const sync = new TypeError("thrown by fn");
		const rejecting = Fiber.wrap(async () => {
			throw reason;
		});
		const throwing = Fiber.wrap(() => {
			throw sync;
		});

		const caught = await Fiber.run(() => {
			const errors = [];
			for (const fn of [rejecting, throwing]) {
				try {
					fn();
				} catch (error) {
					errors.push(error);
				}
			}
			return errors;
		});
		assert.equal(caught[0], reason);
		assert.equal(caught[1], sync);
	});

	test("passes the arguments and keeps `this`", async () => {
		const object = {
			k: 5,
			add: Fiber.wrap(async function (x, y) {
				return this.k + x + y;
			}),
		};
		assert.equal(await Fiber.run(() => object.add(1, 2)), 8);
	});

	test("outside a fiber: ERR_FIBER_AWAIT_OUTSIDE_FIBER, and fn is not called", async () => {
		let calls = 0;
		const counted = Fiber.wrap(async () => ++calls);

		const error = await expectError(
			function callWrappedOutside() {
				counted();
			},
			{
				code: "ERR_FIBER_AWAIT_OUTSIDE_FIBER",
				name: "Error",
				from: "callWrappedOutside",
			},
		);
		assert.equal(calls, 0, "fn must not be called");
		assert.equal(await Fiber.run(() => counted()), 1, "inside a fiber it is");

		let awaitError;
		try {
			Fiber.await(1);
		} catch (e) {
			awaitError = e;
		}
		observed.equal(
			error.message,
			awaitError.message,
			"the same message as Fiber.await outside a fiber",
		);
	});

	test("inside vm code: ERR_FIBER_AWAIT_IN_VM, and fn is not called", async () => {
		let calls = 0;
		const counted = Fiber.wrap(async () => ++calls);

		const error = await Fiber.run(() => {
			try {
				vm.runInNewContext("counted()", { counted });
				return undefined;
			} catch (e) {
				return e;
			}
		});
		await expectError(
			() => {
				throw error;
			},
			{ code: "ERR_FIBER_AWAIT_IN_VM", name: "Error" },
		);
		assert.equal(calls, 0, "fn must not be called");
	});

	test("inside an AsyncResource scope: ERR_FIBER_AWAIT_IN_ASYNC_SCOPE, and fn is not called", async () => {
		let calls = 0;
		const wrapped = Fiber.wrap(() => {
			calls++;
			return sleep(1);
		});
		const resource = new AsyncResource("fibers-test");

		await Fiber.run(() => {
			resource.runInAsyncScope(() => {
				function callWrappedInScope() {
					return wrapped();
				}
				// expectError is async; the throw is synchronous, so catch it here.
				let error;
				try {
					callWrappedInScope();
				} catch (caught) {
					error = caught;
				}
				assert.equal(error?.code, "ERR_FIBER_AWAIT_IN_ASYNC_SCOPE");
				assert.equal(error?.name, "Error");
				assert.match(
					error.stack.split("\n").find((l) => /^\s+at /.test(l)),
					/at callWrappedInScope /,
				);
			});
			// Outside the scope the same fiber may await.
			Fiber.await(sleep(1));
		});
		assert.equal(calls, 0, "fn must not be called where suspending is refused");
	});
});
