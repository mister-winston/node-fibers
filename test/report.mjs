// For fixtures (test/fixture-*.mjs), which run in a child process started by runChild() in
// helpers.mjs. No other imports: a fixture decides itself when the package loads, so it can set
// up the process first (process.platform, a second copy, a stripped node binary).

/**
 * Sends `value` to the test over IPC. Resolves once it is sent, so a fixture can `await` it
 * before it exits. Without IPC (the fixture run by hand) it prints the value.
 */
export function report(value) {
	if (typeof process.send !== "function") {
		console.log("report:", value);
		return Promise.resolve();
	}

	return new Promise((resolve, reject) => {
		process.send(value, (error) => (error ? reject(error) : resolve()));
	});
}

/** What a fixture reports about an error it caught; the test checks it with expectReported(). */
export function errorReport(error) {
	return {
		error: {
			name: error?.name,
			code: error?.code,
			message: error?.message,
			stack: error?.stack,
		},
	};
}

/**
 * With runChild's `beforeRun`: waits until the test has acted on this process and sent
 * "continue".
 */
export function waitForContinue() {
	if (typeof process.send !== "function") {
		return Promise.resolve();
	}

	return new Promise((resolve) => {
		process.once("message", function onMessage(message) {
			if (message === "continue") {
				resolve();
			} else {
				process.once("message", onMessage);
			}
		});
	});
}

/** The case name: the fixture's first argument. */
export const caseName = process.argv[2];

export const sleep = (ms, value) =>
	new Promise((resolve) => setTimeout(resolve, ms, value));
