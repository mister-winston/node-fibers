// The environment shuts down while fibers are suspended: the native core ends them with
// TerminateExecution so V8 releases their threads (fibers.cc, Teardown). Cases:
//   main-drain      the event loop drains with fibers suspended on promises that never settle
//   main-exit       process.exit(0) with fibers suspended
//   worker-modes    workers end with fibers suspended: process.exit in the worker,
//                   worker.terminate(), and the worker's event loop draining; 5 rounds each
//   after-await     the same three ways, with the awaiting code optimised: nothing after a
//                   Fiber.await that was ended may run (it would run with `undefined`)
// The main thread reports what it can before the process ends.
import {
	isMainThread,
	parentPort,
	Worker,
	workerData,
} from "node:worker_threads";
import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

const COUNT = 20;

function suspendForever() {
	for (let i = 0; i < COUNT; i++) {
		Fiber.run(() => {
			const held = new Array(100).fill(i);
			Fiber.await(new Promise(() => {}));
			return held;
		});
	}
}

/** Starts a worker of this file and resolves with its first message and its exit code. */
async function runWorker(data, afterMessage) {
	const worker = new Worker(new URL(import.meta.url), {
		argv: [caseName],
		workerData: data,
	});
	const exited = new Promise((resolve) => worker.once("exit", resolve));
	const message = await new Promise((resolve, reject) => {
		worker.once("message", resolve);
		worker.once("error", reject);
	});
	await afterMessage?.(worker);
	return { message, code: await exited };
}

if (!isMainThread && workerData.role === "after-await") {
	// after[0] counts the fibers that ran on after their last Fiber.await.
	const after = new Int32Array(workerData.shared);
	const never = new Promise(() => {});

	function work(promise) {
		const value = Fiber.await(promise);
		if (promise === never) {
			// No function call and no loop here: V8 handles a termination request only at those.
			after[0] = after[0] + 1;
		}
		return value;
	}

	// Until work() and the Fiber.await in it are optimised code.
	const sum = await Fiber.run(() => {
		let total = 0;
		for (let i = 0; i < 200_000; i++) {
			total += work(i % 1000 === 0 ? sleep(0, 1) : 1);
		}
		return total;
	});

	for (let i = 0; i < COUNT; i++) {
		Fiber.run(() => work(never));
	}

	parentPort.postMessage({ sum, live: Fiber.stats().live });
	if (workerData.mode === "exit") process.exit(0);
	if (workerData.mode === "terminate") setInterval(() => {}, 1000);
} else if (!isMainThread) {
	const done = await Promise.all(
		Array.from({ length: 50 }, (_, i) =>
			Fiber.run(() => {
				Fiber.await(sleep(1));
				return i;
			}),
		),
	);
	suspendForever();
	parentPort.postMessage({
		sum: done.reduce((a, b) => a + b, 0),
		live: Fiber.stats().live,
	});
	if (workerData.mode === "exit") process.exit(0);
} else if (caseName === "main-drain") {
	suspendForever();
	// Some switching after they suspended, so the teardown has to work with a used pool.
	await Fiber.run(() => Fiber.await(sleep(1, 1)));
	await report({ live: Fiber.stats().live });
} else if (caseName === "main-exit") {
	suspendForever();
	await Fiber.run(() => Fiber.await(sleep(1, 1)));
	await report({ live: Fiber.stats().live });
	process.exit(0);
} else if (caseName === "worker-modes") {
	const results = [];
	for (const mode of ["exit", "terminate", "natural"]) {
		for (let round = 0; round < 5; round++) {
			const { message, code } = await runWorker(
				{ role: "worker", mode },
				(worker) => mode === "terminate" && worker.terminate(),
			);
			results.push({ mode, ...message, code });
		}
	}
	await report({ results });
} else if (caseName === "after-await") {
	const results = [];
	for (const mode of ["exit", "terminate", "natural"]) {
		const shared = new SharedArrayBuffer(4);
		const { message, code } = await runWorker(
			{ role: "after-await", mode, shared },
			(worker) => mode === "terminate" && worker.terminate(),
		);
		results.push({
			mode,
			...message,
			code,
			ranOn: new Int32Array(shared)[0],
		});
	}
	await report({ results });
}
