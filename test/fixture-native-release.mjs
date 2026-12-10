// Finished fibers beyond the pool size release their stack's pages but keep the stack's address
// and their V8 thread data (thread ids are reused). Cases:
//   reuse-released  poolSize 0: a fiber on a reused released stack recurses as deep as on a
//                   fresh one (V8's stored stack limit still fits the stack)
//   rounds          poolSize 0: 20 rounds of 50 fibers create at most 50 coroutines
//   ids             default pool: 20 rounds of 500 fibers create at most 1000 coroutines
//   profile         poolSize 0: a CPU profile started inside a fiber whose stack is then
//                   released keeps sampling while other fibers reuse that coroutine
import inspector from "node:inspector/promises";
import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

function depth() {
	let d = 0;
	const f = () => {
		d++;
		f();
	};
	try {
		f();
	} catch {}
	return d;
}

if (caseName === "reuse-released") {
	Fiber.setPoolSize(0);
	const fresh = await Fiber.run(depth);
	const first = Fiber.stats();
	const reused = await Fiber.run(depth);
	const second = Fiber.stats();
	await report({ fresh, reused, first, second });
} else if (caseName === "rounds") {
	Fiber.setPoolSize(0);
	const before = Fiber.stats().fibersCreated;
	for (let round = 0; round < 20; round++) {
		await Promise.all(
			Array.from({ length: 50 }, (_, i) =>
				Fiber.run(() => Fiber.await(sleep(1, i))),
			),
		);
	}
	const stats = Fiber.stats();
	await report({ created: stats.fibersCreated - before, stats });
} else if (caseName === "ids") {
	for (let round = 0; round < 20; round++) {
		await Promise.all(
			Array.from({ length: 500 }, () => Fiber.run(() => Fiber.await(sleep(1)))),
		);
	}
	await report({ stats: Fiber.stats() });
} else if (caseName === "profile") {
	Fiber.setPoolSize(0);
	const session = new inspector.Session();
	session.connect();
	await session.post("Profiler.enable");
	await Fiber.run(() => {
		Fiber.await(session.post("Profiler.start"));
		return 1;
	});
	const afterStart = Fiber.stats();
	for (let i = 0; i < 10; i++) {
		await Fiber.run(() => {
			let x = 0;
			const t = Date.now();
			while (Date.now() - t < 30) x += Math.sqrt(t);
			return x;
		});
	}
	const { profile } = await session.post("Profiler.stop");
	session.disconnect();
	await report({
		released: afterStart.released,
		samples: profile.samples.length,
		nodes: profile.nodes.length,
	});
}
