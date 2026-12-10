#!/usr/bin/env node
// Checks that the prebuilt binaries load on the oldest system the README names (Requirements):
// none of the versioned symbols they need is newer than that system's glibc and libstdc++.
// What a binary needs depends on the image it was built in, so a newer build image raises it
// without a change in this repository. CI runs this before it packs the tarball.
//   node scripts/check-prebuilds.mjs    needs objdump (binutils)

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// glibc 2.34 and the libstdc++ of GCC 11: Debian 12, Ubuntu 22.04, RHEL 9, Amazon Linux 2023.
const newestAllowed = { GLIBC: "2.34", GLIBCXX: "3.4.29", CXXABI: "1.3.13" };

const root = path.join(import.meta.dirname, "..");
const prebuilds = path.join(root, "prebuilds");

const isNewer = (version, than) => {
	const a = version.split(".").map(Number);
	const b = than.split(".").map(Number);

	for (let i = 0; i < Math.max(a.length, b.length); i++) {
		if ((a[i] ?? 0) !== (b[i] ?? 0)) {
			return (a[i] ?? 0) > (b[i] ?? 0);
		}
	}

	return false;
};

const binaries = fs.existsSync(prebuilds)
	? fs
			.readdirSync(prebuilds, { recursive: true })
			.filter((name) => name.endsWith(".node"))
			.map((name) => path.join(prebuilds, name))
	: [];

if (binaries.length === 0) {
	console.error("check-prebuilds: no binaries in prebuilds/");
	process.exit(1);
}

let failed = false;

for (const binary of binaries) {
	const objdump = spawnSync("objdump", ["-T", binary], { encoding: "utf8" });

	if (objdump.status !== 0) {
		console.error(
			`check-prebuilds: objdump -T ${binary} failed: ${objdump.error?.message ?? objdump.stderr}`,
		);
		process.exit(1);
	}

	const tooNew = [
		...objdump.stdout.matchAll(/\((GLIBC|GLIBCXX|CXXABI)_([\d.]+)\)\s+(\S+)/g),
	].filter(([, library, version]) => isNewer(version, newestAllowed[library]));
	const name = path.relative(root, binary);

	if (tooNew.length === 0) {
		console.log(`check-prebuilds: ${name} ok`);
		continue;
	}

	failed = true;
	console.error(
		`check-prebuilds: ${name} needs symbols newer than the README's Requirements allow:`,
	);

	for (const [, library, version, symbol] of tooNew) {
		console.error(
			`  ${symbol} (${library}_${version}, newest allowed ${library}_${newestAllowed[library]})`,
		);
	}
}

if (failed) {
	console.error(
		"check-prebuilds: build the binaries in an older image, or raise the Requirements in the README and newestAllowed here.",
	);
	process.exit(1);
}
