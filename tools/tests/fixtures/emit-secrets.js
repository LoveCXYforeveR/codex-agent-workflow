"use strict";

const secret = "sk-fixture1234567890abcdef";
process.stdout.write("before ");
process.stdout.write(secret.slice(0, 8));
setTimeout(() => {
  process.stdout.write(secret.slice(8) + " after\n");
  process.stderr.write("Authorization: Bearer fixtureBearer1234567890\n");
  process.stderr.write("api_key=fixture-api-key-value\n");
}, 25);
