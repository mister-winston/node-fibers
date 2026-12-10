// Many suspended fibers under GC. Run with --expose-gc. Cases:
//   parked-gc      200 fibers hold objects reachable only from their suspended stacks, while
//                  major and minor GCs run
//   ten-thousand   10,000 fibers suspended at once, major and minor GC, then all resumed
//   marking        10,000 fibers x 3 switches with allocation (incremental marking runs while
//                  they switch)
//   churn          50 fibers x 200 awaits with allocation and a GC every 50 awaits
import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

if (caseName === "parked-gc") {
	const N = 200;
	const fibers = Array.from({ length: N }, (_, i) =>
		Fiber.run(() => {
			const local = {
				i,
				arr: new Array(100).fill(i),
				s: "x".repeat(i % 50) + i,
			};
			Fiber.await(sleep(5));
			globalThis.gc();
			Fiber.await(sleep(5));
			return (
				local.arr.reduce((a, b) => a + b, 0) === i * 100 &&
				local.s.endsWith(String(i))
			);
		}),
	);
	for (let k = 0; k < 5; k++) {
		await sleep(2);
		globalThis.gc();
		globalThis.gc({ type: "minor" });
	}
	const results = await Promise.all(fibers);
	await report({
		good: results.filter(Boolean).length,
		live: Fiber.stats().live,
	});
} else if (caseName === "ten-thousand") {
	const N = 10_000;
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const fibers = Array.from({ length: N }, (_, i) =>
		Fiber.run(() => {
			const held = { i };
			return Fiber.await(gate) + held.i * 2;
		}),
	);
	const liveSuspended = Fiber.stats().live;
	globalThis.gc();
	globalThis.gc({ type: "minor" });
	await sleep(1);
	globalThis.gc({ type: "minor" });
	globalThis.gc();
	release(1);
	const results = await Promise.all(fibers);
	await report({
		liveSuspended,
		good: results.filter((v, i) => v === i * 2 + 1).length,
		stats: Fiber.stats(),
	});
} else if (caseName === "marking") {
	const N = 10_000;
	const fibers = Array.from({ length: N }, (_, i) =>
		Fiber.run(() => {
			const o = { i, a: new Array(20).fill(i) };
			for (let k = 0; k < 3; k++) {
				Fiber.await(sleep(k));
				globalThis.junk = new Array(200).fill(o);
			}
			return o.a[19] === i;
		}),
	);
	const results = await Promise.all(fibers);
	await report({ good: results.filter(Boolean).length });
} else if (caseName === "churn") {
	let sum = 0;
	await Promise.all(
		Array.from({ length: 50 }, () =>
			Fiber.run(() => {
				for (let i = 0; i < 200; i++) {
					// Not `sum += Fiber.await(...)`: that reads `sum` before suspending.
					const value = Fiber.await(Promise.resolve(1));
					sum += value;
					globalThis.junk = new Array(50).fill({ i });
					if (i % 50 === 0) globalThis.gc();
				}
			}),
		),
	);
	await report({ sum });
}
