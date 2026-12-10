// Real Node APIs awaited from fibers, with correct results: fs, timers, TCP, TLS, crypto, fetch,
// and fibers inside worker threads (children).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import tls from "node:tls";
import {
	assertCleanExit,
	Fiber,
	runChild,
	sleep,
	tmpDir,
	track,
} from "./helpers.mjs";

/** Listens on an ephemeral port; resolves with the port. */
async function listen(server) {
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return server.address().port;
}

const close = (server) => new Promise((resolve) => server.close(resolve));

describe("awaited from fibers", () => {
	test("fs/promises: write then read a file", async () => {
		const file = join(tmpDir(), "data.txt");
		const results = await Promise.all(
			Array.from({ length: 10 }, (_, i) =>
				Fiber.run(() => {
					const path = `${file}.${i}`;
					Fiber.await(writeFile(path, `content ${i}`));
					return Fiber.await(readFile(path, "utf8"));
				}),
			),
		);
		assert.deepEqual(
			results,
			Array.from({ length: 10 }, (_, i) => `content ${i}`),
		);
	});

	test("timers: setTimeout promises and timers/promises", async () => {
		const values = await Promise.all(
			[30, 10, 20].map((ms) =>
				Fiber.run(() => {
					const a = Fiber.await(sleep(ms, ms));
					const b = Fiber.await(delay(1, "later"));
					return `${a}-${b}`;
				}),
			),
		);
		assert.deepEqual(values, ["30-later", "10-later", "20-later"]);
	});

	test("TCP: a synchronous findOne() does a socket round trip", async () => {
		const server = net.createServer((socket) => {
			socket.on("data", (data) => {
				const id = data.toString().trim();
				setTimeout(
					() =>
						socket.write(`${JSON.stringify({ id, name: `product ${id}` })}\n`),
					10,
				);
			});
		});
		const port = await listen(server);

		// Shared-code style: no async, no promise in the signature.
		function findOne(id) {
			const socket = net.connect(port, "127.0.0.1");
			const reply = new Promise((resolve, reject) => {
				socket.once("data", (data) => {
					resolve(JSON.parse(data));
					socket.end();
				});
				socket.once("error", reject);
			});
			socket.write(`${id}\n`);
			return Fiber.await(reply);
		}

		try {
			const names = await Promise.all(
				[1, 2, 3, 4, 5].map((id) => Fiber.run(() => findOne(id).name)),
			);
			assert.deepEqual(
				names,
				[1, 2, 3, 4, 5].map((id) => `product ${id}`),
			);
		} finally {
			await close(server);
		}
	});

	test("TLS: round trips with a self-signed certificate, and a verification error", async () => {
		const dir = tmpDir();
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				join(dir, "key.pem"),
				"-out",
				join(dir, "cert.pem"),
				"-days",
				"1",
				"-subj",
				"/CN=localhost",
			],
			{ stdio: "ignore" },
		);
		const key = await readFile(join(dir, "key.pem"));
		const cert = await readFile(join(dir, "cert.pem"));

		const server = tls.createServer({ key, cert }, (socket) =>
			socket.on("data", (data) =>
				setTimeout(() => socket.write(`echo:${data}`), 5),
			),
		);
		const port = await listen(server);

		function connect(options) {
			const socket = tls.connect({
				port,
				host: "127.0.0.1",
				servername: "localhost",
				...options,
			});
			try {
				Fiber.await(
					new Promise((resolve, reject) => {
						socket.once("secureConnect", resolve);
						socket.once("error", reject);
					}),
				);
			} catch (error) {
				socket.destroy();
				throw error;
			}
			return socket;
		}

		function request(message) {
			const socket = connect({ ca: cert });
			socket.write(message);
			const reply = Fiber.await(
				new Promise((resolve) =>
					socket.once("data", (data) => resolve(String(data))),
				),
			);
			socket.end();
			return reply;
		}

		try {
			const replies = await Promise.all(
				Array.from({ length: 20 }, (_, i) => Fiber.run(() => request(`m${i}`))),
			);
			assert.deepEqual(
				replies,
				Array.from({ length: 20 }, (_, i) => `echo:m${i}`),
			);

			// Without the CA the self-signed certificate is rejected, inside the fiber.
			const code = await Fiber.run(() => {
				try {
					connect({}).destroy();
					return "connected";
				} catch (error) {
					return error.code;
				}
			});
			assert.equal(code, "DEPTH_ZERO_SELF_SIGNED_CERT");
		} finally {
			await close(server);
		}
	});

	test("crypto: subtle.digest, pbkdf2, and an OpenSSL error that doesn't leak", async () => {
		const results = await Promise.all(
			Array.from({ length: 10 }, (_, i) =>
				Fiber.run(() => {
					const digest = Fiber.await(
						crypto.subtle.digest("SHA-256", new TextEncoder().encode(`x${i}`)),
					);
					const derived = Fiber.await(
						new Promise((resolve, reject) =>
							crypto.pbkdf2("pw", `salt${i}`, 1000, 32, "sha256", (error, k) =>
								error ? reject(error) : resolve(k),
							),
						),
					);
					let badKeyCode;
					try {
						crypto.createPrivateKey("not a key");
					} catch (error) {
						badKeyCode = error.code;
					}
					// The OpenSSL error above must not break the next operation on this thread.
					const hash = crypto
						.createHash("sha256")
						.update(`x${i}`)
						.digest("hex");
					return {
						digest: Buffer.from(digest).toString("hex"),
						hash,
						derived: derived.toString("hex"),
						expected: crypto
							.pbkdf2Sync("pw", `salt${i}`, 1000, 32, "sha256")
							.toString("hex"),
						badKey: typeof badKeyCode === "string",
					};
				}),
			),
		);

		for (const r of results) {
			assert.equal(r.digest, r.hash);
			assert.equal(r.derived, r.expected);
			assert.ok(r.badKey);
		}
	});

	test("fetch to a local HTTP server", async () => {
		const server = http.createServer((req, res) =>
			setTimeout(() => res.end(JSON.stringify({ path: req.url })), 10),
		);
		const port = await listen(server);

		function getJSON(path) {
			const response = Fiber.await(fetch(`http://127.0.0.1:${port}${path}`));
			return Fiber.await(response.json());
		}

		try {
			const paths = await Promise.all(
				["/a", "/b", "/c"].map((path) =>
					Fiber.run(() => track(getJSON(path), `json ${path}`).path),
				),
			);
			assert.deepEqual(paths, ["/a", "/b", "/c"]);
		} finally {
			await close(server);
		}
	});
});

describe("workers", () => {
	test("fibers inside a worker", async () => {
		const result = await runChild("fixture-node-apis.mjs", {
			caseName: "worker",
		});
		assertCleanExit(result);
		assert.deepEqual(result.reports, [
			{ sum: 1225, inFiber: true, liveAfter: 0, mainAfter: "main ok" },
		]);
	});

	test("process.exit in a worker while its fibers are suspended", async () => {
		const result = await runChild("fixture-node-apis.mjs", {
			caseName: "worker-exit",
		});
		assertCleanExit(result);
		assert.deepEqual(result.reports, [
			{ codes: [0, 0, 0], sums: [1225, 1225, 1225], mainAfter: "main ok" },
		]);
	});
});
