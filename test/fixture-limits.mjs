// Cases for limits.test.mjs: the process ends while fibers are suspended, and JSPI is gone once
// the package is loaded.
import vm from "node:vm";
import { caseName, report } from "./report.mjs";

const jspiSource = `({
	promising: typeof WebAssembly.promising,
	Suspending: typeof WebAssembly.Suspending,
	inWebAssembly: "promising" in WebAssembly || "Suspending" in WebAssembly,
})`;
const jspi = () => vm.runInThisContext(jspiSource);
const jspiBeforeLoad = jspi();

// Case jspi-early-contexts: vm contexts made before the package loads, each with a function its
// own code defined then, which reads that context's WebAssembly when it is called. Each context
// is handed to one vm function after loading, which must remove JSPI from it.
const earlyContexts =
	caseName === "jspi-early-contexts"
		? Object.fromEntries(
				[
					"compileFunction",
					"sourceTextModule",
					"syntheticModule",
					"evaluate",
					"crash",
				].map((name) => {
					const context = vm.createContext();
					vm.runInContext(`globalThis.jspi = () => (${jspiSource})`, context);
					return [name, context];
				}),
			)
		: undefined;
// A reference to the class taken before loading: only Module#evaluate sees its modules.
const EarlySourceTextModule = vm.SourceTextModule;

const { Fiber } = await import("../dist/index.js");

switch (caseName) {
	case "never-settles": {
		// Needs --expose-gc.
		let held = { big: new Array(1000).fill(1) };
		const ref = new WeakRef(held);
		const liveBefore = Fiber.stats().live;
		Fiber.run(() => {
			const mine = held;
			Fiber.await(new Promise(() => {}));
			return mine;
		});
		held = null;
		await globalThis.gc({ type: "major", execution: "async" });
		await new Promise(setImmediate);
		await globalThis.gc({ type: "major", execution: "async" });
		await report({
			live: Fiber.stats().live - liveBefore,
			stillReachable: ref.deref() !== undefined,
		});
		// Then the event loop drains with the fiber still suspended.
		break;
	}

	case "exit-suspended": {
		// argv[3]: how the process ends: "drain" (event loop empties), "exit" (process.exit(3)),
		// "throw" (an uncaught exception).
		const how = process.argv[3];
		let finallyRan = 0;
		for (let i = 0; i < 20; i++) {
			Fiber.run(() => {
				try {
					Fiber.await(new Promise(() => {}));
				} finally {
					finallyRan++;
				}
			});
		}
		await Fiber.run(() => Fiber.await(Promise.resolve(1)));
		process.on("exit", () => {
			// Synchronous: IPC can't be awaited here.
			console.log(
				`RESULT ${JSON.stringify({ finallyRan, live: Fiber.stats().live })}`,
			);
		});
		if (how === "exit") process.exit(3);
		if (how === "throw") {
			setTimeout(() => {
				throw new Error("boom");
			}, 1);
		}
		break;
	}

	case "no-jspi": {
		// A module without JSPI: imports m.g: () -> i32, exports h() which returns g().
		const wasmBytes = new Uint8Array([
			0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 2, 7, 1, 1, 109, 1,
			103, 0, 0, 3, 2, 1, 0, 7, 5, 1, 1, 104, 0, 1, 10, 6, 1, 4, 0, 16, 0, 11,
		]);
		const { h } = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {
			m: { g: () => 41 },
		}).exports;
		await report({
			before: jspiBeforeLoad,
			after: jspi(),
			inVm: {
				createContext: vm.runInContext(jspiSource, vm.createContext()),
				runInNewContext: vm.runInNewContext(jspiSource),
				scriptRunInNewContext: new vm.Script(jspiSource).runInNewContext(),
				compileFunction: vm.compileFunction(`return ${jspiSource}`, [], {
					parsingContext: vm.createContext(),
				})(),
			},
			plainWasm: await Fiber.run(() => {
				const first = h();
				Fiber.await(Promise.resolve());
				return first + h() - 40;
			}),
		});
		break;
	}

	case "jspi-early-contexts": {
		// Needs --experimental-vm-modules.
		const early = earlyContexts;
		vm.compileFunction("return 1", [], {
			parsingContext: early.compileFunction,
		});
		new vm.SourceTextModule("", { context: early.sourceTextModule });
		new vm.SyntheticModule([], () => {}, { context: early.syntheticModule });
		const module = new EarlySourceTextModule(
			`export const jspi = (${jspiSource});`,
			{ context: early.evaluate },
		);
		await module.link(() => {
			throw new Error("no imports");
		});
		await module.evaluate();

		// The crash this guards against: two fibers waiting inside WebAssembly.promising calls of
		// a context made before loading abort the process (Coroutine::finish, coroutine.cc).
		const WA = vm.compileFunction("return WebAssembly", [], {
			parsingContext: early.crash,
		})();
		let crash = "no JSPI";
		if (typeof WA.promising === "function") {
			// Imports m.g: () -> i32, exports h() which returns g().
			const wasmBytes = new Uint8Array([
				0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 127, 2, 7, 1, 1, 109, 1,
				103, 0, 0, 3, 2, 1, 0, 7, 5, 1, 1, 104, 0, 1, 10, 6, 1, 4, 0, 16, 0, 11,
			]);
			const { h } = new WA.Instance(new WA.Module(wasmBytes), {
				m: {
					g: () =>
						Fiber.await(new Promise((resolve) => setTimeout(resolve, 10, 7))),
				},
			}).exports;
			const run = WA.promising(h);
			crash = await Promise.all([
				Fiber.run(() => Fiber.await(run())),
				Fiber.run(() => Fiber.await(run())),
			]);
		}

		await report({
			compileFunction: early.compileFunction.jspi(),
			sourceTextModule: early.sourceTextModule.jspi(),
			syntheticModule: early.syntheticModule.jspi(),
			evaluate: module.namespace.jspi,
			crash,
		});
		break;
	}

	default:
		throw new Error(`unknown case ${caseName}`);
}
