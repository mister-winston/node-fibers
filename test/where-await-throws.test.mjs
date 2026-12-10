// README: "Where Fiber.await throws". One describe per row of the table: the refusal (code,
// class, where the stack starts) and what still works.
import "./helpers.mjs";
import assert from "node:assert/strict";
import {
	AsyncResource,
	createHook,
	executionAsyncId,
	triggerAsyncId,
} from "node:async_hooks";
import { EventEmitterAsyncResource } from "node:events";
import { writeFileSync } from "node:fs";
import inspector from "node:inspector";
import inspectorPromises from "node:inspector/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, test } from "node:test";
import vm from "node:vm";
import {
	assertCleanExit,
	expectError,
	expectReported,
	Fiber,
	observed,
	runChild,
	sleep,
	tmpDir,
} from "./helpers.mjs";

const park = (ms, value) => Fiber.await(sleep(ms, value));

/** Resolves with the value or with the error's code. */
const codeOf = (promise) =>
	promise.then(
		(value) => ({ value }),
		(error) => ({ code: error?.code, error }),
	);

/** Runs `fn` in a timer callback (a non-zero root async id) and returns its result. */
const inTimer = (fn) =>
	new Promise((resolve, reject) =>
		setTimeout(() => {
			try {
				resolve(fn());
			} catch (error) {
				reject(error);
			}
		}, 1),
	);

describe("inside an AsyncResource scope: ERR_FIBER_AWAIT_IN_ASYNC_SCOPE", () => {
	const CODE = "ERR_FIBER_AWAIT_IN_ASYNC_SCOPE";

	function awaitInScope() {
		return Fiber.await(sleep(20, "x"));
	}

	test("refused in runInAsyncScope", async () => {
		const resource = new AsyncResource("Test");
		let rootUnchanged;
		const promise = await inTimer(() => {
			const before = [executionAsyncId(), triggerAsyncId()].join();
			const p = Fiber.run(() => resource.runInAsyncScope(awaitInScope));
			rootUnchanged = [executionAsyncId(), triggerAsyncId()].join() === before;
			return { p };
		});
		await expectError(promise.p, {
			code: CODE,
			name: "Error",
			from: "awaitInScope",
		});
		observed.equal(
			rootUnchanged,
			true,
			"the root's executionAsyncId is unchanged after Fiber.run returns",
		);
		const unrelated = await Promise.all([
			sleep(5, 1),
			inTimer(() => 2),
			sleep(1, 3),
		]);
		assert.deepEqual(unrelated, [1, 2, 3], "unrelated timers still run");
	});

	test("refused in AsyncResource.bind", async () => {
		const bound = AsyncResource.bind(function awaitInBound() {
			return Fiber.await(sleep(1));
		});
		await expectError(
			inTimer(() => Fiber.run(bound)),
			{ code: CODE, name: "Error", from: "awaitInBound" },
		);
	});

	test("refused in an EventEmitterAsyncResource listener", async () => {
		const emitter = new EventEmitterAsyncResource({ name: "Emitter" });
		emitter.on("go", function awaitInListener() {
			return Fiber.await(sleep(1));
		});
		await expectError(
			Fiber.run(() => emitter.emit("go")),
			{ code: CODE, name: "Error", from: "awaitInListener" },
		);
	});

	test("the refusal is catchable inside the scope; awaiting after the scope ends works", async () => {
		const resource = new AsyncResource("Test");
		const result = await Fiber.run(() => {
			let inside;
			const code = resource.runInAsyncScope(() => {
				inside = executionAsyncId();
				try {
					return park(1);
				} catch (error) {
					return error.code;
				}
			});
			return [code, inside === resource.asyncId(), park(5, "after")];
		});
		assert.deepEqual(result, [CODE, true, "after"]);
	});

	test("nested scopes: the refusal passes through both and both unwind", async () => {
		const outer = new AsyncResource("Outer");
		const inner = new AsyncResource("Inner");
		const result = await Fiber.run(() => {
			let code;
			try {
				outer.runInAsyncScope(() => inner.runInAsyncScope(() => park(1)));
			} catch (error) {
				code = error.code;
			}
			return [code, park(1, "resumed")];
		});
		assert.deepEqual(result, [CODE, "resumed"]);
	});

	test("a scope that doesn't await works between awaits", async () => {
		const resource = new AsyncResource("Test");
		const result = await inTimer(() =>
			Fiber.run(
				() =>
					park(2, "a") +
					resource.runInAsyncScope(() =>
						executionAsyncId() === resource.asyncId() ? "b" : "wrong id",
					) +
					park(2, "c"),
			),
		);
		assert.equal(result, "abc");
	});

	test("a fiber started inside a scope may await", async () => {
		const resource = new AsyncResource("Test");
		const fromRoot = await inTimer(() =>
			resource.runInAsyncScope(() =>
				Fiber.run(() => [park(3, "parked"), park(1, "again")]),
			),
		);
		assert.deepEqual(
			fromRoot,
			["parked", "again"],
			"started inside a root scope",
		);

		const fromFiber = await Fiber.run(() =>
			Fiber.await(
				resource.runInAsyncScope(() => Fiber.run(() => park(3, "inner"))),
			),
		);
		assert.equal(fromFiber, "inner", "started inside a fiber's scope");
	});

	test("with an async hook enabled: refused, before/after stay balanced", async () => {
		// Only resources created after enable(): a callback already running when the hook was
		// enabled gets an `after` without a `before`.
		const created = new Set();
		const open = [];
		let unbalanced = 0;
		const hook = createHook({
			init(id) {
				created.add(id);
			},
			before(id) {
				if (created.has(id)) open.push(id);
			},
			after(id) {
				if (created.has(id) && open.pop() !== id) unbalanced++;
			},
		}).enable();
		try {
			const resource = new AsyncResource("Hooked");
			await expectError(
				inTimer(() => Fiber.run(() => resource.runInAsyncScope(awaitInScope))),
				{ code: CODE, name: "Error", from: "awaitInScope" },
			);
			const many = await Promise.all(
				Array.from({ length: 50 }, (_, i) =>
					inTimer(() =>
						codeOf(
							Fiber.run(() => {
								park(i % 5);
								const r = new AsyncResource("Many");
								if (i % 2) return r.runInAsyncScope(() => park(1));
								return r.runInAsyncScope(() => i) + park(1, 0);
							}),
						),
					),
				),
			);
			assert.equal(many.filter((r) => r.code === CODE).length, 25);
			assert.equal(many.filter((r) => "value" in r).length, 25);
		} finally {
			hook.disable();
		}
		observed.equal(unbalanced, 0, "before/after mismatches");
	});
});

describe("inside JS run by the inspector: ERR_FIBER_AWAIT_IN_MICROTASKS_SCOPE", () => {
	const CODE = "ERR_FIBER_AWAIT_IN_MICROTASKS_SCOPE";

	// Session#post dispatches on the calling thread before it returns.
	function postSync(session, method, params) {
		let out;
		session.post(method, params, (error, result) => {
			out = error ?? result;
		});
		return out;
	}

	async function withSession(fn) {
		const session = new inspector.Session();
		session.connect();
		globalThis.__fibersTest = { Fiber, park, sleep };
		try {
			return await fn(session);
		} finally {
			session.disconnect();
			delete globalThis.__fibersTest;
		}
	}

	globalThis.awaitInInspector = function awaitInInspector() {
		return Fiber.await(sleep(5, "parked"));
	};

	test("refused in Runtime.evaluate called from a fiber", {
		timeout: 10_000,
	}, async () => {
		let unrelated = false;
		const timer = setTimeout(() => {
			Promise.resolve().then(() => {
				unrelated = true;
			});
		}, 5);
		await withSession(async (session) => {
			await expectError(
				Fiber.run(() => {
					postSync(session, "Runtime.evaluate", {
						expression:
							"try { awaitInInspector() } catch (e) { globalThis.__refusal = e }",
					});
					const refusal = globalThis.__refusal;
					delete globalThis.__refusal;
					throw refusal;
				}),
				{ code: CODE, name: "Error", from: "awaitInInspector" },
			);
		});
		await sleep(20);
		clearTimeout(timer);
		assert.ok(unrelated, "unrelated promise reactions still run");
	});

	test("refused in Runtime.callFunctionOn", { timeout: 10_000 }, async () => {
		await withSession(async (session) => {
			const result = await Fiber.run(() => {
				const { result: global } = postSync(session, "Runtime.evaluate", {
					expression: "globalThis",
				});
				return postSync(session, "Runtime.callFunctionOn", {
					objectId: global.objectId,
					functionDeclaration:
						"function () { try { awaitInInspector(); return 'suspended' } catch (e) { return e.code } }",
					returnByValue: true,
				});
			});
			assert.equal(result?.result?.value, CODE);
		});
	});

	test("refused through node:inspector/promises", {
		timeout: 10_000,
	}, async () => {
		const session = new inspectorPromises.Session();
		session.connect();
		try {
			const result = await Fiber.run(() =>
				Fiber.await(
					session.post("Runtime.evaluate", {
						expression:
							"(() => { try { awaitInInspector(); return 'suspended' } catch (e) { return e.code } })()",
					}),
				),
			);
			assert.equal(result.result.value, CODE);
			const plain = await Fiber.run(
				() =>
					Fiber.await(
						session.post("Runtime.evaluate", { expression: "20 + 22" }),
					).result.value,
			);
			assert.equal(plain, 42, "a plain evaluate from a fiber works");
		} finally {
			session.disconnect();
		}
	});

	test("the fiber awaits normally once Session#post has returned", {
		timeout: 10_000,
	}, async () => {
		await withSession(async (session) => {
			const result = await Fiber.run(() => {
				const posted = postSync(session, "Runtime.evaluate", {
					expression:
						"(() => { try { awaitInInspector(); return 'suspended' } catch (e) { return e.code } })()",
				});
				return [posted?.result?.value, park(1, "after")];
			});
			assert.deepEqual(result, [CODE, "after"]);
		});
	});

	test("starting a fiber there works", { timeout: 10_000 }, async () => {
		await withSession(async (session) => {
			postSync(session, "Runtime.evaluate", {
				expression:
					"globalThis.__started = __fibersTest.Fiber.run(() => __fibersTest.park(5, 40) + 2)",
			});
			assert.equal(await globalThis.__started, 42, "from the root");

			const fromFiber = await Fiber.run(() => {
				postSync(session, "Runtime.evaluate", {
					expression:
						"globalThis.__started = __fibersTest.Fiber.run(() => __fibersTest.park(5, 40) + 2)",
				});
				return Fiber.await(globalThis.__started);
			});
			assert.equal(fromFiber, 42, "from a fiber");
			delete globalThis.__started;
		});
	});
});

describe("inside code that vm evaluates: ERR_FIBER_AWAIT_IN_VM", () => {
	const CODE = "ERR_FIBER_AWAIT_IN_VM";

	function awaitInVm() {
		return Fiber.await(sleep(1, 1));
	}
	globalThis.awaitInVm = awaitInVm;
	const context = vm.createContext({ awaitInVm });

	const entryPoints = {
		"vm.runInContext": () => vm.runInContext("awaitInVm()", context),
		"vm.runInContext with timeout": () =>
			vm.runInContext("awaitInVm()", context, { timeout: 1000 }),
		"vm.runInContext with breakOnSigint": () =>
			vm.runInContext("awaitInVm()", context, { breakOnSigint: true }),
		"vm.runInContext with a filename string": () =>
			vm.runInContext("awaitInVm()", context, "file.js"),
		"vm.runInNewContext": () =>
			vm.runInNewContext("awaitInVm()", { awaitInVm }),
		"vm.runInNewContext with timeout": () =>
			vm.runInNewContext("awaitInVm()", { awaitInVm }, { timeout: 1000 }),
		"vm.runInThisContext": () => vm.runInThisContext("awaitInVm()"),
		"vm.runInThisContext with timeout": () =>
			vm.runInThisContext("awaitInVm()", { timeout: 1000 }),
		"Script#runInContext": () =>
			new vm.Script("awaitInVm()").runInContext(context),
		"Script#runInNewContext": () =>
			new vm.Script("awaitInVm()").runInNewContext({ awaitInVm }),
		"Script#runInThisContext": () =>
			new vm.Script("awaitInVm()").runInThisContext(),
		"a nested vm call": () =>
			vm.runInContext(
				"vm.runInContext('awaitInVm()', inner)",
				vm.createContext({ vm, inner: context }),
			),
	};

	for (const [name, fn] of Object.entries(entryPoints)) {
		test(`refused in ${name}`, async () => {
			await expectError(Fiber.run(fn), {
				code: CODE,
				name: "Error",
				from: "awaitInVm",
			});
		});
	}

	test("refused for a Fiber.wrap'd function called from vm code", async () => {
		await expectError(
			Fiber.run(() =>
				vm.runInContext(
					"wait(1)",
					vm.createContext({ wait: Fiber.wrap(sleep) }),
				),
			),
			{ code: CODE, name: "Error" },
		);
	});

	test("refused for a fiber awaiting, inside the vm call, a fiber it started there", async () => {
		await expectError(
			Fiber.run(() =>
				vm.runInNewContext("Fiber.await(Fiber.run(() => park(1, 1)))", {
					Fiber,
					park,
				}),
			),
			{ code: CODE, name: "Error" },
		);
		await expectError(
			Fiber.run(() =>
				vm.runInNewContext("Fiber.run(() => park(5, 1)); awaitInVm()", {
					Fiber,
					park,
					awaitInVm,
				}),
			),
			{ code: CODE, name: "Error", from: "awaitInVm" },
		);
		await sleep(10);
	});

	test("the refusal is catchable inside the vm code", async () => {
		const result = await Fiber.run(() =>
			vm.runInNewContext(
				"(() => { try { awaitInVm() } catch (e) { return e.code } })()",
				{
					awaitInVm,
				},
			),
		);
		assert.equal(result, CODE);
	});

	test("awaiting before and after the vm call works", async () => {
		const cases = {
			"before and after": () =>
				park(1, 0) + vm.runInContext("40", context) + park(1, 2),
			"after the vm call threw": () => {
				try {
					vm.runInContext("throw 1", context);
				} catch {}
				return park(1, 42);
			},
			"after the vm call timed out": () => {
				try {
					vm.runInContext("while (true) {}", context, { timeout: 20 });
				} catch {}
				return park(1, 42);
			},
		};
		for (const [name, fn] of Object.entries(cases)) {
			assert.equal(await Fiber.run(fn), 42, name);
		}
	});

	test("Fiber.run inside vm code: that fiber may await", async () => {
		for (const options of [undefined, { timeout: 1000 }]) {
			let inner;
			await Fiber.run(() => {
				inner = vm.runInNewContext(
					"Fiber.run(() => park(5, 41) + 1)",
					{ Fiber, park },
					options,
				);
			});
			assert.equal(await inner, 42, `options ${JSON.stringify(options)}`);
		}
		const fromRoot = vm.runInNewContext("Fiber.run(() => park(5, 42))", {
			Fiber,
			park,
		});
		assert.equal(await fromRoot, 42, "started by vm code the root runs");
	});

	test("not vm: toJSON and require(esm) whose top level awaits", async () => {
		assert.equal(
			await Fiber.run(() =>
				JSON.parse(JSON.stringify({ toJSON: () => park(1, 42) })),
			),
			42,
		);
		const file = join(tmpDir(), "m.mjs");
		writeFileSync(file, "export const v = globalThis.__park(1, 42);\n");
		globalThis.__park = park;
		try {
			assert.equal(
				await Fiber.run(() => createRequire(import.meta.url)(file).v),
				42,
			);
		} finally {
			delete globalThis.__park;
		}
	});

	test("not covered (README): a vm.compileFunction function called from a fiber awaits", async () => {
		const fn = vm.compileFunction("return park(1, 42)", [], {
			parsingContext: vm.createContext({ park }),
		});
		assert.equal(await Fiber.run(() => fn()), 42);
	});

	test("a vm context stays alive while a fiber is suspended in its interceptor", async () => {
		// vm's ContextifyContext is cppgc-managed; its global interceptor (C++) calls a sandbox
		// getter that suspends. With every JS reference dropped and GCs forced, the context must
		// stay alive and the results be right; a control object nobody references is collected.
		const collected = [];
		const registry = new FinalizationRegistry(({ label, state }) => {
			if (!state.done) collected.push(label);
		});
		const fiber = (fn) => {
			const state = { done: false };
			const register = (object, label) =>
				registry.register(object, { label, state });
			return Fiber.run(() => fn(register)).finally(() => {
				state.done = true;
			});
		};
		const rounds = 20;
		let results = [];
		for (let round = 0; round < rounds; round++) {
			const fibers = [];
			for (let i = 0; i < 5; i++) {
				fibers.push(
					fiber((register) => {
						let sandbox = {};
						Object.defineProperty(sandbox, "value", {
							get: () => park(20, 42),
						});
						let ctx = vm.createContext(sandbox);
						register(ctx, "context");
						const read = vm.compileFunction("return value", [], {
							parsingContext: ctx,
						});
						ctx = sandbox = null;
						return read();
					}),
				);
			}
			fibers.push(
				fiber((register) => {
					let script = new vm.Script("1");
					register(script, "control");
					script = null;
					return park(20, 42);
				}),
			);
			await sleep(2);
			for (let k = 0; k < 3; k++) {
				globalThis.gc({ type: "major", execution: "sync" });
				await sleep(0);
			}
			results = results.concat(await Promise.all(fibers));
		}
		assert.ok(
			results.every((v) => v === 42),
			"results",
		);
		assert.deepEqual(
			collected.filter((label) => label !== "control"),
			[],
			"no vm context collected while a fiber was suspended in it",
		);
		observed.equal(
			collected.includes("control"),
			true,
			"the control was collected",
		);
	});

	test("child: refused in SourceTextModule#evaluate", async () => {
		const result = await runChild("fixture-where-await-throws.mjs", {
			caseName: "vm-module",
			flags: ["--experimental-vm-modules", "--no-warnings"],
		});
		assertCleanExit(result, "vm-module");
		const [{ without }, { withTimeout }, { started }] = result.reports;
		expectReported(without, {
			code: CODE,
			name: "Error",
			from: "awaitInModule",
		});
		expectReported(withTimeout, {
			code: CODE,
			name: "Error",
			from: "awaitInModule",
		});
		assert.equal(
			started.value,
			42,
			"a fiber started in a SourceTextModule awaits",
		);
	});

	test("child: a fiber refused inside vm with timeout while the root runs JS (the original crash)", async () => {
		const result = await runChild("fixture-where-await-throws.mjs", {
			caseName: "vm-timeout",
		});
		assertCleanExit(result, "vm-timeout");
		const [{ fiber, rootTimerDone }] = result.reports;
		expectReported(fiber, { code: CODE, name: "Error", from: "awaitInVm" });
		assert.equal(rootTimerDone, true, "the root timer ran to completion");
	});
});
