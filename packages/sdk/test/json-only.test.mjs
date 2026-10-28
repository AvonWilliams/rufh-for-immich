// RUFH-FIX [#62]: the resumable-upload start answers 201 with an empty body and no content type; the JSON-only
// wrapper must let that through, and must keep reporting every other non-JSON answer as malformed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { jsonOnly, MalformedResponseError } from "../build/index.js";

const withAccept = (impl) => jsonOnly(async () => impl);
const jsonRequest = () => ({ headers: { accept: "application/json" } });
const html = (status) =>
  new Response("<html>nope</html>", {
    status,
    headers: { "content-type": "text/html" },
  });

test("passes through an empty 201 with no content type and no content-length", async () => {
  const fetchImpl = withAccept(new Response("", { status: 201 }));
  const response = await fetchImpl("/upload", jsonRequest());
  assert.equal(response.status, 201);
  assert.equal(await response.text(), "");
});

test("passes through an empty 201 whose body arrives chunked", async () => {
  const stream = new ReadableStream({
    start(controller) {
      controller.close();
    },
  });
  const fetchImpl = withAccept(new Response(stream, { status: 201 }));
  const response = await fetchImpl("/upload", jsonRequest());
  assert.equal(response.status, 201);
});

test("passes through empty 202 and 205 answers", async () => {
  const accepted = new Response("", { status: 202 });
  assert.equal(
    (await withAccept(accepted)("/upload", jsonRequest())).status,
    202,
  );
  // the Response constructor refuses status 205, so stand in a minimal answer
  const reset = {
    status: 205,
    headers: new Headers(),
    clone: () => ({ text: async () => "" }),
  };
  assert.equal((await withAccept(reset)("/upload", jsonRequest())).status, 205);
});

test("still reports an empty 200 as malformed", async () => {
  const fetchImpl = withAccept(new Response("", { status: 200 }));
  await assert.rejects(
    () => fetchImpl("/assets/x", jsonRequest()),
    MalformedResponseError,
  );
});

test("still reports an empty error answer as malformed", async () => {
  const fetchImpl = withAccept(new Response("", { status: 502 }));
  await assert.rejects(
    () => fetchImpl("/assets/x", jsonRequest()),
    MalformedResponseError,
  );
});

test("still reports a non-empty non-JSON answer as malformed, including a 201", async () => {
  await assert.rejects(
    () => withAccept(html(502))("/upload", jsonRequest()),
    MalformedResponseError,
  );
  await assert.rejects(
    () => withAccept(html(201))("/upload", jsonRequest()),
    MalformedResponseError,
  );
});

test("still reports a non-JSON 201 that declares a length as malformed", async () => {
  const response = new Response("<html>nope</html>", {
    status: 201,
    headers: { "content-type": "text/html", "content-length": "16" },
  });
  assert.equal(response.headers.get("content-length"), "16");
  const fetchImpl = withAccept(response);
  await assert.rejects(
    () => fetchImpl("/upload", jsonRequest()),
    MalformedResponseError,
  );
});

test("does not accept an empty 201 that declares a non-zero length", async () => {
  const response = new Response("", {
    status: 201,
    headers: { "content-length": "5" },
  });
  assert.equal(response.headers.get("content-length"), "5");
  const fetchImpl = withAccept(response);
  await assert.rejects(
    () => fetchImpl("/upload", jsonRequest()),
    MalformedResponseError,
  );
});

test("passes JSON answers through untouched", async () => {
  const json = new Response('{"id":"x"}', {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  const response = await withAccept(json)("/assets/x", jsonRequest());
  assert.deepEqual(await response.json(), { id: "x" });
});

test("passes non-JSON answers through when JSON is not requested", async () => {
  const fetchImpl = withAccept(html(200));
  const response = await fetchImpl("/assets/x/original", {
    headers: { accept: "*/*" },
  });
  assert.equal(await response.text(), "<html>nope</html>");
});

test("passes 204 through", async () => {
  const fetchImpl = withAccept(new Response(null, { status: 204 }));
  assert.equal((await fetchImpl("/upload/x", jsonRequest())).status, 204);
});
