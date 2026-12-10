// Fixture for refused-await.test.mjs. Cases:
//   throwing-handler  the refused-await handler throws: an unhandled rejection (exit code 1)

import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

switch (caseName) {
	case "throwing-handler": {
		Fiber.setRefusedAwaitHandler(() => {
			throw new Error("thrown by the handler");
		});
		let rejectLater;
		const promise = new Promise((_, reject) => {
			rejectLater = reject;
		});
		try {
			Fiber.await(promise);
		} catch (error) {
			await report({ refused: error.code });
		}
		rejectLater(new Error("rejected later"));
		await sleep(1000);
		break;
	}

	default:
		throw new Error(`unknown case ${caseName}`);
}
