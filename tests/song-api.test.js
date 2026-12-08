const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const root = path.resolve(__dirname, "..");
const draft = { word: "wonder", phrase: "I wonder which path leads to the quiet lake.", translation: "Мне интересно, какая тропа ведёт к тихому озеру.", scene: "A walker at a junction." };

function fixture(reply = { cards: [draft] }) {
  const calls = [];
  const context = { URL, Request, Response, AbortSignal, crypto: require("node:crypto").webcrypto, console,
    atob, fetch: async (url, options) => {
      const body = JSON.parse(options.body); calls.push({ url, body });
      if (url.includes("deepseek")) return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
      if (url.endsWith("/responses")) return Response.json({ output: [{ content: [{ type: "output_text", text: JSON.stringify(reply) }] }] });
      return Response.json({ data: [{ b64_json: "aW1hZ2U=" }] });
    } };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(root, "public/modules/card-import.js"), "utf8"), context);
  const source = fs.readFileSync(path.join(root, "src/worker.js"), "utf8").replace('import "../public/modules/card-import.js";', "").replace("export default {", "const worker = {");
  vm.runInContext(source + "\nglobalThis.worker = worker;", context);
  return { calls, request: (body, env = { DEEPSEEK_API_KEY: "test-only" }) => context.worker.fetch(new Request("https://cards.example/api/create-song-cards", { method: "POST", body: JSON.stringify(body) }), env) };
}

test("song title previews use DeepSeek without an image key, do not request lyrics and cost no image generation", async () => {
  const api = fixture();
  const response = await api.request({ songTitle: "Do I Wanna Know?", prepareOnly: true });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.source, "original"); assert.equal(data.cards.length, 1);
  assert.equal(api.calls.length, 1);
  assert.match(api.calls[0].url, /api.deepseek.com/);
  assert.match(api.calls[0].body.messages[0].content, /Do not provide, quote, paraphrase, reconstruct, continue, or summarize any lyrics/);
  assert.match(api.calls[0].body.messages[0].content, /original/);
});

test("user lines retain separate phrases for the same word but exclude repeated choruses, saved phrases and invented continuations", async () => {
  const second = { ...draft, phrase: "I wonder whether the park is open today." };
  const invented = { ...draft, phrase: "This sentence was not supplied by the learner." };
  const api = fixture({ cards: [draft, draft, second, invented] });
  const response = await api.request({ songTitle: "My song", lines: [draft.phrase, draft.phrase, second.phrase], prepareOnly: true });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.source, "user-lines");
  assert.deepEqual(data.cards.map((card) => card.phrase), [draft.phrase, second.phrase]);
  const input = JSON.parse(api.calls[0].body.messages.at(-1).content);
  assert.deepEqual(input.lines, [draft.phrase, second.phrase]);
  const existing = fixture({ cards: [draft, second] });
  const duplicate = await existing.request({ songTitle: "My song", prepareOnly: true, existingPhrases: [draft.phrase] });
  assert.deepEqual((await duplicate.json()).cards.map((card) => card.phrase), [second.phrase]);
});

test("OpenAI fallback previews also verify supplied lines and never fetch images", async () => {
  const api = fixture({ cards: [draft, { ...draft, phrase: "Unrequested continuation goes here." }] });
  const response = await api.request({ lines: [draft.phrase], prepareOnly: true }, { OPENAI_API_KEY: "test-only" });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).cards.length, 1);
  assert.equal(api.calls.length, 1);
  assert.match(api.calls[0].url, /responses$/);
});

test("legacy song requests still generate portrait images and unavailable keys or overlarge input fail before provider calls", async () => {
  const api = fixture();
  assert.equal((await api.request({ songTitle: "My song", prepareOnly: true }, {})).status, 503);
  assert.equal((await api.request({ prepareOnly: true })).status, 400);
  assert.equal((await api.request({ lines: Array(25).fill(draft.phrase), prepareOnly: true })).status, 400);
  assert.equal(api.calls.length, 0);
  const response = await api.request({ songTitle: "My song" }, { OPENAI_API_KEY: "test-only", DEEPSEEK_API_KEY: "test-only", CARDS_KV: { put: async () => {} } });
  assert.equal(response.status, 200);
  assert.match((await response.json()).cards[0].imageUrl, /^\/images\//);
  assert.equal(api.calls.at(-1).body.size, "1024x1536");
});
