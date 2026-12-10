// Fixture for native-cped-gc.test.mjs (run with --expose-gc).
//
// CpedGcGuard (native/fibers.cc): with AsyncLocalStorage active, AsyncContextFrame keeps a young
// object in the isolate-wide "continuation preserved embedder data" slot, and V8 visits that
// slot once per archived thread (each suspended fiber is one). Without the guard a scavenge then
// copies the object twice and the store is lost or the process crashes.

import { AsyncLocalStorage } from "node:async_hooks";
import { report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

const ROUNDS = Number(process.argv[3] ?? 10);
const FIBERS = 200;
const als = new AsyncLocalStorage();
let wrong = 0;

for (let round = 0; round < ROUNDS; round++) {
	als.enterWith({ round });
	const minorGcs = setInterval(() => globalThis.gc({ type: "minor" }), 1);
	const results = await Promise.all(
		Array.from({ length: FIBERS }, (_, i) =>
			als.run({ i }, () =>
				Fiber.run(() => {
					const before = als.getStore().i;
					const young = new Array(500).fill(i);
					Fiber.await(sleep(1));
					globalThis.gc({ type: "minor" });
					Fiber.await(sleep(1));
					return before === i && als.getStore().i === i && young[499] === i;
				}),
			),
		),
	);
	clearInterval(minorGcs);
	wrong += results.filter((ok) => !ok).length;
	if (als.getStore()?.round !== round) wrong++;
	globalThis.gc();
}

await report({ rounds: ROUNDS, fibersPerRound: FIBERS, wrongStores: wrong });
