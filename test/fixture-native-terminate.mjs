// Fixture for native-terminate.test.mjs. Cases:
//   workers  worker.terminate() while a worker's fiber runs (also one that tries to catch the
//            termination), and process.exit(7) inside a worker's fiber
//   vm       a vm timeout that fires inside a fiber
//   exit     process.exit() inside a fiber of the main thread
//
// TerminateExecution inside a fiber must reach the code that waits for the fiber, which is the
// rest of the same logical stack (native/fibers.cc, tl_terminate_pending).

import vm from "node:vm";
import {
	isMainThread,
	parentPort,
	Worker,
	workerData,
} from "node:worker_threads";
import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

if (!isMainThread && workerData?.role === "worker") {
	const { mode } = workerData;
	setTimeout(() => {
		parentPort.postMessage("ready");
		if (mode === "terminate") {
			Fiber.run(() => {
				for (;;) {}
			});
		} else if (mode === "terminate-caught") {
			// The fiber must not be able to catch the termination and go on.
			Fiber.run(() => {
				for (;;) {
					try {
						(() => {
							for (;;) {}
						})();
					} catch {}
				}
			});
		} else {
			Fiber.run(() => {
				process.exit(7);
			});
		}
		for (;;) {} // the root must not get here and stay here
	}, 1);
} else if (caseName === "workers") {
	const exits = {};
	for (const mode of ["terminate", "terminate-caught", "exit"]) {
		const worker = new Worker(new URL(import.meta.url), {
			argv: [caseName],
			workerData: { role: "worker", mode },
		});
		const exited = new Promise((resolve) => worker.once("exit", resolve));
		await new Promise((resolve, reject) => {
			worker.once("message", resolve);
			worker.once("error", reject);
		});
		if (mode !== "exit") {
			await sleep(20);
			worker.terminate();
		}
		exits[mode] = await Promise.race([
			exited,
			new Promise((resolve) => setTimeout(resolve, 10_000, "stuck").unref()),
		]);
		if (exits[mode] === "stuck") {
			// A worker that did not stop spins forever and keeps the process alive.
			await report({ exits });
			process.exit(1);
		}
	}
	const after = await Fiber.run(() => Fiber.await(sleep(1, "ok")));
	await report({ exits, after });
} else if (caseName === "vm") {
	// A vm timeout that ends a fiber also ends the script that started the fiber.
	let outerCode;
	const started = Date.now();
	try {
		vm.runInNewContext(
			"start(); for (;;) {}",
			{
				start: () =>
					Fiber.run(() => {
						for (;;) {}
					}),
			},
			{ timeout: 50 },
		);
	} catch (error) {
		outerCode = error.code;
	}
	const outerMs = Date.now() - started;

	// A vm timeout inside a fiber throws in that fiber only.
	const innerCode = await Fiber.run(() =>
		vm.runInNewContext("for (;;) {}", {}, { timeout: 50 }),
	).catch((error) => error.code);

	const after = await Fiber.run(() => Fiber.await(sleep(1, "ok")));
	await report({ outerCode, outerFast: outerMs < 5000, innerCode, after });
} else if (caseName === "exit") {
	await report({ before: true });
	await Fiber.run(() => {
		Fiber.await(sleep(1));
		process.exit(0);
	});
	await report({ afterExit: true }); // must not happen
} else {
	throw new Error(`unknown case ${caseName}`);
}
