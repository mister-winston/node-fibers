export interface FiberStats {
	/** Fibers started and not finished yet. */
	live: number;
	/** Fibers created on this JS thread (each keeps its V8 thread id for reuse). */
	fibersCreated: number;
	/** Finished fibers waiting for reuse that kept their stack (at most poolSize). */
	pooled: number;
	/** Finished fibers waiting for reuse whose stack memory was released (beyond poolSize). */
	released: number;
	/** How many finished fibers keep their stack (see setPoolSize). */
	poolSize: number;
	/** The stack size of fibers in bytes, process-wide (see setStackSize). */
	stackSize: number;
	/** Control transfers on this JS thread since load. */
	switches: number;
}

/**
 * Gets the rejection of a promise whose Fiber.await was refused, and the error that refusal
 * threw. What it throws (or a promise it returns that rejects) is an unhandled rejection.
 */
export type RefusedAwaitHandler = (
	reason: unknown,
	refusal: unknown,
) => unknown;

export interface FiberApi {
	/**
	 * Run `fn` in a new fiber. `fn` runs synchronously until its first
	 * Fiber.await; the promise resolves with its return value or rejects with
	 * what it throws. `fn` must not return a promise (rejects with code
	 * `ERR_FIBER_RUN_RETURNED_PROMISE`). Rejects with a RangeError with code
	 * `ERR_FIBER_STACK_ALLOC` if no fiber stack can be allocated.
	 */
	run<T>(fn: () => T): Promise<T>;
	/**
	 * Suspend the current fiber (not the thread) until `value` settles and
	 * return its value, or throw its rejection. Other fibers and the event loop
	 * keep running. Throws with `code` `ERR_FIBER_AWAIT_OUTSIDE_FIBER` outside
	 * a fiber; with `code`
	 * `ERR_FIBER_AWAIT_IN_ASYNC_SCOPE` inside an AsyncResource scope the fiber
	 * entered (runInAsyncScope, bind, EventEmitterAsyncResource), where
	 * suspending would abort the process; with `code`
	 * `ERR_FIBER_AWAIT_IN_MICROTASKS_SCOPE` inside JS run by the inspector
	 * (Session#post 'Runtime.evaluate', DevTools console); and with `code`
	 * `ERR_FIBER_AWAIT_IN_VM` inside code that vm evaluates.
	 */
	await<T>(value: T | PromiseLike<T>): T;
	/**
	 * A synchronous version of a promise-returning function, for use inside
	 * fibers: `const readFile = Fiber.wrap(fs.promises.readFile)`. Where
	 * Fiber.await would throw (outside a fiber, vm, async scope, inspector),
	 * the returned function throws before calling `fn`, with the same `code`
	 * (`ERR_FIBER_AWAIT_OUTSIDE_FIBER` outside a fiber).
	 */
	wrap<A extends unknown[], R>(
		fn: (...args: A) => R | PromiseLike<R>,
	): (...args: A) => R;
	/** Whether the caller is running inside a fiber. */
	inFiber(): boolean;
	stats(): FiberStats;
	/**
	 * Stack size of fibers created afterwards, in bytes (default and minimum
	 * 2 MiB, maximum 1 GiB). JS in a fiber can use all of it but the last 1 MiB, which is
	 * kept for C++ frames: by default about the main thread's depth. Keep
	 * fibers shallow; --stack-size does not apply to them. Only before the
	 * first Fiber.run in the process (afterwards it throws with `code`
	 * `ERR_FIBER_STACK_SIZE_LOCKED`).
	 */
	setStackSize(bytes: number): void;
	/**
	 * How many finished fibers keep their stack memory for reuse (default 120); the others
	 * release its pages. Per JS thread; a worker starts with the value of the thread that created
	 * it.
	 */
	setPoolSize(count: number): void;
	/**
	 * Where Fiber.await is refused (it throws without suspending), nobody waits for its promise.
	 * If that promise later rejects, `handler(reason, refusal)` gets the rejection and the error
	 * the refusal threw. Default (also with `undefined`): the rejection is ignored, so it can't
	 * end the process as an unhandled rejection.
	 */
	setRefusedAwaitHandler(handler?: RefusedAwaitHandler): void;
	/** Internal, for debugging: how this node binary's thread-local variables are handled. */
	_tlsLayout(): string;
}
