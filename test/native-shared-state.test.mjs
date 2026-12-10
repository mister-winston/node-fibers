// Suspending inside JSON.stringify, JSON.parse revivers, v8.serialize, structuredClone, proxy
// traps, Error.prepareStackTrace and require(esm), with many fibers at once and GC between
// (README Limits: "C++ state across a suspending callback").
//
// Not calibrated: checks that the scenario works.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertCleanExit, observed, runChild } from "./helpers.mjs";

const fixture = "fixture-native-shared-state.mjs";
const N = 20;

async function run(caseName) {
	const result = await runChild(fixture, { caseName, flags: ["--expose-gc"] });
	assertCleanExit(result, caseName);
	assert.equal(result.reports.length, 1);
	return result.reports[0];
}

const wrong = (results, expected) =>
	results
		.map((r, i) => ({ i, r }))
		.filter(
			({ r, i }) => JSON.stringify(r) !== JSON.stringify({ v: expected(i) }),
		);

describe("native: suspending under a C++ -> JS callback", () => {
	test("JSON.stringify with suspending toJSON", async () => {
		const { results, rootOk } = await run("stringify");
		const expected = (i) =>
			JSON.stringify({
				id: i,
				a: `a${i}`,
				list: [1, [i, i], 3],
				b: { deep: i },
			});
		assert.equal(results.length, N);
		assert.deepEqual(wrong(results, expected), []);
		assert.ok(
			rootOk,
			"the root's JSON.stringify while fibers are suspended in it",
		);
	});

	test("JSON.parse with a suspending reviver", async () => {
		const { results, rootOk } = await run("parse");
		const expected = (i) => ({
			id: i + 1000,
			nested: { v: i * 2 + 1000, arr: [i + 1000, i + 1001] },
			s: `s${i}`,
		});
		assert.equal(results.length, N);
		assert.deepEqual(wrong(results, expected), []);
		assert.ok(rootOk, "the root's JSON.parse while fibers are suspended in it");
	});

	test("v8.serialize and structuredClone with suspending getters", async () => {
		const { results, rootOk } = await run("serialize");
		const expected = (i) => [
			{ id: i, g: `g${i}` },
			{ id: i, g: `g${i}` },
		];
		assert.equal(results.length, N);
		assert.deepEqual(wrong(results, expected), []);
		assert.ok(rootOk, "the root's serialize while fibers are suspended in it");
	});

	test("Object.keys(proxy) with suspending traps", async () => {
		const { results, rootOk } = await run("proxy-keys");
		assert.equal(results.length, N);
		assert.deepEqual(
			wrong(results, (i) => `a,b,k${i}`),
			[],
		);
		assert.ok(rootOk);
	});

	test("Array#sort comparator and String#replace callback that suspend", async () => {
		const { results, rootOk } = await run("builtin-callbacks");
		assert.equal(results.length, N);
		assert.deepEqual(
			wrong(results, (i) => [`1,2,3,${i + 10}`, `<1> <2> <${i}>`]),
			[],
		);
		assert.ok(
			rootOk,
			"the root's sort and replace while fibers are suspended in them",
		);
	});

	test("Error.prepareStackTrace that suspends: other fibers get the default format", async () => {
		const { custom, standard, rootOk } = await run("prepare-stack-trace");
		// README: while one fiber is suspended inside it, other fibers get the default format.
		assert.equal(
			custom + standard,
			N,
			"every stack is either custom or default",
		);
		assert.ok(custom >= 1, "at least the first fiber gets the custom format");
		observed.equal(
			rootOk,
			true,
			"the root gets the custom format while fibers are suspended inside it",
		);
	});

	test("require(esm) of modules whose top level suspends", async () => {
		const { results } = await run("require-esm");
		assert.equal(results.length, 8);
		assert.deepEqual(
			wrong(results, (i) => [i * 10, i + 1]),
			[],
		);
	});
});
