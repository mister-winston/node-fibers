// Every error fibers throws, also those of the native core, gets a stack trace that starts at the
// caller of the public function (Fiber.run, Fiber.await, a Fiber.wrap'd function).
// Error.captureStackTrace(error, fn) starts it at the caller of `fn`, so it must run while `fn` is
// on the stack.

// biome-ignore lint/suspicious/noExplicitAny: any function the user can call
export type PublicFunction = (...args: any[]) => unknown;

export function fromCaller<E>(error: E, publicFn: PublicFunction): E {
	if (error !== null && typeof error === "object") {
		Error.captureStackTrace(error, publicFn);
	}

	return error;
}

export function codedError<E extends Error>(error: E, code: string): E {
	return Object.assign(error, { code });
}

// Also in native/fibers.cc (kOutsideFiberMessage): both "outside a fiber" errors are the same.
export const OUTSIDE_FIBER_MESSAGE =
	"Fiber.await and Fiber.wrap'd functions can only be called inside Fiber.run";
