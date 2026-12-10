// Fiber.inFiber, Fiber.stats, Fiber.setPoolSize (README: API).

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { expectError, Fiber, observed, sleep } from "./helpers.mjs";

// Runs `count` fibers that all wait on one gate, and returns a function that opens it and waits
// for them.
function suspendFibers(count) {
	let open;
	const gate = new Promise((resolve) => {
		open = resolve;
	});
	const runs = [];
	for (let i = 0; i < count; i++) {
		runs.push(Fiber.run(() => Fiber.await(gate)));
	}
	return async () => {
		open();
		await Promise.all(runs);
	};
}

describe("Fiber.inFiber", () => {
	test("false at top level, true inside fn, also after an await", async () => {
		assert.equal(Fiber.inFiber(), false);
		const inside = await Fiber.run(() => {
			const before = Fiber.inFiber();
			Fiber.await(sleep(1));
			return [before, Fiber.inFiber()];
		});
		assert.deepEqual(inside, [true, true]);
	});

	test("false in a callback scheduled from a fiber", async () => {
		let inCallback;
		await Fiber.run(() => {
			Fiber.await(
				new Promise((resolve) =>
					setImmediate(() => {
						inCallback = Fiber.inFiber();
						resolve();
					}),
				),
			);
		});
		assert.equal(inCallback, false);
	});
});

describe("Fiber.stats", () => {
	test("poolSize defaults to 120", () => {
		assert.equal(Fiber.stats().poolSize, 120);
	});

	test("stackSize defaults to 2 MiB", () => {
		assert.equal(Fiber.stats().stackSize, 2 * 1024 * 1024);
	});

	test("has exactly the seven documented fields, all numbers", () => {
		const stats = Fiber.stats();
		assert.deepEqual(Object.keys(stats).sort(), [
			"fibersCreated",
			"live",
			"poolSize",
			"pooled",
			"released",
			"stackSize",
			"switches",
		]);
		for (const [key, value] of Object.entries(stats)) {
			assert.equal(typeof value, "number", key);
		}
	});

	test("live counts suspended fibers", async () => {
		const before = Fiber.stats().live;
		const finish = suspendFibers(5);
		assert.equal(Fiber.stats().live, before + 5);
		await finish();
		assert.equal(Fiber.stats().live, before);
	});

	test("fibersCreated === live + pooled + released, also while fibers are suspended", async () => {
		const check = () => {
			const s = Fiber.stats();
			assert.equal(
				s.fibersCreated,
				s.live + s.pooled + s.released,
				JSON.stringify(s),
			);
		};
		check();
		const finish = suspendFibers(50);
		check();
		await finish();
		check();
	});

	test("finished fibers are reused", async () => {
		const before = Fiber.stats().fibersCreated;
		for (let round = 0; round < 10; round++) {
			await suspendFibers(200)();
		}
		assert.ok(
			Fiber.stats().fibersCreated - before <= 200,
			`created ${Fiber.stats().fibersCreated - before} for 10 rounds of 200`,
		);
	});

	test("switches: one fiber with one await", async () => {
		const before = Fiber.stats().switches;
		await Fiber.run(() => 1);
		observed.equal(Fiber.stats().switches - before, 1, "no await");

		const middle = Fiber.stats().switches;
		await Fiber.run(() => Fiber.await(sleep(1)));
		observed.equal(Fiber.stats().switches - middle, 3, "one await");
	});
});

describe("Fiber.setPoolSize", () => {
	test("finished fibers beyond the pool size are released", async () => {
		try {
			Fiber.setPoolSize(2);
			assert.equal(Fiber.stats().poolSize, 2);

			// More fibers than are pooled now, so that the pool is empty while they run.
			const count = Fiber.stats().pooled + 8;
			const finish = suspendFibers(count);
			assert.equal(Fiber.stats().pooled, 0);
			await finish();

			const stats = Fiber.stats();
			assert.equal(stats.pooled, 2);
			assert.ok(stats.released >= count - 2, JSON.stringify(stats));
			assert.equal(stats.released, stats.fibersCreated - stats.live - 2);

			// Released fibers start again.
			assert.equal(
				await Fiber.run(() => Fiber.await(sleep(1, "again"))),
				"again",
			);
		} finally {
			Fiber.setPoolSize(120);
		}
	});

	test("setPoolSize(-1) and setPoolSize(NaN): RangeError without a code", async () => {
		const error = await expectError(
			function setNegativePoolSize() {
				Fiber.setPoolSize(-1);
			},
			{ code: undefined, name: "RangeError", from: "setNegativePoolSize" },
		);
		observed.equal(error.message, "Fiber.setPoolSize: expects a number >= 0");

		await expectError(
			function setNaNPoolSize() {
				Fiber.setPoolSize(Number.NaN);
			},
			{ code: undefined, name: "RangeError", from: "setNaNPoolSize" },
		);
		assert.equal(Fiber.stats().poolSize, 120, "unchanged");
	});

	test("setPoolSize(2e9) gives poolSize 1e9", () => {
		try {
			Fiber.setPoolSize(2e9);
			assert.equal(Fiber.stats().poolSize, 1e9);
		} finally {
			Fiber.setPoolSize(120);
		}
	});
});
