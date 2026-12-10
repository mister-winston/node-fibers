// JSPI (WebAssembly.promising and WebAssembly.Suspending) can't be used in a process that has
// fibers, so loading the package removes both functions: from this realm, and from each vm
// context before code first runs in it.
//
// V8 runs a WebAssembly.promising call on a stack of its own. At a garbage collection it visits
// the frames of every such stack that is not the running one once per V8 thread, not once
// (Isolate::Iterate(RootVisitor*, ThreadLocalTop*), V8 13.6 and 14.6). Each suspended fiber is a
// V8 thread, and so is the root while a fiber runs. A scavenge then moved the objects those
// frames hold more than once, and the process crashed in the GC or later: with one fiber
// suspended while a promising call waited on a WebAssembly.Suspending import, and with a
// promising call made from inside a fiber whose import allocated. Two fibers that each wait
// inside a promising call abort the process at once (Coroutine::finish in native/coroutine.cc).
//
// Nothing can be refused at the time of a call instead: the promising call or the fiber may
// suspend later, and the garbage collector runs when it runs.
//
// With the functions gone, code that checks for JSPI (`typeof WebAssembly.Suspending`,
// `"Suspending" in WebAssembly`) does what it does on an engine without it.
//
// Each vm context has a WebAssembly object of its own. A context made after loading is cleaned
// when it is made (vm.createContext). One made before loading is cleaned the first time it is
// handed to a vm function after loading: Script#runInContext (and so vm.runInContext),
// vm.compileFunction's `parsingContext`, the `context` of a new vm.SourceTextModule or
// vm.SyntheticModule, and vm.Module#evaluate. Not covered: references to the functions taken
// before the package was loaded, and a context made before loading that is reached after loading
// only from outside vm: through functions its code created before loading, or through its global
// object (a context made with vm.constants.DONT_CONTEXTIFY).

import { syncBuiltinESMExports } from "node:module";
import vm from "node:vm";

const removeJspi = (wasm: unknown): void => {
	if (wasm && typeof wasm === "object") {
		Reflect.deleteProperty(wasm, "promising");
		Reflect.deleteProperty(wasm, "Suspending");
	}
};

removeJspi((globalThis as { WebAssembly?: unknown }).WebAssembly);

const runInContext = vm.Script.prototype.runInContext;
const createContext = vm.createContext;
const compileFunction = vm.compileFunction;
const getWebAssembly = new vm.Script("WebAssembly", {
	filename: "fibers:jspi-guard",
});
const cleaned = new WeakSet<object>();

function removeJspiFromContext(context: unknown): void {
	if (
		typeof context !== "object" ||
		context === null ||
		cleaned.has(context) ||
		!vm.isContext(context)
	) {
		return;
	}

	cleaned.add(context);
	removeJspi(Reflect.apply(runInContext, getWebAssembly, [context]));
}

/** `options[key]`, when `options` is an object. */
const option = (options: unknown, key: string): unknown =>
	typeof options === "object" && options !== null
		? (options as Record<string, unknown>)[key]
		: undefined;

// vm.runInNewContext and Script#runInNewContext use Node's internal createContext, and then
// Script#runInContext (lib/vm.js).
vm.createContext = {
	createContext(...args: Parameters<typeof createContext>) {
		const context = Reflect.apply(createContext, vm, args);

		removeJspiFromContext(context);

		return context;
	},
}.createContext as typeof createContext;

vm.Script.prototype.runInContext = {
	runInContext(this: vm.Script, context: vm.Context, ...rest: unknown[]) {
		removeJspiFromContext(context);

		return Reflect.apply(runInContext, this, [context, ...rest]);
	},
}.runInContext as typeof runInContext;

// The function runs in `parsingContext` whenever it is called, without another vm call.
vm.compileFunction = {
	compileFunction(...args: Parameters<typeof compileFunction>) {
		removeJspiFromContext(option(args[2], "parsingContext"));

		return Reflect.apply(compileFunction, vm, args);
	},
}.compileFunction as typeof compileFunction;

// vm.Module and its subclasses exist with --experimental-vm-modules. A module's code runs in its
// `context` when it is evaluated, and Node can evaluate a module without Module#evaluate (one
// that vm code imports dynamically). So the context is cleaned when the module is made, and at
// Module#evaluate for a module made from a reference to its class taken before loading.
interface ModuleClasses {
	Module?: { prototype: { evaluate?: unknown } };
	SourceTextModule?: new (...args: unknown[]) => object;
	SyntheticModule?: new (...args: unknown[]) => object;
}
const vmModules = vm as unknown as ModuleClasses;

/** Replaces vm[name] by a subclass that cleans `args[optionsIndex].context` first. */
function cleanContextOnConstruct(
	name: "SourceTextModule" | "SyntheticModule",
	optionsIndex: number,
): void {
	const Original = vmModules[name];

	if (typeof Original !== "function") {
		return;
	}

	const Cleaning = {
		[name]: class extends Original {
			constructor(...args: unknown[]) {
				removeJspiFromContext(option(args[optionsIndex], "context"));
				super(...args);
			}
		},
	}[name] as typeof Original;

	vmModules[name] = Cleaning;
}

// new vm.SourceTextModule(code, options), new vm.SyntheticModule(exportNames, evaluate, options)
cleanContextOnConstruct("SourceTextModule", 1);
cleanContextOnConstruct("SyntheticModule", 2);

const modulePrototype = vmModules.Module?.prototype;
const evaluate = modulePrototype?.evaluate;

if (modulePrototype && typeof evaluate === "function") {
	modulePrototype.evaluate = {
		evaluate(this: { context?: unknown }, ...args: unknown[]) {
			removeJspiFromContext(this.context);

			return Reflect.apply(evaluate, this, args);
		},
	}.evaluate;
}

syncBuiltinESMExports();
