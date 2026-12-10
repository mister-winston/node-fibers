// Cases for stack-size.test.mjs. Each runs in its own process: the stack size is process-wide
// and locked by the first fiber.
import { isMainThread, Worker, workerData } from "node:worker_threads";
import { caseName, errorReport, report } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

const MiB = 1024 * 1024;

/** How deep plain JS recursion gets before the RangeError. */
function depth() {
	let d = 0;
	function f() {
		d++;
		f();
	}
	try {
		f();
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
	}
	return d;
}

function setTooSmall() {
	Fiber.setStackSize(2 * MiB - 1);
}

function setTooLarge(bytes) {
	Fiber.setStackSize(bytes);
}

function setAfterRun() {
	Fiber.setStackSize(4 * MiB);
}

if (!isMainThread && workerData?.role === "worker") {
	// locked-by-worker: a fiber started in a worker locks the stack size of the whole process.
	await Fiber.run(() => Fiber.await(Promise.resolve(1)));
} else {
	switch (caseName) {
		case "default-depth": {
			await report({ root: depth(), fiber: await Fiber.run(depth) });
			break;
		}

		case "min": {
			Fiber.setStackSize(2 * MiB);
			await report({ fiber: await Fiber.run(depth) });
			break;
		}

		case "bigger": {
			Fiber.setStackSize(4 * MiB);
			await report({
				fiber: await Fiber.run(depth),
				stackSize: Fiber.stats().stackSize,
			});
			break;
		}

		case "too-small": {
			try {
				setTooSmall();
				await report({ error: undefined });
			} catch (error) {
				await report(errorReport(error));
			}
			// Still settable afterwards: the failed call didn't lock anything.
			Fiber.setStackSize(3 * MiB);
			await report({
				fiber: await Fiber.run(depth),
				stackSize: Fiber.stats().stackSize,
			});
			break;
		}

		case "too-large": {
			for (const bytes of [1024 * MiB + 1, 2 ** 50, Number.POSITIVE_INFINITY]) {
				try {
					setTooLarge(bytes);
					await report({ error: undefined });
				} catch (error) {
					await report(errorReport(error));
				}
			}
			// The maximum itself is accepted, and the size can still be set afterwards.
			Fiber.setStackSize(1024 * MiB);
			Fiber.setStackSize(3 * MiB);
			await report({ fiber: await Fiber.run(depth) });
			break;
		}

		case "locked": {
			await Fiber.run(() => 1);
			try {
				setAfterRun();
				await report({ error: undefined });
			} catch (error) {
				await report({
					...errorReport(error),
					stackSize: Fiber.stats().stackSize,
				});
			}
			break;
		}

		case "locked-by-worker": {
			const worker = new Worker(new URL(import.meta.url), {
				argv: [caseName],
				workerData: { role: "worker" },
			});
			await new Promise((resolve, reject) => {
				worker.on("exit", resolve);
				worker.on("error", reject);
			});
			try {
				setAfterRun();
				await report({ error: undefined });
			} catch (error) {
				await report(errorReport(error));
			}
			break;
		}

		case "deep-recursion": {
			// Unbounded recursion in a fiber: a RangeError, never a crash. Also C++ that needs stack
			// right at the JS limit (a RegExp compile, node-fibers' stack-overflow2.js): it throws
			// or works, and doesn't run into the guard region.
			const caught = await Fiber.run(() => {
				function forever() {
					return forever() + 1;
				}
				try {
					forever();
					return null;
				} catch (error) {
					return { name: error.name, message: error.message };
				}
			});
			await Fiber.run(() => {
				const max = depth();
				function waste(n) {
					return n ? waste(n - 1) : new RegExp("a".repeat(1024), "g");
				}
				for (let n = max; n > max - 200; n--) {
					try {
						waste(n);
					} catch {}
				}
			});
			await report({ caught });
			break;
		}

		default:
			throw new Error(`unknown case ${caseName}`);
	}
}
