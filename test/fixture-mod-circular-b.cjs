// See fixture-mod-circular-a.cjs. Gets a's partial exports, as for any circular require.
const { Fiber, sleep } = globalThis.__fibersTest;

const a = require("./fixture-mod-circular-a.cjs");
Fiber.await(sleep(5));
exports.seenA = a.a;
