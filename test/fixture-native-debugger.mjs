// The debugger and the profiler with fibers suspended. Run with and without --always-sparkplug:
// with it, the suspended frames are baseline code, which attaching a debugger discards. Cases:
//   breakpoints  suspend 5 fibers inside work(), then attach the debugger and set a breakpoint in
//                work() (Debugger.enable discards baseline code, the breakpoint switches work()
//                to debug bytecode: both must patch the frames on the suspended stacks); then
//                clear breakpoints and disable while fibers are suspended; and an Error's stack
//                inside a fiber
//   profile      a CPU profile while 50 fibers run and suspend
import { readFileSync } from "node:fs";
import { Session } from "node:inspector";
import { fileURLToPath } from "node:url";
import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

export function work(id, promise) {
	const before = id * 2;
	const got = Fiber.await(promise); // the fibers are suspended here
	const after = before + got; // BREAKPOINT_LINE
	return after;
}

const post = (session, method, params = {}) =>
	new Promise((resolve, reject) =>
		session.post(method, params, (error, result) =>
			error ? reject(error) : resolve(result),
		),
	);

const urlRegex = "fixture-native-debugger\\.mjs$";

if (caseName === "breakpoints") {
	const breakpointLine = readFileSync(fileURLToPath(import.meta.url), "utf8")
		.split("\n")
		.findIndex((line) => line.includes("// BREAKPOINT_LINE"));

	// Warm up, so work() is compiled (baseline code with --always-sparkplug).
	for (let i = 0; i < 3; i++) {
		await Fiber.run(() => work(i, Promise.resolve(1)));
	}

	const fibers = [];
	for (let id = 0; id < 5; id++) {
		fibers.push(Fiber.run(() => work(id, sleep(30, 100))));
	}
	await sleep(5);

	const session = new Session();
	session.connect();
	const pauses = [];
	session.on("Debugger.paused", ({ params }) => {
		const top = params.callFrames[0];
		pauses.push({
			fn: top.functionName,
			line: top.location.lineNumber,
			frames: params.callFrames.map((f) => f.functionName || "(anonymous)"),
		});
		session.post("Debugger.resume");
	});
	await post(session, "Debugger.enable");
	await post(session, "Debugger.setBreakpointByUrl", {
		urlRegex,
		lineNumber: breakpointLine,
	});
	const results = await Promise.all(fibers);
	const pausesAttached = pauses.slice();

	// Remove a breakpoint and disable the debugger while fibers are suspended.
	const more = [];
	for (let id = 0; id < 5; id++) {
		more.push(Fiber.run(() => work(id, sleep(30, 1))));
	}
	await sleep(5);
	const before = pauses.length;
	const { breakpointId } = await post(session, "Debugger.setBreakpointByUrl", {
		urlRegex,
		lineNumber: breakpointLine + 1,
	});
	await post(session, "Debugger.removeBreakpoint", { breakpointId });
	await post(session, "Debugger.disable");
	const resultsAfterDisable = await Promise.all(more);
	session.disconnect();

	const stack = await Fiber.run(() => {
		Fiber.await(sleep(1));
		return new Error("x").stack;
	});

	await report({
		breakpointLine,
		results,
		pauses: pausesAttached,
		resultsAfterDisable,
		strayPauses: pauses.length - before,
		stack,
	});
} else if (caseName === "profile") {
	const session = new Session();
	session.connect();
	await post(session, "Profiler.enable");
	await post(session, "Profiler.setSamplingInterval", { interval: 100 });
	await post(session, "Profiler.start");
	const sums = await Promise.all(
		Array.from({ length: 50 }, () =>
			Fiber.run(() => {
				let s = 0;
				for (let k = 0; k < 20; k++) {
					for (let j = 0; j < 2e4; j++) s += j % 7;
					Fiber.await(sleep(1));
				}
				return s;
			}),
		),
	);
	const { profile } = await post(session, "Profiler.stop");
	session.disconnect();
	await report({
		sums: new Set(sums).size,
		samples: profile.samples.length,
		nodes: profile.nodes.length,
	});
}
