import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { activate } from "./plugin.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function manifestText() {
  return readFileSync(join(root, "plugin.yaml"), "utf8");
}

function manifestField(yaml, key) {
  const line = yaml.split("\n").find((entry) => entry.startsWith(`${key}:`));
  assert.ok(line, `missing ${key}`);
  return line.slice(key.length + 1).trim();
}

function manifestTools(yaml) {
  const block = yaml.match(/^tools:\n((?:[ \t]+-\s+\S+\n)*)/m);
  assert.ok(block, "tools list");
  return [...block[1].matchAll(/^[ \t]+-\s+(\S+)\s*$/gm)].map((match) => match[1]);
}

function createCtx(items, { tools = true, dispose, listResult } = {}) {
  const leaks = { get: 0, getJson: 0 };
  const listCalls = [];
  const registered = [];
  const ctx = {
    actions: { registerAction() {} },
    radialMenu: { addItem() {} },
    trayMenu: { addItem() {} },
    shortcuts: { registerShortcut() {} },
    host: {
      clipboardHistory: {
        list(filter) {
          listCalls.push(filter);
          return listResult !== undefined ? listResult : items;
        },
        onChanged() {
          return () => {};
        },
        get() {
          leaks.get += 1;
          throw new Error("historyApi.get");
        },
      },
      storage: {
        getJson() {
          leaks.getJson += 1;
          throw new Error("storage.getJson");
        },
      },
      windows: {},
      paste: {},
    },
  };
  if (tools) {
    ctx.tools = {
      register(spec) {
        registered.push(spec);
        return { dispose: dispose || (() => {}) };
      },
    };
  }
  return { ctx, leaks, listCalls, registered };
}

async function runSearch(items, input, options) {
  const bag = createCtx(items, options);
  const deactivate = activate(bag.ctx);
  const spec = bag.registered[0];
  assert.ok(spec && typeof spec.run === "function", "clipboard_search was not registered");
  const result = await spec.run(input);
  return { result, deactivate, spec, ...bag };
}

test("registers clipboard_search and declares it in the manifest", () => {
  const yaml = manifestText();
  assert.equal(manifestField(yaml, "version"), "0.1.7");
  assert.equal(manifestField(yaml, "min_app_version"), '"1.8.0"');
  assert.ok(manifestTools(yaml).includes("clipboard_search"));

  const { ctx, registered } = createCtx([]);
  const deactivate = activate(ctx);
  const spec = registered[0];
  assert.ok(spec, "clipboard_search was not registered");
  assert.equal(spec.id, "clipboard_search");
  assert.equal(spec.readOnly, true);
  assert.equal(spec.input.query.type, "string");
  assert.equal(spec.input.query.required, true);
  assert.equal(spec.input.query.description, "찾을 글. 대소문자 구분 없음. 비우면 최근 글.");
  assert.match(spec.description, /20/);
  assert.match(spec.description, /300/);
  assert.match(spec.description, /이미지/);
  assert.match(spec.description, /파일/);
  assert.match(spec.description, /최근/);
  assert.equal(typeof deactivate, "function");
  deactivate();

  let actions = 0;
  const bare = createCtx([], { tools: false });
  bare.ctx.actions.registerAction = () => {
    actions += 1;
  };
  const off = activate(bare.ctx);
  assert.equal(typeof off, "function");
  assert.equal(actions, 1);
  assert.equal(bare.registered.length, 0);
  off();
});

test("tells the model to pick from recent clips when the ask names only a kind", () => {
  const { ctx, registered } = createCtx([]);
  const off = activate(ctx);
  const spec = registered[0];
  assert.match(spec.description, /빈 query/);
  assert.match(spec.description, /주소/);
  assert.match(spec.description, /번호/);
  assert.ok(`${spec.id}: ${spec.description}`.length <= 300, "DAP's request routing reads 300 characters per tool");
  off();
});

test("matches text without case and returns only snippet and createdAt", async () => {
  const createdAt = 1700000000000;
  const { result } = await runSearch(
    [{ id: "secret-id", kind: "text", text: "Hello World", preview: "Hello World", pinned: true, createdAt }],
    { query: "hello" },
  );
  assert.deepEqual(result, { hits: [{ snippet: "Hello World", createdAt }] });
  assert.deepEqual(Object.keys(result.hits[0]).sort(), ["createdAt", "snippet"]);
  const json = JSON.stringify(result);
  for (const key of ["id", "kind", "preview", "text", "files", "imageBytes", "imageUrl", "pinned"]) {
    assert.equal(json.includes(`"${key}"`), false, key);
  }
  assert.equal(json.includes("secret-id"), false);

  const padded = await runSearch(
    [{ kind: "text", text: "  Hello World  ", createdAt }],
    { query: "  HELLO  " },
  );
  assert.deepEqual(padded.result, { hits: [{ snippet: "Hello World", createdAt }] });

  const fromPreview = await runSearch(
    [{ kind: "text", preview: "Hello World", createdAt }],
    { query: "hello" },
  );
  assert.deepEqual(fromPreview.result, { hits: [{ snippet: "Hello World", createdAt }] });

  const textWins = await runSearch(
    [{ kind: "text", text: "goodbye", preview: "Hello World", createdAt }],
    { query: "hello" },
  );
  assert.deepEqual(textWins.result, { hits: [] });
});

test("caps hits at 20 and snippets at 300 characters", async () => {
  const items = Array.from({ length: 25 }, (_, index) => ({
    kind: "text",
    text: `Item ${index}`,
    createdAt: index + 1,
  }));
  const { result } = await runSearch(items, { query: "ITEM" });
  assert.equal(result.hits.length, 20);
  for (let index = 0; index < 20; index += 1) {
    assert.deepEqual(result.hits[index], { snippet: `Item ${index}`, createdAt: index + 1 });
  }

  const query = "near-end";
  const body = `${"b".repeat(500 - query.length)}${query}`;
  assert.equal(body.length, 500);
  const long = await runSearch(
    [{ kind: "text", text: body, createdAt: 42, id: "long-id" }],
    { query: "NEAR-END" },
  );
  assert.equal(long.result.hits.length, 1);
  const snippet = long.result.hits[0].snippet;
  assert.ok(snippet.length <= 300);
  assert.ok(snippet.length < body.length);
  assert.ok(snippet.toLowerCase().includes(query));
  assert.equal(long.result.hits[0].createdAt, 42);
  assert.equal(JSON.stringify(long.result).includes(body), false);
});

test("returns the newest 20 text clips for a blank query", async () => {
  const filePath = "/tmp/recent-clip-secret.txt";
  const texts = Array.from({ length: 25 }, (_, index) => ({
    kind: "text",
    text: `Clip ${index}`,
    createdAt: 1000 - index,
  }));
  const items = [
    { id: "img", kind: "image", preview: "image preview", imageBytes: "IMAGEBYTES-LEAK", createdAt: 2000 },
    { id: "file", kind: "files", preview: "file preview", files: [filePath], createdAt: 1999 },
    { kind: "text", text: "no-time clip", createdAt: Number.NaN },
    ...texts,
  ];
  for (const query of ["", " \n\t "]) {
    const { result } = await runSearch(items, { query });
    assert.deepEqual(
      result.hits,
      texts.slice(0, 20).map(({ text, createdAt }) => ({ snippet: text, createdAt })),
    );
    const json = JSON.stringify(result);
    for (const leak of [filePath, "IMAGEBYTES-LEAK", "image preview", "file preview", "no-time clip"]) {
      assert.equal(json.includes(leak), false, leak);
    }
  }

  const body = `head ${"x".repeat(495)}`;
  const long = await runSearch([{ kind: "text", text: body, createdAt: 7 }], { query: "" });
  assert.deepEqual(long.result, { hits: [{ snippet: body.slice(0, 300), createdAt: 7 }] });
});

test("returns no hits for a miss, non-string query, or unusable timestamp", async () => {
  const items = [{ kind: "text", text: "Hello World", createdAt: 1 }];
  assert.deepEqual((await runSearch(items, { query: "zzz" })).result, { hits: [] });
  assert.deepEqual((await runSearch(items, { query: null })).result, { hits: [] });
  assert.deepEqual((await runSearch(items, { query: 5 })).result, { hits: [] });
  assert.deepEqual((await runSearch(items, null)).result, { hits: [] });
  assert.deepEqual((await runSearch(items, undefined)).result, { hits: [] });

  const badTimes = [
    { kind: "text", text: "hello", createdAt: Number.NaN },
    { kind: "text", text: "hello", createdAt: Number.POSITIVE_INFINITY },
    { kind: "text", text: "hello", createdAt: "12" },
    { kind: "text", text: "hello" },
  ];
  assert.deepEqual((await runSearch(badTimes, { query: "hello" })).result, { hits: [] });

  const brokenList = await runSearch(items, { query: "hello" }, { listResult: null });
  assert.deepEqual(brokenList.result, { hits: [] });
  assert.deepEqual(brokenList.listCalls[0], { kind: "text", limit: 100 });
});

test("skips images, file paths, item fetch, and private storage", async () => {
  const filePath = "/tmp/hello-clipboard-search-secret.txt";
  const imageBytes = "IMAGEBYTES-LEAK";
  const items = [
    {
      id: "img",
      kind: "image",
      preview: "hello from image",
      imageBytes,
      imageUrl: "dap-blob://leak",
      createdAt: 1,
    },
    {
      id: "file",
      kind: "files",
      preview: "hello from file",
      files: [filePath],
      createdAt: 2,
    },
    { kind: "text", text: "goodbye", preview: "hello hidden in preview", createdAt: 3 },
    { id: "text", kind: "text", text: "Say Hello", preview: "Say Hello", pinned: true, createdAt: 4 },
  ];
  const { result, leaks, listCalls } = await runSearch(items, { query: "hello" });
  assert.deepEqual(result, { hits: [{ snippet: "Say Hello", createdAt: 4 }] });
  const json = JSON.stringify(result);
  assert.equal(json.includes(filePath), false);
  assert.equal(json.includes(imageBytes), false);
  assert.equal(json.includes("dap-blob://leak"), false);
  assert.equal(leaks.get, 0);
  assert.equal(leaks.getJson, 0);
  assert.deepEqual(listCalls, [{ kind: "text", limit: 100 }]);
});

test("deactivate disposes the tool registration once", () => {
  let calls = 0;
  const { ctx } = createCtx([], {
    dispose() {
      calls += 1;
    },
  });
  const deactivate = activate(ctx);
  deactivate();
  assert.equal(calls, 1);
  assert.doesNotThrow(() => deactivate());
  assert.equal(calls, 1);
});
