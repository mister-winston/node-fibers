// Fiber.await (README: API, Fiber.await; Usage, AsyncLocalStorage, workers and custom promises).

import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { describe, test } from "node:test";
import { expectError, Fiber, observed, sleep, track } from "./helpers.mjs";

describe("Fiber.await", () => {
	test("returns the value of a promise", async () => {
		const value = track({}, "resolved value");
		const result = await Fiber.run(() => Fiber.await(sleep(1, value)));
		assert.equal(result, value);
	});

	test("throws the rejection of a promise, the same object", async () => {
		const reason = new RangeError("rejected");
		const caught = await Fiber.run(() => {
			try {
				Fiber.await(sleep(1).then(() => Promise.reject(reason)));
				return "not thrown";
			} catch (error) {
				return error;
			}
		});
		assert.equal(caught, reason);
	});

	test("awaits a thenable", async () => {
		const thenable = {
			// biome-ignore lint/suspicious/noThenProperty: a thenable is what this test awaits
			then: (resolve) => setTimeout(resolve, 1, "thenable"),
		};
		const value = await Fiber.run(() => Fiber.await(thenable));
		assert.equal(value, "thenable");
	});

	test("a plain value is returned as is, and the fiber still yields", async () => {
		const object = { plain: true };
		const log = [];
		const done = Fiber.run(() => {
			log.push("before await");
			const value = Fiber.await(object);
			log.push("after await");
			return value;
		});
		log.push("after Fiber.run");

		assert.equal(await done, object);
		assert.deepEqual(log, ["before await", "after Fiber.run", "after await"]);
	});

	test("a `then` getter that throws: that error is thrown from Fiber.await", async () => {
		const getterError = new Error("then getter");
		const thrower = {
			// biome-ignore lint/suspicious/noThenProperty: a thenable whose `then` getter throws
			get then() {
				throw getterError;
			},
		};
		const caught = await Fiber.run(() => {
			try {
				Fiber.await(thrower);
				return "not thrown";
			} catch (error) {
				return error;
			}
		});
		assert.equal(caught, getterError);
	});

	test("works with a replaced global Promise (bluebird-like)", async () => {
		const OriginalPromise = globalThis.Promise;
		globalThis.Promise = function FakePromise() {
			throw new Error("the global Promise was used");
		};
		let value;
		try {
			value = await Fiber.run(() =>
				Fiber.await(
					new OriginalPromise((resolve) => setTimeout(resolve, 1, "p")),
				),
			);
		} finally {
			globalThis.Promise = OriginalPromise;
		}
		assert.equal(value, "p");
	});

	test("each fiber keeps its own AsyncLocalStorage store across awaits", async () => {
		const als = new AsyncLocalStorage();
		const seen = await Promise.all(
			[1, 2, 3].map((id) =>
				als.run({ user: id }, () =>
					Fiber.run(() => {
						const before = als.getStore()?.user;
						Fiber.await(sleep(10 * (4 - id)));
						const after = als.getStore()?.user;
						Fiber.await(sleep(1));
						return [before, after, als.getStore()?.user];
					}),
				),
			),
		);
		assert.deepEqual(seen, [
			[1, 1, 1],
			[2, 2, 2],
			[3, 3, 3],
		]);
		assert.equal(als.getStore(), undefined, "the root's store is unchanged");
	});

	test("outside a fiber: ERR_FIBER_AWAIT_OUTSIDE_FIBER, and the promise is a refused await", async () => {
		const calls = [];
		Fiber.setRefusedAwaitHandler((reason, refusal) =>
			calls.push({ reason, refusal }),
		);
		try {
			const reason = new Error("later rejection");
			let rejectLater;
			const promise = new Promise((_, reject) => {
				rejectLater = reject;
			});

			const error = await expectError(
				function awaitOutsideFiber() {
					Fiber.await(promise);
				},
				{
					code: "ERR_FIBER_AWAIT_OUTSIDE_FIBER",
					name: "Error",
					from: "awaitOutsideFiber",
				},
			);
			observed.equal(
				error.message,
				"Fiber.await and Fiber.wrap'd functions can only be called inside Fiber.run",
			);
			assert.equal(Fiber.stats().live, 0, "nothing was suspended");

			rejectLater(reason);
			await sleep(1);
			assert.equal(calls.length, 1, "the handler got the rejection");
			assert.equal(calls[0].reason, reason);
			assert.equal(calls[0].refusal, error);
		} finally {
			Fiber.setRefusedAwaitHandler(undefined);
		}
	});

	test("a rejection keeps the stack of where it was created", async () => {
		function makeRejection() {
			return Promise.reject(new URIError("rejected"));
		}

		await expectError(
			Fiber.run(() => Fiber.await(makeRejection())),
			{ code: undefined, name: "URIError", from: "makeRejection" },
		);
	});

	test("an error from a `then` getter keeps the stack of where it was created", async () => {
		const thenable = {
			// biome-ignore lint/suspicious/noThenProperty: a thenable is the point of the test
			get then() {
				throw new EvalError("from the getter");
			},
		};

		await expectError(
			Fiber.run(() => Fiber.await(thenable)),
			{ code: undefined, name: "EvalError", from: "get then" },
		);
	});
});
