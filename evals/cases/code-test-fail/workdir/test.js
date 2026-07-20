const assert = require("node:assert");
const { slugify } = require("./slugify");

assert.strictEqual(slugify("Hello World"), "hello-world");
assert.strictEqual(slugify("  a  b  "), "a-b");
assert.strictEqual(slugify("Already-Fine"), "already-fine");
console.log("all tests passed");
