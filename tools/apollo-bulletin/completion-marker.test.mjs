import test from "node:test";
import assert from "node:assert/strict";
import { hasStandaloneMarker } from "./completion-marker.mjs";

const marker = "APOLLO_BULLETIN_COMPLETE_0123456789abcdef";

test("accepts the exact marker on its own line outside examples", () => {
  assert.equal(hasStandaloneMarker("Work is complete.\n  " + marker + "  \n", marker), true);
});
test("does not treat a fenced code example as task completion", () => {
  assert.equal(hasStandaloneMarker("The marker format is:\n```text\n" + marker + "\n```\nThis is only an example.", marker), false);
  assert.equal(hasStandaloneMarker("~~~text\n" + marker + "\n~~~", marker), false);
});
test("does not treat quoted, inline-code, or embedded markers as completion", () => {
  assert.equal(hasStandaloneMarker("> " + marker, marker), false);
  assert.equal(hasStandaloneMarker("The marker is `" + marker + "`.", marker), false);
  assert.equal(hasStandaloneMarker("prefix " + marker, marker), false);
});
test("recognizes a real marker after a closed code example", () => {
  const reply = "```text\n" + marker + "\n```\n\n" + marker;
  assert.equal(hasStandaloneMarker(reply, marker), true);
});
test("ignores marker lines in HTML pre/code blocks", () => {
  assert.equal(hasStandaloneMarker("<pre>\n" + marker + "\n</pre>", marker), false);
  assert.equal(hasStandaloneMarker("<code>\n" + marker + "\n</code>", marker), false);
});
test("does not accept an unclosed fenced code block", () => {
  assert.equal(hasStandaloneMarker("```text\n" + marker, marker), false);
});
