// Fixture for native-deopt.test.mjs (run with --allow-natives-syntax).
//
// Optimises a function, suspends fibers inside it, deoptimises it while they are suspended
// (their optimised frames are on fiber stacks, not the main one), then resumes them.

import { report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

const prepare = new Function("f", "%PrepareFunctionForOptimization(f)");
const optimizeMaglev = new Function("f", "%OptimizeMaglevOnNextCall(f)");
const optimizeTurbofan = new Function("f", "%OptimizeFunctionOnNextCall(f)");
const deoptimize = new Function("f", "%DeoptimizeFunction(f)");

async function round(optimize) {
	function work(o, promise) {
		const a = o.x + 1;
		const b = Fiber.await(promise); // suspended here, inside optimised code
		return a + b + o.x;
	}

	prepare(work);
	await Fiber.run(() => work({ x: 1 }, Promise.resolve(1)));
	await Fiber.run(() => work({ x: 1 }, Promise.resolve(1)));
	optimize(work);

	const pending = Array.from({ length: 20 }, (_, i) =>
		Fiber.run(() => work({ x: i }, sleep(20, 100))),
	);
	await sleep(5);
	deoptimize(work); // every activation is on a suspended fiber's stack
	const results = await Promise.all(pending);
	return results.every((r, i) => r === i + 1 + 100 + i);
}

const maglev = await round(optimizeMaglev);
const turbofan = await round(optimizeTurbofan);

await report({ maglev, turbofan });
