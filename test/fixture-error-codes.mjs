// Cases for error-codes.test.mjs that need their own process.
import { readFileSync } from "node:fs";
import { caseName, errorReport, report, waitForContinue } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

const vmSize = () =>
	Number(
		/^VmSize:\s+(\d+) kB/m.exec(readFileSync("/proc/self/status", "utf8"))[1],
	) * 1024;

switch (caseName) {
	case "stack-alloc": {
		// The test limits this process's address space (prlimit --as) to its current size plus
		// 64 MiB, then lets it continue: fibers are started until Fiber.run rejects.
		await Fiber.run(() => 1);
		await report({ ready: true, vmSize: vmSize() });
		await waitForContinue();

		let release;
		const gate = new Promise((resolve) => {
			release = resolve;
		});
		const running = [];
		let failure;

		function startOne() {
			return Fiber.run(() => Fiber.await(gate));
		}

		for (let i = 0; i < 10_000 && failure === undefined; i++) {
			const started = startOne();
			started.catch((error) => {
				failure = error;
			});
			await new Promise(setImmediate);
			if (failure === undefined) running.push(started);
		}

		await report({ ...errorReport(failure), startedBefore: running.length });
		release();
		await Promise.all(running);
		await report({
			afterwards: await Fiber.run(() => Fiber.await(Promise.resolve(42))),
		});
		break;
	}

	default:
		throw new Error(`unknown case ${caseName}`);
}
