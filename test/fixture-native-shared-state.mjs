// Fibers suspended while C++ that called back into JS is on their stack (README Limits, "C++
// state across a suspending callback"). Each case suspends 20 fibers under the same C++ -> JS
// path at once, with GC while they are suspended, while the root uses that path too. Reports
// the fibers' results and what the root saw. Run with --expose-gc.
//   stringify            toJSON (JSON.stringify)
//   parse                a JSON.parse reviver
//   serialize            getters run by v8.serialize and structuredClone
//   proxy-keys           ownKeys / getOwnPropertyDescriptor traps of Object.keys(proxy)
//   builtin-callbacks    an Array#sort comparator and a String#replace callback
//   prepare-stack-trace  Error.prepareStackTrace
//   require-esm          the top level of modules loaded with require(esm)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import v8 from "node:v8";
import { caseName, report, sleep } from "./report.mjs";

const { Fiber } = await import("../dist/index.js");

const N = 20;
const suspend = (ms, value) => Fiber.await(sleep(ms, value));
const settle = (promise) =>
	promise.then(
		(v) => ({ v }),
		(e) => ({
			e: `${e?.code ?? e?.name}: ${String(e?.message).slice(0, 200)}`,
		}),
	);

/** The root's work while the fibers are suspended, with GC in between. */
async function whileSuspended(rounds, rootStep) {
	let rootOk = true;
	for (let k = 0; k < rounds; k++) {
		await sleep(0);
		if (k % 10 === 0) {
			globalThis.gc({ type: "minor" });
			globalThis.gc();
		}
		rootOk &&= rootStep(k);
	}
	return rootOk;
}

if (caseName === "stringify") {
	const make = (i) => ({
		id: i,
		a: { toJSON: () => suspend(1 + ((i * 7) % 13), `a${i}`) },
		list: [1, { toJSON: () => suspend(i % 5, [i, i]) }, 3],
		b: {
			toJSON() {
				return { deep: suspend(2, i) };
			},
		},
	});
	const fibers = Array.from({ length: N }, (_, i) =>
		settle(Fiber.run(() => JSON.stringify(make(i)))),
	);
	const rootOk = await whileSuspended(
		50,
		(k) => JSON.stringify({ x: { toJSON: () => k } }) === `{"x":${k}}`,
	);
	await report({ results: await Promise.all(fibers), rootOk });
} else if (caseName === "parse") {
	const text = (i) =>
		JSON.stringify({
			id: i,
			nested: { v: i * 2, arr: [i, i + 1] },
			s: `s${i}`,
		});
	const fibers = Array.from({ length: N }, (_, i) =>
		settle(
			Fiber.run(() =>
				JSON.parse(text(i), (_key, v) =>
					typeof v === "number" ? suspend(i % 4, v + 1000) : v,
				),
			),
		),
	);
	const rootOk = await whileSuspended(
		50,
		(k) =>
			JSON.parse("[1,2]", (_key, v) =>
				typeof v === "number" ? v * k : v,
			)[1] ===
			2 * k,
	);
	await report({ results: await Promise.all(fibers), rootOk });
} else if (caseName === "serialize") {
	const make = (i) => {
		const o = { id: i };
		Object.defineProperty(o, "g", {
			enumerable: true,
			get: () => suspend(1 + (i % 3), `g${i}`),
		});
		return o;
	};
	const fibers = Array.from({ length: N }, (_, i) =>
		settle(
			Fiber.run(() => [
				v8.deserialize(v8.serialize(make(i))),
				structuredClone(make(i)),
			]),
		),
	);
	const rootOk = await whileSuspended(
		30,
		(k) =>
			structuredClone({ k }).k === k &&
			v8.deserialize(v8.serialize({ k })).k === k,
	);
	await report({ results: await Promise.all(fibers), rootOk });
} else if (caseName === "builtin-callbacks") {
	const fibers = Array.from({ length: N }, (_, i) =>
		settle(
			Fiber.run(() => [
				[3, 1, 2, i + 10]
					.sort((a, b) => suspend(i % 3, a) - suspend(0, b))
					.join(),
				`a1 a2 a${i}`.replace(/a(\d+)/g, (_m, d) => suspend(i % 2, `<${d}>`)),
			]),
		),
	);
	const rootOk = await whileSuspended(
		30,
		(k) =>
			[k + 2, k, k + 1].sort((a, b) => a - b).join() ===
				`${k},${k + 1},${k + 2}` && "x1".replace(/\d/, () => k) === `x${k}`,
	);
	await report({ results: await Promise.all(fibers), rootOk });
} else if (caseName === "proxy-keys") {
	const make = (i) =>
		new Proxy(
			{ a: 1, b: 2 },
			{
				ownKeys: () => suspend(i % 3, ["a", "b", `k${i}`]),
				getOwnPropertyDescriptor: (_target, key) =>
					suspend(0, { value: key, enumerable: true, configurable: true }),
			},
		);
	const fibers = Array.from({ length: N }, (_, i) =>
		settle(Fiber.run(() => Object.keys(make(i)).join())),
	);
	const rootOk = await whileSuspended(
		20,
		() => Object.keys(new Proxy({ r: 1 }, {})).join() === "r",
	);
	await report({ results: await Promise.all(fibers), rootOk });
} else if (caseName === "prepare-stack-trace") {
	Error.prepareStackTrace = (error) =>
		Fiber.inFiber()
			? suspend(1, `st:${error.message}`)
			: `root:${error.message}`;
	const fibers = Array.from({ length: N }, (_, i) =>
		settle(Fiber.run(() => new Error(`e${i}`).stack)),
	);
	const rootOk = await whileSuspended(
		20,
		(k) => new Error(`r${k}`).stack === `root:r${k}`,
	);
	const results = await Promise.all(fibers);
	await report({
		custom: results.filter((r, i) => r.v === `st:e${i}`).length,
		standard: results.filter(
			(r, i) => typeof r.v === "string" && r.v.startsWith(`Error: e${i}`),
		).length,
		rootOk,
	});
} else if (caseName === "require-esm") {
	const dir = mkdtempSync(join(tmpdir(), "fibers-esm-"));
	const require = createRequire(import.meta.url);
	globalThis.__suspend = suspend;
	const files = Array.from({ length: 8 }, (_, i) => {
		const file = join(dir, `m${i}.mjs`);
		writeFileSync(
			file,
			`const a = globalThis.__suspend(${1 + i}, ${i});\n` +
				`export const v = a * 10;\n` +
				`export const w = globalThis.__suspend(1, ${i}) + 1;\n`,
		);
		return file;
	});
	const fibers = files.map((file) =>
		settle(
			Fiber.run(() => {
				const m = require(file);
				return [m.v, m.w];
			}),
		),
	);
	await whileSuspended(10, () => true);
	const results = await Promise.all(fibers);
	rmSync(dir, { recursive: true, force: true });
	await report({ results });
}
