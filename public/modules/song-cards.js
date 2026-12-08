(function (root) {
  const key = (text) => root.CardImport.key(text);
  function lines(text) {
    const result = [...new Map(String(text || "").split(/\n+/).map((line) => line.trim().replace(/\s+/g, " "))
      .filter((line) => key(line)).map((line) => [key(line), line])).values()];
    if (result.length > 24) throw new Error("Можно добавить до 24 разных фраз за раз.");
    return result;
  }
  function unique(drafts, existing = []) {
    const seen = new Set(existing.map((card) => key(card.phrase)));
    return drafts.filter((draft) => {
      const phrase = key(draft.phrase);
      if (!phrase || !draft.translation?.trim() || seen.has(phrase)) return false;
      seen.add(phrase);
      return true;
    }).slice(0, 24);
  }
  function create(options) {
    const { document, request, status } = options;
    const el = (id) => document.getElementById(id);
    const title = el("songTitleInput"), input = el("songTextInput"), preview = el("songPhrasePreview");
    const choices = el("songPhraseChoices"), prepare = el("prepareSongButton"), submit = el("createSongButton");
    const candidates = el("songCandidates"), search = el("songLyricsLink"), images = el("songWithImages");
    let source = "theme", drafts = [], busy = false, preparedProfile = "", revision = 0;
    const selection = () => [...choices.querySelectorAll("input")].filter((box) => box.checked).map((box) => drafts[Number(box.value)]);
    function controls(value) {
      busy = value;
      for (const control of el("songForm").querySelectorAll("input, textarea, button")) control.disabled = value;
      preview.disabled = value;
      submit.disabled = value || !selection().length;
    }
    function render() {
      choices.replaceChildren();
      drafts.forEach((draft, index) => {
        const label = document.createElement("label"), box = document.createElement("input");
        box.type = "checkbox"; box.checked = true; box.value = String(index);
        const text = document.createElement("span"), translation = document.createElement("small");
        text.textContent = draft.phrase; translation.textContent = draft.translation;
        text.append(translation); label.append(box, text); choices.append(label);
      });
      preview.hidden = submit.hidden = !drafts.length;
      submit.textContent = `Создать карточки (${selection().length})`;
      controls(busy);
    }
    function invalidate() {
      revision += 1; drafts = []; preparedProfile = ""; render();
      candidates.replaceChildren(); candidates.hidden = true;
    }
    title.addEventListener("input", invalidate);
    input.addEventListener("input", invalidate);
    choices.addEventListener("change", () => {
      submit.disabled = busy || !selection().length;
      submit.textContent = `Создать карточки (${selection().length})`;
    });
    for (const button of document.querySelectorAll("[data-song-source]")) button.addEventListener("click", () => {
      source = button.dataset.songSource;
      for (const tab of document.querySelectorAll("[data-song-source]")) tab.setAttribute("aria-pressed", String(tab === button));
      el("songTextField").hidden = source !== "lines";
      prepare.textContent = source === "lines" ? "Разобрать мои строки" : "Подобрать фразы";
      invalidate();
      status(source === "lines" ? "Карточки из твоих фрагментов, без повторов." : "Оригинальные учебные фразы по теме песни, не цитаты.");
    });
    search.addEventListener("click", async () => {
      if (busy) return;
      const query = title.value.trim();
      if (!query) { status("Напиши название песни или исполнителя.", "warn"); title.focus(); return; }
      const profile = options.getProfile(), version = revision;
      controls(true); status("Ищу название и исполнителя…", "work");
      try {
        const data = await request("/api/song-options", { query }, 90000);
        if (profile !== options.getProfile() || version !== revision) return;
        candidates.replaceChildren();
        for (const candidate of data.candidates || []) {
          const button = document.createElement("button");
          button.type = "button"; button.className = "song-candidate";
          button.textContent = [candidate.artist, candidate.title].filter(Boolean).join(" — ");
          button.addEventListener("click", () => {
            title.value = button.textContent; invalidate(); options.onTitle();
            status("Песня выбрана. Можно подобрать фразы.", "ok");
          });
          candidates.append(button);
        }
        candidates.hidden = !candidates.childElementCount;
        status(candidates.hidden ? "Не нашёл уверенного варианта. Уточни название." : "Выбери песню.", candidates.hidden ? "warn" : "ok");
      } catch (error) { if (profile === options.getProfile()) status(options.error(error.message), "error"); }
      finally { controls(false); }
    });
    prepare.addEventListener("click", async () => {
      if (busy) return;
      let selectedLines;
      try { selectedLines = source === "lines" ? lines(input.value) : []; }
      catch (error) { status(error.message, "warn"); return; }
      if (source === "lines" ? !selectedLines.length : !title.value.trim()) {
        status(source === "lines" ? "Вставь выбранные фрагменты." : "Напиши название песни.", "warn"); return;
      }
      const profile = options.getProfile(), version = revision;
      controls(true); status("Готовлю фразы и перевод…", "work");
      try {
        const data = await request("/api/create-song-cards", {
          songTitle: title.value.trim(), lines: selectedLines, prepareOnly: true,
          existingPhrases: options.getCards().map((card) => card.phrase),
        }, 145000);
        if (profile !== options.getProfile() || version !== revision) return;
        drafts = unique(data.cards || [], options.getCards()); preparedProfile = profile; render();
        status(drafts.length ? (source === "lines" ? "Твои строки с переводом." : "Оригинальные фразы по теме песни, не строки из её текста.") : "Новых фраз нет: повторы уже в колоде.", drafts.length ? "ok" : "warn");
      } catch (error) { if (profile === options.getProfile()) status(options.error(error.message), "error"); }
      finally { controls(false); }
    });
    el("songForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      if (busy) return;
      if (preparedProfile !== options.getProfile()) { invalidate(); status("Профиль изменился. Подбери фразы заново.", "warn"); return; }
      const selected = unique(selection(), options.getCards()), folderPath = options.getFolder();
      if (!selected.length) { status("Выбери новые фразы для карточек.", "warn"); return; }
      const profile = preparedProfile, withImages = images.checked;
      const songTitle = title.value.trim();
      controls(true); status("Создаю карточки…", "work");
      try {
        const result = await root.CardImport.runQueue(selected, {
          concurrency: 3, shouldStop: () => options.getProfile() !== profile,
          generate: async (draft) => ({ ...draft, folderPath, imageUrl: withImages ? (await request("/api/import-cards/image", {
            word: draft.word, scene: draft.scene, imagePreference: "Portrait 2:3 song study illustration. No text.",
          }, 145000)).imageUrl : "", textOnly: !withImages }),
          save: (card) => {
            if (withImages && !card.imageUrl) throw new Error("Не получилась картинка.");
            if (options.onCard(card) === false) return false;
            drafts = drafts.filter((draft) => key(draft.phrase) !== key(card.phrase));
          },
          onProgress: ({ completed, failed, total }) => { if (profile === options.getProfile()) status(`Сохранено: ${completed} из ${total}${failed ? ` · Не получилось: ${failed}` : ""}.`, "work"); },
        });
        if (profile !== options.getProfile()) { invalidate(); return; }
        render();
        status(`Сохранено: ${result.completed}.${result.failures.length ? " Неудавшиеся карточки можно создать повторно." : ""}`, result.failures.length ? "warn" : "ok");
        if (result.completed && !result.failures.length) options.onComplete(folderPath, songTitle);
      } catch (error) { if (profile === options.getProfile()) status(options.error(error.message), "error"); }
      finally { controls(false); }
    });
    return { open() { if (!busy && preparedProfile !== options.getProfile()) invalidate(); } };
  }
  root.SongCards = { create, lines, unique };
  if (typeof module !== "undefined") module.exports = root.SongCards;
})(globalThis);
