// The same as fixture-mod-slow.cjs, loaded with require(esm).
const { Fiber, sleep } = globalThis.__fibersTest;

Fiber.await(sleep(20));
export const done = true;
