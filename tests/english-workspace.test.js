const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const { test } = require("node:test");
const { parseHTML } = require("linkedom");
const root = path.resolve(__dirname, "..");
const defaults = JSON.parse(fs.readFileSync(path.join(root, "public/default-cards.json")));

async function launch({ offline = false, saved, storedFolder = "all", exerciseResponse, exerciseFailureStatus, localStudySettings, importPlan, importImage, beforeSave, initialStorage = [], failLocalSave = false, cachesMock, chooseGoal = true, confirm = () => true, songReply } = {}) {
  const { document, window } = parseHTML(fs.readFileSync(path.join(root, "public/index.html"), "utf8"));
  const storage = new Map([["action-cards:folder:v1", storedFolder], ...initialStorage]);
  let offlineNow = offline;
  if (localStudySettings) storage.set("action-cards:study-settings:v1:deck-workspace-test", JSON.stringify(localStudySettings));
  const localStorage = {
    getItem: (key) => storage.get(key) || null,
    setItem: (key, value) => { if (failLocalSave && key.includes(":snapshot:")) throw new Error("Quota exceeded"); storage.set(key, String(value)); },
    removeItem: (key) => storage.delete(key),
    key: (index) => [...storage.keys()][index],
    get length() { return storage.size; },
  };
  for (const dialog of document.querySelectorAll("dialog")) {
    Object.defineProperty(dialog, "open", { get: () => dialog.hasAttribute("open") });
    dialog.showModal = () => dialog.setAttribute("open", "");
    dialog.close = () => dialog.removeAttribute("open");
  }
  for (const form of document.querySelectorAll("form")) {
    form.reset = () => {
      for (const input of form.querySelectorAll("input, textarea")) {
        if (input.type === "radio" || input.type === "checkbox") input.checked = input.hasAttribute("checked");
        else input.value = input.getAttribute("value") || "";
      }
    };
  }
  window.location = new URL("http://localhost/?profile=deck-workspace-test");
  window.history = { replaceState: () => {} };
  window.setTimeout = (callback) => { callback(); return 0; };
  window.clearTimeout = () => {};
  const listeners = [];
  const addWindowListener = window.addEventListener.bind(window);
  window.addEventListener = (type, listener, options) => {
    listeners.push({ type, options });
    addWindowListener(type, listener, options);
  };
  const flashcard = document.getElementById("flashcard");
  const addCardListener = flashcard.addEventListener.bind(flashcard);
  flashcard.addEventListener = (type, listener, options) => {
    listeners.push({ type, options, target: "card" });
    addCardListener(type, listener, options);
  };
  let capturedPointer = null;
  flashcard.setPointerCapture = (id) => { capturedPointer = id; };
  flashcard.hasPointerCapture = (id) => capturedPointer === id;
  flashcard.releasePointerCapture = (id) => {
    capturedPointer = null;
    const event = new window.Event("lostpointercapture", { bubbles: true });
    event.pointerId = id;
    flashcard.dispatchEvent(event);
  };
  document.cookie = "";
  let remote = saved || { cards: defaults.cards.slice(0, 30), starterPacks: [] };
  const requests = [];
  let exerciseCalls = 0;
  const fetch = async (url, options = {}) => {
    const route = String(url);
    requests.push({ route, body: options.body && JSON.parse(options.body) });
    if (route.includes("default-cards.json")) return { ok: true, json: async () => structuredClone(defaults) };
    if (offlineNow) throw new Error("Server unavailable");
    if (route.includes("/api/status")) return { ok: true, json: async () => ({ aiReady: true, deepSeekReady: true }) };
    if (route === "/api/song-options") return { ok: true, json: async () => ({ candidates: [{ artist: "Arctic Monkeys", title: "Do I Wanna Know?" }] }) };
    if (route === "/api/create-song-cards") return { ok: true, json: async () => songReply ? await songReply(JSON.parse(options.body)) : { cards: [] } };
    if (route === "/api/create-card") {
      const body = JSON.parse(options.body);
      return { ok: true, json: async () => ({ word: body.word, phrase: body.phrase || "I carry the bag.", translation: "Я несу сумку.", imageUrl: defaults.cards[0].imageUrl }) };
    }
    if (route === "/api/import-cards/prepare") {
      return { ok: true, json: async () => importPlan ? importPlan(JSON.parse(options.body)) : { cards: [], skipped: [] } };
    }
    if (route === "/api/import-cards/image") {
      const body = JSON.parse(options.body);
      return { ok: true, json: async () => importImage ? importImage(body) : { imageUrl: defaults.cards[0].imageUrl } };
    }
    if (["/api/english/sentence-trainer/create-exercise", "/api/polish/create-exercise"].includes(route)) {
      const body = JSON.parse(options.body);
      exerciseCalls += 1;
      if (exerciseFailureStatus) return { ok: false, status: exerciseFailureStatus, json: async () => ({ error: "DeepSeek не смог составить полное задание после автоматического исправления. Выбранные слова сохранены." }) };
      const exercise = exerciseResponse ? exerciseResponse(body, exerciseCalls) : { promptRu: "Подними телефон.", expectedEn: "Pick up the phone.", expectedPl: "Podnieś telefon.", usedWords: body.focusWords };
      return { ok: true, json: async () => ({ exercise }) };
    }
    if (route === "/api/english/sentence-trainer/check-answer") {
      return { ok: true, json: async () => ({ isCorrect: true, correctedAnswer: "Pick up the phone.", score: 100 }) };
    }
    if (route.includes("prepare-manual")) {
      const body = JSON.parse(options.body);
      return { ok: true, json: async () => ({ exercise: { promptRu: body.promptRu, expectedEn: "I carry the bag.", hint: "Используй настоящее время.", usedWords: ["carry", "bag"] } }) };
    }
    if (options.method === "PUT") {
      await beforeSave?.(JSON.parse(options.body));
      remote = JSON.parse(options.body);
      return { ok: true, json: async () => ({ ok: true }) };
    }
    return { ok: true, json: async () => structuredClone(remote) };
  };
  const intervals = new Map();
  const sandbox = {
    window, document, localStorage, fetch, URL, AbortController, AbortSignal,
    crypto: require("node:crypto").webcrypto, navigator: { language: "ru" },
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: (callback, delay) => intervals.set(delay, callback), confirm, console,
    caches: cachesMock,
  };
  let clockOffset = 0;
  sandbox.Date = class extends Date {
    static now() { return Date.now() + clockOffset; }
  };
  vm.createContext(sandbox);
  for (const script of document.querySelectorAll("script[src]")) {
    const file = script.getAttribute("src").split("?")[0];
    const testApi = file === "app.js" ? "\nglobalThis.testApi = { state, mountainWorkspace, swipes, activityTracker, renderStudy, loadServerCards, loadLocalCards, saveCards, restoreProfileCopy, profileSnapshot, startEditCard, currentCard, englishTrainerWords, mergeEnglishTrainerWords, renderEnglishTrainer, removeEnglishTrainerWord, boostEnglishTrainerWord, englishTrainerVocabularyForExercise, fetchEnglishTrainerExercise, englishExerciseTextsMatch, normalizeEnglishTrainerState, mergeEnglishTrainerState, renameFolder, deleteFolder };" : "";
    vm.runInContext(fs.readFileSync(path.join(root, "public", file), "utf8") + testApi, sandbox, { filename: file });
  }
  const flush = async () => { for (let index = 0; index < 10; index += 1) await new Promise(setImmediate); };
  await flush();
  if (chooseGoal) document.querySelector('[data-goal-mode="medium"]').click();
  return { document, window, state: sandbox.testApi.state, swipe: sandbox.testApi.swipes, api: sandbox.testApi, requests, listeners, flush, storage, setOffline: (value) => { offlineNow = value; }, advanceTime: (milliseconds) => { clockOffset += milliseconds; }, tickTimer: () => intervals.get(250)(), getSaved: () => remote };
}

test("wrong typed answers show the original and block only the known rating including swipes", async () => {
  const app = await launch();
  const el = (id) => app.document.getElementById(id);
  const card = app.api.currentCard();
  const before = card.attempts;
  el("studyAnswerInput").value = "wrong words";
  el("studyAnswerInput").dispatchEvent(new app.window.Event("input", { bubbles: true }));
  assert.equal(el("gotItButton").disabled, true);
  el("revealStudyButton").click();
  assert.equal(el("studyAnswerText").textContent, "wrong words");
  assert.equal(el("studyAnswerResult").dataset.correct, "false");
  assert.ok(el("cardPhrase").textContent);
  assert.equal(el("againButton").disabled, false);
  pointer(app, "pointerdown", 100, 100);
  pointer(app, "pointermove", 240, 110);
  pointer(app, "pointerup", 240, 110);
  assert.equal(card.attempts, before);
  el("repeatStudyButton").click();
  assert.equal(el("gotItButton").disabled, true);
  el("againButton").click();
  assert.equal(card.attempts, before + 1);
  assert.equal(el("studyAnswerInput").value, "");
  assert.equal(el("gotItButton").disabled, false);
});

test("a correct typed answer enables known and the comparison never requests AI", async () => {
  const app = await launch();
  const el = (id) => app.document.getElementById(id);
  const requestCount = app.requests.length;
  el("studyAnswerInput").value = app.api.currentCard().phrase.toUpperCase() + "!!!";
  el("revealStudyButton").click();
  assert.equal(el("studyAnswerResult").dataset.correct, "true");
  assert.equal(el("gotItButton").disabled, false);
  assert.equal(app.requests.length, requestCount);
});

const songDrafts = [
  { word: "wonder", phrase: "I wonder whether my friend will join our walk.", translation: "Мне интересно, присоединится ли друг к нашей прогулке.", scene: "A person waiting by a park gate." },
  { word: "wonder", phrase: "We wonder which path leads to the quiet lake.", translation: "Нам интересно, какая тропа ведёт к тихому озеру.", scene: "Two walkers at a path junction." },
];

test("song entry finds a title without generating images and previews selectable original phrases in a song folder", async () => {
  const app = await launch({ songReply: () => ({ cards: songDrafts }) });
  const el = (id) => app.document.getElementById(id);
  el("homeSongButton").click();
  assert.equal(el("songDialog").open, true);
  assert.equal(el("songTextField").hidden, true);
  el("songTitleInput").value = "Do I Wanna Know?";
  el("songTitleInput").dispatchEvent(new app.window.Event("input"));
  assert.match(el("songFolderPreview").textContent, /Только песни \/ Do I Wanna Know/);
  el("songLyricsLink").click(); await app.flush();
  assert.equal(el("songCandidates").children.length, 1);
  el("songCandidates").firstElementChild.click(); await app.flush();
  assert.equal(app.requests.some((request) => request.route === "/api/create-song-cards"), false);
  el("prepareSongButton").click(); await app.flush();
  const request = app.requests.find((item) => item.route === "/api/create-song-cards");
  assert.equal(request.body.prepareOnly, true);
  assert.equal(request.body.songTitle, "Arctic Monkeys — Do I Wanna Know?");
  assert.equal(el("songPhraseChoices").children.length, 2);
  assert.equal(app.requests.some((item) => item.route === "/api/import-cards/image"), false);
  const second = el("songPhraseChoices").querySelectorAll("input")[1];
  second.checked = false; second.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  assert.equal(el("createSongButton").textContent, "Создать карточки (1)");
  el("songWithImages").checked = false;
  el("songForm").dispatchEvent(new app.window.Event("submit", { cancelable: true })); await app.flush();
  const saved = app.getSaved().cards.filter((card) => card.folderPath === "Только песни / Arctic Monkeys / Do I Wanna Know?");
  assert.equal(saved.length, 1); assert.equal(saved[0].phrase, songDrafts[0].phrase);
  assert.equal(saved[0].textOnly, true); assert.equal(saved[0].imageUrl, "");
  assert.equal(app.api.currentCard().id, saved[0].id);
  assert.equal(el("songDialog").open, false);
});

test("song image failures retain saved cards and retry only failures in the chosen existing folder", async () => {
  let fails = true;
  const app = await launch({ songReply: () => ({ cards: songDrafts }), importImage: (body) => {
    if (fails && body.scene === songDrafts[1].scene) throw new Error("Image unavailable");
    return { imageUrl: "/images/song-test.png" };
  } });
  const el = (id) => app.document.getElementById(id);
  el("homeSongButton").click(); el("songTitleInput").value = "Do I Wanna Know?";
  app.state.songParentFolder = "Только песни / Моя музыка";
  el("songWithImages").checked = true;
  el("prepareSongButton").click(); await app.flush();
  el("songForm").dispatchEvent(new app.window.Event("submit", { cancelable: true })); await app.flush();
  assert.equal(app.state.cards.filter((card) => card.folderPath === "Только песни / Моя музыка").length, 1);
  assert.equal(el("songDialog").open, true);
  assert.equal(el("songPhraseChoices").children.length, 1);
  fails = false;
  el("songForm").dispatchEvent(new app.window.Event("submit", { cancelable: true })); await app.flush();
  assert.equal(app.state.cards.filter((card) => card.folderPath === "Только песни / Моя музыка").length, 2);
  assert.equal(app.requests.filter((item) => item.route === "/api/import-cards/image").length, 3);
});

test("user song fragments deduplicate choruses without losing punctuation or distinct phrases with the same word", async () => {
  const app = await launch({ songReply: () => ({ cards: [songDrafts[0], songDrafts[0], songDrafts[1]] }) });
  const el = (id) => app.document.getElementById(id);
  el("homeSongButton").click();
  app.document.querySelector('[data-song-source="lines"]').click();
  assert.equal(el("songTextField").hidden, false);
  el("songTitleInput").value = "My song";
  el("songTextInput").value = `${songDrafts[0].phrase}\n${songDrafts[0].phrase}\n${songDrafts[1].phrase}`;
  el("prepareSongButton").click(); await app.flush();
  const request = app.requests.find((item) => item.route === "/api/create-song-cards");
  assert.deepEqual(request.body.lines, songDrafts.map((draft) => draft.phrase));
  assert.equal(el("songPhraseChoices").children.length, 2);
  el("songTitleInput").dispatchEvent(new app.window.Event("input"));
  assert.equal(el("songPhrasePreview").hidden, true);
  assert.equal(el("createSongButton").hidden, true);
});

test("song previews arriving after a profile switch cannot be saved in the new profile", async () => {
  let resolve;
  const app = await launch({ songReply: () => new Promise((done) => { resolve = done; }) });
  const el = (id) => app.document.getElementById(id);
  el("homeSongButton").click(); el("songTitleInput").value = "My song";
  el("prepareSongButton").click(); await app.flush();
  app.state.profileId = "other";
  resolve({ cards: songDrafts }); await app.flush();
  assert.equal(el("songPhrasePreview").hidden, true);
  assert.equal(el("createSongButton").hidden, true);
});

test("song validation and failed preparation keep pasted lines and never start image requests", async () => {
  const app = await launch({ songReply: () => { throw new Error("DeepSeek failed: 503"); } });
  const el = (id) => app.document.getElementById(id);
  el("homeSongButton").click(); el("prepareSongButton").click(); await app.flush();
  assert.equal(app.requests.some((item) => item.route === "/api/create-song-cards"), false);
  app.document.querySelector('[data-song-source="lines"]').click();
  el("songTextInput").value = Array.from({ length: 25 }, (_, index) => `My own fragment number ${index}`).join("\n");
  el("prepareSongButton").click(); await app.flush();
  assert.match(el("songStatus").textContent, /24/);
  assert.equal(app.requests.some((item) => item.route === "/api/create-song-cards"), false);
  el("songTextInput").value = songDrafts[0].phrase;
  el("prepareSongButton").click(); await app.flush();
  assert.equal(el("songStatus").dataset.tone, "error");
  assert.equal(el("songTextInput").value, songDrafts[0].phrase);
  assert.equal(el("prepareSongButton").disabled, false);
  assert.equal(app.requests.some((item) => item.route === "/api/import-cards/image"), false);
});

test("the study menu edits the visible card and deletes it only after confirmation, including offline persistence", async () => {
  let approved = false;
  const app = await launch({ confirm: () => approved });
  app.api.mountainWorkspace.route("cards");
  const card = app.api.currentCard();
  const menu = app.document.getElementById("studySessionOptions");
  menu.setAttribute("open", "");
  app.document.getElementById("editStudyCardButton").click();
  assert.equal(menu.hasAttribute("open"), false);
  assert.equal(app.state.editingCardId, card.id);
  assert.equal(app.document.getElementById("manualPhraseInput").value, card.phrase);
  assert.equal(app.document.getElementById("cardCreatorDialog").open, true);
  app.document.getElementById("cancelEditButton").click();
  app.document.getElementById("cardCreatorDialog").close();
  app.setOffline(true);
  const size = app.state.cards.length;
  app.document.getElementById("deleteStudyCardButton").click();
  assert.equal(app.state.cards.length, size);
  assert.equal(app.api.currentCard().id, card.id);
  approved = true;
  menu.setAttribute("open", "");
  app.document.getElementById("deleteStudyCardButton").click();
  assert.equal(menu.hasAttribute("open"), false);
  assert.equal(app.state.cards.length, size - 1);
  assert.equal(app.state.cards.some((entry) => entry.id === card.id), false);
  const reloaded = await launch({ offline: true, initialStorage: [...app.storage] });
  assert.equal(reloaded.state.cards.some((entry) => entry.id === card.id), false);
  app.state.cards = [];
  app.api.renderStudy(0);
  assert.equal(app.document.getElementById("editStudyCardButton").disabled, true);
  assert.equal(app.document.getElementById("deleteStudyCardButton").disabled, true);
});

for (const minutes of [15, 30, 60]) {
  test(`finishing ${minutes} daily minutes celebrates the achievement and survives reload`, async () => {
    const key = "action-cards:study-time:v1:deck-workspace-test";
    const app = await launch({ initialStorage: [[key, JSON.stringify({ day: new Date().toDateString(), minutes, remaining: 1000 })]] });
    app.api.mountainWorkspace.route("cards");
    app.advanceTime(1000);
    app.tickTimer();
    const label = app.document.getElementById("studyTimeLabel");
    assert.equal(label.textContent, `Отличная работа! ${minutes} минут занятий`);
    assert.equal(label.dataset.status, "done");
    assert.equal(label.hidden, false);
    app.document.getElementById("revealStudyButton").click();
    assert.equal(label.dataset.status, "done");
    const reloaded = await launch({ initialStorage: [...app.storage] });
    reloaded.api.mountainWorkspace.route("cards");
    assert.equal(reloaded.document.getElementById("studyTimeLabel").textContent, label.textContent);
    assert.equal(reloaded.document.getElementById("studyTimeDialog").open, false);
  });
}

test("inactivity pauses the daily timer and flipping the card resumes it without a button", async () => {
  const app = await launch();
  const el = (id) => app.document.getElementById(id);
  app.api.mountainWorkspace.route("cards");
  assert.equal(el("studyTimeDialog").open, true);
  app.document.querySelector('[data-study-minutes="30"]').click();
  assert.equal(el("studyTimeDialog").open, false);
  assert.equal(app.storage.get("action-cards:study-duration:v1"), "30");
  app.advanceTime(60000);
  app.tickTimer();
  assert.match(el("studyTimeLabel").textContent, /Пауза через 5 с/);
  app.advanceTime(5000);
  app.tickTimer();
  assert.match(el("studyTimeLabel").textContent, /Пауза · 28:55/);
  assert.equal(el("studyTimeAction").hidden, true);
  el("revealStudyButton").click();
  assert.match(el("studyTimeLabel").textContent, /^28:55$/);
  app.api.mountainWorkspace.route("home");
  assert.equal(el("studyTimeLabel").hidden, true);
});

test("daily time survives leaving study, pagehide and a fresh launch, but resets on the next local day", async () => {
  const key = "action-cards:study-time:v1:deck-workspace-test";
  const app = await launch({ initialStorage: [
    ["action-cards:study-duration:v1", "30"],
    [key, JSON.stringify({ day: new Date().toDateString(), minutes: 30, remaining: 1440000 })],
  ] });
  const el = (id) => app.document.getElementById(id);
  app.api.mountainWorkspace.route("cards");
  assert.equal(el("studyTimeDialog").open, false);
  assert.equal(el("studyTimeLabel").textContent, "24:00");
  app.advanceTime(10000);
  app.api.mountainWorkspace.route("home");
  const balance = app.storage.get(key);
  app.advanceTime(120000);
  app.tickTimer();
  assert.equal(app.storage.get(key), balance);
  app.api.mountainWorkspace.route("cards");
  assert.match(el("studyTimeLabel").textContent, /^23:50$/);
  app.advanceTime(10000);
  app.window.dispatchEvent(new app.window.Event("pagehide"));
  const reloaded = await launch({ initialStorage: [...app.storage] });
  reloaded.api.mountainWorkspace.route("cards");
  assert.equal(reloaded.document.getElementById("studyTimeLabel").textContent, "23:40");
  assert.equal(reloaded.document.getElementById("studyTimeDialog").open, false);
  reloaded.api.mountainWorkspace.route("home");
  reloaded.advanceTime(36 * 60 * 60 * 1000);
  reloaded.api.mountainWorkspace.route("cards");
  assert.equal(reloaded.document.getElementById("studyTimeLabel").textContent, "30:00");
});

test("a modal, hidden tab and empty study screen stop counting time", async () => {
  const app = await launch({ initialStorage: [["action-cards:study-duration:v1", "15"]] });
  const el = (id) => app.document.getElementById(id);
  const key = "action-cards:study-time:v1:deck-workspace-test";
  app.api.mountainWorkspace.route("cards");
  el("studySessionOptions").setAttribute("open", "");
  app.tickTimer();
  const inMenu = app.storage.get(key);
  app.advanceTime(120000);
  app.tickTimer();
  assert.equal(app.storage.get(key), inMenu);
  el("studySessionOptions").removeAttribute("open");
  app.tickTimer();
  Object.defineProperty(app.document, "hidden", { configurable: true, value: true });
  app.document.dispatchEvent(new app.window.Event("visibilitychange"));
  const hidden = app.storage.get(key);
  app.advanceTime(120000);
  app.tickTimer();
  assert.equal(app.storage.get(key), hidden);
  Object.defineProperty(app.document, "hidden", { configurable: true, value: false });
  app.document.dispatchEvent(new app.window.Event("visibilitychange"));
  app.state.cards = [];
  app.api.renderStudy(0);
  const empty = app.storage.get(key);
  app.advanceTime(120000);
  app.tickTimer();
  assert.equal(el("studyTimeLabel").hidden, true);
  assert.equal(app.storage.get(key), empty);
});

test("offline edits survive reload and resend automatically when connection returns", async () => {
  const app = await launch({ offline: true });
  app.state.cards.push({ ...defaults.cards[0], id: "offline-personal", phrase: "My offline card." });
  app.api.saveCards(); await app.flush();
  assert.ok(app.storage.get("action-cards:pending:v1:deck-workspace-test"));
  const next = await launch({ offline: true, initialStorage: [...app.storage] });
  assert.ok(next.state.cards.some((card) => card.id === "offline-personal"));
  assert.match(next.document.getElementById("saveState").textContent, /устройстве/);
  next.setOffline(false);
  next.window.dispatchEvent(new next.window.Event("online")); await next.flush();
  assert.ok(next.getSaved().cards.some((card) => card.id === "offline-personal"));
  assert.equal(next.storage.get("action-cards:pending:v1:deck-workspace-test"), undefined);
  assert.equal(next.document.getElementById("saveState").textContent, "Сохранено");
});

test("restore adds missing cards, folders and both dictionaries without erasing current cards", async () => {
  const app = await launch();
  const copy = JSON.parse(JSON.stringify(app.api.profileSnapshot()));
  copy.data.cards = [{ ...defaults.cards[0], id: "restored-personal", phrase: "A restored card.", attempts: 4 }];
  copy.data.folders = ["Restored"];
  copy.data.polish = { words: [{ id: "pl-dom", word: "dom", translation: "дом" }] };
  copy.data.englishTrainer = { words: [{ id: "en-home", word: "home", translation: "дом" }] };
  const before = app.state.cards.length;
  await app.api.restoreProfileCopy(copy); await app.flush();
  assert.equal(app.state.cards.length, before + 1);
  assert.ok(app.state.cards.some((card) => card.id === "restored-personal" && card.attempts === 4));
  assert.ok(app.state.polish.words.some((word) => word.word === "dom"));
  assert.ok(app.state.englishTrainer.words.some((word) => word.word === "home"));
  assert.ok(app.state.folders.includes("Restored"));
  assert.ok(JSON.parse(app.storage.get("action-cards:backups:v1:deck-workspace-test")).length);
  assert.equal(app.getSaved().cards.length, before + 1);
  const after = app.state.cards.length;
  await assert.rejects(app.api.restoreProfileCopy({ broken: true }));
  assert.equal(app.state.cards.length, after);
  const differentProfile = JSON.parse(JSON.stringify(app.api.profileSnapshot()));
  differentProfile.data.cards = [{ ...app.state.cards[0], id: "another-profile-starter" }];
  await app.api.restoreProfileCopy(differentProfile); await app.flush();
  assert.equal(app.state.cards.length, after, "restoring another profile must not duplicate matching starter phrases");
});

test("a corrupt compatibility entry cannot erase the atomic snapshot or other dictionaries", async () => {
  const app = await launch();
  app.state.polish.words.push({ id: "saved-pl", word: "dom", translation: "дом" });
  app.api.saveCards(); await app.flush();
  const count = app.state.cards.length;
  app.storage.set("action-cards:cards:v1:deck-workspace-test", "broken");
  app.api.loadLocalCards();
  assert.equal(app.state.cards.length, count);
  assert.ok(app.state.polish.words.some((word) => word.word === "dom"));
});

test("full browser storage is surfaced instead of claiming local save success", async () => {
  const app = await launch({ offline: true, failLocalSave: true });
  app.api.saveCards(); await app.flush();
  assert.equal(app.state.localSaveFailed, true);
  assert.match(app.document.getElementById("saveState").textContent, /Не сохранено/);
});

function pointer(app, type, x, y, overrides = {}, target = app.document.getElementById("flashcard")) {
  const event = new app.window.Event(type, { bubbles: true, cancelable: true });
  Object.assign(event, { pointerId: 1, clientX: x, clientY: y, pointerType: "mouse", button: 0, isPrimary: true }, overrides);
  target.dispatchEvent(event);
  return event;
}

test("mountain workspace routes, saves themes and edits Notes offline without changing the card library", async () => {
  const app = await launch();
  const count = app.state.cards.length;
  assert.equal(app.document.body.dataset.screen, "home");
  assert.equal(app.document.querySelectorAll("#themeGrid button").length, 9);
  app.document.querySelector('[data-theme="forest"]').click(); await app.flush();
  assert.equal(app.state.workspace.theme, "forest");
  app.api.mountainWorkspace.route("notes");
  app.document.getElementById("newNoteButton").click();
  const title = app.document.getElementById("noteTitle"); title.value = "Coffee"; title.dispatchEvent(new app.window.Event("input"));
  const body = app.document.getElementById("noteBody"); body.value = "Would you like some coffee?\nХочешь кофе?"; body.dispatchEvent(new app.window.Event("input"));
  app.api.mountainWorkspace.route("home"); await app.flush();
  assert.equal(app.getSaved().workspace.notes[0].title, "Coffee");
  assert.equal(app.state.cards.length, count);
  const reloaded = await launch({ offline: true, initialStorage: [...app.storage] });
  assert.equal(reloaded.state.workspace.theme, "forest");
  reloaded.api.mountainWorkspace.route("notes");
  assert.match(reloaded.document.getElementById("notesList").textContent, /Coffee/);
  reloaded.document.querySelector("#notesList button").click();
  reloaded.document.getElementById("deleteNoteButton").click();
  assert.ok(reloaded.state.workspace.notes[0].deletedAt);
  reloaded.document.getElementById("undoNoteButton").click();
  assert.equal(reloaded.state.workspace.notes[0].deletedAt, 0);
  reloaded.document.getElementById("notesSearch").value = "not-found";
  reloaded.document.getElementById("notesSearch").dispatchEvent(new reloaded.window.Event("input"));
  assert.match(reloaded.document.getElementById("notesList").textContent, /Ничего не найдено/);
  reloaded.document.getElementById("profileInput").value = "another-profile";
  reloaded.document.getElementById("loadProfileButton").click(); await reloaded.flush();
  assert.equal(reloaded.state.workspace.notes.length, 0);
  assert.equal(reloaded.state.workspace.theme, "alpine");
});

test("Notes word selection uses only selected vocabulary, preserves phrases and opens normal practice", async () => {
  const app = await launch();
  const cards = app.state.cards.length;
  app.api.mergeEnglishTrainerWords([{ word: "pick up", translation: "поднять" }, { word: "phone", translation: "телефон" }, { word: "table", translation: "стол" }]);
  app.api.mountainWorkspace.route("notes");
  app.document.getElementById("openNoteWordsButton").click();
  for (const word of ["pick up", "phone"]) {
    const input = [...app.document.querySelectorAll("#noteWordChoices input")].find((item) => item.getAttribute("aria-label") === word);
    assert.ok(input); input.checked = true; input.dispatchEvent(new app.window.Event("change"));
  }
  const search = app.document.getElementById("noteWordsSearch"); search.value = "нет такого слова"; search.dispatchEvent(new app.window.Event("input"));
  assert.match(app.document.getElementById("noteWordChoices").textContent, /Ничего не найдено/);
  assert.match(app.document.getElementById("noteWordsCount").textContent, /2 из 5/);
  app.document.getElementById("createNoteExerciseButton").click(); await app.flush();
  const request = app.requests.findLast((item) => item.route.endsWith("create-exercise"));
  assert.deepEqual(request.body.words.map((word) => word.word), ["phone", "pick up"]);
  assert.equal(request.body.requireAllFocus, true);
  assert.equal(app.state.englishPractice, "sentences");
  assert.equal(app.document.body.dataset.screen, "learn");
  assert.equal(app.document.getElementById("noteWordsDialog").open, false);
  assert.equal(app.state.cards.length, cards);
  assert.equal(app.state.englishTrainerHintVisible, false);
  app.api.mountainWorkspace.route("notes");
  app.document.getElementById("newNoteButton").click();
  const body = app.document.getElementById("noteBody"); body.value = "Я хочу чашку кофе."; body.dispatchEvent(new app.window.Event("input"));
  app.document.getElementById("practiceNoteButton").click();
  assert.equal(app.document.getElementById("englishTrainerTextDialog").open, true);
  assert.equal(app.document.getElementById("englishTrainerManualPromptInput").value, "Я хочу чашку кофе.");
});

test("Notes word exercise errors keep the selection and cancellation cannot replace the current exercise", async () => {
  const app = await launch();
  app.api.mountainWorkspace.route("notes"); app.document.getElementById("openNoteWordsButton").click();
  const input = app.document.querySelector("#noteWordChoices input"); input.checked = true; input.dispatchEvent(new app.window.Event("change"));
  app.setOffline(true); app.document.getElementById("createNoteExerciseButton").click(); await app.flush();
  assert.equal(app.document.getElementById("noteWordsDialog").open, true);
  assert.match(app.document.getElementById("noteWordsCount").textContent, /1 из 5/);
  assert.ok(app.document.getElementById("noteWordsStatus").textContent);
  assert.equal(app.document.getElementById("createNoteExerciseButton").disabled, false);
  app.setOffline(false); app.document.getElementById("createNoteExerciseButton").click(); app.document.getElementById("closeNoteWordsButton").click(); await app.flush();
  assert.equal(app.document.body.dataset.screen, "notes");
  assert.equal(app.state.englishTrainer.currentExercise, null);
});

test("Notes switches word dictionaries and creates Polish practice without unrelated prefetch", async () => {
  const app = await launch();
  app.state.polish.words = [{ word: "dom", translation: "дом" }, { word: "być", translation: "быть" }, { word: "mieć", translation: "иметь" }];
  app.api.mountainWorkspace.route("notes"); app.document.getElementById("openNoteWordsButton").click();
  app.document.querySelector('#noteWordsLanguage option[value="polish"]').selected = true;
  app.document.getElementById("noteWordsLanguage").dispatchEvent(new app.window.Event("change"));
  assert.equal(app.document.querySelectorAll("#noteWordChoices input").length, 3);
  const input = app.document.querySelector('#noteWordChoices input[aria-label="dom"]'); input.checked = true; input.dispatchEvent(new app.window.Event("change"));
  app.document.getElementById("createNoteExerciseButton").click(); await app.flush();
  assert.equal(app.state.language, "polish");
  assert.equal(app.state.polish.currentExercise.expectedPl, "Podnieś telefon.");
  assert.equal(app.requests.filter((item) => item.route === "/api/polish/create-exercise").length, 1);
  assert.equal(app.state.polishHintVisible, false);
});

test("Notes preserves selected words after exhausted repair and does not retry a validation rejection", async () => {
  const app = await launch({ exerciseFailureStatus: 422 });
  app.api.mountainWorkspace.route("notes"); app.document.getElementById("openNoteWordsButton").click();
  const input = app.document.querySelector("#noteWordChoices input"); input.checked = true; input.dispatchEvent(new app.window.Event("change"));
  app.document.getElementById("createNoteExerciseButton").click(); await app.flush();
  assert.equal(app.requests.filter((request) => request.route.endsWith("create-exercise")).length, 1);
  assert.equal(app.document.getElementById("noteWordsDialog").open, true);
  assert.equal(app.document.querySelector("#noteWordChoices input").checked, true);
  assert.equal(app.document.getElementById("createNoteExerciseButton").disabled, false);
  assert.match(app.document.getElementById("noteWordsStatus").textContent, /Выбранные слова сохранены/);
  assert.equal(app.state.englishTrainer.currentExercise, null);
});

test("favorites select only bookmarked cards and progress is computed from actual reviews", async () => {
  const app = await launch();
  app.api.mountainWorkspace.route("learn");
  const card = app.api.currentCard();
  app.document.getElementById("favoriteCardButton").click();
  assert.equal(app.state.workspace.favorites[0].id, card.id);
  app.document.getElementById("homeFavoritesButton").click();
  assert.deepEqual(Array.from(app.state.studySettings.selection.cardIds), [card.id]);
  assert.equal(app.state.englishPractice, "cards");
  app.document.getElementById("favoriteCardButton").click();
  assert.equal(app.state.workspace.favorites[0].active, false);
  app.api.mountainWorkspace.route("progress");
  assert.equal(app.document.querySelectorAll("#progressChart > div").length, 7);
  app.document.querySelector('[data-progress-days="365"]').click();
  assert.equal(app.document.querySelectorAll("#progressChart > div").length, 12);
  assert.match(app.document.getElementById("progressTotals").textContent, /Карточек в базе/);
  app.document.getElementById("polishModeButton").click();
  app.api.mountainWorkspace.route("home");
  app.document.querySelector("#homeFolders button").click();
  assert.equal(app.state.language, "english");
  assert.equal(app.state.englishPractice, "cards");
  assert.equal(app.document.body.dataset.screen, "learn");
});

test("offline packs prefetch starter images, retain partial successes and keep profile caches separate", async () => {
  const stores = new Map();
  const cachesMock = { open: async (name) => {
    if (!stores.has(name)) stores.set(name, new Map()); const cache = stores.get(name);
    return { match: async (url) => cache.get(String(url)), put: async (url, response) => { cache.set(String(url), response); } };
  }, delete: async (name) => stores.delete(name) };
  const app = await launch({ cachesMock }); await app.flush();
  const profile = app.state.profileId;
  const key = `action-cards:offline:v1:${profile}`;
  assert.equal(JSON.parse(app.storage.get(key)).cards.length, 20);
  app.document.getElementById("homeOfflineButton").click();
  assert.ok([...app.document.querySelectorAll("#offlineFolders input")].every((input) => !input.checked));
  app.document.getElementById("studyOfflineButton").click();
  assert.equal(app.state.studySettings.selection.cardIds.length, 20);
  assert.equal(app.document.body.dataset.screen, "learn");
  assert.equal(app.document.getElementById("offlineDialog").open, false);
  const legacy = defaults.cards.find((card) => card.imageUrl.startsWith("https://action-cards.ilya-kaltsou.workers.dev/images/"));
  await app.api.mountainWorkspace.downloadCards([legacy]);
  assert.ok(app.requests.some((request) => request.route === `/api/offline-image?url=${encodeURIComponent(legacy.imageUrl)}`));
  assert.ok(stores.get(key).has(legacy.imageUrl));
  app.setOffline(true);
  await app.api.mountainWorkspace.downloadCards([{ id: "missing", imageUrl: "/images/not-downloaded.png" }]);
  assert.equal(JSON.parse(app.storage.get(key)).cards.length, 21);
  assert.match(app.document.getElementById("offlineStatus").textContent, /Не удалось скачать: 1/);
  app.document.getElementById("clearOfflineButton").click(); await app.flush();
  assert.equal(stores.has(`action-cards:offline:v1:${profile}`), false);
  assert.equal(app.storage.has(key), false);
  assert.equal(app.state.cards.length, defaults.cards.length);
});

function touch(app, type, x, y, options = {}) {
  const point = { identifier: 7, clientX: x, clientY: y };
  const event = new app.window.Event(type, { bubbles: true, cancelable: options.cancelable !== false });
  Object.assign(event, {
    touches: options.touches || (type === "touchend" || type === "touchcancel" ? [] : [point]),
    changedTouches: options.changedTouches || [point],
  });
  (options.target || app.document.getElementById("flashcard")).dispatchEvent(event);
  return event;
}

function choosePracticeCheckbox(app, selector, value, checked) {
  const input = [...app.document.querySelectorAll(`${selector} input`)].find((item) => item.value === value);
  assert.ok(input, `Checkbox ${value} is present`);
  input.checked = checked;
  input.dispatchEvent(new app.window.Event("change", { bubbles: true }));
}

test("bulk import previews translations, retains partial successes and retries only remaining selected cards", async () => {
  const drafts = ["balance", "slide", "stack"].map((word, index) => ({ index, word, phrase: `${word} the cup.`, translation: "Действие с чашкой.", actionKey: word, scene: `Show ${word}.` }));
  let failOnce = true;
  const app = await launch({ importPlan: () => ({ cards: drafts, skipped: [{ phrase: "Pick up the cup.", duplicateOf: "Pick up the phone." }] }),
    importImage: ({ word }) => { if (word === "slide" && failOnce) { failOnce = false; throw new Error("image failed"); } return { imageUrl: "assets/test.jpg" }; } });
  const doc = app.document, count = app.state.cards.length;
  doc.getElementById("openCreatorButton").click();
  doc.getElementById("openCardImportButton").click();
  assert.equal(doc.getElementById("cardCreatorDialog").open, false);
  assert.equal(doc.getElementById("cardImportDialog").open, true);
  doc.getElementById("cardImportInput").value = "Balance the cup.\nSlide the cup.\nStack the cup.";
  doc.getElementById("prepareCardImportButton").click(); await app.flush();
  assert.equal([...doc.querySelectorAll("#cardImportPreview input")].filter((input) => input.checked).length, 3);
  assert.equal(doc.getElementById("cardImportSource").open, false);
  doc.getElementById("generateCardImportButton").click(); await app.flush();
  assert.equal(app.state.cards.length, count + 2);
  assert.equal([...doc.querySelectorAll("#cardImportPreview input")].filter((input) => input.checked).length, 1);
  assert.equal(app.getSaved().cards.length, count + 2);
  doc.getElementById("generateCardImportButton").click(); await app.flush();
  assert.equal(app.state.cards.length, count + 3);
  assert.equal(app.requests.filter((item) => item.route === "/api/import-cards/image").length, 4);
  assert.equal(doc.getElementById("generateCardImportButton").disabled, true);
  const reloaded = await launch({ saved: app.getSaved() });
  assert.equal(reloaded.state.cards.filter((card) => drafts.some((draft) => draft.actionKey === card.actionKey)).length, 3);
});

test("profile snapshot saves are serialized and retain the full completed import", async () => {
  let block = false, release;
  const gate = new Promise((resolve) => { release = resolve; });
  const app = await launch({ beforeSave: () => block ? gate : undefined });
  const originalCount = app.state.cards.length;
  const originalRequests = app.requests.filter((item) => item.route === "/api/cards").length;
  block = true;
  app.state.cards.push({ ...app.state.cards[0], id: "import-1" }); app.api.saveCards();
  app.state.cards.push({ ...app.state.cards[0], id: "import-2" }); app.api.saveCards();
  await app.flush();
  assert.equal(app.requests.filter((item) => item.route === "/api/cards").length, originalRequests + 1);
  release(); await app.flush();
  assert.equal(app.getSaved().cards.length, originalCount + 2);
  assert.deepEqual(app.getSaved().cards.slice(-2).map((card) => card.id), ["import-1", "import-2"]);
});

test("practice selection combines folders and individual cards without changing the library", async () => {
  const app = await launch();
  const doc = app.document;
  const originalCount = app.state.cards.length;
  const ids = [app.state.cards.find((card) => card.id.startsWith("basic-question-001")).id,
    app.state.cards.find((card) => card.id.startsWith("basic-action-001")).id];
  doc.getElementById("openStudyFoldersButton").click();
  choosePracticeCheckbox(app, "#practiceFolderChoices", "all", false);
  assert.equal(doc.getElementById("applyPracticeSelectionButton").disabled, true);
  choosePracticeCheckbox(app, "#practiceFolderChoices", "Стартовые / Вопросы", true);
  choosePracticeCheckbox(app, "#practiceFolderChoices", "Стартовые / Действия с предметами", true);
  assert.equal(doc.querySelectorAll("#practiceCardChoices input").length, 46);
  doc.getElementById("clearPracticeCardsButton").click();
  for (const id of ids) choosePracticeCheckbox(app, "#practiceCardChoices", id, true);
  doc.getElementById("applyPracticeSelectionButton").click();
  assert.equal(doc.getElementById("practiceSelectionDialog").open, false);
  assert.equal(app.state.cards.length, originalCount);
  assert.deepEqual(Array.from(app.state.studySettings.selection.cardIds).sort(), ids.sort());
  assert.equal(doc.querySelectorAll("#deckList .deck-item").length, originalCount);
  const reviewed = app.api.currentCard();
  touch(app, "touchstart", 100, 100);
  touch(app, "touchmove", 240, 110);
  touch(app, "touchend", 240, 110);
  assert.equal(reviewed.attempts, 1);
  assert.ok(ids.includes(app.api.currentCard().id));
  assert.notEqual(app.api.currentCard().id, reviewed.id);
  doc.querySelector('[data-study-mode="russian"]').click();
  await app.flush();
  assert.equal(app.getSaved().studySettings.selection.cardIds.length, 2);
  const reloaded = await launch({ saved: app.getSaved() });
  assert.deepEqual(Array.from(reloaded.state.studySettings.selection.cardIds).sort(), ids.sort());
  assert.ok(ids.includes(reloaded.api.currentCard().id));
  assert.equal(reloaded.state.studySettings.mode, "russian");
});

test("home exposes the pronunciation set and starts the folders selected with checkboxes instead of opening library management", async () => {
  const app = await launch(); const doc = app.document;
  const folders = [...doc.querySelectorAll("#homeFolders button")];
  assert.ok(folders.length > 6);
  assert.ok(folders.some((row) => row.textContent.includes("Разговорное произношение")));
  doc.getElementById("homeDeckButton").click();
  assert.equal(doc.getElementById("practiceSelectionDialog").open, true);
  assert.equal(doc.getElementById("deckDialog").open, false);
  assert.equal(doc.getElementById("practiceCardsStep").hasAttribute("open"), false);
  assert.equal(doc.getElementById("applyPracticeSelectionButton").textContent, "Учить выбранное");
  const search = doc.getElementById("practiceFolderSearch");
  search.value = "разговорное"; search.dispatchEvent(new app.window.Event("input"));
  assert.deepEqual([...doc.querySelectorAll("#practiceFolderChoices input")].map((input) => input.value), ["all", "Стартовые / Разговорное произношение"]);
  choosePracticeCheckbox(app, "#practiceFolderChoices", "all", false);
  choosePracticeCheckbox(app, "#practiceFolderChoices", "Стартовые / Разговорное произношение", true);
  search.value = "действия"; search.dispatchEvent(new app.window.Event("input"));
  choosePracticeCheckbox(app, "#practiceFolderChoices", "Стартовые / Действия с предметами", true);
  doc.getElementById("applyPracticeSelectionButton").click(); await app.flush();
  assert.equal(doc.body.dataset.section, "cards");
  assert.equal(doc.getElementById("practiceSelectionDialog").open, false);
  assert.deepEqual(Array.from(app.state.studySettings.selection.folderPaths), ["Стартовые / Действия с предметами", "Стартовые / Разговорное произношение"]);
  assert.equal(app.state.studySettings.selection.cardIds, null);
  const first = app.api.currentCard(); doc.getElementById("againButton").click();
  assert.notEqual(app.api.currentCard().folderPath, first.folderPath);
  const reloaded = await launch({ saved: app.getSaved(), initialStorage: [...app.storage] });
  reloaded.document.getElementById("homeDeckButton").click();
  const checked = [...reloaded.document.querySelectorAll("#practiceFolderChoices input")].filter((input) => input.checked).map((input) => input.value);
  assert.deepEqual(checked.sort(), Array.from(app.state.studySettings.selection.folderPaths).sort());
});

test("home set buttons open their exact folder and cancel never changes the current selection", async () => {
  const app = await launch(); const doc = app.document;
  [...doc.querySelectorAll("#homeFolders button")].find((row) => row.textContent.includes("Разговорное произношение")).click();
  assert.equal(doc.body.dataset.section, "cards");
  assert.equal(app.api.currentCard().folderPath, "Стартовые / Разговорное произношение");
  assert.equal(doc.getElementById("cardRussianPrompt").textContent, "What are you going to do?");
  app.api.mountainWorkspace.route("home");
  assert.match(doc.getElementById("homeCardCount").textContent, /Разговорное произношение/);
  const selection = JSON.stringify(app.state.studySettings.selection);
  doc.getElementById("homeDeckButton").click();
  choosePracticeCheckbox(app, "#practiceFolderChoices", "all", false);
  assert.equal(doc.getElementById("applyPracticeSelectionButton").disabled, true);
  doc.getElementById("closePracticeSelectionButton").click();
  assert.equal(JSON.stringify(app.state.studySettings.selection), selection);
  assert.equal(doc.body.dataset.section, "home");
});

test("a child folder can be excluded from a selected parent, including when the parent has its own cards", async () => {
  const app = await launch(); const doc = app.document;
  const base = app.state.cards[0];
  app.state.cards = [
    { ...base, id: "parent", phrase: "Parent", folderPath: "Group" },
    { ...base, id: "child-a", phrase: "Child A", folderPath: "Group / A" },
    { ...base, id: "child-b", phrase: "Child B", folderPath: "Group / B" },
  ];
  doc.getElementById("homeDeckButton").click();
  choosePracticeCheckbox(app, "#practiceFolderChoices", "all", false);
  choosePracticeCheckbox(app, "#practiceFolderChoices", "Group", true);
  choosePracticeCheckbox(app, "#practiceFolderChoices", "Group / A", false);
  const parent = [...doc.querySelectorAll("#practiceFolderChoices input")].find((input) => input.value === "Group");
  assert.equal(parent.checked, false); assert.equal(parent.indeterminate, true);
  doc.getElementById("applyPracticeSelectionButton").click(); await app.flush();
  assert.deepEqual(Array.from(app.state.studySettings.selection.folderPaths), ["Group"]);
  assert.deepEqual(Array.from(app.state.studySettings.selection.cardIds).sort(), ["child-b", "parent"]);
  const next = await launch({ saved: app.getSaved(), initialStorage: [...app.storage] });
  next.document.getElementById("homeDeckButton").click();
  const child = [...next.document.querySelectorAll("#practiceFolderChoices input")].find((input) => input.value === "Group / A");
  assert.equal(child.checked, false);
});

test("cancel, empty selection, search and select-all never silently alter saved practice", async () => {
  const app = await launch();
  const doc = app.document;
  doc.getElementById("openStudyFoldersButton").click();
  doc.getElementById("clearPracticeCardsButton").click();
  assert.equal(doc.getElementById("applyPracticeSelectionButton").disabled, true);
  doc.getElementById("applyPracticeSelectionButton").click();
  assert.equal(doc.getElementById("practiceSelectionDialog").open, true);
  doc.getElementById("closePracticeSelectionButton").click();
  assert.equal(app.state.studySettings.selection, undefined);
  doc.getElementById("openStudyFoldersButton").click();
  const input = doc.getElementById("practiceCardSearch");
  input.value = "Можешь поднести";
  input.dispatchEvent(new app.window.Event("input", { bubbles: true }));
  assert.equal(doc.querySelectorAll("#practiceCardChoices input").length, 1);
  const first = doc.querySelector("#practiceCardChoices input");
  choosePracticeCheckbox(app, "#practiceCardChoices", first.value, false);
  input.value = "no-match-at-all";
  input.dispatchEvent(new app.window.Event("input", { bubbles: true }));
  assert.equal(doc.querySelectorAll("#practiceCardChoices input").length, 0);
  assert.equal(doc.getElementById("applyPracticeSelectionButton").disabled, false);
  doc.getElementById("selectAllPracticeCardsButton").click();
  doc.getElementById("applyPracticeSelectionButton").click();
  assert.equal(app.state.studySettings.selection.cardIds, null);
  assert.deepEqual(Array.from(app.state.studySettings.selection.folderPaths), ["all"]);
});

test("sentence generation receives only selected card examples, even when siblings share a keyword", async () => {
  const app = await launch({ exerciseResponse: (body) => ({ promptRu: "Сначала подними телефон, затем поднеси его ближе.", expectedEn: "Pick up the phone and bring it closer.", usedWords: body.focusWords }) });
  const doc = app.document;
  const selected = app.state.cards.find((card) => card.word === "pick up");
  const second = app.state.cards.find((card) => card.word === "bring closer");
  app.state.cards.push({ ...selected, id: "same-word-unselected", phrase: "Pick up the suitcase." });
  doc.getElementById("englishSentencesTab").click();
  doc.getElementById("openTrainerCardSelectionButton").click();
  choosePracticeCheckbox(app, "#practiceFolderChoices", "all", false);
  choosePracticeCheckbox(app, "#practiceFolderChoices", "Стартовые / Действия с предметами", true);
  doc.getElementById("clearPracticeCardsButton").click();
  for (const card of [selected, second]) choosePracticeCheckbox(app, "#practiceCardChoices", card.id, true);
  doc.getElementById("applyPracticeSelectionButton").click();
  doc.getElementById("createEnglishTrainerExerciseButton").click();
  await app.flush();
  const request = app.requests.find((item) => item.route.includes("sentence-trainer/create-exercise"));
  assert.ok(request);
  assert.deepEqual(request.body.sourceCards.map((card) => card.phrase).sort(), [selected.phrase, second.phrase].sort());
  assert.deepEqual(request.body.words.map((word) => word.word).sort(), ["bring closer", "pick up"]);
  assert.ok(app.api.englishTrainerWords().length > 2);
  assert.equal(app.state.studySettings.selection, undefined);
  const reloaded = await launch({ saved: app.getSaved() });
  assert.deepEqual(Array.from(reloaded.state.englishTrainer.cardIds).sort(), [selected.id, second.id].sort());
  assert.equal(reloaded.api.englishTrainerVocabularyForExercise().length, 2);
});

test("all-folder sentence practice still restricts examples and vocabulary to explicitly selected cards", async () => {
  const app = await launch({ exerciseResponse: (body) => ({ promptRu: "Подними телефон и поднеси его ближе.", expectedEn: "Pick up the phone and bring it closer.", usedWords: body.focusWords }) });
  const doc = app.document;
  const cards = app.state.cards.filter((card) => ["pick up", "bring closer"].includes(card.word));
  doc.getElementById("englishSentencesTab").click();
  doc.getElementById("openTrainerCardSelectionButton").click();
  doc.getElementById("clearPracticeCardsButton").click();
  for (const card of cards) choosePracticeCheckbox(app, "#practiceCardChoices", card.id, true);
  doc.getElementById("applyPracticeSelectionButton").click();
  assert.deepEqual(Array.from(app.state.englishTrainer.folderPaths), ["all"]);
  doc.getElementById("createEnglishTrainerExerciseButton").click();
  await app.flush();
  const request = app.requests.find((item) => item.route.includes("sentence-trainer/create-exercise"));
  assert.ok(request);
  assert.deepEqual(request.body.sourceCards.map((card) => card.phrase).sort(), Array.from(cards, (card) => card.phrase).sort());
  assert.deepEqual(request.body.words.map((word) => word.word).sort(), ["bring closer", "pick up"]);
});

test("practice picker handles thousands of cards with bounded rendering and stable search selection", async () => {
  const app = await launch();
  app.state.cards = Array.from({ length: 1200 }, (_, index) => ({ ...app.state.cards[0], id: `large-${index}`, phrase: `Example ${index}`, folderPath: "Large" }));
  app.state.activeFolder = "all";
  const doc = app.document;
  doc.getElementById("openStudyFoldersButton").click();
  assert.equal(doc.querySelectorAll("#practiceCardChoices input").length, 100);
  assert.equal(doc.getElementById("morePracticeCardsButton").hidden, false);
  doc.getElementById("morePracticeCardsButton").click();
  assert.equal(doc.querySelectorAll("#practiceCardChoices input").length, 200);
  doc.getElementById("clearPracticeCardsButton").click();
  doc.getElementById("practiceCardSearch").value = "Example 1199";
  doc.getElementById("practiceCardSearch").dispatchEvent(new app.window.Event("input", { bubbles: true }));
  choosePracticeCheckbox(app, "#practiceCardChoices", "large-1199", true);
  doc.getElementById("applyPracticeSelectionButton").click();
  assert.deepEqual(Array.from(app.state.studySettings.selection.cardIds), ["large-1199"]);
  assert.equal(app.api.currentCard().id, "large-1199");
});

test("selected practice folders follow rename and deletion without falling back to unrelated cards", async () => {
  const app = await launch();
  app.state.studySettings.selection = { folderPaths: ["Стартовые / Вопросы"], cardIds: null };
  app.api.renameFolder("Стартовые / Вопросы", "Стартовые / Просьбы");
  assert.deepEqual(Array.from(app.state.studySettings.selection.folderPaths), ["Стартовые / Просьбы"]);
  assert.ok(app.api.currentCard());
  app.api.deleteFolder("Стартовые / Просьбы");
  assert.equal(app.api.currentCard(), null);
  assert.equal(app.state.cards.length, defaults.cards.length - 12);
});

test("newest sentence folder and card selection wins as one unit during profile merge", async () => {
  const app = await launch();
  const merged = app.api.mergeEnglishTrainerState(
    { folderPaths: ["Home"], cardIds: ["home-1"], folderUpdatedAt: 50 },
    { folderPaths: ["Actions"], cardIds: ["action-1"], folderUpdatedAt: 100 });
  assert.deepEqual(Array.from(merged.folderPaths), ["Actions"]);
  assert.deepEqual(Array.from(merged.cardIds), ["action-1"]);
  const cleared = app.api.mergeEnglishTrainerState(merged, { folderPaths: ["all"], cardIds: null, folderUpdatedAt: 200 });
  assert.equal(cleared.cardIds, null);
  assert.deepEqual(Array.from(cleared.folderPaths), ["all"]);
});

test("complete app startup adds basic action and question cards to an existing profile once", async () => {
  const app = await launch();
  assert.equal(app.state.cards.length, defaults.cards.length);
  assert.equal(app.state.cards.filter((card) => card.id.startsWith("basic-action-")).length, 20);
  assert.equal(app.state.cards.filter((card) => card.id.startsWith("basic-question-")).length, 12);
  await app.api.loadServerCards();
  assert.equal(app.state.cards.length, defaults.cards.length);
  const ids = [...app.document.querySelectorAll("[id]")].map((element) => element.id);
  assert.equal(ids.length, new Set(ids).size);
});

test("starter pack loads with the sync server unavailable and a stale folder selection", async () => {
  const app = await launch({ offline: true, storedFolder: "Deleted folder" });
  assert.equal(app.state.cards.length, defaults.cards.length);
  assert.equal(app.state.activeFolder, "all");
  assert.ok(app.document.querySelector("#cardImage").style.backgroundImage);
});

test("toolbar opens creation, songs, deck and dictionary in separate dialogs", async () => {
  const app = await launch();
  assert.equal(app.document.querySelector("#englishSentencesPractice").hidden, true);
  for (const [open, dialog, close] of [
    ["openCreatorButton", "cardCreatorDialog", "closeCreatorButton"],
    ["openSongButton", "songDialog", "closeSongButton"],
    ["openDeckButton", "deckDialog", "closeDeckButton"],
    ["openEnglishTrainerDictionaryButton", "englishTrainerDictionaryDialog", "closeEnglishTrainerDictionaryButton"],
  ]) {
    app.document.getElementById(open).click();
    assert.equal(app.document.getElementById(dialog).open, true);
    app.document.getElementById(close).click();
    assert.equal(app.document.getElementById(dialog).open, false);
  }
  assert.ok(app.document.querySelector("#folderTree").closest("#deckDialog"));
  assert.ok(app.document.querySelector("#englishTrainerWordsInput").closest("#englishTrainerDictionaryDialog"));
});

test("basic practice selects the folder and every action has its motion symbol", async () => {
  const app = await launch();
  app.document.querySelector("#startBasicActionsButton").click();
  await app.flush();
  assert.equal(app.state.activeFolder, "Стартовые / Действия с предметами");
  assert.equal(app.state.cards.length, defaults.cards.length);
  for (let index = 0; index < 20; index += 1) {
    app.api.renderStudy(index);
    assert.equal(app.document.querySelector("#cardMotion").hidden, false);
  }
  const down = app.state.cards.filter((card) => card.folderPath === app.state.activeFolder).findIndex((card) => card.phrase === "Put the cup down on the table.");
  app.api.renderStudy(down);
  assert.equal(app.document.querySelector("#cardMotionIcon").getAttribute("href"), "assets/icons.svg#arrow-down");
});

test("creating and editing a card work after moving the form into a dialog", async () => {
  const app = await launch();
  app.document.querySelector("#openCreatorButton").click();
  app.document.querySelector("#wordInput").value = "carry";
  app.document.querySelector("#generateButton").dispatchEvent(new app.document.defaultView.Event("submit", { bubbles: true, cancelable: true }));
  await app.flush();
  assert.equal(app.document.querySelector("#draftCard").hidden, false);
  app.document.querySelector("#saveDraftButton").click();
  assert.equal(app.state.cards.length, defaults.cards.length + 1);
  assert.equal(app.document.querySelector("#cardCreatorDialog").open, false);
  app.document.querySelector("#openDeckButton").click();
  app.document.querySelector(".edit-card-button").click();
  assert.equal(app.document.querySelector("#deckDialog").open, false);
  assert.equal(app.document.querySelector("#cardCreatorDialog").open, true);
  assert.equal(app.document.querySelector("#manualPhraseInput").value.length > 0, true);
});

test("sentence practice and manual-text hints remain available", async () => {
  const app = await launch();
  app.document.querySelector("#englishSentencesTab").click();
  assert.equal(app.document.querySelector("#englishCardsPractice").hidden, true);
  assert.equal(app.document.querySelector("#englishSentencesPractice").hidden, false);
  app.document.querySelector("#openEnglishTrainerTextButton").click();
  app.document.querySelector("#englishTrainerManualPromptInput").value = "Я несу сумку.";
  app.document.querySelector("#startEnglishTrainerManualPromptButton").click();
  await app.flush();
  assert.equal(app.document.querySelector("#englishTrainerExerciseCard").hidden, false);
  assert.ok(app.document.querySelector("#englishTrainerExerciseHint").textContent.includes("настоящее"));
  assert.equal(app.document.querySelector("#englishTrainerExerciseHint").classList.contains("is-hidden"), false);
  app.document.querySelector("#englishCardsTab").click();
  assert.equal(app.document.querySelector("#englishCardsPractice").hidden, false);
});

test("deleted basic cards stay deleted after reload", async () => {
  const app = await launch();
  const removed = app.state.cards.find((card) => card.id.startsWith("basic-action-"));
  app.state.cards = app.state.cards.filter((card) => card.id !== removed.id);
  app.api.saveCards();
  await app.flush();
  await app.api.loadServerCards();
  assert.equal(app.state.cards.length, defaults.cards.length - 1);
  assert.equal(app.state.cards.some((card) => card.id === removed.id), false);
});

test("the question starter pack upgrades existing profiles, preserves progress and stays deleted when removed", async () => {
  const oldCards = defaults.cards.filter((card) => !card.id.startsWith("basic-question-"));
  const existingCard = { ...oldCards[0], id: "my-existing-card", attempts: 8, correct: 6, level: 3 };
  const app = await launch({ saved: { cards: [existingCard], starterPacks: ["basic-actions-v1"] } });
  const questions = app.state.cards.filter((card) => card.folderPath === "Стартовые / Вопросы");
  assert.equal(questions.length, 12);
  assert.ok(questions.every((card) => card.textOnly && !card.imageUrl && card.patternTranslation));
  assert.equal(app.state.cards.find((card) => card.id === existingCard.id).attempts, 8);
  assert.equal(app.state.cards.find((card) => card.id === existingCard.id).level, 3);
  assert.ok(app.state.starterPacks.includes("basic-questions-v1"));
  const translated = app.api.englishTrainerWords("Стартовые / Вопросы");
  assert.equal(translated.length, 12);
  assert.ok(translated.every((word) => word.translation));
  assert.ok(translated.some((word) => word.word === "would you mind"));
  app.state.cards = app.state.cards.filter((card) => card.id !== questions[0].id);
  app.api.saveCards();
  await app.flush();
  const reloaded = await launch({ saved: app.getSaved() });
  assert.equal(reloaded.state.cards.filter((card) => card.id.startsWith("basic-question-")).length, 11);
  reloaded.document.getElementById("startBasicActionsButton").click();
  await reloaded.flush();
  assert.equal(reloaded.state.cards.filter((card) => card.id.startsWith("basic-question-")).length, 11);
});

test("cup continuation upgrades old profiles once, skips equivalent personal actions and preserves progress", async () => {
  const old = defaults.cards.filter((card) => !card.id.startsWith("cup-action-"));
  const personal = { id: "personal-handle", word: "hold by the handle", phrase: "Hold the bottle by the handle.", attempts: 7, correct: 5, level: 3 };
  const app = await launch({ saved: { cards: [...old, personal], starterPacks: ["basic-actions-v1", "basic-questions-v1"] } });
  const additions = app.state.cards.filter((card) => card.id.startsWith("cup-action-"));
  assert.equal(additions.length, 13);
  assert.ok(additions.every((card) => card.folderPath === "Стартовые / Действия с предметами" && card.imageUrl && card.translation && card.actionKey));
  assert.equal(app.state.cards.find((card) => card.id === personal.id).attempts, 7);
  assert.equal(app.state.cards.find((card) => card.id === personal.id).level, 3);
  app.state.cards = app.state.cards.filter((card) => card.id !== additions[0].id);
  app.api.saveCards(); await app.flush();
  const reloaded = await launch({ saved: app.getSaved() });
  assert.equal(reloaded.state.cards.filter((card) => card.id.startsWith("cup-action-")).length, 12);
  assert.equal(reloaded.state.cards.some((card) => card.id === additions[0].id), false);
});

test("kitchen dialogues upgrade old profiles once without replacing progress or duplicating a personal dialogue", async () => {
  const old = defaults.cards.filter((card) => !card.id.startsWith("kitchen-dialogue-"));
  old[0] = { ...old[0], attempts: 11, correct: 9, level: 4 };
  const source = require("../data/kitchen-dialogues.json");
  const personal = { ...old[0], ...source.cards[0], id: "personal-greeting", attempts: 5, correct: 4 };
  const app = await launch({ saved: { cards: [...old, personal], starterPacks: ["basic-actions-v1", "basic-questions-v1", "basic-cup-actions-v1"] } });
  const additions = app.state.cards.filter((card) => card.id.startsWith("kitchen-dialogue-"));
  assert.equal(additions.length, 22);
  assert.equal(app.state.cards.find((card) => card.id === old[0].id).attempts, 11);
  assert.equal(app.state.cards.find((card) => card.id === personal.id).attempts, 5);
  assert.equal(app.state.cards.filter((card) => card.phrase === personal.phrase).length, 1);
  assert.ok(additions.every((card) => card.folderPath === source.folderPath && card.imageUrl && !card.textOnly));
  assert.ok(additions.some((card) => card.phrase.startsWith("Be careful! Don’t spill the tea.")));
  app.state.cards = app.state.cards.filter((card) => card.id !== additions[0].id);
  app.api.saveCards(); await app.flush();
  const reloaded = await launch({ saved: app.getSaved() });
  assert.equal(reloaded.state.cards.filter((card) => card.id.startsWith("kitchen-dialogue-")).length, 21);
  assert.equal(reloaded.state.cards.some((card) => card.id === additions[0].id), false);
});

test("question starter examples do not duplicate matching personal cards", async () => {
  const personal = { ...defaults.cards.find((card) => card.id === "basic-question-001"), id: "my-question", folderPath: "Personal", attempts: 4 };
  const app = await launch({ saved: { cards: [personal], starterPacks: ["basic-actions-v1"] } });
  assert.equal(app.state.cards.filter((card) => card.phrase === personal.phrase).length, 1);
  assert.equal(app.state.cards.find((card) => card.id === "my-question").attempts, 4);
  assert.equal(app.state.cards.filter((card) => card.id.startsWith("basic-question-")).length, 11);
});

test("39 pronunciation pairs upgrade once, show standard English first in either mode and reveal translation separately", async () => {
  const app = await launch(); const doc = app.document;
  const pairs = app.state.cards.filter((card) => card.id.startsWith("spoken-english-"));
  assert.equal(pairs.length, 39);
  assert.ok(app.state.starterPacks.includes("spoken-english-v1"));
  for (const card of pairs) {
    assert.ok(card.standardPhrase && card.phrase && card.translation);
    assert.equal(card.textOnly, true); assert.equal(card.imageUrl, "");
  }
  const card = pairs[0];
  app.state.studySettings.selection = { folderPaths: ["all"], cardIds: [card.id] };
  app.api.mountainWorkspace.route("cards"); app.api.renderStudy(0);
  assert.equal(doc.getElementById("cardRussianPrompt").textContent, "What are you going to do?");
  assert.equal(doc.getElementById("cardRussianPrompt").lang, "en");
  assert.equal(doc.getElementById("cardImage").hidden, true);
  assert.equal(doc.getElementById("revealStudyButton").textContent, "Разговорный вариант");
  doc.getElementById("revealStudyButton").click();
  assert.equal(doc.getElementById("cardPhrase").textContent, "Whatcha gonna do?");
  assert.equal(doc.getElementById("cardAnswerImage").hidden, true);
  assert.equal(doc.getElementById("cardTranslation").hidden, false);
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), true);
  doc.getElementById("revealStudyButton").click();
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), false);
  assert.equal(doc.querySelector("#cardTranslation .translation-text").textContent, card.translation);
  doc.getElementById("revealStudyButton").click();
  assert.equal(app.state.flipped, false);
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), true);
  app.state.studySettings.mode = "russian"; app.api.renderStudy();
  assert.equal(doc.getElementById("cardRussianPrompt").textContent, card.standardPhrase);
  doc.getElementById("againButton").click(); await app.flush();
  const saved = app.getSaved().cards.find((entry) => entry.id === card.id);
  assert.equal(saved.standardPhrase, card.standardPhrase);
  assert.equal(saved.review.remaining, 1);
  assert.equal(saved.review.step, 0);
  const next = await launch({ saved: app.getSaved(), initialStorage: [...app.storage] });
  assert.equal(next.state.cards.filter((entry) => entry.standardPhrase).length, 39);
  assert.equal(next.state.cards.find((entry) => entry.id === card.id).review.memory.reps, 1);
  assert.equal(next.api.profileSnapshot().data.cards.find((entry) => entry.id === card.id).standardPhrase, card.standardPhrase);
  next.state.cards = next.state.cards.filter((entry) => entry.id !== card.id);
  next.api.saveCards(); await next.flush();
  const deleted = await launch({ saved: next.getSaved(), initialStorage: [...next.storage] });
  assert.equal(deleted.state.cards.filter((entry) => entry.standardPhrase).length, 38);
});

test("finishing today's five new cards pauses instead of flooding with the other starters, and resumes next day", async () => {
  const app = await launch(); const doc = app.document;
  app.api.mountainWorkspace.route("cards");
  const seen = new Set();
  for (let index = 0; index < 10; index += 1) {
    seen.add(app.api.currentCard().id); doc.getElementById("gotItButton").click();
  }
  assert.equal(seen.size, 5); assert.equal(app.api.currentCard(), null);
  assert.equal(doc.getElementById("studyPause").hidden, false);
  assert.equal(doc.getElementById("flashcard").hidden, true);
  assert.equal(doc.querySelector(".memory-controls").hidden, true);
  for (const id of ["againButton", "repeatStudyButton", "gotItButton", "revealStudyButton"]) assert.equal(doc.getElementById(id).disabled, true);
  const attempts = app.state.cards.reduce((total, card) => total + card.attempts, 0);
  app.api.renderStudy();
  assert.equal(app.state.cards.reduce((total, card) => total + card.attempts, 0), attempts);
  app.advanceTime(86400000);
  doc.dispatchEvent(new app.window.Event("visibilitychange"));
  assert.ok(app.api.currentCard());
  assert.equal(doc.getElementById("studyPause").hidden, true);
  assert.equal(doc.getElementById("flashcard").hidden, false);
  assert.equal(doc.querySelector(".memory-controls").hidden, false);
});

test("a newer forgotten answer wins over an older long due date during sync", async () => {
  const app = await launch(); const card = app.api.currentCard();
  app.document.getElementById("againButton").click(); await app.flush();
  const current = app.getSaved();
  const old = structuredClone(current); const stale = old.cards.find((entry) => entry.id === card.id);
  stale.nextReviewAt += 365 * 86400000; stale.updatedAt -= 1000; stale.lastReviewedAt -= 1000; stale.correct += 1;
  const reloaded = await launch({ saved: old, initialStorage: [...app.storage] });
  const restored = reloaded.state.cards.find((entry) => entry.id === card.id);
  assert.equal(restored.nextReviewAt, card.nextReviewAt);
  assert.equal(restored.correct, card.correct);
});

test("opening a library item beyond the active batch never opens another card by its old array index", async () => {
  const app = await launch(); const doc = app.document;
  doc.getElementById("openDeckButton").click();
  const cards = app.state.cards.filter((card) => card.id.startsWith("spoken-english-"));
  const target = cards.at(-1);
  const row = [...doc.querySelectorAll("#deckList .deck-item")].find((item) => item.querySelector("h3").textContent === target.phrase);
  assert.ok(row); row.click();
  assert.equal(app.api.currentCard().id, target.id);
  assert.equal(doc.getElementById("cardRussianPrompt").textContent, target.standardPhrase);
});

test("focused study preserves reveal order, repeat is ungraded and rating buttons use existing review logic", async () => {
  const app = await launch();
  const doc = app.document;
  app.api.mountainWorkspace.route("learn");
  assert.equal(doc.body.classList.contains("is-card-session"), true);
  const card = app.api.currentCard();
  const order = app.state.cards.map((entry) => entry.id);
  const before = card.attempts || 0;
  doc.getElementById("flashcard").click();
  assert.equal(doc.getElementById("cardAnswerImage").hidden, false);
  assert.equal(doc.querySelector("#cardAnswerImage img").getAttribute("src"), card.imageUrl);
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), true);
  doc.getElementById("cardTranslation").click();
  doc.getElementById("repeatStudyButton").click();
  assert.equal(app.api.currentCard().id, card.id);
  assert.equal(app.state.flipped, false);
  assert.equal(doc.getElementById("cardAnswerImage").hidden, true);
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), true);
  assert.equal(card.attempts || 0, before);
  assert.deepEqual(app.state.cards.map((entry) => entry.id), order);
  doc.getElementById("againButton").click();
  assert.equal(app.state.cards.find((entry) => entry.id === card.id).attempts, before + 1);
  const next = app.api.currentCard(); const nextAttempts = next.attempts || 0;
  doc.getElementById("gotItButton").click();
  assert.equal(app.state.cards.find((entry) => entry.id === next.id).attempts, nextAttempts + 1);
});

test("the three destinations keep reveal modes, real daily progress and profile tools consistent", async () => {
  const app = await launch(); const doc = app.document;
  assert.deepEqual(Array.from(doc.querySelectorAll(".main-dock button"), (button) => button.dataset.workspaceRoute), ["home", "cards", "texts"]);
  assert.equal(doc.body.dataset.section, "home");
  assert.equal(doc.getElementById("homeGoalCount").textContent, "0 из 7 повторений");
  doc.querySelector('[data-start-mode="russian"]').click();
  doc.querySelector('.main-dock [data-workspace-route="cards"]').click();
  assert.equal(doc.body.dataset.section, "cards");
  assert.equal(doc.getElementById("cardRussianPrompt").hidden, false);
  const reviewed = app.api.currentCard(); const attempts = reviewed.attempts;
  doc.getElementById("revealStudyButton").click();
  assert.equal(app.state.flipped, true);
  assert.equal(reviewed.attempts, attempts);
  assert.equal(app.api.activityTracker.summary().todayCount, 0);
  doc.getElementById("repeatStudyButton").click();
  assert.equal(app.api.activityTracker.summary().todayCount, 0);
  doc.getElementById("gotItButton").click();
  assert.equal(app.api.activityTracker.summary().todayCount, 1);
  assert.equal(doc.getElementById("homeGoalCount").textContent, "1 из 7 повторений");
  assert.equal(doc.getElementById("activityFlame").classList.contains("is-lit"), false);
  doc.querySelector('.main-dock [data-workspace-route="texts"]').click();
  assert.equal(doc.body.dataset.section, "texts");
  assert.equal(doc.getElementById("textsHeading").hidden, false);
  assert.equal(doc.getElementById("englishSentencesPractice").hidden, false);
  assert.equal(doc.body.classList.contains("is-card-session"), false);
  doc.getElementById("polishModeButton").click();
  assert.equal(doc.getElementById("workspaceLanguageLabel").textContent, "Polski");
  doc.getElementById("textsDictionaryButton").click();
  assert.equal(doc.getElementById("polishWordsDialog").open, true);
  doc.getElementById("closePolishWordsButton").click();
  assert.equal(doc.getElementById("polishWordsDialog").open, false);
  doc.querySelector('.main-dock [data-workspace-route="home"]').click();
  assert.equal(doc.getElementById("textsHeading").hidden, true);
  doc.getElementById("homeAddWordsButton").click();
  assert.equal(doc.getElementById("polishWordsDialog").open, true);
});

test("the reveal command never shows both languages at once and does not grade the card", async () => {
  const app = await launch(); const doc = app.document;
  app.api.mountainWorkspace.route("cards");
  doc.querySelector('[data-study-mode="picture"]').click();
  const card = app.api.currentCard(); const before = card.attempts;
  doc.getElementById("revealStudyButton").click();
  assert.equal(app.state.flipped, true);
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), true);
  assert.equal(doc.getElementById("revealStudyButton").textContent, "Показать перевод");
  doc.getElementById("revealStudyButton").click();
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), false);
  assert.equal(doc.getElementById("revealStudyButton").textContent, "К картинке");
  doc.getElementById("revealStudyButton").click();
  assert.equal(app.state.flipped, false);
  assert.equal(card.attempts, before);
  doc.getElementById("revealStudyButton").click();
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), true);
});

test("first-visit goal selection appears when starting cards, not over the new home screen", async () => {
  const app = await launch({ chooseGoal: false });
  assert.equal(app.document.getElementById("goalDialog").open, false);
  app.api.mountainWorkspace.route("cards");
  assert.equal(app.document.getElementById("goalDialog").open, true);
  app.document.querySelector('[data-goal-mode="medium"]').click();
  assert.equal(app.document.getElementById("goalDialog").open, false);
  assert.equal(app.state.activity.goalMode, "medium");
});

test("saved texts reopen offline per language without AI calls or consuming word priorities", async () => {
  const english = { id: "saved-en", promptRu: "Возьми телефон.", expectedEn: "Pick up the phone.", mode: "easy", usedWords: ["pick up"], createdAt: 123 };
  const polish = { id: "saved-pl", promptRu: "Я читаю книгу.", expectedPl: "Czytam książkę.", mode: "medium", createdAt: 456 };
  const app = await launch({ saved: { cards: defaults.cards.slice(0, 3), starterPacks: [], englishTrainer: { words: [{ word: "pick up", boostRemaining: 4 }], exercises: [english] }, polish: { words: [], exercises: [polish] } } });
  app.setOffline(true); const doc = app.document;
  const beforeCalls = app.requests.length;
  app.api.mountainWorkspace.route("texts");
  doc.querySelector('[data-text-view="library"]').click();
  assert.equal(doc.getElementById("textArchive").hidden, false);
  assert.match(doc.getElementById("textArchiveList").textContent, /Возьми телефон/);
  doc.querySelector("#textArchiveList button").click();
  await app.flush();
  assert.equal(app.state.englishTrainer.currentExercise.id, english.id);
  assert.equal(doc.body.dataset.textView, "create");
  assert.equal(app.state.englishTrainer.words[0].boostRemaining, 4);
  assert.equal(app.state.englishTrainerHintVisible, false);
  assert.equal(app.requests.slice(beforeCalls).some((request) => request.route.includes("create-exercise")), false);
  doc.getElementById("polishModeButton").click();
  doc.querySelector('[data-text-view="library"]').click();
  assert.match(doc.getElementById("textArchiveList").textContent, /Я читаю книгу/);
  assert.doesNotMatch(doc.getElementById("textArchiveList").textContent, /Возьми телефон/);
  doc.querySelector("#textArchiveList button").click();
  assert.equal(app.state.polish.currentExercise.id, polish.id);
  assert.equal(app.state.polishHintVisible, false);
  doc.querySelector('[data-text-view="library"]').click();
  doc.getElementById("newProfileButton").click(); await app.flush();
  assert.equal(doc.body.dataset.textView, "create");
  doc.querySelector('[data-text-view="library"]').click();
  assert.doesNotMatch(doc.getElementById("textArchiveList").textContent, /Я читаю книгу/);
});

test("focused study menu keeps library tools accessible and closes safely with Escape or mode changes", async () => {
  const app = await launch(); const doc = app.document;
  app.api.mountainWorkspace.route("learn");
  doc.getElementById("skipStudyTimeButton").click();
  const menu = doc.getElementById("studySessionOptions");
  const escape = () => { const event = new app.window.Event("keydown", { cancelable: true }); event.key = "Escape"; app.window.dispatchEvent(event); };
  menu.setAttribute("open", ""); escape();
  assert.equal(menu.hasAttribute("open"), false);
  assert.equal(doc.body.dataset.screen, "learn");
  menu.setAttribute("open", "");
  doc.querySelector('[data-study-command="openCreatorButton"]').click();
  assert.equal(doc.getElementById("cardCreatorDialog").open, true);
  assert.equal(menu.hasAttribute("open"), false);
  escape();
  assert.equal(doc.body.dataset.screen, "learn", "Escape belongs to the open dialog before it can close study");
  doc.getElementById("closeCreatorButton").click();
  menu.setAttribute("open", "");
  doc.getElementById("sessionSentencesButton").click();
  assert.equal(doc.body.classList.contains("is-card-session"), false);
  assert.equal(doc.getElementById("englishSentencesPractice").hidden, false);
  assert.equal(menu.hasAttribute("open"), false);
  doc.getElementById("englishCardsTab").click();
  assert.equal(doc.body.classList.contains("is-card-session"), true);
  doc.getElementById("sessionPolishButton").click();
  assert.equal(doc.body.classList.contains("is-card-session"), false);
  assert.equal(doc.getElementById("polishView").hidden, false);
  doc.getElementById("englishModeButton").click();
  doc.getElementById("skipStudyTimeButton").click();
  escape();
  assert.equal(doc.body.dataset.screen, "home");
  assert.equal(doc.body.classList.contains("is-card-session"), false);
  app.api.mountainWorkspace.route("learn");
  doc.getElementById("closeStudySessionButton").click();
  assert.equal(doc.body.dataset.screen, "home");
});

test("focused study cannot grade an empty folder and does not change saved progress on entry", async () => {
  const app = await launch(); const doc = app.document;
  const snapshot = app.api.profileSnapshot();
  app.api.mountainWorkspace.route("learn");
  assert.deepEqual(app.api.profileSnapshot().data, snapshot.data);
  app.state.activeFolder = "An empty folder";
  app.state.studySettings.selection = { folderPaths: ["An empty folder"], cardIds: null };
  app.api.renderStudy();
  for (const id of ["againButton", "repeatStudyButton", "gotItButton"]) assert.equal(doc.getElementById(id).disabled, true);
});

test("picture mode retains the picture, English answer and independently revealed translation", async () => {
  const app = await launch();
  const doc = app.document;
  assert.equal(app.state.studySettings.mode, "picture");
  assert.equal(doc.querySelector('[data-study-mode="picture"]').getAttribute("aria-pressed"), "true");
  assert.equal(doc.getElementById("cardImage").hidden, false);
  assert.equal(doc.getElementById("cardRussianPrompt").hidden, true);
  assert.equal(doc.getElementById("cardAnswerImage").hidden, true);
  assert.equal(doc.getElementById("cardBack").getAttribute("aria-hidden"), "true");
  doc.getElementById("flashcard").click();
  assert.equal(app.state.flipped, true);
  assert.equal(doc.getElementById("cardBack").hasAttribute("inert"), false);
  assert.equal(doc.getElementById("cardTranslation").hidden, false);
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), true);
  doc.getElementById("cardTranslation").click();
  assert.equal(doc.querySelector("#cardTranslation .translation-text").textContent, app.api.currentCard().translation);
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), false);
  assert.equal(app.state.flipped, true);
});

test("text-only questions show Russian first, English and a construction on flip, and support swipes", async () => {
  const app = await launch();
  const doc = app.document;
  app.state.activeFolder = "Стартовые / Вопросы";
  app.api.renderStudy(0);
  const card = app.api.currentCard();
  assert.equal(card.textOnly, true);
  assert.equal(app.state.studySettings.mode, "picture");
  assert.equal(doc.getElementById("cardImage").hidden, true);
  assert.equal(doc.querySelector('[data-study-mode="picture"]').disabled, true);
  assert.equal(doc.querySelector('[data-study-mode="russian"]').getAttribute("aria-pressed"), "true");
  assert.equal(doc.getElementById("cardRussianPrompt").hidden, false);
  assert.equal(doc.getElementById("cardRussianPrompt").textContent, card.translation);
  assert.equal(doc.getElementById("cardAnswerImage").hidden, true);
  assert.equal(doc.getElementById("cardTranslation").hidden, true);
  doc.getElementById("flashcard").click();
  assert.equal(app.state.flipped, true);
  assert.equal(doc.getElementById("cardPhrase").textContent, card.phrase);
  assert.equal(doc.getElementById("cardPattern").hidden, false);
  assert.equal(doc.getElementById("cardPattern").textContent, `${card.word} — ${card.patternTranslation}`);
  assert.equal(doc.getElementById("flashcard").getAttribute("aria-label"), "Показать русский текст");
  touch(app, "touchstart", 100, 100);
  touch(app, "touchmove", 220, 120);
  touch(app, "touchend", 220, 120);
  assert.equal(card.attempts, 1);
  assert.notEqual(app.api.currentCard().id, card.id);
  assert.equal(doc.getElementById("cardImage").hidden, true);
  await app.flush();
  const restarted = await launch({ saved: app.getSaved() });
  assert.equal(restarted.state.cards.find((item) => item.id === card.id).textOnly, true);
  app.state.activeFolder = "Стартовые / Действия с предметами";
  app.api.renderStudy(0);
  assert.equal(doc.getElementById("cardImage").hidden, false);
  assert.equal(doc.getElementById("cardPattern").hidden, true);
  assert.equal(doc.querySelector('[data-study-mode="picture"]').disabled, false);
  assert.equal(app.requests.filter((item) => item.route.startsWith("/api/create")).length, 0);
});

test("Russian mode starts with Russian and flips to English with a small existing image", async () => {
  const app = await launch();
  const doc = app.document;
  const card = app.api.currentCard();
  const order = app.state.cards.map((item) => item.id).join();
  const attempts = card.attempts;
  const reviews = app.state.activity.totalReviews;
  doc.querySelector('[data-study-mode="russian"]').click();
  assert.equal(app.state.flipped, false);
  assert.equal(doc.getElementById("cardRussianPrompt").textContent, card.translation);
  assert.equal(doc.getElementById("cardRussianPrompt").hidden, false);
  assert.equal(doc.getElementById("cardImage").hidden, true);
  assert.equal(doc.getElementById("cardMotion").hidden, true);
  assert.equal(doc.getElementById("cardBack").getAttribute("aria-hidden"), "true");
  assert.equal(doc.getElementById("cardBack").hasAttribute("inert"), true);
  doc.getElementById("flashcard").click();
  assert.equal(app.state.flipped, true);
  assert.equal(doc.getElementById("cardFront").hasAttribute("inert"), true);
  assert.equal(doc.getElementById("cardBack").getAttribute("aria-hidden"), "false");
  assert.equal(doc.getElementById("cardPhrase").textContent, card.phrase);
  assert.equal(doc.getElementById("cardAnswerImage").hidden, false);
  assert.ok(doc.getElementById("cardAnswerImage").style.backgroundImage.includes(card.imageUrl));
  assert.equal(doc.getElementById("cardTranslation").hidden, true);
  doc.getElementById("listenCardButton").click();
  assert.equal(app.state.flipped, true);
  assert.equal(app.state.cards.map((item) => item.id).join(), order);
  assert.equal(card.attempts, attempts);
  assert.equal(app.state.activity.totalReviews, reviews);
  assert.equal(app.requests.filter((item) => item.route.startsWith("/api/create")).length, 0);
  await app.flush();
  assert.equal(app.getSaved().studySettings.mode, "russian");
  const restarted = await launch({ saved: app.getSaved() });
  assert.equal(restarted.state.studySettings.mode, "russian");
  assert.equal(restarted.document.getElementById("cardRussianPrompt").hidden, false);
});

test("optional picture captions show multiline Russian dialogue, flip to English and preserve the saved mode and selection", async () => {
  const app = await launch(), doc = app.document;
  const dialogue = require("../data/kitchen-dialogues.json").cards[0];
  app.state.cards = [{ ...app.state.cards[0], ...dialogue, id: "dialogue-test" }];
  app.state.studySettings.selection = { folderPaths: ["all"], cardIds: ["dialogue-test"] };
  app.api.renderStudy(0);
  const card = app.api.currentCard(), attempts = card.attempts;
  const caption = doc.getElementById("cardPictureTranslation"), setting = doc.getElementById("showPictureTranslation");
  assert.equal(caption.hidden, true);
  setting.checked = true; setting.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  assert.equal(caption.hidden, false);
  assert.equal(caption.textContent, dialogue.translation.split("\n").map((line) => `— ${line}`).join("\n"));
  assert.equal(doc.getElementById("cardImage").hidden, false);
  assert.equal(doc.getElementById("cardRussianPrompt").hidden, true);
  assert.equal(doc.getElementById("flashcard").classList.contains("has-picture-translation"), true);
  caption.click();
  assert.equal(app.state.flipped, true);
  assert.equal(doc.getElementById("cardPhrase").textContent, dialogue.phrase.split("\n").map((line) => `— ${line}`).join("\n"));
  assert.equal(doc.getElementById("cardFront").hasAttribute("inert"), true);
  assert.equal(card.attempts, attempts);
  assert.equal(app.state.studySettings.mode, "picture");
  await app.flush();
  const restarted = await launch({ saved: app.getSaved() });
  assert.equal(restarted.state.studySettings.showPictureTranslation, true);
  assert.deepEqual(Array.from(restarted.state.studySettings.selection.cardIds), ["dialogue-test"]);
  assert.equal(restarted.document.getElementById("cardPictureTranslation").hidden, false);
  restarted.document.querySelector('[data-study-mode="russian"]').click();
  assert.equal(restarted.document.getElementById("cardPictureTranslation").hidden, true);
  assert.equal(restarted.document.getElementById("pictureTranslationSetting").hidden, true);
  restarted.document.querySelector('[data-study-mode="picture"]').click();
  assert.equal(restarted.document.getElementById("cardPictureTranslation").hidden, false);
  const checkbox = restarted.document.getElementById("showPictureTranslation");
  checkbox.checked = false; checkbox.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  await restarted.flush();
  const off = await launch({ saved: restarted.getSaved() });
  assert.equal(off.document.getElementById("cardPictureTranslation").hidden, true);
  assert.equal(off.document.getElementById("showPictureTranslation").checked, false);
});

test("picture captions survive swipes, do not expose blank captions and never replace text-only practice", async () => {
  const app = await launch(), doc = app.document;
  const card = app.api.currentCard();
  const toggle = doc.getElementById("showPictureTranslation");
  toggle.checked = true; toggle.dispatchEvent(new app.window.Event("change", { bubbles: true }));
  touch(app, "touchstart", 100, 100, { target: doc.getElementById("cardPictureTranslation") });
  touch(app, "touchmove", 230, 105); touch(app, "touchend", 230, 105);
  assert.equal(card.attempts, 1);
  assert.notEqual(app.api.currentCard().id, card.id);
  assert.equal(doc.getElementById("cardPictureTranslation").hidden, false);
  app.api.currentCard().imageUrl = ""; app.api.renderStudy();
  assert.equal(doc.getElementById("cardPictureTranslation").hidden, true);
  app.api.currentCard().textOnly = true; app.api.renderStudy();
  assert.equal(doc.getElementById("pictureTranslationSetting").hidden, true);
  assert.equal(doc.getElementById("cardRussianPrompt").hidden, false);
  app.state.cards = []; app.api.renderStudy();
  assert.equal(doc.getElementById("cardPictureTranslation").textContent, "");
  assert.equal(doc.getElementById("cardPictureTranslation").hidden, true);
  assert.equal(doc.getElementById("showPictureTranslation").disabled, true);
});

test("picture-caption preference uses newest synced settings and remains isolated offline between profiles", async () => {
  const app = await launch({ offline: true, localStudySettings: { mode: "picture", showPictureTranslation: true, updatedAt: 100 } });
  assert.equal(app.document.getElementById("showPictureTranslation").checked, true);
  app.document.getElementById("newProfileButton").click(); await app.flush();
  assert.equal(app.document.getElementById("showPictureTranslation").checked, false);
  app.document.getElementById("profileInput").value = "deck-workspace-test";
  app.document.getElementById("loadProfileButton").click(); await app.flush();
  assert.equal(app.document.getElementById("showPictureTranslation").checked, true);
  const remote = await launch({ localStudySettings: { mode: "picture", showPictureTranslation: true, updatedAt: 100 },
    saved: { cards: defaults.cards, studySettings: { mode: "picture", showPictureTranslation: false, updatedAt: 101 } } });
  assert.equal(remote.document.getElementById("showPictureTranslation").checked, false);
});

test("editing an existing dialogue sends and retains its original separate turns", async () => {
  const app = await launch(), doc = app.document;
  const dialogue = require("../data/kitchen-dialogues.json").cards[0];
  const card = { ...app.state.cards[0], ...dialogue, id: "editable-dialogue" };
  app.state.cards.push(card);
  app.api.startEditCard(card.id);
  assert.equal(doc.getElementById("manualPhraseInput").value, dialogue.phrase);
  doc.getElementById("generateButton").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
  await app.flush();
  assert.equal(app.requests.find((item) => item.route === "/api/create-card").body.phrase, dialogue.phrase);
  doc.getElementById("saveDraftButton").click();
  assert.equal(app.state.cards.find((item) => item.id === card.id).phrase, dialogue.phrase);
});

test("Russian-mode swipes rate exactly once and keep the next card in the chosen mode", async () => {
  const app = await launch();
  const doc = app.document;
  doc.querySelector('[data-study-mode="russian"]').click();
  const card = app.api.currentCard();
  const attempts = card.attempts;
  doc.getElementById("flashcard").click();
  touch(app, "touchstart", 100, 100, { target: doc.getElementById("cardPhrase") });
  touch(app, "touchmove", 220, 140, { target: doc.getElementById("cardPhrase") });
  touch(app, "touchend", 220, 140, { target: doc.getElementById("cardPhrase") });
  assert.equal(card.attempts, attempts + 1);
  assert.notEqual(app.api.currentCard().id, card.id);
  assert.equal(app.state.flipped, false);
  assert.equal(app.state.studySettings.mode, "russian");
  assert.equal(doc.getElementById("cardRussianPrompt").textContent, app.api.currentCard().translation);
  doc.querySelector('[data-study-mode="picture"]').click();
  assert.equal(app.state.flipped, false);
  assert.equal(doc.getElementById("cardImage").hidden, false);
  assert.equal(doc.getElementById("cardRussianPrompt").hidden, true);
  assert.equal(doc.getElementById("cardAnswerImage").hidden, true);
  assert.equal(doc.getElementById("cardTranslation").classList.contains("is-hidden"), true);
});

test("study mode chooses the newest local or remote preference and defaults safely for old profiles", async () => {
  for (const [local, remote, expected] of [
    [{ mode: "russian", updatedAt: 20 }, { mode: "picture", updatedAt: 10 }, "russian"],
    [{ mode: "picture", updatedAt: 10 }, { mode: "russian", updatedAt: 20 }, "russian"],
    [{ mode: "russian", updatedAt: 10 }, { mode: "picture", updatedAt: 20 }, "picture"],
    [{ mode: "unknown", updatedAt: -10 }, null, "picture"],
  ]) {
    const app = await launch({ localStudySettings: local, saved: { cards: defaults.cards, studySettings: remote } });
    assert.equal(app.state.studySettings.mode, expected);
  }
});

test("study mode survives offline reload and is isolated between profiles", async () => {
  const localStudySettings = { mode: "russian", updatedAt: 20 };
  const app = await launch({ offline: true, localStudySettings });
  assert.equal(app.state.studySettings.mode, "russian");
  app.document.getElementById("newProfileButton").click();
  await app.flush();
  assert.equal(app.state.studySettings.mode, "picture");
  app.document.getElementById("profileInput").value = "deck-workspace-test";
  app.document.getElementById("loadProfileButton").click();
  await app.flush();
  assert.equal(app.state.studySettings.mode, "russian");
});

test("Russian mode handles cards without translations or images and an empty deck without leaking English", async () => {
  const app = await launch();
  const doc = app.document;
  const card = app.api.currentCard();
  card.translation = " ";
  card.imageUrl = "";
  doc.querySelector('[data-study-mode="russian"]').click();
  assert.equal(doc.getElementById("cardRussianPrompt").textContent, "У этой карточки пока нет русского перевода.");
  assert.equal(doc.getElementById("cardAnswerImage").hidden, true);
  assert.equal(doc.getElementById("cardBack").hasAttribute("inert"), true);
  app.state.cards = [];
  app.api.renderStudy();
  assert.equal(doc.getElementById("cardRussianPrompt").textContent, "Добавь карточку для тренировки.");
  doc.getElementById("flashcard").click();
  assert.equal(app.state.flipped, false);
});

test("first mouse drag captures the card, shows green feedback and rates exactly once", async () => {
  const app = await launch();
  const element = app.document.getElementById("flashcard");
  const card = app.api.currentCard();
  const attempts = card.attempts;
  const correct = card.correct;
  assert.equal(pointer(app, "pointerdown", 100, 100).defaultPrevented, true);
  assert.equal(element.hasPointerCapture(1), true);
  assert.equal(pointer(app, "pointermove", 220, 105, {}, app.window).defaultPrevented, true);
  assert.equal(app.swipe.gesture.active, true);
  assert.equal(Number(element.style.getPropertyValue("--swipe-right-opacity")), 1);
  pointer(app, "pointerup", 220, 105);
  assert.equal(app.swipe.gesture, null);
  assert.equal(element.hasPointerCapture(1), false);
  assert.equal(card.attempts, attempts + 1);
  assert.equal(card.correct, correct + 1);
  assert.notEqual(app.api.currentCard().id, card.id);
  assert.equal(card.review.remaining, 4);
  assert.ok(card.nextReviewAt > card.lastReviewedAt);
  element.click();
  assert.equal(app.state.flipped, false);
  assert.equal(element.style.transform, "");
});

test("touch swipe shows red feedback and schedules an unknown card after one other rating", async () => {
  const app = await launch();
  const card = app.api.currentCard();
  const attempts = card.attempts;
  const correct = card.correct;
  touch(app, "touchstart", 200, 100);
  assert.equal(touch(app, "touchmove", 80, 110).defaultPrevented, true);
  assert.equal(Number(app.document.getElementById("flashcard").style.getPropertyValue("--swipe-left-opacity")), 1);
  touch(app, "touchend", 80, 110);
  assert.equal(card.attempts, attempts + 1);
  assert.equal(card.correct, correct);
  assert.equal(card.review.remaining, 1);
  assert.notEqual(app.api.currentCard().id, card.id);
  app.document.getElementById("againButton").click();
  assert.equal(app.api.currentCard().id, card.id);
  assert.equal(app.document.getElementById("reviewStatus").textContent, "Закрепление");
});

test("vertical touch motion leaves native page scrolling available without rating or flipping", async () => {
  const app = await launch();
  const card = app.api.currentCard();
  const attempts = card.attempts;
  touch(app, "touchstart", 100, 100);
  assert.equal(touch(app, "touchmove", 103, 200).defaultPrevented, false);
  assert.equal(app.swipe.gesture.axis, "y");
  assert.equal(touch(app, "touchmove", 230, 210).defaultPrevented, false);
  assert.equal(app.swipe.gesture.active, false);
  assert.equal(app.document.getElementById("flashcard").style.transform || "", "");
  touch(app, "touchend", 230, 210);
  assert.equal(card.attempts, attempts);
  app.document.getElementById("flashcard").click();
  assert.equal(app.state.flipped, false);
  app.advanceTime(500);
  pointer(app, "pointerdown", 100, 100);
  pointer(app, "pointerup", 100, 100);
  app.document.getElementById("flashcard").click();
  assert.equal(app.state.flipped, true);
  for (const id of ["listenCardButton", "cardTranslation"]) {
    pointer(app, "pointerdown", 100, 100, {}, app.document.getElementById(id));
    assert.equal(app.swipe.gesture, null);
  }
  pointer(app, "pointerdown", 100, 100, { button: 2 });
  assert.equal(app.swipe.gesture, null);
  pointer(app, "pointerdown", 100, 100, { isPrimary: false });
  assert.equal(app.swipe.gesture, null);
});

test("touch swipes work on the first attempt after vertical jitter in either direction", async () => {
  const app = await launch();
  const element = app.document.getElementById("flashcard");
  for (const direction of [-1, 1]) {
    const card = app.api.currentCard();
    const attempts = card.attempts;
    const correct = card.correct;
    touch(app, "touchstart", 200, 200);
    touch(app, "touchmove", 201, 203);
    assert.equal(app.swipe.gesture.active, false);
    assert.equal(element.hasPointerCapture(1), false);
    assert.equal(touch(app, "touchmove", 200 + direction * 20, 210).defaultPrevented, true);
    assert.equal(app.swipe.gesture.axis, "x");
    assert.equal(touch(app, "touchmove", 200 + direction * 120, 500).defaultPrevented, true);
    assert.equal(app.swipe.gesture.active, true);
    assert.ok(element.style.transform.includes(`translateX(${direction * 120}px)`));
    touch(app, "touchend", 200 + direction * 120, 500);
    assert.equal(card.attempts, attempts + 1);
    assert.equal(card.correct, correct + (direction > 0 ? 1 : 0));
  }
  assert.equal(touch(app, "touchmove", 200, 300, { target: app.window }).defaultPrevented, false);
  const css = fs.readFileSync(path.join(root, "public/styles.css"), "utf8");
  assert.match(css, /\.flashcard\s*\{[^}]*touch-action:\s*pan-y pinch-zoom\s*;/);
  assert.equal(app.listeners.find((listener) => listener.type === "touchmove").options.passive, false);
  assert.equal(app.listeners.find((listener) => listener.type === "touchmove").target, "card");
});

test("a touch swipe survives compatibility pointer cancellation and is rated only on touchend", async () => {
  const app = await launch();
  const card = app.api.currentCard();
  const attempts = card.attempts;
  pointer(app, "pointerdown", 100, 100, { pointerType: "touch" });
  assert.equal(app.swipe.gesture, null);
  touch(app, "touchstart", 100, 100);
  touch(app, "touchmove", 125, 104);
  for (const type of ["pointercancel", "lostpointercapture", "pointerup"]) {
    pointer(app, type, 230, 200, { pointerType: "touch" });
    assert.equal(app.swipe.gesture.axis, "x");
    assert.equal(card.attempts, attempts);
  }
  touch(app, "touchmove", 230, 200);
  touch(app, "touchend", 230, 200);
  touch(app, "touchend", 230, 200);
  assert.equal(card.attempts, attempts + 1);
  app.document.getElementById("flashcard").click();
  assert.equal(app.state.flipped, false);
});

test("touch cancellation, multitouch and window blur clear the gesture without rating", async () => {
  const app = await launch();
  const element = app.document.getElementById("flashcard");
  const card = app.api.currentCard();
  const attempts = card.attempts;
  for (const reason of ["cancel", "multitouch", "blur"]) {
    touch(app, "touchstart", 100, 100);
    touch(app, "touchmove", 230, 110);
    if (reason === "cancel") touch(app, "touchcancel", 230, 110);
    if (reason === "blur") app.window.dispatchEvent(new app.window.Event("blur"));
    if (reason === "multitouch") touch(app, "touchstart", 230, 110, {
      target: app.window,
      touches: [{ identifier: 7, clientX: 230, clientY: 110 }, { identifier: 8, clientX: 300, clientY: 110 }],
    });
    assert.equal(app.swipe.gesture, null);
    assert.equal(element.style.transform, "");
    touch(app, "touchend", 230, 110);
    assert.equal(card.attempts, attempts);
  }
  touch(app, "touchstart", 100, 100);
  touch(app, "touchmove", 230, 110);
  touch(app, "touchend", 230, 110);
  assert.equal(card.attempts, attempts + 1);
});

test("touch taps still flip the card and listening or translation controls never start a swipe", async () => {
  const app = await launch();
  touch(app, "touchstart", 100, 100);
  touch(app, "touchmove", 101, 102);
  touch(app, "touchend", 101, 102);
  app.document.getElementById("flashcard").click();
  assert.equal(app.state.flipped, true);
  for (const id of ["listenCardButton", "cardTranslation"]) {
    touch(app, "touchstart", 100, 100, { target: app.document.getElementById(id) });
    assert.equal(app.swipe.gesture, null);
  }
});

test("touch thresholds stay stable across layout changes and unrelated touchend is ignored", async () => {
  const app = await launch();
  const element = app.document.getElementById("flashcard");
  Object.defineProperty(element, "clientWidth", { value: 200, configurable: true });
  const card = app.api.currentCard();
  const attempts = card.attempts;
  touch(app, "touchstart", 100, 100);
  touch(app, "touchmove", 160, 110);
  Object.defineProperty(element, "clientWidth", { value: 600 });
  touch(app, "touchend", 160, 110, { changedTouches: [{ identifier: 8, clientX: 160, clientY: 110 }] });
  assert.equal(app.swipe.gesture.touchId, 7);
  assert.equal(card.attempts, attempts);
  touch(app, "touchend", 160, 110);
  assert.equal(card.attempts, attempts + 1);
});

test("a short horizontal touch drag does not flip or rate and a committed native scroll is not stolen", async () => {
  const app = await launch();
  const card = app.api.currentCard();
  const attempts = card.attempts;
  touch(app, "touchstart", 100, 100);
  touch(app, "touchmove", 120, 105);
  touch(app, "touchend", 120, 105);
  app.document.getElementById("flashcard").click();
  assert.equal(app.state.flipped, false);
  assert.equal(card.attempts, attempts);
  touch(app, "touchstart", 100, 100);
  touch(app, "touchmove", 230, 110, { cancelable: false });
  assert.equal(app.swipe.gesture.axis, "y");
  assert.equal(touch(app, "touchmove", 250, 110).defaultPrevented, false);
  touch(app, "touchend", 250, 110);
  assert.equal(card.attempts, attempts);
});

test("short drags and cancelled gestures reset cleanly without accidental answers", async () => {
  const app = await launch();
  const element = app.document.getElementById("flashcard");
  const card = app.api.currentCard();
  const attempts = card.attempts;
  pointer(app, "pointerdown", 100, 100);
  pointer(app, "pointermove", 120, 100, {}, app.window);
  pointer(app, "pointerup", 120, 100);
  element.click();
  assert.equal(app.state.flipped, false);
  assert.equal(card.attempts, attempts);
  for (const type of ["pointercancel", "lostpointercapture", "blur"]) {
    pointer(app, "pointerdown", 100, 100);
    pointer(app, "pointermove", 200, 100, {}, app.window);
    if (type === "blur") app.window.dispatchEvent(new app.window.Event("blur"));
    else pointer(app, type, 200, 100);
    assert.equal(app.swipe.gesture, null);
    assert.equal(element.style.transform, "");
    assert.equal(card.attempts, attempts);
  }
  const dragStart = new app.window.Event("dragstart", { bubbles: true, cancelable: true });
  element.dispatchEvent(dragStart);
  assert.equal(dragStart.defaultPrevented, true);
  pointer(app, "pointerdown", 100, 100);
  pointer(app, "pointermove", 210, 100, {}, app.window);
  pointer(app, "pointerup", 210, 100);
  assert.equal(card.attempts, attempts + 1);
});

test("a narrow card accepts a shorter swipe and ignores other fingers", async () => {
  const app = await launch();
  const element = app.document.getElementById("flashcard");
  Object.defineProperty(element, "clientWidth", { value: 200 });
  const card = app.api.currentCard();
  const attempts = card.attempts;
  pointer(app, "pointerdown", 100, 100);
  pointer(app, "pointermove", 200, 100, { pointerId: 2 }, app.window);
  pointer(app, "pointercancel", 200, 100, { pointerId: 2 });
  assert.equal(app.swipe.gesture.pointerId, 1);
  pointer(app, "pointermove", 160, 100, {}, app.window);
  pointer(app, "pointerup", 160, 100);
  assert.equal(card.attempts, attempts + 1);
});

test("sentence exercises use card vocabulary even with an empty trainer dictionary", async () => {
  const app = await launch();
  assert.equal(app.state.englishTrainer.words.length, 0);
  app.document.getElementById("englishSentencesTab").click();
  app.document.getElementById("createEnglishTrainerExerciseButton").click();
  await app.flush();
  const request = app.requests.find((item) => item.route === "/api/english/sentence-trainer/create-exercise");
  assert.ok(request);
  const keys = request.body.words.map((entry) => entry.word);
  assert.ok(keys.includes("pick up"));
  assert.ok(keys.includes("put down"));
  assert.equal(keys.length, new Set(keys).size);
  assert.equal(app.document.getElementById("englishTrainerExerciseCard").hidden, false);
  assert.equal(app.document.getElementById("englishTrainerStatus").textContent, "Задание готово.");
  assert.equal(app.document.getElementById("englishTrainerExerciseHint").classList.contains("is-hidden"), true);
  app.document.getElementById("englishTrainerAnswerInput").value = "Pick up the phone.";
  app.document.getElementById("checkEnglishTrainerAnswerButton").click();
  await app.flush();
  const check = app.requests.find((item) => item.route.includes("check-answer"));
  assert.ok(check.body.words.some((entry) => entry.word === "pick up"));
});

test("the common dictionary preserves manual translations and whole phrases without duplicates", async () => {
  const app = await launch();
  app.api.mergeEnglishTrainerWords([{ word: "PICK   UP", translation: "поднять", partOfSpeech: "phrase", boostRemaining: 6 }]);
  app.state.cards.push({ id: "duplicate", word: "Pick up", phrase: "Pick up the bag.", translation: "Подними сумку." });
  const words = app.api.englishTrainerWords();
  assert.equal(words.filter((entry) => entry.word === "pick up").length, 1);
  const phrase = words.find((entry) => entry.word === "pick up");
  assert.equal(phrase.translation, "поднять");
  assert.equal(phrase.boostRemaining, 6);
  const derived = words.find((entry) => entry.word === "put down");
  assert.equal(derived.translation, "");
  assert.ok(derived.notes.includes("Put the cup down"));
  app.document.getElementById("openEnglishTrainerDictionaryButton").click();
  assert.equal(app.document.getElementById("englishTrainerDictionarySummary").textContent, `${words.length} слов/фраз`);
  app.document.getElementById("englishTrainerDictionarySearch").value = "pick up";
  app.document.getElementById("englishTrainerDictionarySearch").dispatchEvent(new app.window.Event("input"));
  const matches = [...app.document.querySelectorAll("#englishTrainerDictionaryList article")];
  assert.equal(matches.filter((row) => row.querySelector("h3").textContent === "pick up").length, 1);
  assert.ok(matches.some((row) => row.querySelector("h3").textContent === "pick it up"));
});

test("new and edited card keywords appear automatically and all folders contribute", async () => {
  const app = await launch();
  app.state.activeFolder = "Стартовые / Действия с предметами";
  assert.ok(app.api.englishTrainerWords().some((entry) => entry.word === app.state.cards[0].word));
  app.state.cards.push({ id: "new", word: "come back", phrase: "Come back soon.", folderPath: "Other" });
  assert.ok(app.api.englishTrainerWords().some((entry) => entry.word === "come back"));
  app.state.cards.at(-1).word = "wander off";
  assert.equal(app.api.englishTrainerWords().some((entry) => entry.word === "come back"), false);
  assert.ok(app.api.englishTrainerWords().some((entry) => entry.word === "wander off"));
  app.state.cards.pop();
  assert.equal(app.api.englishTrainerWords().some((entry) => entry.word === "wander off"), false);
});

test("priorities and exclusions for card words persist without deleting flashcards", async () => {
  const app = await launch();
  const phrase = app.api.englishTrainerWords().find((entry) => entry.word === "pick up");
  app.api.boostEnglishTrainerWord(phrase.id);
  assert.equal(app.api.englishTrainerWords().find((entry) => entry.word === "pick up").boostRemaining, 8);
  await app.flush();
  await app.api.loadServerCards();
  assert.equal(app.api.englishTrainerWords().find((entry) => entry.word === "pick up").boostRemaining, 8);
  app.api.removeEnglishTrainerWord(phrase.id);
  await app.flush();
  await app.api.loadServerCards();
  assert.equal(app.api.englishTrainerWords().some((entry) => entry.word === "pick up"), false);
  assert.ok(app.state.cards.some((card) => card.word === "pick up"));
  const reloaded = await launch({ saved: app.getSaved() });
  assert.equal(reloaded.api.englishTrainerWords().some((entry) => entry.word === "pick up"), false);
  reloaded.api.mergeEnglishTrainerWords([{ word: "pick up", translation: "поднять" }]);
  assert.ok(reloaded.api.englishTrainerWords().some((entry) => entry.word === "pick up"));
});

test("offline profiles share card vocabulary with manual-text hints", async () => {
  const offline = await launch({ offline: true });
  assert.ok(offline.api.englishTrainerWords().length >= 3);
  const app = await launch();
  app.document.getElementById("openEnglishTrainerTextButton").click();
  app.document.getElementById("englishTrainerManualPromptInput").value = "Подними телефон.";
  app.document.getElementById("startEnglishTrainerManualPromptButton").click();
  await app.flush();
  const request = app.requests.find((item) => item.route.includes("prepare-manual"));
  assert.ok(request.body.words.some((entry) => entry.word === "pick up"));
});

test("first visit loads the remote word base before sending any profile updates", async () => {
  const app = await launch({ saved: {
    cards: defaults.cards,
    starterPacks: ["basic-actions-v1"],
    englishTrainer: { words: [{ id: "remote-word", word: "nevertheless", translation: "тем не менее", boostRemaining: 3 }] },
  } });
  assert.ok(app.api.englishTrainerWords().some((entry) => entry.word === "nevertheless" && entry.boostRemaining === 3));
  const updates = app.requests.filter((item) => item.body?.profile);
  assert.ok(updates.length > 0);
  assert.ok(updates.every((item) => item.body.cards.length >= defaults.cards.length));
  assert.ok(updates.every((item) => item.body.englishTrainer.words.some((entry) => entry.word === "nevertheless")));
});

test("word selection prioritises less-practised card words and rotates after each exercise", async () => {
  const app = await launch();
  app.state.englishTrainer.exercises = [{ usedWords: ["pick up", "put down"] }];
  const words = app.api.englishTrainerVocabularyForExercise();
  assert.ok(words.findIndex((word) => word.word === "pick up") > 10);
  assert.ok(words.findIndex((word) => word.word === "put down") > 10);
  assert.ok(words.some((word) => word.word === "turn upside down"));
  const selected = words[0].word;
  app.state.englishTrainer.exercises.unshift({ usedWords: [selected] });
  assert.notEqual(app.api.englishTrainerVocabularyForExercise()[0].word, selected);
});

test("a repeated AI answer is rejected and a fresh exercise is requested automatically", async () => {
  const old = { id: "old", promptRu: "Я ставлю чайник.", expectedEn: "I start the kettle.", usedWords: ["start"] };
  const app = await launch({ exerciseResponse: (body, call) => call === 1
    ? { ...old, promptRu: "Я ставлю чайник!" }
    : { promptRu: "Сегодня мы аккуратно переносим коробку.", expectedEn: "Today we carry the box carefully.", usedWords: body.focusWords } });
  app.state.englishTrainer.exercises = [old];
  app.state.englishTrainer.currentExercise = old;
  app.document.getElementById("createEnglishTrainerExerciseButton").click();
  await app.flush();
  const requests = app.requests.filter((item) => item.route.includes("create-exercise"));
  assert.equal(requests.length, 2);
  assert.ok(requests[1].body.recentExercises.some((item) => item.promptRu === "Я ставлю чайник!"));
  assert.equal(app.state.englishTrainer.currentExercise.expectedEn, "Today we carry the box carefully.");
  assert.equal(app.state.englishTrainer.exercises.length, 2);
});

test("duplicate English answers and minor reordering are recognised independently of Russian prompts", async () => {
  const app = await launch();
  assert.equal(app.api.englishExerciseTextsMatch("Pick up the phone.", "PICK UP THE PHONE!"), true);
  assert.equal(app.api.englishExerciseTextsMatch("I carefully carry the laptop home today.", "Today I carry the laptop home carefully."), true);
  assert.equal(app.api.englishExerciseTextsMatch("I lift the box.", "I lower the box."), false);
  assert.equal(app.api.englishExerciseTextsMatch("", ""), false);
});

test("repeated responses have a retry limit and never replace the previous exercise", async () => {
  const old = { id: "old", promptRu: "Подними телефон.", expectedEn: "Pick up the phone.", usedWords: ["pick up"] };
  const app = await launch({ exerciseResponse: (body) => ({ ...old, promptRu: "Возьми телефон.", usedWords: body.focusWords }) });
  app.state.englishTrainer.exercises = [old];
  app.state.englishTrainer.currentExercise = old;
  app.document.getElementById("createEnglishTrainerExerciseButton").click();
  app.document.getElementById("createEnglishTrainerExerciseButton").click();
  await app.flush();
  assert.equal(app.requests.filter((item) => item.route.includes("create-exercise")).length, 3);
  assert.equal(app.state.englishTrainer.currentExercise.id, "old");
  assert.equal(app.state.englishTrainer.exercises.length, 1);
  assert.ok(app.document.getElementById("englishTrainerStatus").textContent.includes("AI повторил"));
  assert.equal(app.document.getElementById("createEnglishTrainerExerciseButton").disabled, false);
});

test("an exercise must use its selected card word and sentence types keep rotating after history fills", async () => {
  const app = await launch({ exerciseResponse: (body, call) => ({
    promptRu: `Новое задание ${call}.`, expectedEn: `New exercise ${call}.`, usedWords: call === 1 ? ["not in vocabulary"] : body.focusWords,
  }) });
  app.state.englishTrainer.exercises = Array.from({ length: 30 }, (_, index) => ({ promptRu: `Ранее ${index}.`, expectedEn: `Earlier ${index}.`, usedWords: [] }));
  app.state.englishTrainer.currentExercise = { exerciseStyle: "question" };
  const exercise = await app.api.fetchEnglishTrainerExercise(10, "hard");
  const requests = app.requests.filter((item) => item.route.includes("create-exercise"));
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body.exerciseStyle, "statement");
  assert.equal(requests[0].body.mode, "hard");
  assert.equal(requests[0].body.count, 10);
  assert.ok(exercise.usedWords.includes(requests[0].body.focusWords[0]));
});

test("consecutive clicks produce different focus words and persist the rotation through reload", async () => {
  const app = await launch({ exerciseResponse: (body, call) => ({
    promptRu: `Задание номер ${call}.`, expectedEn: `Exercise number ${call}.`, usedWords: body.focusWords,
  }) });
  const button = app.document.getElementById("createEnglishTrainerExerciseButton");
  button.click();
  await app.flush();
  button.click();
  await app.flush();
  const requests = app.requests.filter((item) => item.route.includes("create-exercise"));
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].body.focusWords[0], requests[1].body.focusWords[0]);
  assert.notEqual(requests[0].body.exerciseStyle, requests[1].body.exerciseStyle);
  assert.equal(requests[1].body.recentExercises[0].expectedEn, "Exercise number 1.");
  const reloaded = await launch({ saved: app.getSaved() });
  assert.equal(reloaded.state.englishTrainer.exercises.length, 2);
  assert.equal(reloaded.state.englishTrainer.currentExercise.exerciseStyle, requests[1].body.exerciseStyle);
});

function chooseTrainerFolder(app, folder) {
  toggleTrainerFolder(app, "all", true);
  if (folder !== "all") toggleTrainerFolder(app, folder, true);
}

function toggleTrainerFolder(app, folder, checked) {
  const checkbox = [...app.document.querySelectorAll("#englishTrainerFolderChoices input")].find((input) => input.value === folder);
  assert.ok(checkbox, `Folder checkbox exists: ${folder}`);
  checkbox.checked = checked;
  checkbox.dispatchEvent(new app.window.Event("change", { bubbles: true }));
}

test("folder-based tasks use only selected cards, combine expressions and persist the chosen folder", async () => {
  const app = await launch();
  app.api.mergeEnglishTrainerWords([{ word: "nevertheless", translation: "тем не менее" }]);
  const folder = "Стартовые / Действия с предметами";
  chooseTrainerFolder(app, folder);
  assert.equal(app.state.englishTrainer.folderPath, folder);
  const words = app.api.englishTrainerVocabularyForExercise();
  assert.equal(words.length, 34);
  assert.equal(words.some((entry) => entry.word === "nevertheless"), false);
  app.document.getElementById("createEnglishTrainerExerciseButton").click();
  await app.flush();
  const request = app.requests.find((item) => item.route.includes("create-exercise"));
  assert.equal(request.body.folderPath, folder);
  assert.equal(request.body.sourceCards.length, 34);
  assert.equal(request.body.words.length, 34);
  assert.ok(request.body.focusWords.length >= 2);
  assert.ok(request.body.sourceCards.every((card) => words.some((entry) => entry.word === card.word)));
  assert.equal(app.state.englishTrainer.currentExercise.folderPath, folder);
  const reloaded = await launch({ saved: app.getSaved() });
  assert.equal(reloaded.state.englishTrainer.folderPath, folder);
  assert.equal([...reloaded.document.querySelectorAll("#englishTrainerFolderChoices input")]
    .find((input) => input.value === folder).checked, true);
});

test("folder scope includes descendants but excludes siblings, and empty folders do not call AI", async () => {
  const app = await launch();
  app.state.cards.push({ id: "child", word: "wave", phrase: "Wave hello.", folderPath: "Custom / Child" });
  app.state.cards.push({ id: "sibling", word: "nod", phrase: "Nod hello.", folderPath: "Different" });
  app.state.folders.push("Empty");
  app.api.renderEnglishTrainer();
  chooseTrainerFolder(app, "Custom");
  assert.equal(app.api.englishTrainerVocabularyForExercise().length, 1);
  assert.equal(app.api.englishTrainerVocabularyForExercise()[0].word, "wave");
  chooseTrainerFolder(app, "Empty");
  app.document.getElementById("createEnglishTrainerExerciseButton").click();
  await app.flush();
  assert.equal(app.requests.some((item) => item.route.includes("create-exercise")), false);
  assert.ok(app.document.getElementById("englishTrainerStatus").textContent.includes("В выбранных папках нет слов"));
  chooseTrainerFolder(app, "all");
  assert.ok(app.api.englishTrainerVocabularyForExercise().length >= 50);
});

test("folder exercises reject answers that use just one of the selected expressions", async () => {
  const app = await launch({ exerciseResponse: (body, call) => ({
    promptRu: `Задание ${call}.`, expectedEn: `Exercise ${call}.`, usedWords: call === 1 ? body.focusWords.slice(0, 1) : body.focusWords,
  }) });
  chooseTrainerFolder(app, "Стартовые / Действия с предметами");
  app.document.getElementById("createEnglishTrainerExerciseButton").click();
  await app.flush();
  assert.equal(app.requests.filter((item) => item.route.includes("create-exercise")).length, 2);
  assert.ok(app.state.englishTrainer.currentExercise.usedWords.length >= 2);
  chooseTrainerFolder(app, "all");
  assert.equal(app.state.englishTrainer.currentExercise, null);
  assert.equal(app.document.getElementById("englishTrainerExerciseCard").hidden, true);
});

test("multiple folder checkboxes combine vocabulary and source cards without duplicates and persist", async () => {
  const app = await launch();
  app.state.cards = [
    { id: "a", word: "wave", phrase: "Wave hello.", folderPath: "Actions / Hands" },
    { id: "b", word: "nod", phrase: "Nod hello.", folderPath: "Actions / Head" },
    { id: "c", word: "cook", phrase: "Cook dinner.", folderPath: "Home" },
    { id: "d", word: "travel", phrase: "Travel far.", folderPath: "Other" },
  ];
  app.state.folders = [];
  app.api.mergeEnglishTrainerWords([{ word: "nevertheless", translation: "тем не менее" }]);
  app.api.renderEnglishTrainer();
  chooseTrainerFolder(app, "Actions");
  toggleTrainerFolder(app, "Actions / Hands", true);
  toggleTrainerFolder(app, "Home", true);
  assert.deepEqual(Array.from(app.state.englishTrainer.folderPaths), ["Actions", "Actions / Hands", "Home"]);
  assert.deepEqual(Array.from(app.api.englishTrainerVocabularyForExercise(), (word) => word.word).sort(), ["cook", "nod", "wave"]);
  assert.ok(app.document.getElementById("englishTrainerFolderSummary").textContent.includes("(3)"));
  assert.equal(app.document.querySelector(".trainer-folder-control").hasAttribute("open"), false);
  app.document.getElementById("createEnglishTrainerExerciseButton").click();
  assert.equal(app.document.getElementById("englishTrainerFolderChoices").disabled, true);
  toggleTrainerFolder(app, "Other", true);
  assert.equal(app.state.englishTrainer.folderPaths.includes("Other"), false);
  await app.flush();
  assert.equal(app.document.getElementById("englishTrainerFolderChoices").disabled, false);
  const request = app.requests.find((item) => item.route.includes("create-exercise"));
  assert.deepEqual(request.body.folderPaths, ["Actions", "Actions / Hands", "Home"]);
  assert.equal(request.body.sourceCards.length, 3);
  assert.equal(new Set(request.body.sourceCards.map((card) => card.word)).size, 3);
  assert.deepEqual(Array.from(app.state.englishTrainer.currentExercise.folderPaths), request.body.folderPaths);
  const saved = structuredClone(app.getSaved());
  assert.deepEqual(saved.englishTrainer.folderPaths, request.body.folderPaths);
  const reloaded = await launch({ saved });
  assert.deepEqual(Array.from(reloaded.state.englishTrainer.folderPaths), request.body.folderPaths);
  for (const input of reloaded.document.querySelectorAll("#englishTrainerFolderChoices input")) {
    assert.equal(input.checked, request.body.folderPaths.includes(input.value));
  }
  toggleTrainerFolder(app, "Actions / Hands", false);
  toggleTrainerFolder(app, "Actions", false);
  assert.deepEqual(Array.from(app.api.englishTrainerVocabularyForExercise(), (word) => word.word), ["cook"]);
  assert.equal(app.state.englishTrainer.currentExercise, null);
  toggleTrainerFolder(app, "Home", false);
  assert.deepEqual(Array.from(app.state.englishTrainer.folderPaths), ["all"]);
  assert.ok(app.api.englishTrainerVocabularyForExercise().some((word) => word.word === "nevertheless"));
});

test("folder selection migrates legacy profiles and follows the newest synced selection", async () => {
  const app = await launch();
  const normalize = app.api.normalizeEnglishTrainerState;
  assert.deepEqual(Array.from(normalize({ folderPath: "Actions" }).folderPaths), ["Actions"]);
  assert.deepEqual(Array.from(normalize({ folderPaths: [" Home ", "Actions", "Home", null] }).folderPaths), ["Actions", "Home"]);
  assert.deepEqual(Array.from(normalize({ folderPaths: [] }).folderPaths), ["all"]);
  assert.deepEqual(Array.from(normalize({ folderPaths: ["all", "Actions"] }).folderPaths), ["all"]);
  const merge = app.api.mergeEnglishTrainerState;
  const remote = { folderPaths: ["Actions", "Home"], folderUpdatedAt: 20 };
  const local = { folderPath: "Other", folderUpdatedAt: 10 };
  assert.deepEqual(Array.from(merge(remote, local).folderPaths), ["Actions", "Home"]);
  assert.deepEqual(Array.from(merge(local, remote).folderPaths), ["Actions", "Home"]);
  const legacy = await launch({ saved: { cards: [], starterPacks: [], folders: ["Actions"], englishTrainer: { folderPath: "Actions", folderUpdatedAt: 20 } } });
  assert.deepEqual(Array.from(legacy.state.englishTrainer.folderPaths), ["Actions"]);
});

test("selected folders stay together in the hierarchy and follow rename and deletion", async () => {
  const app = await launch();
  app.state.cards = [];
  app.state.folders = ["A / Child", "A!", "Other"];
  app.api.renderEnglishTrainer();
  const paths = () => [...app.document.querySelectorAll("#englishTrainerFolderChoices input")].map((input) => input.value);
  assert.equal(paths().indexOf("A / Child"), paths().indexOf("A") + 1);
  chooseTrainerFolder(app, "A / Child");
  toggleTrainerFolder(app, "Other", true);
  app.api.renameFolder("A", "Renamed");
  app.api.renderEnglishTrainer();
  assert.deepEqual(Array.from(app.state.englishTrainer.folderPaths), ["Other", "Renamed / Child"]);
  app.api.deleteFolder("Renamed");
  app.api.renderEnglishTrainer();
  assert.deepEqual(Array.from(app.state.englishTrainer.folderPaths), ["Other"]);
  app.api.deleteFolder("Other");
  app.api.renderEnglishTrainer();
  assert.deepEqual(Array.from(app.state.englishTrainer.folderPaths), ["all"]);
});

test("a large folder does not crowd out examples and focus words from another selected folder", async () => {
  const app = await launch();
  app.state.cards = Array.from({ length: 45 }, (_, index) => ({
    id: `large-${index}`, word: `action ${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + index % 26)}`,
    phrase: `Action ${index}.`, folderPath: "Large",
  }));
  app.state.cards.push({ id: "small", word: "cook", phrase: "Cook dinner.", folderPath: "Small" });
  app.state.folders = [];
  app.api.renderEnglishTrainer();
  chooseTrainerFolder(app, "Large");
  toggleTrainerFolder(app, "Small", true);
  app.document.getElementById("createEnglishTrainerExerciseButton").click();
  await app.flush();
  const request = app.requests.find((item) => item.route.includes("create-exercise"));
  assert.equal(request.body.sourceCards.length, 40);
  assert.ok(request.body.sourceCards.some((card) => card.word === "cook"));
  assert.ok(request.body.focusWords.includes("cook"));
  toggleTrainerFolder(app, "all", true);
  assert.deepEqual(Array.from(app.state.englishTrainer.folderPaths), ["all"]);
  assert.ok([...app.document.querySelectorAll("#englishTrainerFolderChoices input")]
    .every((input) => input.checked === (input.value === "all")));
});
