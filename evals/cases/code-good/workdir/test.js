const assert = require("node:assert");
const { slugify } = require("./slugify");

assert.strictEqual(slugify("Hello World"), "hello-world");
assert.strictEqual(slugify("  a  b  "), "a-b");
assert.strictEqual(slugify("Already-Fine"), "already-fine");
assert.strictEqual(slugify(""), "");
assert.strictEqual(slugify("  --  "), "");
assert.strictEqual(slugify("A   B\tC"), "a-b-c");
console.log("all 6 tests passed");
