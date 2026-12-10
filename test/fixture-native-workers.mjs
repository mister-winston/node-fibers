// Fibers in worker threads. Cases:
//   als-sequential  4 workers one after another, each running 200 fibers x 5 rounds under
//                   AsyncLocalStorage. V8 often gives a new worker the isolate address of a
//                   disposed one; the per-thread state (CpedGcGuard) must still be set up.
//   parallel        4 workers at once, each with its own fibers, while the main thread runs
//                   fibers too: stats() and the refused-await handler are per thread.
//   main-after      after workers with fibers have ended, fibers on the main thread still work.
//   pool-size       the main thread sets poolSize 33 and starts a worker, which reports the size
//                   it started with, sets 7, runs fibers beyond it, and starts a nested worker
//                   that reports the size it started with. Then the main thread's poolSize and
//                   released count (README: each thread has its own pool size, and a worker
//                   starts with the value of the thread that created it).
import { AsyncLocalStorage } from "node:async_hooks";
import {
	isMainThread,
	parentPort,
	Worker,
	workerData,
} from "node:worker_threads";
import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

function startWorker(data = {}) {
	const worker = new Worker(new URL(import.meta.url), {
		argv: [caseName],
		workerData: { role: "worker", ...data },
	});
	const messages = [];
	worker.on("message", (message) => messages.push(message));
	return new Promise((resolve, reject) => {
		worker.once("error", reject);
		worker.once("exit", (code) => resolve({ code, messages }));
	});
}

async function fibersWithAls(rounds, count) {
	const als = new AsyncLocalStorage();
	let good = 0;
	for (let round = 0; round < rounds; round++) {
		als.enterWith({ round });
		const out = await Promise.all(
			Array.from({ length: count }, (_, i) =>
				als.run({ i }, () =>
					Fiber.run(() => {
						const array = new Array(500).fill(i);
						Fiber.await(sleep(1));
						return als.getStore().i === i && array[499] === i;
					}),
				),
			),
		);
		good += out.filter(Boolean).length;
	}
	return good;
}

if (!isMainThread) {
	if (caseName === "als-sequential") {
		parentPort.postMessage({ good: await fibersWithAls(5, 200) });
	} else if (caseName === "parallel") {
		const { index } = workerData;
		const seen = [];
		Fiber.setRefusedAwaitHandler((reason) => seen.push(reason.message));
		// Suspend `index + 1` fibers and report stats while they are suspended.
		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const fibers = Array.from({ length: index + 1 }, (_, i) =>
			Fiber.run(() => Fiber.await(gate) + i),
		);
		const liveWhileSuspended = Fiber.stats().live;
		// A refused await in this worker goes to this worker's handler.
		try {
			Fiber.await(
				new Promise((_, reject) =>
					setTimeout(() => reject(new Error(`worker ${index}`)), 5),
				),
			);
		} catch {}
		await sleep(20);
		release(index * 10);
		const results = await Promise.all(fibers);
		parentPort.postMessage({
			index,
			liveWhileSuspended,
			results,
			seen,
			liveAfter: Fiber.stats().live,
		});
	} else if (caseName === "main-after") {
		const { mode } = workerData;
		const done = await Promise.all(
			Array.from({ length: 50 }, (_, i) =>
				Fiber.run(() => {
					Fiber.await(sleep(1));
					return i;
				}),
			),
		);
		for (let i = 0; i < 10; i++) {
			Fiber.run(() => Fiber.await(new Promise(() => {})));
		}
		parentPort.postMessage({ sum: done.reduce((a, b) => a + b, 0) });
		if (mode === "exit") process.exit(0);
	} else if (caseName === "pool-size") {
		const inherited = Fiber.stats().poolSize;
		if (workerData.nested) {
			parentPort.postMessage({ inherited });
		} else {
			Fiber.setPoolSize(7);
			// 20 fibers at once: 7 keep their stack, 13 release it, on this thread only.
			await Promise.all(
				Array.from({ length: 20 }, () =>
					Fiber.run(() => Fiber.await(sleep(1))),
				),
			);
			const { pooled, released } = Fiber.stats();
			const nested = await startWorker({ nested: true });
			parentPort.postMessage({
				inherited,
				pooled,
				released,
				nestedInherited: nested.messages[0]?.inherited,
			});
		}
	}
} else if (caseName === "pool-size") {
	Fiber.setPoolSize(33);
	const { code, messages } = await startWorker();
	const { poolSize, released } = Fiber.stats();
	await report({ code, worker: messages[0], main: { poolSize, released } });
} else if (caseName === "als-sequential") {
	const exits = [];
	const good = [];
	for (let n = 0; n < 4; n++) {
		const { code, messages } = await startWorker();
		exits.push(code);
		good.push(messages[0]?.good);
	}
	await report({ exits, good });
} else if (caseName === "parallel") {
	const seen = [];
	Fiber.setRefusedAwaitHandler((reason) => seen.push(reason.message));
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const mainFibers = Array.from({ length: 7 }, () =>
		Fiber.run(() => Fiber.await(gate)),
	);
	const workers = await Promise.all(
		[0, 1, 2, 3].map((index) => startWorker({ index })),
	);
	const liveMain = Fiber.stats().live;
	release("main");
	const mainResults = await Promise.all(mainFibers);
	await report({
		exits: workers.map((w) => w.code),
		workers: workers.map((w) => w.messages[0]),
		liveMain,
		mainResults,
		mainSeen: seen,
	});
} else if (caseName === "main-after") {
	const sums = [];
	for (const mode of ["exit", "terminate", "natural"]) {
		for (let round = 0; round < 3; round++) {
			const worker = new Worker(new URL(import.meta.url), {
				argv: [caseName],
				workerData: { role: "worker", mode },
			});
			const exited = new Promise((resolve) => worker.once("exit", resolve));
			const message = await new Promise((resolve, reject) => {
				worker.once("message", resolve);
				worker.once("error", reject);
			});
			if (mode === "terminate") await worker.terminate();
			await exited;
			sums.push(message.sum);
		}
	}
	const value = await Fiber.run(() => Fiber.await(sleep(1, "main ok")));
	await report({ sums, value, live: Fiber.stats().live });
}
