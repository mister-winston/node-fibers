// Fixture for node-apis.test.mjs. Cases:
//   worker       fibers inside a worker thread
//   worker-exit  process.exit() in a worker while its fibers are suspended

import {
	isMainThread,
	parentPort,
	Worker,
	workerData,
} from "node:worker_threads";
import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

async function inWorker() {
	const done = await Promise.all(
		Array.from({ length: 50 }, (_, i) =>
			Fiber.run(() => {
				Fiber.await(sleep(1));
				return Fiber.inFiber() ? i : -1000;
			}),
		),
	);
	const sum = done.reduce((a, b) => a + b, 0);

	if (caseName === "worker-exit") {
		// Left suspended forever, then the worker exits.
		for (let i = 0; i < 10; i++) {
			Fiber.run(() => Fiber.await(new Promise(() => {})));
		}
		parentPort.postMessage({ sum });
		process.exit(0);
	}

	const inFiber = await Fiber.run(() => {
		Fiber.await(sleep(1));
		return Fiber.inFiber();
	});
	parentPort.postMessage({ sum, inFiber, liveAfter: Fiber.stats().live });
}

function startWorker() {
	const worker = new Worker(new URL(import.meta.url), {
		argv: [caseName],
		workerData: { role: "worker" },
	});
	const message = new Promise((resolve, reject) => {
		worker.once("message", resolve);
		worker.once("error", reject);
	});
	const exited = new Promise((resolve) => worker.once("exit", resolve));
	return { message, exited };
}

if (!isMainThread && workerData?.role === "worker") {
	await inWorker();
} else if (caseName === "worker") {
	const { message, exited } = startWorker();
	const result = await message;
	await exited;
	const mainAfter = await Fiber.run(() =>
		Fiber.await(Promise.resolve("main ok")),
	);
	await report({ ...result, mainAfter });
} else if (caseName === "worker-exit") {
	const codes = [];
	const sums = [];
	for (let round = 0; round < 3; round++) {
		const { message, exited } = startWorker();
		sums.push((await message).sum);
		codes.push(await exited);
	}
	const mainAfter = await Fiber.run(() =>
		Fiber.await(Promise.resolve("main ok")),
	);
	await report({ codes, sums, mainAfter });
} else {
	throw new Error(`unknown case ${caseName}`);
}
