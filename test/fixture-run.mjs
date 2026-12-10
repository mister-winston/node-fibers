// Fixture for run.test.mjs. Cases:
//   unhandled          errors escaping fibers reach 'unhandledRejection' (a listener is set)
//   unhandled-default  without a listener, such an error ends the process (exit code 1)

import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

switch (caseName) {
	case "unhandled": {
		const seen = [];
		process.on("unhandledRejection", (error) => seen.push(error.message));

		Fiber.run(() => {
			throw new Error("sync");
		});
		Fiber.run(() => {
			Fiber.await(sleep(1));
			throw new Error("after await");
		});
		Fiber.run(() => {
			Fiber.await(sleep(1));
			throw new Error("handled");
		}).catch(() => {});

		await sleep(50);
		const value = await Fiber.run(() => Fiber.await(sleep(1, 42)));
		await report({
			unhandled: seen.sort(),
			value,
			live: Fiber.stats().live,
		});
		break;
	}

	case "unhandled-default":
		Fiber.run(() => {
			Fiber.await(sleep(1));
			throw new Error("escaped from a fiber");
		});
		await sleep(1000);
		break;

	default:
		throw new Error(`unknown case ${caseName}`);
}
