// Fixture for cleanup.test.mjs. Cases:
//   maps  fiber stacks in /proc/self/maps and smaps: 16 live, then finished with a pool of 4,
//         then reused. Reports three snapshots.
//
// A stack must not get a transparent huge page (coroutine.cc, no_huge_pages): its mapping has
// the "nh" flag, also after it was released and reused.
//
// libcoro puts 16 inaccessible guard pages (CORO_GUARDPAGES in binding.gyp) below each stack.
// The kernel may merge a stack's mapping with a neighbour that has the same flags: a released
// stack with its guard pages, and, depending on the kernel and vm.overcommit_memory, a live stack
// with an rw mapping just above it. So a stack is not found by its mapping's size but as a new rw
// mapping starting right above a guard (findStacks), and is then checked by address range.

import { existsSync, readFileSync } from "node:fs";
import { release } from "node:os";
import { caseName, report } from "./report.mjs";

const PAGE = 4096;
const STACK = 2 * 1024 * 1024 + 3 * PAGE;
const GUARD = 16 * PAGE;

const { Fiber } = await import("../dist/index.js");

/** Mappings from /proc/self/smaps: { start, end, perms, rssKb, flags, header }. */
function readMappings() {
	const mappings = [];
	let current;
	for (const line of readFileSync("/proc/self/smaps", "utf8").split("\n")) {
		const header = /^([0-9a-f]+)-([0-9a-f]+) (\S+) /.exec(line);
		if (header) {
			current = {
				start: Number.parseInt(header[1], 16),
				end: Number.parseInt(header[2], 16),
				perms: header[3],
				rssKb: 0,
				flags: "",
				header: line,
			};
			mappings.push(current);
			continue;
		}
		const rss = /^Rss:\s+(\d+) kB/.exec(line);
		if (rss && current) {
			current.rssKb = Number(rss[1]);
		}
		const flags = /^VmFlags:\s*(.*)$/.exec(line);
		if (flags && current) {
			current.flags = flags[1];
		}
	}
	return mappings;
}

const overlapping = (mappings, start, end) =>
	mappings.filter((m) => m.start < end && m.end > start);

const isRw = (m) => m.perms.startsWith("rw");
const isNone = (m) => m.perms.startsWith("---");
const noHugePages = (m) => m.flags.split(" ").includes("nh");
/** Whether this kernel has transparent huge pages at all. */
const hugePages = existsSync("/sys/kernel/mm/transparent_hugepage/enabled");

/**
 * Stacks mapped since `before`: rw mappings at least a stack long, starting where no rw mapping
 * started before, right above an inaccessible guard. Returns their ranges, { start, end }.
 */
function findStacks(before, after) {
	const oldStarts = new Set(before.filter(isRw).map((m) => m.start));
	return after
		.filter(
			(m) =>
				isRw(m) &&
				m.end - m.start >= STACK &&
				!oldStarts.has(m.start) &&
				covered(after, m.start - GUARD, m.start, isNone),
		)
		.map((m) => ({ start: m.start, end: m.start + STACK }));
}

/** Whether every mapping in [start, end) satisfies `test`. */
const all = (mappings, start, end, test) =>
	overlapping(mappings, start, end).every(test);

/** For a failure: what the kernel did with the mappings around the stacks. */
function diagnose(mappings, ranges) {
	let overcommit;
	try {
		overcommit = readFileSync("/proc/sys/vm/overcommit_memory", "utf8").trim();
	} catch {}
	const near = new Set(
		ranges.flatMap((r) => overlapping(mappings, r.start - GUARD, r.end + 1)),
	);
	const big = mappings.filter(
		(m) => isRw(m) && m.end - m.start >= STACK && !near.has(m),
	);
	const line = (m) =>
		`${m.header.split(/\s+/).slice(0, 2).join(" ")} ${m.flags}`;
	return [
		`kernel ${release()}, vm.overcommit_memory ${overcommit}`,
		"around the stacks found:",
		...[...near].sort((a, b) => a.start - b.start).map(line),
		"other rw mappings of a stack or more:",
		...big.map(line),
	].join("\n");
}

/** Whether [start, end) is covered without a gap by mappings (that all satisfy `test`). */
function covered(mappings, start, end, test = () => true) {
	let at = start;
	for (const m of overlapping(mappings, start, end).sort(
		(a, b) => a.start - b.start,
	)) {
		if (m.start > at || !test(m)) return false;
		at = Math.max(at, m.end);
	}
	return at >= end;
}

function suspendFibers(count) {
	let open;
	const gate = new Promise((resolve) => {
		open = resolve;
	});
	const runs = Array.from({ length: count }, () =>
		Fiber.run(() => Fiber.await(gate)),
	);
	return async () => {
		open();
		await Promise.all(runs);
	};
}

switch (caseName) {
	case "maps": {
		Fiber.setStackSize(STACK);
		Fiber.setPoolSize(4);

		// 1. 16 live fibers.
		const before = readMappings();
		let finish = suspendFibers(16);
		let mappings = readMappings();
		const stacks = findStacks(before, mappings);
		const ranges = stacks.map(({ start, end }) => ({
			start: start - GUARD,
			end,
		}));
		const countInRanges = (maps) =>
			new Set(ranges.flatMap((r) => overlapping(maps, r.start, r.end))).size;
		await report({
			stacks: stacks.length,
			guarded: stacks.filter((s) =>
				covered(mappings, s.start - GUARD, s.start, isNone),
			).length,
			hugePages,
			noHugePages: stacks.filter((s) =>
				all(mappings, s.start, s.end, noHugePages),
			).length,
			mappings: countInRanges(mappings),
			diagnosis: stacks.length === 16 ? "" : diagnose(mappings, stacks),
		});

		// 2. All finished: 4 pooled, 12 released.
		await finish();
		const finishedMappings = readMappings();
		mappings = finishedMappings;
		const isPooled = (s) => covered(mappings, s.start, s.end, isRw);
		const released = stacks.filter((s) => !isPooled(s));
		await report({
			stats: Fiber.stats(),
			covered: ranges.filter((r) => covered(mappings, r.start, r.end)).length,
			pooledStacks: stacks.filter(isPooled).length,
			releasedNoAccess: released.filter((s) =>
				all(mappings, s.start, s.end, isNone),
			).length,
			releasedRssKb: released
				.flatMap((s) => overlapping(mappings, s.start, s.end))
				.reduce((sum, m) => sum + m.rssKb, 0),
			mappings: countInRanges(mappings),
		});

		// 3. 16 fibers again: the same stacks.
		finish = suspendFibers(16);
		mappings = readMappings();
		const inOldRanges = stacks.filter((s) =>
			covered(mappings, s.start, s.end, isRw),
		).length;
		const elsewhere = findStacks(finishedMappings, mappings).filter(
			(n) => !stacks.some((s) => s.start === n.start),
		).length;
		await report({
			stacks: inOldRanges + elsewhere,
			inOldRanges,
			noHugePages: stacks.filter((s) =>
				all(mappings, s.start, s.end, noHugePages),
			).length,
			fibersCreated: Fiber.stats().fibersCreated,
			mappings: countInRanges(mappings),
		});
		await finish();
		break;
	}

	default:
		throw new Error(`unknown case ${caseName}`);
}
