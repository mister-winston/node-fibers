// A fiber must not suspend inside code that vm evaluates: the vm call is one synchronous step of
// its caller, and with `timeout` or `breakOnSigint` Node's watchdog terminates whatever JS runs
// when it fires; a fiber suspended there let it hit the root or another fiber, and the process
// aborted ("async hook stack has become corrupted"). Code in the vm that needs to wait starts its
// own fiber (Fiber.run): a separate stack.
//
// The vm evaluation methods are wrapped to count the calls in progress, and Fiber.await compares
// the count with 0. Every vm entry point goes through them: vm.runIn*Context and
// Script#runInNewContext call Script#runInContext or #runInThisContext (lib/vm.js);
// vm.SourceTextModule#evaluate and vm.SyntheticModule#evaluate are vm.Module#evaluate
// (lib/internal/vm/module.js; vm.Module exists with --experimental-vm-modules).

import vm from "node:vm";
import { codedError } from "../errors.ts";

/** vm evaluations in progress on the current fiber's (or the root's) stack. */
let depth = 0;

export const inVm = (): boolean => depth !== 0;

/**
 * The current fiber (or the root) hands control to another fiber, which starts with no vm calls
 * in progress. Returns the function that restores ours when control comes back.
 */
export function handOff(): () => void {
	const saved = depth;

	depth = 0;

	return () => {
		depth = saved;
	};
}

export const inVmError = (): Error =>
	codedError(
		new Error(
			"Fiber.await cannot suspend inside code run by vm (vm.runIn*Context, " +
				"vm.Script#runIn*Context, vm.SourceTextModule#evaluate): a fiber may not await " +
				"across a vm boundary. Await before or after the vm call, or start a fiber inside " +
				"the vm code (Fiber.run) and let that one await.",
		),
		"ERR_FIBER_AWAIT_IN_VM",
	);

function countCalls(prototype: object | undefined, name: string): void {
	const descriptor =
		prototype && Object.getOwnPropertyDescriptor(prototype, name);
	const original: unknown = descriptor?.value;

	if (!prototype || typeof original !== "function") {
		return;
	}

	Object.defineProperty(prototype, name, {
		...descriptor,
		value: {
			[name](this: unknown, ...args: unknown[]): unknown {
				depth++;

				try {
					return Reflect.apply(original, this, args);
				} finally {
					depth--;
				}
			},
		}[name],
	});
}

countCalls(vm.Script.prototype, "runInContext");
countCalls(vm.Script.prototype, "runInThisContext");
countCalls(
	(vm as { Module?: { prototype: object } }).Module?.prototype,
	"evaluate",
);
