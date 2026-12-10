// A circular require inside one fiber (with b), suspending in between: allowed.
const { Fiber, sleep } = globalThis.__fibersTest;

exports.a = "a";
Fiber.await(sleep(5));
const b = require("./fixture-mod-circular-b.cjs");
exports.seenByB = b.seenA;
