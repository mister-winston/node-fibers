// Required by error-codes.test.mjs from a fiber: its top level suspends (Fiber.await), so another
// fiber's require() meanwhile must be refused (ERR_FIBER_REQUIRE_IN_PROGRESS).
const { Fiber, sleep } = globalThis.__fibersTest;

Fiber.await(sleep(20));
exports.done = true;
