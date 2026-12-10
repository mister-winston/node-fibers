// Cases for where-await-throws.test.mjs that need their own process.
import vm from "node:vm";
import { caseName, errorReport, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

const park = (ms, value) => Fiber.await(sleep(ms, value));

const settle = (promise) =>
	promise.then(
		(value) => ({ value }),
		(error) => errorReport(error),
	);

switch (caseName) {
	case "vm-module": {
		// Needs --experimental-vm-modules. The module body runs synchronously inside evaluate().
		function awaitInModule() {
			return Fiber.await(sleep(1, 1));
		}
		const evaluate = async (options) => {
			const out = {};
			const module = new vm.SourceTextModule(
				"try { awaitInModule(); out.result = { value: 'suspended' }; } catch (e) { out.result = e; }",
				{ context: vm.createContext({ awaitInModule, out }) },
			);
			await module.link(() => {});
			await Fiber.run(() => {
				module.evaluate(options);
			});
			return out.result instanceof Error || typeof out.result?.code === "string"
				? errorReport(out.result)
				: out.result;
		};
		await report({ without: await evaluate() });
		await report({ withTimeout: await evaluate({ timeout: 100 }) });

		// A fiber that the module starts itself may await.
		const inner = {};
		const module = new vm.SourceTextModule(
			"out.promise = Fiber.run(() => park(1, 42));",
			{ context: vm.createContext({ Fiber, park, out: inner }) },
		);
		await module.link(() => {});
		await Fiber.run(() => {
			module.evaluate();
		});
		await report({ started: await settle(inner.promise) });
		break;
	}

	case "vm-timeout": {
		// The original crash: a fiber suspended inside vm code with a timeout, while the root keeps
		// running JS around the time the timeout fires ("async hook stack has become corrupted").
		function awaitInVm() {
			return Fiber.await(sleep(300, 1));
		}
		const context = vm.createContext({ awaitInVm });
		const fiber = settle(
			Fiber.run(() =>
				vm.runInContext("awaitInVm()", context, { timeout: 100 }),
			),
		);
		let rootTimerDone = false;
		setTimeout(() => {
			const start = Date.now();
			while (Date.now() - start < 100) {}
			rootTimerDone = true;
		}, 50);
		const result = await fiber;
		await sleep(400);
		await report({ fiber: result, rootTimerDone });
		break;
	}

	default:
		throw new Error(`unknown case ${caseName}`);
}
