// Fibers for Node 24+ on x64 Linux: the native core (see native/) runs every fiber on the JS
// thread's OS thread, on its own libcoro stack, with a v8::Locker per fiber. The API is
// promise-based: Fiber.run(fn) returns a promise, Fiber.await(promise) suspends the calling fiber
// until it settles.
//
// guards/ refuses what the native core can't handle safely: suspending inside vm code, and
// require() of a module another fiber is still evaluating. Each of these two guards keeps its
// state per fiber (and the root), saved and reset by its handOff() whenever control moves to
// another fiber. guards/jspi.ts removes JSPI, which can't be used next to fibers at all.

import { getEnvironmentData, setEnvironmentData } from "node:worker_threads";
// First: it throws if fibers is already loaded, before the guards patch anything.
import { binding } from "./binding.ts";
import {
	codedError,
	fromCaller,
	OUTSIDE_FIBER_MESSAGE,
	type PublicFunction,
} from "./errors.ts";
import "./guards/jspi.ts";
import * as requireGuard from "./guards/require.ts";
import * as vmGuard from "./guards/vm.ts";
import type { FiberApi, RefusedAwaitHandler } from "./types.ts";

export type * from "./types.ts";

// The engine's Promise, also when the global one was replaced (bluebird and similar, as older
// Meteor apps do) before or after fibers was loaded: an async function always returns one.
const NativePromise = (async () => {})().constructor as PromiseConstructor;

/**
 * `switchFn` hands control to another fiber, which has its own guard state: empty when it starts,
 * and restored by its own suspendUntilSettled when it is resumed.
 */
function handingOff<A extends unknown[]>(
	switchFn: (...args: A) => void,
): (...args: A) => void {
	return (...args) => {
		const restoreVm = vmGuard.handOff();
		const restoreRequire = requireGuard.handOff();

		try {
			switchFn(...args);
		} finally {
			restoreVm();
			restoreRequire();
		}
	};
}

const startFiber = handingOff(binding.start);
const resumeFiber = handingOff(binding.resume);

/**
 * Throws if the caller may not suspend, where JS knows it: inside vm code (see guards/), or
 * outside a fiber (`checkInFiber`). The native core checks the rest when it suspends.
 */
function checkCanSuspend(
	publicFn: PublicFunction,
	checkInFiber: boolean,
): void {
	if (vmGuard.inVm()) {
		throw fromCaller(vmGuard.inVmError(), publicFn);
	}

	if (checkInFiber && !binding.inFiber()) {
		throw fromCaller(
			codedError(
				new Error(OUTSIDE_FIBER_MESSAGE),
				"ERR_FIBER_AWAIT_OUTSIDE_FIBER",
			),
			publicFn,
		);
	}
}

/**
 * The environment (the process, or this worker) is shutting down with this fiber suspended, and
 * the native core has asked V8 to terminate it. V8 acts on that at the next function entry or
 * loop back edge, which optimised code can be a long way from: wait here, so that the caller of
 * Fiber.await never runs on with a value that was not awaited. The termination can't be caught
 * and skips `finally` blocks.
 */
function waitForTermination(): never {
	for (;;) {
		// Each iteration is a loop back edge.
	}
}

const returnedPromiseError = (): TypeError =>
	codedError(
		new TypeError("Function argument to Fiber.run should not return a Promise"),
		"ERR_FIBER_RUN_RETURNED_PROMISE",
	);

const isThenable = (value: unknown): boolean =>
	value !== null &&
	(typeof value === "object" || typeof value === "function") &&
	typeof (value as { then?: unknown }).then === "function";

const ignore = (): void => {};

// Called when the promise of a refused Fiber.await rejects (see setRefusedAwaitHandler).
let refusedAwaitHandler: RefusedAwaitHandler = ignore;

function setRefusedAwaitHandler(handler?: RefusedAwaitHandler): void {
	if (handler !== undefined && typeof handler !== "function") {
		throw fromCaller(
			new TypeError(
				"Fiber.setRefusedAwaitHandler expects a function or undefined",
			),
			setRefusedAwaitHandler,
		);
	}

	refusedAwaitHandler = handler ?? ignore;
}

async function run<T>(fn: () => T): Promise<T> {
	if (typeof fn !== "function") {
		throw fromCaller(new TypeError("Fiber.run expects a function"), run);
	}

	if (fn.constructor.name === "AsyncFunction") {
		throw fromCaller(returnedPromiseError(), run);
	}

	const { promise, resolve, reject } = NativePromise.withResolvers<T>();
	let returnedPromise = false;

	try {
		startFiber(() => {
			try {
				const result = fn();

				// Not resolve(result) with a promise: that would follow it.
				returnedPromise = isThenable(result);

				if (returnedPromise) {
					const handler = refusedAwaitHandler;
					const refusal = fromCaller(returnedPromiseError(), run);
					(result as Promise<T>).then(undefined, (reason: unknown) =>
						handler(reason, refusal),
					);
				}

				resolve(returnedPromise ? (undefined as T) : result);
			} catch (error) {
				reject(error);
			}
		});
	} catch (error) {
		// From the native core (fiber stack allocation), never from fn.
		throw fromCaller(error, run);
	}

	// Skip the await if fn already returned a promise: only before an await is the caller of
	// Fiber.run still on the stack, so the error below can point at the user's call. (Returned
	// after fn first suspended, the error can only show run's async callers.)
	const result = returnedPromise ? undefined : await promise;

	if (returnedPromise) {
		throw fromCaller(returnedPromiseError(), run);
	}

	return result as T;
}

// The pool size is per JS thread. A new worker starts with the value of the thread that created
// it: Node copies a thread's environment data into each worker it creates.
const poolSizeKey = "@mrwinston/fibers:poolSize";
const inheritedPoolSize = getEnvironmentData(poolSizeKey);

if (typeof inheritedPoolSize === "number") {
	binding.setPoolSize(inheritedPoolSize);
}

function setPoolSize(count: number): void {
	try {
		binding.setPoolSize(count);
	} catch (error) {
		throw fromCaller(error, setPoolSize);
	}

	setEnvironmentData(poolSizeKey, binding.stats().poolSize);
}

/**
 * Suspends the current fiber until `value` settles. `publicFn` is the function the user called
 * (Fiber.await or a Fiber.wrap'd function); errors of fibers start at its caller.
 */
function suspendUntilSettled<T>(
	value: T | PromiseLike<T>,
	publicFn: PublicFunction,
): T {
	checkCanSuspend(publicFn, false);

	// Outside the try below: user code may run here (a thenable's `then` getter).
	const promise = NativePromise.resolve(value);
	let failed = false;
	let result: unknown;
	// While suspended, modules this fiber is evaluating are away (see guards/require.ts). The vm
	// depth is 0 here (checked above), so it needs no saving.
	const restoreRequire = requireGuard.handOff();

	try {
		// Throws without suspending outside a fiber, or where suspending is refused.
		const ending = binding.suspend((id, generation) => {
			promise.then(
				(settled) => {
					result = settled;
					resumeFiber(id, generation);
				},
				(error: unknown) => {
					failed = true;
					result = error;
					resumeFiber(id, generation);
				},
			);
		});

		if (ending) {
			waitForTermination();
		}
	} catch (error) {
		// Not suspended, so nobody waits for the promise: without a handler, its rejection would
		// be unhandled and end the process (--unhandled-rejections=throw, Node's default).
		const handler = refusedAwaitHandler;
		const refusal = fromCaller(error, publicFn);
		promise.then(undefined, (reason: unknown) => handler(reason, refusal));
		throw refusal;
	} finally {
		restoreRequire();
	}

	if (failed) {
		throw result;
	}

	return result as T;
}

function awaitValue<T>(value: T | PromiseLike<T>): T {
	return suspendUntilSettled(value, awaitValue);
}

function wrap<A extends unknown[], R>(
	fn: (...args: A) => R | PromiseLike<R>,
): (...args: A) => R {
	return function wrapped(this: unknown, ...args: A): R {
		// Before fn: where suspending is refused, fn must not start its work (a write, a
		// request) and leave it running unawaited.
		checkCanSuspend(wrapped, true);
		try {
			if (binding.checkSuspend()) {
				waitForTermination();
			}
		} catch (error) {
			throw fromCaller(error, wrapped);
		}

		return suspendUntilSettled(fn.apply(this, args), wrapped);
	};
}

export const Fiber: FiberApi = {
	run,
	wrap,
	await: awaitValue,
	inFiber: binding.inFiber,
	stats: binding.stats,
	setStackSize: binding.setStackSize,
	setPoolSize,
	setRefusedAwaitHandler,
	_tlsLayout: binding.tlsLayout,
};
