// Fiber.setRefusedAwaitHandler (README: API).
// Every test restores the default handler in `finally`.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { expectError, Fiber, runChild, sleep } from "./helpers.mjs";

/**
 * A refused Fiber.await (outside a fiber) of a promise that rejects with `reason` afterwards.
 * Resolves with the refusal once the rejection has been delivered.
 */
async function refuseThenReject(reason) {
	let rejectLater;
	const promise = new Promise((_, reject) => {
		rejectLater = reject;
	});
	let refusal;
	try {
		Fiber.await(promise);
	} catch (error) {
		refusal = error;
	}
	rejectLater(reason);
	await sleep(1);
	return refusal;
}

describe("Fiber.setRefusedAwaitHandler", () => {
	test("the handler receives (reason, refusal) when the promise later rejects", async () => {
		const calls = [];
		try {
			Fiber.setRefusedAwaitHandler((...args) => calls.push(args));
			const reason = new Error("rejected later");
			const refusal = await refuseThenReject(reason);

			assert.equal(refusal?.code, "ERR_FIBER_AWAIT_OUTSIDE_FIBER");
			assert.equal(calls.length, 1);
			assert.equal(calls[0][0], reason);
			assert.equal(calls[0][1], refusal);
		} finally {
			Fiber.setRefusedAwaitHandler(undefined);
		}
	});

	test("a promise fn returned to Fiber.run: its later rejection goes to the handler", async () => {
		const calls = [];
		try {
			Fiber.setRefusedAwaitHandler((...args) => calls.push(args));
			const reason = new Error("rejected later");
			let rejectLater;
			const returned = new Promise((_, reject) => {
				rejectLater = reject;
			});

			await expectError(
				Fiber.run(() => returned),
				{ code: "ERR_FIBER_RUN_RETURNED_PROMISE", name: "TypeError" },
			);
			rejectLater(reason);
			await sleep(1);

			assert.equal(calls.length, 1);
			assert.equal(calls[0][0], reason);
			assert.equal(calls[0][1]?.code, "ERR_FIBER_RUN_RETURNED_PROMISE");
		} finally {
			Fiber.setRefusedAwaitHandler(undefined);
		}
	});

	test("the handler is not called when the promise resolves", async () => {
		const calls = [];
		try {
			Fiber.setRefusedAwaitHandler((...args) => calls.push(args));
			try {
				Fiber.await(sleep(1, "fine"));
			} catch {}
			await sleep(5);
			assert.equal(calls.length, 0);
		} finally {
			Fiber.setRefusedAwaitHandler(undefined);
		}
	});

	test("with no handler, nothing reaches unhandledRejection", async () => {
		const unhandled = [];
		const listener = (error) => unhandled.push(error);
		process.on("unhandledRejection", listener);
		try {
			await refuseThenReject(new Error("ignored"));
			await sleep(5);
			assert.deepEqual(unhandled, []);
		} finally {
			process.off("unhandledRejection", listener);
		}
	});

	test("setRefusedAwaitHandler(undefined) restores the default", async () => {
		const calls = [];
		const unhandled = [];
		const listener = (error) => unhandled.push(error);
		process.on("unhandledRejection", listener);
		try {
			Fiber.setRefusedAwaitHandler((...args) => calls.push(args));
			Fiber.setRefusedAwaitHandler(undefined);
			await refuseThenReject(new Error("ignored"));
			await sleep(5);
			assert.equal(calls.length, 0);
			assert.deepEqual(unhandled, []);
		} finally {
			process.off("unhandledRejection", listener);
			Fiber.setRefusedAwaitHandler(undefined);
		}
	});

	test("a non-function: TypeError without a code", async () => {
		try {
			for (const value of [null, 1, "handler", {}]) {
				await expectError(
					function setBadHandler() {
						Fiber.setRefusedAwaitHandler(value);
					},
					{ code: undefined, name: "TypeError", from: "setBadHandler" },
				);
			}
		} finally {
			Fiber.setRefusedAwaitHandler(undefined);
		}
	});

	test("a handler that throws: an unhandled rejection that ends the process (child)", async () => {
		const result = await runChild("fixture-refused-await.mjs", {
			caseName: "throwing-handler",
		});
		assert.equal(result.code, 1, result.stderr);
		assert.match(result.stderr, /thrown by the handler/);
		assert.deepEqual(result.reports, [
			{ refused: "ERR_FIBER_AWAIT_OUTSIDE_FIBER" },
		]);
	});
});
