// Fixture for native-interrupts.test.mjs (run with --expose-gc).
//
// A worker drives the main thread through the inspector (Session#connectToMainThread). Node
// delivers those messages as V8 interrupts, and Runtime.evaluate runs JS inside the interrupt.
// Meanwhile fibers on the main thread run a slow backtracking regexp, which polls the stack
// guard while it matches. The probe JS allocates and runs a GC while the regexp is on the fiber
// stack.

import {
	isMainThread,
	parentPort,
	Worker,
	workerData,
} from "node:worker_threads";
import { caseName, report, sleep } from "./report.mjs";

if (!isMainThread && workerData?.role === "worker") {
	const { Session } = await import("node:inspector");
	const session = new Session();
	session.connectToMainThread();
	let stop = false;
	let sent = 0;
	const errors = [];
	parentPort.on("message", () => {
		stop = true;
	});
	(function tick() {
		if (stop) {
			parentPort.postMessage({ sent, errors });
			session.disconnect();
			parentPort.close();
			return;
		}
		sent++;
		session.post(
			"Runtime.evaluate",
			{ expression: "globalThis.__probe()" },
			(error) => {
				if (error) errors.push(error.message);
				setTimeout(tick, 1);
			},
		);
	})();
} else {
	const { Fiber } = await import("../dist/index.js");

	const probes = [];
	globalThis.__inRegex = false;
	globalThis.__probe = () => {
		// Allocate and collect while the regexp is on the fiber stack.
		const junk = Array.from({ length: 2e4 }, (_, i) => ({ i }));
		globalThis.gc();
		if (junk.length !== 2e4) throw new Error("unreachable");
		probes.push({ inRegex: globalThis.__inRegex, inFiber: Fiber.inFiber() });
		return probes.length;
	};

	const worker = new Worker(new URL(import.meta.url), {
		argv: [caseName ?? "interrupts"],
		workerData: { role: "worker" },
	});

	const re = /^(a+)+$/;
	const subject = `${"a".repeat(22)}b`;
	function slowMatch() {
		globalThis.__inRegex = true;
		try {
			return re.test(subject); // exponential backtracking, always false
		} finally {
			globalThis.__inRegex = false;
		}
	}

	await sleep(50); // let the worker connect
	const results = await Promise.all(
		Array.from({ length: 4 }, () =>
			Fiber.run(() => {
				const out = [];
				for (let i = 0; i < 5; i++) {
					out.push(slowMatch());
					out.push(/^(a+)+$/.test("a".repeat(20))); // always true
					Fiber.await(sleep(1));
				}
				return out;
			}),
		),
	);

	// Listen for "exit" before stopping: Node emits it in the same tick as the worker's last
	// message when both arrive together, before code after `await done` would run.
	const exited = new Promise((resolve) => worker.once("exit", resolve));
	const done = new Promise((resolve) => worker.once("message", resolve));
	worker.postMessage("stop");
	const { errors } = await done;
	await exited;

	const flat = results.flat();
	await report({
		resultsCorrect: flat.every((v, i) => v === (i % 2 === 1)),
		probesMidRegexInFiber: probes.filter((p) => p.inRegex && p.inFiber).length,
		inspectorErrors: errors,
	});
}
