/* Мой иврит — словарь + практика.
   Данные из data.js (слова), личное (галочки, записи, тексты, ссылки) — в IndexedDB браузера. */
(() => {
  "use strict";

  // ---------- утилиты ----------
  const $ = (sel, root = document) => root.querySelector(sel);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const fmtDate = (ts) => new Date(ts).toLocaleString("ru-RU", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const isHebrew = (s) => {
    const he = (s.match(/[֐-׿]/g) || []).length;
    const lat = (s.match(/[A-Za-zЀ-ӿ]/g) || []).length;
    return he > lat;
  };
  const splitForms = (he) => he.split(/\s*[-–—]\s*/).map((s) => s.trim()).filter(Boolean);
  const toast = (msg) => {
    const t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 2200);
  };
  const parseTime = (v) => {
    v = String(v || "").trim(); if (!v) return null;
    if (/^\d+(\.\d+)?$/.test(v)) return +v;
    const p = v.split(":").map(Number); if (p.some(isNaN)) return null;
    return p.reduce((a, b) => a * 60 + b, 0);
  };
  const fmtTime = (s) => s == null ? "" : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

  // Полная версия — обычный сайт (localhost, GitHub Pages). Артефакт Claude открывается во фрейме-песочнице:
  // там нет микрофона, встроенного YouTube и скачивания файлов.
  const LOCAL = window.self === window.top || /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
  document.documentElement.classList.toggle("sandbox", !LOCAL);
  // свой диалог подтверждения (стандартный в артефакте запрещён)
  function ask(msg, ok = "Удалить") {
    return new Promise((res) => {
      const d = document.createElement("div");
      d.className = "modal";
      d.innerHTML = `<div class="modal-box"><p>${esc(msg)}</p><div class="inline" style="justify-content:flex-end"><button data-a="0">Отмена</button><button class="primary ${ok === "Удалить" ? "danger-bg" : ""}" data-a="1">${esc(ok)}</button></div></div>`;
      d.addEventListener("click", (e) => { const b = e.target.closest("[data-a]"); if (b || e.target === d) { d.remove(); res(b?.dataset.a === "1"); } });
      document.body.appendChild(d);
    });
  }

  // текст с вкраплениями иврита: каждый ивритский кусок изолируем, чтобы корни (ש-ח-ה) не переворачивались
  const bidi = (t) => esc(t).replace(/[\u0590-\u05FF](?:[\u0590-\u05FF\s\-–״׳"']*[\u0590-\u05FF])?/g, (m) => `<bdi dir="rtl" class="he-inline">${m}</bdi>`);

  // ---------- модель ----------
  const LESSONS = (window.LESSONS || []).map((l) => ({
    ...l,
    words: l.words.map((w) => ({ ...w, lessonId: l.id, key: `w:${w.from || l.id}:${w.he}`, forms: splitForms(w.he) })),
  }));
  const WORDS = LESSONS.flatMap((l) => l.words);
  const lessonKey = (id) => `l:${id}`;
  const findLesson = (id) => LESSONS.find((l) => l.id === id);
  const findWord = (key) => WORDS.find((w) => w.key === key);
  // уроки, созданные в приложении (например, при добавлении задания) — хранятся в записи "userlessons"
  const ULESSONS_KEY = "userlessons";
  function refreshUserLessons() {
    for (const l of cache.get(ULESSONS_KEY)?.list || []) if (!findLesson(l.id)) LESSONS.push({ ...l, words: [], user: true });
  }
  async function createLesson(title) {
    const l = { id: "u-" + uid(), title, date: new Date().toISOString().slice(0, 10) };
    await update(ULESSONS_KEY, (v) => (v.list = [...(v.list || []), l]));
    refreshUserLessons();
    return l;
  }
  const SEED_PRACTICE = (window.PRACTICE || []).map((p) => ({ ...p, seed: true }));
  const exKey = (id) => `p:${id}`;
  // задания: из data.js + свои (хранятся в IndexedDB под ключом p:<id> с полем def)
  const allExercises = () => [
    ...SEED_PRACTICE,
    ...[...cache].filter(([k, v]) => k.startsWith("p:") && v.def).map(([k, v]) => ({ ...v.def, id: k.slice(2), own: true })),
  ].sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  const findExercise = (id) => allExercises().find((e) => e.id === id);
  const exercisesFor = (lessonId) => allExercises().filter((e) => e.lessonId === lessonId);

  // ---------- хранилище (IndexedDB) ----------
  const DB_NAME = "hebrew-app", STORE = "entities";
  let db;
  const cache = new Map();
  const blank = () => ({ learned: false, recordings: [], sentences: [], links: [], materials: [] });
  const openDB = () => new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 2);
    r.onupgradeneeded = () => {
      if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE);
      if (!r.result.objectStoreNames.contains("meta")) r.result.createObjectStore("meta"); // служебное: файл резервной копии
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const loadAll = () => new Promise((res, rej) => {
    const tx = db.transaction(STORE, "readonly"), st = tx.objectStore(STORE);
    const req = st.openCursor();
    req.onsuccess = () => { const c = req.result; if (c) { cache.set(c.key, { ...blank(), ...c.value }); c.continue(); } else res(); };
    req.onerror = () => rej(req.error);
  });
  const get = (key) => cache.get(key) || blank();
  const put = (key, val) => new Promise((res, rej) => {
    cache.set(key, val);
    const tx = db.transaction(STORE, "readwrite"); tx.objectStore(STORE).put(val, key);
    scheduleSync();
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
  // ---------- корни: у однокоренных слов общие материалы и ссылки (хранятся под ключом r:<корень>) ----------
  // разделитель букв корня — дефис или точка без пробела (ש-ח-ה, ש.ח.ה); «ש-ח-ה. שוחה» → ש-ח-ה
  const ROOT_RE = /[Кк]орень\s+([\u05D0-\u05EA](?:(?:\s*[-–]\s*|\.)[\u05D0-\u05EA]){1,3})/;
  const normRoot = (r) => (r || "").replace(/[\u0591-\u05C7]/g, "").replace(/\s*[-–.]\s*/g, "-").trim();
  const rootOf = (w) => normRoot(w.root || (ROOT_RE.exec(w.note || "") || [])[1]);
  const rootKey = (r) => `r:${r}`;
  const sameRoot = (w) => { const r = rootOf(w); return r ? WORDS.filter((x) => x !== w && rootOf(x) === r) : []; };

  // ---------- примеры: фразы и предложения со словами (хранятся списком в записи "examples") ----------
  // Пример привязан к словам явно (words) и автоматически — если в его иврите есть форма слова.
  const EX_KEY = "examples";
  const exList = () => cache.get(EX_KEY)?.list || [];
  const bareHe0 = (t) => (t || "").replace(/[\u0591-\u05C7]/g, "").trim();
  const tokHe = (t) => (t.match(/[\u0590-\u05FF"'״׳]+/g) || []).map(bareHe0);
  function heHasForm(he, f) {
    f = bareHe0(f); if (f.length < 2 || f.endsWith("...")) return false;
    if (/\s/.test(f)) return bareHe0(he).includes(f);
    // приставки ו ה ב מ ש כ; ל не снимаем (לנוח — не נוח)
    return tokHe(he).some((t) => t === f || (t.length > f.length && t.endsWith(f) && /^[והבמשכ]{1,3}$/.test(t.slice(0, t.length - f.length))));
  }
  const exLinked = (x, w) => (x.words || []).includes(w.key) || w.forms.some((f) => heHasForm(x.he, f));
  const examplesFor = (w) => exList().filter((x) => exLinked(x, w));
  const wordsOfEx = (x) => WORDS.filter((w) => exLinked(x, w));
  async function addExample(x, keys = []) {
    let added = false;
    await update(EX_KEY, (v) => {
      v.list = v.list || [];
      const ex = v.list.find((y) => bareHe0(y.he) === bareHe0(x.he));
      if (ex) ex.words = [...new Set([...(ex.words || []), ...keys])];
      else { v.list = [{ id: uid(), ru: x.ru, he: x.he, tr: x.tr || "", source: x.source || "", words: keys, date: Date.now() }, ...v.list]; added = true; }
    });
    return added;
  }
  const updateExample = (id, fn) => update(EX_KEY, (v) => { const x = (v.list || []).find((y) => y.id === id); if (x) fn(x); });
  const removeExample = (id) => update(EX_KEY, (v) => (v.list = (v.list || []).filter((y) => y.id !== id)));

  // ---------- свои слова (добавленные из подсказок) ----------
  const USER_KEY = "userwords", MINE = "mine", LOOSE = "misc"; // LOOSE — урок «Мои слова»
  const userList = () => cache.get(USER_KEY)?.list || [];
  const mineKey = (w) => `w:${MINE}:${w.he}|${w.ru}`;
  // слово уже есть в словаре: среди добавленных или любая его форма совпадает с формой слова из уроков
  const bareHe = (t) => t.replace(/[\u0591-\u05C7]/g, "").trim();
  const heForms = (he) => he.split(/\s*[-–—\/]\s*/).map(bareHe).filter((f) => f.length > 1 && !f.endsWith("..."));
  function dictWord(e) {
    const mine = WORDS.find((w) => w.mine && w.he === e.he && w.ru === e.ru); if (mine) return mine;
    const fs = heForms(e.he || "");
    // однословная форма может быть с приставкой: העמוק → עמוק, על החול → нет (это фраза, сравниваем целиком)
    // приставку ל не снимаем: לנוח (отдохнуть) — не נוח (удобный)
    const same = (x, f) => x === f || (!/\s/.test(x) && x.length > f.length && x.endsWith(f) && /^[והבמשכ]{1,3}$/.test(x.slice(0, x.length - f.length)));
    return WORDS.find((w) => !w.mine && w.forms.some((f) => fs.some((x) => same(x, bareHe(f))))) || null;
  }
  const inDict = (e) => userList().some((w) => w.he === e.he && w.ru === e.ru) || !!dictWord(e);
  // добавленные в приложении слова живут в «Моих словах» вместе со словами из data.js; новые — сверху
  const wDate = (w) => (typeof w.date === "number" ? w.date : Date.parse(w.date || 0) || 0);
  // переводы, которые Claude добавил в data.js (window.FILLS) для слов, сохранённых без перевода; ключ записи не меняется
  const FILLS = window.FILLS || {};
  function fillFor(w) {
    if (w.ru) return {};
    const f = w.fill || FILLS[bareHe(w.he)];
    return f ? { ru: f.ru, tr: w.tr || f.tr || "", note: w.note || f.note || "", root: w.root || f.root || "" } : { ru: "⏳ перевод добавит Claude", noRu: true };
  }
  function refreshUserWords() {
    for (let j = WORDS.length - 1; j >= 0; j--) if (WORDS[j].mine) WORDS.splice(j, 1);
    for (const l of LESSONS) l.words = l.words.filter((w) => !w.mine);
    const added = userList().map((w) => ({ ...w, ...fillFor(w), mine: true, lessonId: findLesson(w.lessonId) ? w.lessonId : LOOSE, key: mineKey(w), forms: splitForms(w.he) }));
    for (const w of added) findLesson(w.lessonId)?.words.push(w);
    // «Мои слова» — все по дате, новые сверху; в уроке — сначала слова из data.js в своём порядке, потом добавленные
    for (const l of LESSONS) l.words.sort(l.id === LOOSE ? (a, b) => wDate(b) - wDate(a) : (a, b) => (a.mine && b.mine ? wDate(a) - wDate(b) : a.mine ? 1 : b.mine ? -1 : 0));
    WORDS.push(...added);
  }

  // слова, добавленные из подсказок в форме из текста (шее, стали), → начальная форма + пример из текста
  async function migrateUserWords() {
    const list = userList(); if (!list.length) return;
    const moves = [], out = [];
    for (const w of list) {
      let nw = w, mv = null;
      for (const id of Object.keys(HINTS)) {
        const h = glossaryFor(id); if (h.lang === "he") continue;
        const e = h._map.get(norm(w.ru || "")); if (!e) continue;
        const tw = tokHe(w.he), te = tokHe(e.he);
        if (!tw.length || !tw.every((t) => te.includes(t))) continue;
        const L = lemmaOf(h, e);
        if (L.ru === w.ru && L.he === w.he) break;
        const sent = h.sentences.flat().find(([ru]) => (" " + norm(ru) + " ").includes(" " + norm(w.ru) + " "));
        nw = { ...w, ru: L.ru, he: L.he, tr: L.tr, note: L.note || w.note, root: rootOf(L) || w.root, textForms: [...new Set([...(w.textForms || []), w.ru])] };
        mv = { old: mineKey(w), neu: mineKey(nw), ctx: sent ? contextFor(h, sent[0], e.ru) : null, source: w.source };
        break;
      }
      if (mv && out.some((o) => o.he === nw.he && o.ru === nw.ru)) { moves.push({ ...mv, dup: true }); continue; }
      out.push(nw); if (mv) moves.push(mv);
    }
    if (!moves.length) return;
    await update(USER_KEY, (v) => (v.list = out));
    for (const m of moves) {
      if (cache.has(m.old) && m.old !== m.neu) {
        const o = get(m.old), n = get(m.neu);
        await put(m.neu, { ...n, ...o, recordings: [...n.recordings, ...o.recordings], sentences: [...n.sentences, ...o.sentences], links: [...n.links, ...o.links], materials: [...n.materials, ...o.materials] });
        await del(m.old);
      }
      if (m.ctx) await addExample({ ...m.ctx, source: m.source || "" }, [m.neu]);
    }
  }
  // одинаковая ссылка/материал у 2+ однокоренных слов → переносим в общий для корня (один раз, при загрузке)
  async function mergeRootDuplicates() {
    const groups = {};
    for (const w of WORDS) { const r = rootOf(w); if (r) (groups[r] ||= []).push(w.key); }
    for (const [r, keys] of Object.entries(groups)) {
      if (keys.length < 2) continue;
      for (const [field, sig] of [["links", (x) => x.url], ["materials", (x) => (x.title || "") + "\n" + x.text]]) {
        const seen = {};
        for (const k of keys) for (const x of get(k)[field]) (seen[sig(x)] ||= []).push(k);
        const dup = Object.entries(seen).filter(([, ks]) => new Set(ks).size >= 2);
        for (const [sg, ks] of dup) {
          const item = get(ks[0])[field].find((x) => sig(x) === sg);
          await update(rootKey(r), (v) => { if (!v[field].some((x) => sig(x) === sg)) v[field] = [item, ...v[field]]; });
          for (const k of new Set(ks)) await update(k, (v) => (v[field] = v[field].filter((x) => sig(x) !== sg)));
        }
      }
    }
  }
  // уроки «Streetwise…» и «Разное» слились в «Мои слова»: переносим материалы/ссылки/записи уроков
  async function migrateLessons() {
    for (const old of ["l:streetwise-charge", "l:mine"]) {
      if (!cache.has(old)) continue;
      const o = get(old);
      await update(lessonKey(LOOSE), (v) => {
        for (const f of ["recordings", "sentences", "links", "materials"]) v[f] = [...(v[f] || []), ...(o[f] || [])];
      });
      await del(old);
    }
  }
  // lessonId — в раздел какого урока (по умолчанию «Мои слова»); lessonWord — слово урока (сразу в практике)
  async function addUserWord(e, source, lessonId, lessonWord) {
    if (inDict(e)) return;
    const extra = {};
    if (lessonId && lessonId !== LOOSE && findLesson(lessonId)) extra.lessonId = lessonId;
    if (lessonWord) extra.lessonWord = true;
    await update(USER_KEY, (v) => { v.list = [{ he: e.he, ru: e.ru, tr: e.tr || "", note: e.note || "", root: rootOf(e), textForms: e.textForms || [], source: source || "", date: Date.now(), ...extra }, ...(v.list || [])]; });
    refreshUserWords();
  }
  async function removeUserWord(key) {
    await update(USER_KEY, (v) => { v.list = (v.list || []).filter((w) => mineKey(w) !== key); });
    await del(key); refreshUserWords();
  }
  const del = (key) => new Promise((res, rej) => {
    cache.delete(key);
    const tx = db.transaction(STORE, "readwrite"); tx.objectStore(STORE).delete(key);
    scheduleSync();
    tx.oncomplete = res; tx.onerror = () => rej(tx.error);
  });
  // слово в практике: по умолчанию — все невыученные
  // по умолчанию в практике только слова уроков (их учат к определённому дню), не «Мои слова»
  // не в практике по умолчанию: «Мои слова» и слова, добавленные выделением (кроме слов урока из формы задания)
  const isLoose = (key) => { const w = findWord(key); return !!w && (w.lessonId === LOOSE || (w.mine && !w.lessonWord)); };
  const inPractice = (key) => { const v = get(key); return v.practice ?? (!v.learned && !isLoose(key)); };
  const setPractice = (key, on) => update(key, (v) => { v.practice = on; if (on) v.learned = false; });
  const setLearned = (key, on) => update(key, (v) => { v.learned = on; v.practice = !on; });
  const update = async (key, fn) => { const v = structuredClone ? { ...get(key) } : get(key); fn(v); await put(key, v); return v; };

  // ---------- озвучка ----------
  let heVoice = null;
  const pickVoice = () => {
    const vs = speechSynthesis.getVoices();
    heVoice = vs.find((v) => /^he|^iw/i.test(v.lang) && /carmit/i.test(v.name)) || vs.find((v) => /^he|^iw/i.test(v.lang)) || null;
  };
  if ("speechSynthesis" in window) { pickVoice(); speechSynthesis.onvoiceschanged = pickVoice; }
  const rate = () => +$("#rate").value;
  let fallbackAudio;
  function speak(text) {
    text = String(text).replace(/\s*[-–—]\s*/g, ", ");
    if ("speechSynthesis" in window && heVoice) {
      speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.voice = heVoice; u.lang = heVoice.lang; u.rate = rate();
      speechSynthesis.speak(u);
      return;
    }
    // запасной вариант, если в системе нет голоса иврита
    const chunks = text.match(/[^.!?,\n]{1,180}[.!?,\n]?/g) || [text];
    let i = 0;
    if (fallbackAudio) fallbackAudio.pause();
    const next = () => {
      if (i >= chunks.length) return;
      fallbackAudio = new Audio(`https://translate.google.com/translate_tts?ie=UTF-8&tl=iw&client=tw-ob&q=${encodeURIComponent(chunks[i++])}`);
      fallbackAudio.playbackRate = rate();
      fallbackAudio.onended = next;
      fallbackAudio.play().catch(() => toast("Не нашла голос иврита. Добавь его: Настройки macOS → Универсальный доступ → Устная речь → Голос системы → Hebrew (Carmit)"));
    };
    next();
  }

  // ---------- запись голоса ----------
  const recorder = { mr: null, chunks: [], onDone: null };
  async function startRecording(onDone) {
    if (recorder.mr) return stopRecording();
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch (e) { toast("Нет доступа к микрофону: " + e.message); return false; }
    const mr = new MediaRecorder(stream);
    recorder.mr = mr; recorder.chunks = []; recorder.onDone = onDone;
    mr.ondataavailable = (e) => e.data.size && recorder.chunks.push(e.data);
    mr.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      const blob = new Blob(recorder.chunks, { type: mr.mimeType || "audio/webm" });
      const cb = recorder.onDone; recorder.mr = null;
      document.querySelectorAll("button.rec").forEach((b) => { b.classList.remove("on"); b.textContent = b.dataset.label || "⏺ Записать"; });
      cb && cb(blob);
    };
    mr.start();
    return true;
  }
  function stopRecording() { if (recorder.mr && recorder.mr.state !== "inactive") recorder.mr.stop(); }

  // ---------- YouTube ----------
  const ytId = (url) => {
    try {
      const u = new URL(url);
      if (/youtu\.be$/.test(u.hostname)) return u.pathname.slice(1).split("/")[0];
      if (/youtube\.com$/.test(u.hostname.replace(/^www\.|^m\.|^music\./, ""))) {
        if (u.searchParams.get("v")) return u.searchParams.get("v");
        const m = u.pathname.match(/\/(shorts|embed|live)\/([^/?]+)/); if (m) return m[2];
      }
    } catch {}
    return null;
  };
  const ytStartFromUrl = (url) => {
    try {
      const t = new URL(url).searchParams.get("t") || new URL(url).searchParams.get("start");
      if (!t) return null;
      const m = t.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
      return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : null;
    } catch { return null; }
  };
  let ytReady;
  const loadYT = () => ytReady || (ytReady = new Promise((res) => {
    window.onYouTubeIframeAPIReady = () => res(window.YT);
    const s = document.createElement("script"); s.src = "https://www.youtube.com/iframe_api"; document.head.appendChild(s);
  }));
  const players = new Map();
  let fragTimer;
  async function playFragment(linkId, start, end) {
    const p = players.get(linkId); if (!p) return Promise.resolve();
    clearInterval(fragTimer);
    p.seekTo(start || 0, true); p.playVideo();
    if (end == null) return Promise.resolve();
    return new Promise((res) => {
      fragTimer = setInterval(() => {
        if (p.getCurrentTime && p.getCurrentTime() >= end) { p.pauseVideo(); clearInterval(fragTimer); res(); }
      }, 100);
    });
  }

  // ---------- роутинг ----------
  const app = $("#app");
  function route() {
    stopRecording(); clearInterval(fragTimer); hideHint(); players.clear(); document.onkeydown = null;
    if ("speechSynthesis" in window) speechSynthesis.cancel();
    const h = decodeURIComponent(location.hash.slice(1) || "/");
    const isPrac = h.startsWith("/practice") || h.startsWith("/p/") || h === "/cards";
    document.querySelectorAll(".nav a").forEach((a) => a.classList.toggle("on", (a.dataset.nav === "practice") === isPrac));
    if (h === "/practice") return renderPracticeList();
    if (h === "/cards") return renderCards();
    if (h.startsWith("/p/")) return renderPractice({ type: "exercise", key: exKey(h.slice(3)) });
    if (h.startsWith("/w/")) return renderPractice({ type: "word", key: h.slice(3) });
    if (h.startsWith("/l/")) return renderPractice({ type: "lesson", key: lessonKey(h.slice(3)) });
    renderDictionary();
  }
  window.addEventListener("hashchange", () => { route(); window.scrollTo(0, 0); });

  // ---------- форма добавления слова/фразы и ссылка «правка» ----------
  // ---------- автоперевод через API Claude (ключ хранится только в этом браузере) ----------
  // Сайт статический, без сборки, поэтому запрос к Messages API — обычным fetch.
  const aiKey = () => localStorage.getItem("claudeKey") || "";
  const AI_SCHEMA = {
    type: "object", additionalProperties: false,
    required: ["he", "ru", "tr", "root", "note", "example_ru"],
    properties: { he: { type: "string" }, ru: { type: "string" }, tr: { type: "string" }, root: { type: "string" }, note: { type: "string" }, example_ru: { type: "string" } },
  };
  const AI_SYSTEM = "Ты помогаешь русскоязычной ученице иврита (уровень алеф–бет) вести словарь. Пиши иврит без огласовок. Отвечай строго по схеме.";
  async function aiTranslate(he, sentence) {
    const key = aiKey(); if (!key) throw new Error("Автоперевод не подключён");
    const prompt = `Слово или фраза на иврите (как в тексте): «${he}»${sentence ? `\nПредложение, где оно встретилось: «${sentence}»` : ""}

Заполни поля:
- he — форма для словаря. Глагол: «инфинитив – форма из текста» (например «ללכת – הוא הלך»); если в тексте уже инфинитив — только инфинитив. Существительное и прилагательное — в начальной форме (ед. число, м. род у прилагательных), без артикля ה и без приставок ו ב ל מ ש כ. Устойчивая фраза — как есть, без приставок.
- ru — перевод на русский в той же структуре, что he: для глагола «идти – он пошёл», для существительного — именительный падеж.
- tr — произношение русскими буквами в той же структуре, ударение знаком ́ после ударной гласной, звук ה — латинской h.
- root — корень через дефис (например ק-ל-ט) или пустая строка, если корня нет.
- note — коротко, до 120 символов: что полезно знать (род, мн. число, с каким предлогом); можно пусто.
- example_ru — перевод всего предложения на русский; пусто, если предложения нет.`;
    let r;
    try {
      r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2026-10-21",
          "anthropic-beta": "server-side-fallback-2026-07-01",
          "anthropic-dangerous-direct-browser-access": "true",
        },
        body: JSON.stringify({
          model: "claude-opus-5-5", max_tokens: 4000,
          output_config: { effort: "low", format: { type: "json_schema", schema: AI_SCHEMA } },
          fallbacks: "default",
          system: AI_SYSTEM,
          messages: [{ role: "user", content: prompt }],
        }),
      });
    } catch { throw new Error("Нет связи с Claude — проверь интернет"); }
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (r.status === 401) throw new Error("Ключ не подходит — проверь его в окне «✨ Перевод»");
      if (r.status === 429 || r.status === 529) throw new Error("Claude сейчас перегружен — попробуй через минуту");
      throw new Error(data.error?.message || `Ошибка ${r.status}`);
    }
    if (data.stop_reason === "refusal") throw new Error("Claude не стал переводить это слово");
    const txt = (data.content || []).find((b) => b.type === "text")?.text;
    if (!txt) throw new Error("Пустой ответ — попробуй ещё раз");
    return JSON.parse(txt);
  }
  // заполнить форму добавления слова переводом; поля, которые ты уже заполнила, не трогаем
  async function aiFillForm(box, he, sentence) {
    const st = box.querySelector(".ai-status");
    if (!aiKey()) { if (st) st.innerHTML = `<button class="icon" data-ai-setup>✨ Подключить автоперевод</button>`; return; }
    if (st) st.textContent = "✨ Claude переводит…";
    try {
      const a = await aiTranslate(he, sentence);
      const set = (c, v, force) => { const el = box.querySelector(c); if (el && v && (force || !el.value.trim())) el.value = v; };
      set(".af-he", a.he, true); set(".af-ru", a.ru); set(".af-tr", a.tr); set(".af-note", a.note); set(".af-root", a.root); set(".mx-ru", a.example_ru);
      if (st) st.textContent = "";
      showAiPreview(box);
    } catch (err) {
      if (st) st.textContent = "⚠️ " + err.message + " — можно заполнить вручную";
      openDetails(box);
    }
  }
  document.addEventListener("click", (e) => { if (e.target.closest("[data-ai-setup]")) { e.preventDefault(); openAI(); } });
  // компактная форма при подключённом автопереводе: поля скрыты, после перевода — готовый результат и «Сохранить»
  function openDetails(box) {
    box.querySelectorAll(".af-details").forEach((d) => (d.hidden = false));
    const pv = box.querySelector(".af-preview"); if (pv) pv.hidden = true;
    box.querySelector(".af-go")?.setAttribute("hidden", "");
    box.querySelector(".af-edit")?.setAttribute("hidden", "");
    box.querySelector(".af-save")?.removeAttribute("hidden");
  }
  function showAiPreview(box) {
    const v = (c) => (box.querySelector(c)?.value || "").trim();
    const pv = box.querySelector(".af-preview"); if (!pv) return;
    pv.innerHTML = `
      <div class="pv-he he">${esc(v(".af-he"))}</div>
      <div class="pv-ru">${esc(v(".af-ru"))}</div>
      ${v(".af-tr") ? `<div class="hp-tr">${esc(v(".af-tr"))}</div>` : ""}
      ${v(".af-root") ? `<div class="item-meta">корень <bdi dir="rtl" class="he-inline">${esc(v(".af-root"))}</bdi></div>` : ""}
      ${v(".af-note") ? `<div class="hp-note">${bidi(v(".af-note"))}</div>` : ""}
      ${v(".mx-ru") ? `<div class="pv-ex"><span class="he">${esc(v(".mx-he"))}</span><div class="item-meta">пример: ${esc(v(".mx-ru"))}</div></div>` : ""}
      <div class="item-meta">✨ перевод Claude — проверь</div>`;
    pv.hidden = false;
    box.querySelector(".af-go")?.setAttribute("hidden", "");
    box.querySelector(".af-save")?.removeAttribute("hidden");
    box.querySelector(".af-edit")?.removeAttribute("hidden");
  }
  function bindCompactForm(box, sentence) {
    box.querySelector(".af-edit")?.addEventListener("click", () => openDetails(box));
    box.querySelector(".af-go")?.addEventListener("click", () => {
      const he = box.querySelector(".af-he").value.trim();
      if (!he) return toast("Впиши слово на иврите");
      aiFillForm(box, he, sentence);
    });
    // поменяла иврит после перевода — переводим заново
    box.querySelector(".af-he")?.addEventListener("input", () => {
      if (!aiKey() || box.querySelector(".af-preview")?.hidden) return;
      ["af-ru", "af-tr", "af-note", "af-root", "mx-ru"].forEach((c) => { const el = box.querySelector("." + c); if (el) el.value = ""; });
      box.querySelector(".af-preview").hidden = true;
      box.querySelector(".af-save").setAttribute("hidden", ""); box.querySelector(".af-edit").setAttribute("hidden", "");
      box.querySelector(".af-go")?.removeAttribute("hidden");
    });
  }
  function openAI() {
    const d = document.createElement("div");
    d.className = "modal";
    d.innerHTML = `<div class="modal-box wide">
      <button class="icon hp-close" data-close>✕</button>
      <h3>✨ Автоперевод (API Claude)</h3>
      ${aiKey() ? `
        <p>Автоперевод <b>подключён</b>. Когда добавляешь слово на иврите, Claude сам подставит перевод, произношение, корень и начальную форму — останется проверить.</p>
        <div class="inline"><button data-act="test">Проверить</button><button class="ghost danger" data-act="off">Отключить</button></div>` : `
        <ol class="steps">
          <li>Открой <a href="https://console.anthropic.com/" target="_blank" rel="noopener">console.anthropic.com</a> и зарегистрируйся (это отдельный аккаунт, не claude.ai).</li>
          <li>В разделе <b>Billing</b> пополни баланс (хватит $5 — перевод слова стоит доли цента).</li>
          <li>В разделе <b>API Keys</b> нажми <b>Create Key</b>, назови «hebrew app», скопируй ключ и вставь сюда:</li>
        </ol>
        <div class="inline"><input type="password" id="aiKeyIn" placeholder="sk-ant-…" autocomplete="off" style="flex:1 1 240px;width:auto"><button class="primary" data-act="connect">Подключить</button></div>
        <p class="hint" style="margin-top:6px">Ключ хранится только в этом браузере и отправляется только в Anthropic. На другом устройстве его нужно вставить заново.</p>`}
      <p class="ai-result hint"></p>
    </div>`;
    document.body.appendChild(d);
    const res = d.querySelector(".ai-result");
    const test = async () => { res.textContent = "Проверяю…"; const a = await aiTranslate("הלכה", "היא הלכה לים."); res.textContent = `✓ Работает: הלכה → ${a.he} — ${a.ru}`; };
    d.addEventListener("click", async (e) => {
      if (e.target === d || e.target.closest("[data-close]")) return d.remove();
      const act = e.target.closest("[data-act]")?.dataset.act; if (!act) return;
      try {
        if (act === "connect") {
          const k = d.querySelector("#aiKeyIn").value.trim();
          if (!k) return toast("Вставь ключ");
          localStorage.setItem("claudeKey", k);
          await test(); toast("Автоперевод подключён");
          setTimeout(() => { d.remove(); route(); }, 1200);
        }
        if (act === "test") await test();
        if (act === "off") { localStorage.removeItem("claudeKey"); d.remove(); toast("Автоперевод отключён"); route(); }
      } catch (err) {
        res.textContent = "⚠️ " + err.message;
        if (act === "connect") localStorage.removeItem("claudeKey");
      }
    });
  }
  function addFormHtml(pre = {}, warn = "") {
    return `<div class="add-form stack">
      ${warn ? `<div class="hp-note">${esc(warn)}</div>` : ""}
      <div class="inline af-he-row"><input type="text" class="he-input af-he" dir="rtl" placeholder="Иврит" value="${esc(pre.he || "")}" style="flex:1 1 200px;width:auto">${aiKey() ? "" : `<button class="icon af-ai" type="button" title="Перевести с помощью Claude">✨ Перевести</button>`}</div>
      <div class="ai-status item-meta"></div>
      <div class="af-preview" hidden></div>
      <div class="af-details stack" ${aiKey() ? "hidden" : ""}>
        <input type="text" class="af-ru" placeholder="Перевод${aiKey() ? "" : " (можно оставить пустым — Claude добавит)"}" value="${esc(pre.ru || "")}">
        <input type="text" class="af-tr" placeholder="Произношение (русскими буквами)" value="${esc(pre.tr || "")}">
        <input type="text" class="af-note" placeholder="Заметка (необязательно)" value="${esc(pre.note || "")}">
        <input type="text" class="he-input af-root" dir="rtl" placeholder="Корень, например ק-ל-ט (необязательно)" value="${esc(rootOf(pre))}">
      </div>
      <div class="inline af-buttons">
        ${aiKey() ? `<button class="primary af-go" type="button">Добавить</button>` : ""}
        <button class="primary af-save" ${aiKey() ? "hidden" : ""}>${aiKey() ? "Сохранить" : "Добавить в «Мои слова»"}</button>
        <button class="icon af-edit" type="button" hidden>✎ поправить</button>
      </div>
    </div>`;
  }
  function bindAddForm(form, source, done) {
    bindAiButton(form); bindCompactForm(form);
    form.querySelector(".af-save").addEventListener("click", async () => {
      const v = (c) => form.querySelector(c).value.trim();
      const e = { he: v(".af-he"), ru: v(".af-ru"), tr: v(".af-tr"), note: v(".af-note"), root: v(".af-root") };
      if (!e.he) return toast("Нужен иврит");
      if (inDict(e)) return toast("Это уже есть в словаре");
      await addUserWord(e, source); toast("Добавлено в словарь"); done && done();
    });
  }
  function bindAiButton(form, sentence) {
    form.querySelector(".af-ai")?.addEventListener("click", () => {
      const he = form.querySelector(".af-he").value.trim();
      if (!he) return toast("Сначала впиши слово на иврите");
      aiFillForm(form.closest(".hp-manual-box") || form, he, sentence);
    });
  }
  function exFormHtml(pre = {}, warn = "") {
    return `<div class="ex-form stack">
      ${warn ? `<div class="hp-note">${esc(warn)}</div>` : ""}
      <input type="text" class="ef-ru" placeholder="Фраза по-русски, например: цепочка на шее" value="${esc(pre.ru || "")}">
      <input type="text" class="he-input ef-he" dir="rtl" placeholder="На иврите" value="${esc(pre.he || "")}">
      <input type="text" class="ef-tr" placeholder="Произношение (необязательно)" value="${esc(pre.tr || "")}">
      <div><button class="primary ef-save">${pre.id ? "Сохранить" : "Добавить пример"}</button></div>
    </div>`;
  }
  // keys — слова, к которым пример привязать явно; done(слова, к которым он относится)
  function bindExForm(form, keys, source, done, editId) {
    form.querySelector(".ef-save").addEventListener("click", async () => {
      const v = (c) => form.querySelector(c).value.trim();
      const x = { ru: v(".ef-ru"), he: v(".ef-he"), tr: v(".ef-tr"), source };
      if (!x.ru || !x.he) return toast("Нужны фраза и её перевод на иврит");
      if (editId) { await updateExample(editId, (y) => Object.assign(y, { ru: x.ru, he: x.he, tr: x.tr })); return done && done(); }
      const ws = keys.length ? keys.map(findWord).filter(Boolean) : wordsOfEx(x);
      if (!ws.length) return toast("В этой фразе нет слов из словаря — добавь пример со страницы слова");
      await addExample(x, keys); done && done(ws);
    });
  }
  const exItem = (x, forms) => `
    <div class="item ex-item" data-exid="${x.id}">
      <div class="item-head">
        <div class="item-meta">${esc(x.ru)}</div>
        <div class="inline">
          <button class="icon" data-say="${esc(x.he)}" title="Послушать">🔊</button>
          <button class="icon" data-exedit="${x.id}" title="Исправить">✎</button>
          <button class="icon danger" data-exdel="${x.id}" title="Удалить пример">✕</button>
        </div>
      </div>
      <div class="item-text">${highlight(x.he, forms)}</div>
      ${x.tr ? `<div class="hp-tr">${esc(x.tr)}</div>` : ""}
      ${x.learned ? `<div class="item-meta">✓ выучен в карточках · <button class="icon" data-exunlearn="${x.id}">вернуть в практику</button></div>` : ""}
    </div>`;
  const REPO = "katy-lesnova/hebrew";
  function fixUrl(e, where) {
    const body = `**Иврит:** ${e.he || ""}\n**Перевод в приложении:** ${e.ru || ""}\n**Произношение:** ${e.tr || ""}\n**Где:** ${where || ""}\n\n**Что исправить:**\n\n\n_(можно вставить скриншот из словаря — Cmd+V прямо сюда)_`;
    return `https://github.com/${REPO}/issues/new?labels=${encodeURIComponent("правка")}&title=${encodeURIComponent("Правка: " + (e.he || e.ru || ""))}&body=${encodeURIComponent(body)}`;
  }
  const fixLink = (e, where, cls = "fix-link") => `<a class="${cls}" href="${esc(fixUrl(e, where))}" target="_blank" rel="noopener" title="Сообщить Claude об ошибке (откроется GitHub)">✎ правка</a>`;

  // ---------- иконки и кнопки «практиковать / выучено» ----------
  const svg = (body) => `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
  const ICON = {
    practice: svg('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/>'),
    learned: svg('<path d="M20 6 9 17l-5-5"/>'),
    flip: svg('<path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/>'),
    prev: svg('<path d="M15 18l-6-6 6-6"/>'),
    next: svg('<path d="M9 18l6-6-6-6"/>'),
  };
  function toggles(key, labels = false) {
    const learned = get(key).learned, prac = inPractice(key);
    return `<div class="tg" data-key="${esc(key)}">
      <button class="tg-btn tg-prac ${prac ? "on" : ""}" ${learned ? "disabled" : ""} title="${learned ? "Слово выучено — сначала сними «выучено»" : prac ? "В практике (карточки). Нажми, чтобы убрать" : "Добавить в практику (карточки)"}">${ICON.practice}${labels ? "<span>Практиковать</span>" : ""}</button>
      <button class="tg-btn tg-learn ${learned ? "on" : ""}" title="${learned ? "Выучено. Нажми, чтобы снять" : "Отметить выученным"}">${ICON.learned}${labels ? "<span>Выучено</span>" : ""}</button>
    </div>`;
  }
  function bindToggles(root, after) {
    root.querySelectorAll(".tg").forEach((tg) => {
      const key = tg.dataset.key;
      tg.querySelector(".tg-prac").addEventListener("click", async (e) => { e.stopPropagation(); await setPractice(key, !inPractice(key)); after(); });
      tg.querySelector(".tg-learn").addEventListener("click", async (e) => { e.stopPropagation(); await setLearned(key, !get(key).learned); after(); });
    });
  }

  // ---------- словарь ----------
  const ui = { filter: localStorage.getItem("filter") || "all", q: "", hideRu: localStorage.getItem("hideRu") === "1" };

  // свёрнутые разделы: по умолчанию открыты «Мои слова» и самый свежий урок, остальное свёрнуто; выбор запоминается
  const folds = JSON.parse(localStorage.getItem("folds") || "{}");
  function isClosed(l, lessons) {
    if (l.id in folds) return folds[l.id];
    const firstDated = lessons.find((x) => !x.loose);
    return !(l.loose || l === firstDated);
  }
  function renderDictionary() {
    const q = ui.q.trim().toLowerCase();
    const lessons = [...LESSONS].filter((l) => !l.user || l.words.length).sort((a, b) => (b.date || "").localeCompare(a.date || ""));
    let html = `
      ${userList().some((w) => !w.ru && !w.fill && !FILLS[bareHe(w.he)]) ? `<div class="section ai-pending">⏳ Слов без перевода: ${userList().filter((w) => !w.ru && !w.fill && !FILLS[bareHe(w.he)]).length}.
        ${aiKey() ? `<button class="primary" id="aiAll">✨ Перевести их</button>` : `<button class="icon" data-ai-setup>✨ Подключить автоперевод</button> или попроси Claude в чате.`}</div>` : ""}
      <details class="section add-word"><summary style="cursor:pointer"><strong>+ Добавить слово или фразу</strong></summary><div style="margin-top:10px">${addFormHtml()}</div></details>
      <div class="toolbar">
        <input type="text" id="search" placeholder="Поиск по слову или переводу…" value="${esc(ui.q)}">
        <div class="seg">
          ${[["all", "Все"], ["todo", "Практикую"], ["done", "Выучено"]].map(([v, t]) => `<button data-filter="${v}" class="${ui.filter === v ? "on" : ""}">${t}</button>`).join("")}
        </div>
        <a class="badge prac cards-link" href="#/cards">🃏 Практиковать слова</a>
        <span class="legend"><span class="tg-btn tg-prac on mini">${ICON.practice}</span> практиковать <span class="tg-btn tg-learn on mini">${ICON.learned}</span> выучено</span>
        <label class="check-inline"><input type="checkbox" id="hideRu" ${ui.hideRu ? "checked" : ""}> скрыть перевод (проверь себя)</label>
      </div>`;
    for (const l of lessons) {
      const done = l.words.filter((w) => get(w.key).learned).length;
      const words = l.words.filter((w) => {
        const learned = get(w.key).learned;
        if (ui.filter === "todo" && !inPractice(w.key)) return false;
        if (ui.filter === "done" && !learned) return false;
        if (q && !(w.he + " " + w.ru + " " + (w.tr || "")).toLowerCase().includes(q)) return false;
        return true;
      });
      if (!words.length && (q || ui.filter !== "all")) continue;
      const ls = get(lessonKey(l.id));
      const closed = isClosed(l, lessons) && !q;
      const extras = (l.materials?.length || 0) + ls.materials.length + (l.links?.length || 0) + ls.links.length;
      html += `
        <section class="lesson ${ui.hideRu ? "hide-ru" : ""} ${closed ? "closed" : ""}">
          <div class="lesson-head">
            <h2><button class="fold" data-fold="${esc(l.id)}" title="${closed ? "Развернуть" : "Свернуть"}" aria-expanded="${!closed}">${ICON.next}</button>${l.loose ? "" : `<button class="tg-btn tg-prac all-toggle ${l.words.filter((w) => !get(w.key).learned).every((w) => inPractice(w.key)) ? "on" : ""}" data-lesson="${esc(l.id)}" title="Все невыученные слова урока — в практику / убрать">${ICON.practice}</button>`}<a href="#/l/${encodeURIComponent(l.id)}">${esc(l.title)}</a></h2>
            <div class="progress">
              ${exercisesFor(l.id).map((e) => `<a href="#/p/${encodeURIComponent(e.id)}" class="badge prac">📝 ${esc(e.title)}</a>`).join("")}
              ${extras ? `<a href="#/l/${encodeURIComponent(l.id)}" class="badge">📎 материалы: ${extras}</a>` : `<a href="#/l/${encodeURIComponent(l.id)}" class="badge">+ материалы урока</a>`}
              <span class="bar"><i style="width:${(done / l.words.length) * 100}%"></i></span>${done}/${l.words.length}
            </div>
          </div>
          <div class="rows">
          ${words.map((w) => {
            const s = get(w.key);
            const n = s.recordings.length + s.sentences.length;
            return `
            <div class="row ${s.learned ? "learned" : ""}" data-key="${esc(w.key)}">
              ${toggles(w.key)}
              <div class="row-he" data-open>${esc(w.he.replace(/\s*[-–]\s*/g, " – "))}</div>
              <div class="row-ru" data-open><span class="ru-text">${esc(w.ru)}</span>${w.tr ? `<small>${esc(w.tr)}</small>` : ""}</div>
              <div class="row-tools">
                ${n ? `<span class="badge" title="записей и предложений">✍︎ ${n}</span>` : ""}
                <button class="icon say" title="Послушать">🔊</button>
              </div>
            </div>`;
          }).join("")}
          </div>
        </section>`;
    }
    app.innerHTML = html;

    const af = app.querySelector(".add-word .add-form"); if (af) bindAddForm(af, "добавлено вручную", renderDictionary);
    $("#aiAll")?.addEventListener("click", async (e) => {
      const b = e.currentTarget; b.disabled = true;
      const todo = userList().filter((w) => !w.ru && !w.fill && !FILLS[bareHe(w.he)]);
      let n = 0;
      for (const w of todo) {
        b.textContent = `✨ Перевожу ${++n} из ${todo.length}…`;
        try {
          const a = await aiTranslate(w.he);
          await update(USER_KEY, (v) => { const x = (v.list || []).find((y) => mineKey(y) === mineKey(w)); if (x) x.fill = { ru: a.ru, tr: a.tr, note: a.note, root: a.root }; });
        } catch (err) { toast(err.message); break; }
      }
      refreshUserWords(); renderDictionary();
    });
    $("#search").addEventListener("input", (e) => { ui.q = e.target.value; const pos = e.target.selectionStart; renderDictionary(); const s = $("#search"); s.focus(); s.setSelectionRange(pos, pos); });
    app.querySelectorAll("[data-filter]").forEach((b) => b.addEventListener("click", () => { ui.filter = b.dataset.filter; localStorage.setItem("filter", ui.filter); renderDictionary(); }));
    $("#hideRu").addEventListener("change", (e) => { ui.hideRu = e.target.checked; localStorage.setItem("hideRu", ui.hideRu ? "1" : ""); renderDictionary(); });
    app.querySelectorAll(".all-toggle").forEach((cb) => cb.addEventListener("click", async () => {
      const on = !cb.classList.contains("on");
      for (const w of findLesson(cb.dataset.lesson).words) if (!get(w.key).learned) await setPractice(w.key, on);
      renderDictionary();
    }));
    bindToggles(app, renderDictionary);
    app.querySelectorAll("[data-fold]").forEach((b) => b.addEventListener("click", () => {
      const sec = b.closest(".lesson"), closed = !sec.classList.contains("closed");
      sec.classList.toggle("closed", closed); b.setAttribute("aria-expanded", !closed); b.title = closed ? "Развернуть" : "Свернуть";
      folds[b.dataset.fold] = closed; localStorage.setItem("folds", JSON.stringify(folds));
    }));
    app.querySelectorAll(".row").forEach((row) => {
      const key = row.dataset.key, w = findWord(key);
      row.querySelector(".say").addEventListener("click", () => speak(w.forms.join(", ")));
      row.querySelectorAll("[data-open]").forEach((el) => el.addEventListener("click", () => (location.hash = `#/w/${encodeURIComponent(key)}`)));
    });
  }

  // ---------- страница практики (слово или урок) ----------
  function renderPractice({ type, key }) {
    const ex = type === "exercise" ? findExercise(key.slice(2)) : null;
    if (type === "exercise" && !ex) { location.hash = "#/practice"; return; }
    const word = type === "word" ? findWord(key) : null;
    const lesson = ex ? findLesson(ex.lessonId) : word ? findLesson(word.lessonId) : findLesson(key.slice(2));
    if (!ex && !lesson) { location.hash = "#/"; return; }
    const s = get(key);
    const inherited = word ? get(lessonKey(lesson.id)) : blank();
    const root = word ? rootOf(word) : "", rKey = root ? rootKey(root) : null, rs = rKey ? get(rKey) : blank();
    const sibs = word ? sameRoot(word) : [];
    // Pealim: таблица спряжений/форм (поиск по первой форме — инфинитиву или начальной форме)
    const pForm = word ? bareHe0(word.forms[0] || "") : "";
    const pealim = pForm && !/\s/.test(pForm) && isHebrew(pForm) ? `https://www.pealim.com/ru/search/?q=${encodeURIComponent(pForm)}` : "";

    // слова для подсветки в текстах
    const hlForms = (word ? [word, ...sibs] : lesson ? lesson.words : []).flatMap((w) => w.forms);
    const pracLinks = !ex && lesson && exercisesFor(lesson.id).length ? `
      <div class="section prac-links">
        <h3>📝 Практика с этими словами</h3>
        ${exercisesFor(lesson.id).map((e) => `<div class="item"><a href="#/p/${encodeURIComponent(e.id)}">${esc(e.title)}</a> <span class="badge">${esc(e.level || "")}</span> <span class="item-meta">${esc(e.kind || "")}</span>${get(exKey(e.id)).learned ? " ✓" : ""}</div>`).join("")}
      </div>` : "";

    let hero;
    if (ex) {
      hero = `
        <a class="back" href="#/practice">← Практика</a>
        <div class="hero">
          <div class="hero-top">
            <div>
              <h2 style="margin:0">${esc(ex.title)}</h2>
              <div class="tr">${ex.level ? `<span class="badge">Уровень: ${esc(ex.level)}</span> ` : ""}${esc(ex.kind || "")}
                ${lesson ? ` · слова: <a href="#/l/${encodeURIComponent(lesson.id)}">${esc(lesson.title)}</a>` : ""}</div>
            </div>
            <div class="inline">
              <button class="tg-btn tg-learn ${s.learned ? "on" : ""}" id="exDone">${ICON.learned}<span>Сделано</span></button>
              ${ex.own ? `<button class="icon danger" id="exDel" title="Удалить задание">✕</button>` : ""}
            </div>
          </div>
          <p class="hint hint-tip">💡 ${isHebrew(ex.text) ? "Не знаешь слово? Выдели его — появится перевод, и слово можно сразу добавить в словарь. Слова из словаря подсвечены." : "Не знаешь слово? Выдели его (или целую фразу) — появится подсказка на иврите с произношением."}</p>
          ${HINTS[ex.id]
            ? `<div class="material-body ex-text ${HINTS[ex.id].lang === "he" ? "rtl" : ""}" data-ex="${esc(ex.id)}">${HINTS[ex.id].sentences.map((par) => par.map((sn) => { const t = HINTS[ex.id].lang === "he" ? sn[1] : sn[0]; return `<span class="sent" data-s="${esc(t)}">${markText(t)}</span>`; }).join(" ")).join("\n\n")}</div>`
            : isHebrew(ex.text)
            ? `<div class="material-body ex-text rtl" data-ex="${esc(ex.id)}">${ex.text.split(/\n\s*\n/).map((par) => par.split(/(?<=[.!?…])\s+/).filter(Boolean).map((t) => `<span class="sent" data-s="${esc(t)}">${markText(t)}</span>`).join(" ")).join("\n\n")}</div>`
            : `<div class="material-body ex-text" data-ex="${esc(ex.id)}">${highlight(ex.text, hlForms)}</div>`}
          ${ex.answer ? `
          <details class="item answer">
            <summary class="item-head" style="cursor:pointer"><strong>Ответ для самопроверки — открой после своего перевода</strong>
              ${isHebrew(ex.answer) ? `<button class="icon" data-say="${esc(ex.answer)}" title="Прочитать вслух">🔊</button>` : ""}</summary>
            <div class="material-body ${isHebrew(ex.answer) ? "rtl" : ""}">${highlight(ex.answer, hlForms)}</div>
          </details>` : ""}
        </div>`;
    } else if (word) {
      hero = `
        ${deck.active ? `<a class="back cards-back" href="#/cards">← Вернуться к карточкам</a> &nbsp; ` : ""}<a class="back" href="#/">← Словарь</a>
        <div class="hero">
          <div class="hero-top">
            <div class="forms">${word.forms.map((f) => `<span class="form-chip" data-say="${esc(f)}">${esc(f)} <span class="spk">🔊</span></span>`).join("")}</div>
            <div id="wordToggles">${toggles(key, true)}</div>
          </div>
          <div class="ru">${esc(word.ru)}</div>
          ${word.tr ? `<div class="tr">${esc(word.tr)}</div>` : ""}
          ${word.note ? `<div class="note">${bidi(word.note)}</div>` : ""}
          <div class="item-meta" style="margin-top:8px">${word.source ? `Откуда: ${esc(word.source)} · ` : ""}${word.mine ? `<button class="icon danger" id="mineDel">Удалить из словаря</button> · ` : ""}${fixLink(word, lesson.title)}</div>
          ${root || pealim ? `<div class="sibs">${root ? `<span class="item-meta">Корень <bdi dir="rtl" class="he-inline">${esc(root)}</bdi>${sibs.length ? " · однокоренные:" : " · других слов с этим корнем пока нет"}</span>
            ${sibs.map((x) => `<a class="form-chip sib" href="#/w/${encodeURIComponent(x.key)}" title="${esc(x.ru)}">${esc(x.forms[0])}</a>`).join("")}` : ""}
            ${pealim ? `<a class="pealim-link" href="${pealim}" target="_blank" rel="noopener" title="Спряжения и формы слова в словаре Pealim">Все формы на Pealim ↗</a>` : ""}</div>` : ""}
        </div>`;
    } else {
      hero = `
        <a class="back" href="#/">← Словарь</a>
        <div class="hero">
          <h2 style="margin:0 0 8px">${esc(lesson.title)}</h2>
          <p class="hint" style="margin:0 0 10px;color:var(--muted)">Материалы, ссылки и записи урока видны на странице каждого его слова.</p>
          <div class="forms">${lesson.words.map((w) => `<a class="form-chip" style="font-size:20px;text-decoration:none;color:inherit" href="#/w/${encodeURIComponent(w.key)}">${esc(w.forms[0])}${get(w.key).learned ? " ✓" : ""}</a>`).join("")}</div>
        </div>`;
    }

    const tag = `<span class="from-lesson">из урока</span>`;
    const seedMaterials = (lesson && !ex ? lesson.materials || [] : []).map((m, i) => ({ ...m, id: "seed" + i, seed: true }));
    const seedLinks = (lesson && !ex ? lesson.links || [] : []).map((m, i) => ({ ...m, id: "seedl" + i, seed: true }));
    // на странице слова: свои + из урока; на странице урока: из data.js + свои
    const rootTag = `<span class="from-lesson root-tag">корень <bdi dir="rtl" class="he-inline">${esc(root)}</bdi></span>`;
    const tagFor = (x) => (x.rootShared ? rootTag : !x.own && !x.seed && word ? tag : "");
    const links = [...s.links.map((x) => ({ ...x, own: true, _k: key })), ...rs.links.map((x) => ({ ...x, own: true, rootShared: true, _k: rKey })), ...(word ? inherited.links : []), ...seedLinks];
    const materials = [...s.materials.map((x) => ({ ...x, own: true, _k: key })), ...rs.materials.map((x) => ({ ...x, own: true, rootShared: true, _k: rKey })), ...(word ? inherited.materials : []), ...seedMaterials];
    const rootBox = (id) => root ? `<label class="check-inline root-check"><input type="checkbox" id="${id}" checked> для всех однокоренных (корень <bdi dir="rtl" class="he-inline">${esc(root)}</bdi>${sibs.length ? `: ${sibs.length + 1} слова` : ""})</label>` : "";

    app.innerHTML = `
      ${hero}
      ${pracLinks}
      ${word ? `
      <div class="section" id="exSection">
        <h3>💬 Примеры</h3>
        <p class="hint">Фразы и предложения с этим словом. Когда слово в практике ${ICON.practice}, они попадают в карточки «Фразы».</p>
        <div id="exList">${examplesFor(word).map((x) => exItem(x, hlForms)).join("") || `<div class="empty">Пока нет примеров.</div>`}</div>
        <div class="add-title">+ Добавить пример</div>
        ${exFormHtml()}
      </div>` : ""}
      <div class="section">
        <h3>🔗 Ссылки: песни, видео, подкасты</h3>
        <p class="hint">Для YouTube можно указать начало и конец отрывка — и сравнить его со своей записью.</p>
        <div id="linkList">${links.length ? links.map((l) => renderLink(l, tagFor(l))).join("") : `<div class="empty">Пока нет ссылок.</div>`}</div>
        <div class="add-title">+ Добавить ссылку</div>
        <div class="stack">
          <input type="url" id="linkUrl" placeholder="https://www.youtube.com/watch?v=…  или любая ссылка">
          <div class="grid2">
            <input type="text" id="linkTitle" placeholder="Название (например: песня, выпуск подкаста)">
            <div class="inline" style="flex-wrap:nowrap">
              <input type="text" id="linkStart" placeholder="начало 1:23">
              <input type="text" id="linkEnd" placeholder="конец 1:31">
            </div>
          </div>
          <input type="text" id="linkLyric" class="he-input" dir="auto" placeholder="Текст отрывка (необязательно)">
          ${rootBox("linkRoot")}
          <div><button class="primary" id="linkAdd">Добавить ссылку</button></div>
        </div>
      </div>

      <div class="section">
        <h3>📄 Материалы для практики</h3>
        <p class="hint">Тексты, рассказы, заметки, правила. ${hlForms.length ? `Слова ${word ? "этого слова" : "урока"} подсвечиваются` : "Иврит можно озвучить"} — клик по ним озвучивает.</p>
        <div id="matList">${materials.length ? materials.map((m) => renderMaterial(m, hlForms, tagFor(m))).join("") : `<div class="empty">Пока нет материалов.</div>`}</div>
        <div class="add-title">+ Добавить материал</div>
        <div class="stack">
          <input type="text" id="matTitle" placeholder="Название (например: Рассказ для перевода)">
          <textarea id="matText" dir="auto" placeholder="Вставь текст…"></textarea>
          ${rootBox("matRoot")}
          <div><button class="primary" id="matAdd">Добавить материал</button></div>
        </div>
      </div>

      <div class="section" id="recSection">
        <h3>🎙 Запись голоса</h3>
        <p class="hint">${word ? "Придумай предложение с этим словом, напиши его (по желанию) и запиши, как ты его произносишь." : ex ? "Запиши свой устный перевод — целиком или по кусочкам." : "Запиши что-нибудь по теме урока."}</p>
        <div class="inline">
          <input type="text" class="he-input" id="recText" dir="auto" placeholder="Предложение (необязательно)" style="flex:1 1 300px;width:auto">
          ${LOCAL ? `<button class="rec" id="recBtn" data-label="⏺ Записать">⏺ Записать</button>` : `<label class="file-btn">⬆ Загрузить аудио<input type="file" id="recFile" accept="audio/*" hidden></label>`}
        </div>
        ${LOCAL ? "" : `<p class="hint" style="margin:8px 0 0">В артефакте браузер не даёт доступ к микрофону — записывай в локальной версии, а здесь можно загрузить готовый аудиофайл (например, из Диктофона).</p>`}
        <div id="recList">${renderRecordings(s.recordings)}${word && inherited.recordings.length ? `<div class="empty" style="margin-top:14px">Записи урока:</div>${renderRecordings(inherited.recordings, true)}` : ""}</div>
      </div>

      <div class="section">
        <h3>⌨️ Печатаю на иврите</h3>
        <p class="hint">${ex ? "Напиши перевод письменно — можно послушать, как он звучит, и сохранить." : "Напечатай предложение — можно послушать, как оно звучит, и сохранить."}</p>
        <textarea class="he-input" id="typeArea" dir="rtl" placeholder="כתבי כאן…"></textarea>
        <div class="typed-check" id="typedCheck"></div>
        <div class="inline" style="margin-top:8px">
          <button id="typeSay">🔊 Послушать</button>
          <button class="primary" id="typeSave">Сохранить предложение</button>
          <button id="typeToRec" title="Перенести в поле записи">→ 🎙 записать его</button>
        </div>
        <div id="sentList">${renderSentences(s.sentences)}</div>
      </div>

    `;

    // --- обработчики ---
    app.querySelectorAll("[data-say]").forEach((el) => el.addEventListener("click", (e) => { e.preventDefault(); speak(el.dataset.say); }));
    if (word && word.mine) $("#mineDel").addEventListener("click", async () => {
      if (!(await ask("Удалить слово из словаря вместе с записями к нему?"))) return;
      await removeUserWord(key); location.hash = "#/";
    });
    if (ex && $("#exDel")) $("#exDel").addEventListener("click", async () => {
      if (!(await ask("Удалить задание вместе с записями к нему?"))) return;
      await del(key); location.hash = "#/practice";
    });
    if (ex) $("#exDone").addEventListener("click", async (e) => {
      const btn = e.currentTarget; // после await currentTarget уже пустой — запоминаем кнопку заранее
      const v = await update(key, (v) => (v.learned = !v.learned));
      btn.classList.toggle("on", v.learned); toast(v.learned ? "Задание сделано ✓" : "Отметка снята");
    });
    if (word) {
      const refresh = () => { $("#wordToggles").innerHTML = toggles(key, true); bindToggles($("#wordToggles"), refresh); };
      bindToggles($("#wordToggles"), refresh);
    }

    // примеры
    if (word) {
      const sec = $("#exSection");
      bindExForm(sec.querySelector(".add-title + .ex-form"), [key], "", () => { toast("Пример добавлен"); rerender(); });
      sec.querySelectorAll("[data-exdel]").forEach((b) => b.addEventListener("click", async () => {
        if (!(await ask("Удалить пример? Он пропадёт у всех слов, к которым относится."))) return;
        await removeExample(b.dataset.exdel); rerender();
      }));
      sec.querySelectorAll("[data-exunlearn]").forEach((b) => b.addEventListener("click", async () => { await updateExample(b.dataset.exunlearn, (y) => (y.learned = false)); rerender(); }));
      sec.querySelectorAll("[data-exedit]").forEach((b) => b.addEventListener("click", () => {
        const x = exList().find((y) => y.id === b.dataset.exedit); const it = b.closest(".ex-item");
        it.innerHTML = exFormHtml(x); bindExForm(it.querySelector(".ex-form"), [], "", () => rerender(), x.id);
      }));
    }
    // запись
    $("#recFile")?.addEventListener("change", async (e) => {
      const f = e.target.files[0]; if (!f) return;
      const text = $("#recText").value.trim();
      await update(key, (v) => (v.recordings = [{ id: uid(), blob: f, text, date: Date.now() }, ...v.recordings]));
      toast("Аудио сохранено"); rerender();
    });
    const recBtn = $("#recBtn");
    recBtn?.addEventListener("click", async () => {
      if (recorder.mr) return stopRecording();
      const ok = await startRecording(async (blob) => {
        const text = $("#recText").value.trim();
        await update(key, (v) => (v.recordings = [{ id: uid(), blob, text, date: Date.now() }, ...v.recordings]));
        toast("Запись сохранена"); rerender();
      });
      if (ok) { recBtn.classList.add("on"); recBtn.textContent = "⏹ Стоп"; }
    });
    bindRecordingList(key);

    // печать
    const area = $("#typeArea"), check = $("#typedCheck");
    if (word) area.addEventListener("input", () => {
      const t = area.value.trim(); if (!t) { check.textContent = ""; return; }
      const hit = word.forms.some((f) => tokenMatches(t, f));
      check.className = "typed-check " + (hit ? "ok" : "no");
      check.textContent = hit ? "✓ слово есть в предложении" : "слова пока нет в предложении";
    });
    $("#typeSay").addEventListener("click", () => area.value.trim() && speak(area.value));
    $("#typeSave").addEventListener("click", async () => {
      const t = area.value.trim(); if (!t) return;
      await update(key, (v) => (v.sentences = [{ id: uid(), text: t, date: Date.now() }, ...v.sentences]));
      area.value = ""; check.textContent = ""; $("#sentList").innerHTML = renderSentences(get(key).sentences); bindSentences(key);
      toast("Предложение сохранено");
    });
    $("#typeToRec").addEventListener("click", () => { $("#recText").value = area.value.trim(); $("#recSection").scrollIntoView({ behavior: "smooth" }); });
    bindSentences(key);

    // ссылки
    $("#linkAdd").addEventListener("click", async () => {
      const url = $("#linkUrl").value.trim(); if (!url) return toast("Вставь ссылку");
      let start = parseTime($("#linkStart").value); if (start == null) start = ytStartFromUrl(url);
      const end = parseTime($("#linkEnd").value);
      const link = { id: uid(), url, title: $("#linkTitle").value.trim(), start, end, lyric: $("#linkLyric").value.trim(), date: Date.now() };
      await update($("#linkRoot")?.checked ? rKey : key, (v) => (v.links = [link, ...v.links]));
      rerender();
    });
    bindLinks(key, links);

    // материалы
    $("#matAdd").addEventListener("click", async () => {
      const text = $("#matText").value.trim(); if (!text) return toast("Вставь текст");
      await update($("#matRoot")?.checked ? rKey : key, (v) => (v.materials = [{ id: uid(), title: $("#matTitle").value.trim(), text, date: Date.now() }, ...v.materials]));
      rerender();
    });
    app.querySelectorAll("[data-mat-del]").forEach((b) => b.addEventListener("click", async (e) => {
      e.preventDefault();
      if (!(await ask("Удалить материал?"))) return;
      await update(b.dataset.k || key, (v) => (v.materials = v.materials.filter((m) => m.id !== b.dataset.matDel))); rerender();
    }));
    app.querySelectorAll("[data-mat-say]").forEach((b) => b.addEventListener("click", (e) => {
      e.preventDefault();
      const m = materials.find((x) => x.id === b.dataset.matSay); m && speak(m.text);
    }));
    app.querySelectorAll("mark.hl").forEach((m) => m.addEventListener("click", () => speak(m.textContent)));

    function rerender() { const y = window.scrollY; renderPractice({ type, key }); window.scrollTo(0, y); }
  }

  // ---------- карточки ----------
  const deck = { mode: localStorage.getItem("cardMode") || "words", hist: [], active: false, order: [], learned: 0, seen: 0, flipped: false, dir: localStorage.getItem("cardDir") || "he", lesson: localStorage.getItem("cardLesson") || "" };
  const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  // колода: слова (ключи w:…) и/или фразы (x:<id>) — фразы тех слов, что в практике
  function startDeck() {
    const inLesson = (w) => !deck.lesson || w.lessonId === deck.lesson;
    const words = deck.mode === "phrases" ? [] : WORDS.filter((w) => inPractice(w.key) && inLesson(w)).map((w) => w.key);
    const phrases = deck.mode === "words" ? [] : exList().filter((x) => !x.learned && wordsOfEx(x).some((w) => inPractice(w.key) && inLesson(w))).map((x) => "x:" + x.id);
    deck.order = shuffle([...words, ...phrases]);
    deck.active = deck.order.length > 0; deck.learned = 0; deck.seen = 0; deck.flipped = false; deck.hist = [];
  }
  // слово уходит назад в колоду — в случайное место, но не сразу следующим
  // колода сохраняется — после обновления страницы или возврата со страницы слова открыта та же карточка
  const DECK_LS = "deckState";
  const saveDeck = () => localStorage.setItem(DECK_LS, JSON.stringify({ order: deck.order, learned: deck.learned, seen: deck.seen, hist: deck.hist.slice(-50), flipped: deck.flipped, mode: deck.mode, lesson: deck.lesson }));
  function restoreDeck() {
    try {
      const d = JSON.parse(localStorage.getItem(DECK_LS) || "null");
      if (!d || d.mode !== deck.mode || d.lesson !== deck.lesson) return false;
      const ok = (k) => (k.startsWith("x:") ? exList().some((y) => y.id === k.slice(2) && !y.learned) : !!findWord(k) && inPractice(k));
      const order = (d.order || []).filter(ok);
      if (!order.length) return false;
      Object.assign(deck, { order, learned: d.learned || 0, seen: d.seen || 0, hist: (d.hist || []).filter((h) => h.learned || ok(h.key)), flipped: !!d.flipped, active: true });
      return true;
    } catch { return false; }
  }
  function putBack() {
    const k = deck.order.shift();
    const n = deck.order.length;
    const pos = n === 0 ? 0 : 1 + Math.floor(Math.random() * n);
    deck.order.splice(Math.min(pos, n), 0, k);
    deck.flipped = false; deck.seen++;
  }
  function next() { if (!deck.order.length) return; deck.hist.push({ key: deck.order[0] }); putBack(); renderCards(); }
  // назад: предыдущая карточка снова первая; если её отметили «выучила» — отметка снимается
  async function prev() {
    const h = deck.hist.pop(); if (!h) return;
    if (h.learned) { if (h.key.startsWith("x:")) await updateExample(h.key.slice(2), (y) => (y.learned = false)); else await setLearned(h.key, false); deck.learned--; }
    deck.order = deck.order.filter((k) => k !== h.key); deck.order.unshift(h.key);
    deck.flipped = false; renderCards();
  }
  function renderCards() {
    if (!deck.active && !restoreDeck()) startDeck();
    if (!deck.order.length) startDeck();
    saveDeck();
    const cur = deck.order[0];
    const x = cur && cur.startsWith("x:") ? exList().find((y) => y.id === cur.slice(2)) : null;
    const w = x ? null : cur && findWord(cur);
    const lessonsOpt = `<option value="">все уроки</option>${LESSONS.map((l) => `<option value="${esc(l.id)}" ${deck.lesson === l.id ? "selected" : ""}>${esc(l.title)}</option>`).join("")}`;
    const head = `
      <a class="back" href="#/practice">← Практика</a>
      <div class="toolbar cards-bar">
        <select id="cardLesson" style="width:auto">${lessonsOpt}</select>
        <div class="seg">
          ${[["words", "Слова"], ["phrases", "Фразы"], ["mix", "Вперемешку"]].map(([m, t]) => `<button data-mode="${m}" class="${deck.mode === m ? "on" : ""}">${t}</button>`).join("")}
        </div>
        <div class="seg">
          <button data-dir="he" class="${deck.dir === "he" ? "on" : ""}">иврит → перевод</button>
          <button data-dir="ru" class="${deck.dir === "ru" ? "on" : ""}">перевод → иврит</button>
        </div>
        <span class="item-meta">в колоде: ${deck.order.length} · выучено за сессию: ${deck.learned}</span>
        <button class="icon" id="cRestart" title="Перемешать колоду заново (добавятся новые слова в практике)">↻ заново</button>
      </div>`;
    if (!w && !x) {
      app.innerHTML = head + `<div class="section" style="text-align:center;padding:40px">
        <h3>${deck.learned ? "🎉 Всё выучено!" : deck.mode === "phrases" ? "Нет фраз для практики" : "Нет слов для практики"}</h3>
        <p class="hint">${deck.mode === "phrases" ? "Фразы берутся из примеров у слов, которые в практике. Добавь примеры на странице слова или из подсказок в рассказе." : `Нажми ${ICON.practice} «практиковать» у слов в <a href="#/">словаре</a>.`}</p>
        ${deck.hist.length ? `<button id="cPrev">${ICON.prev} Предыдущая карточка</button>` : ""}</div>`;
      $("#cPrev")?.addEventListener("click", prev);
    } else {
      const ws = x ? wordsOfEx(x) : [];
      const forms = ws.flatMap((v) => v.forms);
      const heText = x ? x.he : w.forms.join(", ");
      const heSide = x ? `<div class="card-he phrase">${highlight(x.he, forms)}</div>` : `<div class="card-he">${w.forms.map(esc).join(" – ")}</div>`;
      const ruSide = `<div class="card-ru ${x ? "phrase" : ""}">${esc(x ? x.ru : w.ru)}</div>`;
      const front = deck.dir === "he" ? heSide : ruSide;
      const exs = w ? examplesFor(w).slice(0, 2) : [];
      const back = `
        ${deck.dir === "he" ? ruSide : heSide}
        <div class="card-tr">${esc((x || w).tr || "")}</div>
        ${x ? `<div class="card-words">слова: ${ws.map((v) => `<a class="form-chip sib" href="#/w/${encodeURIComponent(v.key)}">${esc(v.forms[0])}</a>`).join(" ")}</div>` : ""}
        ${w ? `<div class="card-fix">${fixLink(w, "карточки, " + (findLesson(w.lessonId)?.title || ""))}</div>` : ""}
        ${w && w.note ? `<div class="note">${bidi(w.note)}</div>` : ""}
        ${exs.length ? `<div class="card-exs">${exs.map((y) => `<div><span class="he">${highlight(y.he, w.forms)}</span> <span class="item-meta">— ${esc(y.ru)}</span></div>`).join("")}</div>` : ""}
        <button class="icon say-card" title="Послушать ещё раз">🔊</button>`;
      const moreHref = x ? (ws[0] ? `#/w/${encodeURIComponent(ws[0].key)}` : "#/") : `#/w/${encodeURIComponent(w.key)}`;
      app.innerHTML = head + `
        <div class="flashcard ${deck.flipped ? "flipped" : ""} ${x ? "is-phrase" : ""}" id="card" title="Нажми или пробел — перевернуть">
          ${x ? `<span class="card-kind">фраза</span>` : ""}
          <span class="flip-ico" title="Перевернуть">${ICON.flip}</span>
          <div class="card-face">${deck.flipped ? back : front}</div>
        </div>
        <div class="card-actions">
          <button id="cPrev" class="nav-btn" ${deck.hist.length ? "" : "disabled"} title="Предыдущая карточка (←)">${ICON.prev}<span>Назад</span></button>
          <div class="card-mid">
            <button id="cLearned" class="tg-btn tg-learn">${ICON.learned}<span>Выучила</span></button>
            <a class="btn more-btn" id="cMore" href="${moreHref}">${ICON.practice}<span>Практиковать больше</span></a>
          </div>
          <button id="cNext" class="nav-btn primary" title="Следующая карточка (→)"><span>Дальше</span>${ICON.next}</button>
        </div>`;
      const flip = () => { deck.flipped = !deck.flipped; renderCards(); };
      $("#card").addEventListener("click", (e) => { if (e.target.closest(".say-card, a")) return; flip(); });
      app.querySelector(".say-card")?.addEventListener("click", () => speak(heText));
      $("#cLearned").addEventListener("click", async () => {
        deck.hist.push({ key: cur, learned: true });
        if (x) await updateExample(x.id, (y) => (y.learned = true)); else await setLearned(w.key, true);
        deck.order.shift(); deck.learned++; deck.flipped = false; toast("Выучено ✓"); renderCards();
      });
      $("#cNext").addEventListener("click", next);
      $("#cPrev").addEventListener("click", prev);
      $("#cMore").addEventListener("click", () => { if (w) update(w.key, (v) => (v.hard = (v.hard || 0) + 1)); deck.flipped = false; saveDeck(); });
      document.onkeydown = (e) => {
        if (e.target.matches("input,textarea,select")) return;
        if (e.code === "Space") { e.preventDefault(); flip(); }
        if (e.key === "ArrowRight") next();
        if (e.key === "ArrowLeft") prev();
      };
    }
    $("#cRestart")?.addEventListener("click", () => { startDeck(); renderCards(); });
    app.querySelectorAll("[data-mode]").forEach((b) => b.addEventListener("click", () => { deck.mode = b.dataset.mode; localStorage.setItem("cardMode", deck.mode); startDeck(); renderCards(); }));
    $("#cardLesson").addEventListener("change", (e) => { deck.lesson = e.target.value; localStorage.setItem("cardLesson", deck.lesson); startDeck(); renderCards(); });
    app.querySelectorAll("[data-dir]").forEach((b) => b.addEventListener("click", () => { deck.dir = b.dataset.dir; localStorage.setItem("cardDir", deck.dir); deck.flipped = false; renderCards(); }));
  }

  // ---------- подсветка в тексте слов, добавленных в «Мои слова» ----------
  const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  function markMine(text) {
    const rus = [...new Set(userList().flatMap((w) => [w.ru, ...(w.textForms || [])]).map((r) => (r || "").trim()).filter((r) => r.length > 1))].sort((a, b) => b.length - a.length);
    if (!rus.length) return esc(text);
    const L = "a-zа-яё";
    const re = new RegExp(`(?<![${L}])(${rus.map((r) => reEsc(r).replace(/е|ё/gi, "[её]")).join("|")})(?![${L}])`, "giu");
    let out = "", last = 0;
    for (const m of text.matchAll(re)) {
      out += esc(text.slice(last, m.index)) + `<mark class="mine-hl" title="Есть в «Моих словах»">${esc(m[0])}</mark>`;
      last = m.index + m[0].length;
    }
    return out + esc(text.slice(last));
  }
  // текст на иврите: подсвечиваем слова, которые есть в словаре (формы слов и формы из текстов)
  function markHe(text) {
    const fs = [...new Set(WORDS.flatMap((w) => [...w.forms, ...(w.textForms || [])]).map(bareHe0).filter((f) => f.length > 1 && !f.endsWith("...") && !/\s/.test(f) && isHebrew(f)))];
    let out = "", last = 0;
    for (const m of text.matchAll(/[\u0590-\u05FF"'״׳]+/g)) {
      const t = bareHe0(m[0]).replace(/^["'״׳]+|["'״׳]+$/g, "");
      // для подсветки снимаем и приставку ל (לים → ים)
      if (fs.some((f) => t === f || (t.length > f.length && t.endsWith(f) && /^[והבמשכל]{1,3}$/.test(t.slice(0, t.length - f.length))))) {
        out += esc(text.slice(last, m.index)) + `<mark class="mine-hl" title="Есть в словаре">${esc(m[0])}</mark>`; last = m.index + m[0].length;
      }
    }
    return out + esc(text.slice(last));
  }
  const markText = (t) => (isHebrew(t) ? markHe(t) : markMine(t));
  function refreshMineMarks() {
    document.querySelectorAll(".ex-text .sent").forEach((el) => (el.innerHTML = markText(el.dataset.s)));
  }

  // ---------- подсказки при выделении ----------
  const HINTS = window.HINTS || {};
  const norm = (t) => t.toLowerCase().replace(/ё/g, "е").replace(/\u05BE/g, " ").replace(/[\u0591-\u05C7]/g, "").replace(/[«»"“”„.,:;!?()—–]/g, " ").replace(/\s+/g, " ").trim();
  const glossaryFor = (exId) => {
    const h = HINTS[exId]; if (!h) return null;
    if (!h._map) {
      h._map = new Map();
      if (h.lang === "he") {
        // текст на иврите: ключи — формы на иврите из текста; [формы, иврит для словаря, произношение, пояснение, перевод]
        for (const [keys, he, tr, note, ru] of h.glossary) for (const k of keys.split("|")) h._map.set(norm(k), { src: k, ru, he, tr, note });
        h._sent = new Map(h.sentences.flat().map(([ru, he, tr]) => [norm(he), { ru, he, tr }]));
      } else {
        for (const [keys, he, tr, note] of h.glossary) for (const k of keys.split("|")) h._map.set(norm(k), { ru: k, he, tr, note });
        h._sent = new Map(h.sentences.flat().map(([ru, he, tr]) => [norm(ru), { ru, he, tr }]));
      }
    }
    return h;
  };
  // начальная форма для словаря: шее → шея, стали → стать – они стали
  function lemmaOf(h, e) {
    if (e.src) return { ...e, textForms: [e.src] };
    const l = h && h.lemmas && h.lemmas[e.ru];
    return { ...e, ...(l ? { ru: l[0], he: l[1] || e.he, tr: l[2] || e.tr } : {}), textForms: [e.ru] };
  }
  // пример из текста для слова: самая короткая фраза из подсказок в этом предложении, иначе всё предложение
  function contextFor(h, sentRu, key) {
    if (!h || !sentRu) return null;
    const ns = " " + norm(sentRu) + " ", nk = norm(key);
    const ph = h.glossary.flatMap(([keys, he, tr]) => keys.split("|").map((k) => ({ ru: k, he, tr })))
      .filter((p) => /\s/.test(p.ru) && /\s/.test(p.he) && !/[–—]/.test(p.he) && norm(p.ru) !== nk && ns.includes(" " + norm(p.ru) + " ") && (" " + norm(p.ru) + " ").includes(" " + nk + " "));
    if (ph.length) return ph.sort((a, b) => a.ru.length - b.ru.length)[0];
    const sn = h._sent.get(norm(sentRu));
    return sn ? { ru: sn.ru.replace(/[А-ЯЁ]{2,}/g, (m) => m.toLowerCase()), he: sn.he, tr: sn.tr } : null;
  }
  // то же для текста на иврите: фраза из подсказок с этим словом, иначе всё предложение
  function contextForHe(h, sn, src) {
    if (!h || !sn) return null;
    const ns = " " + norm(sn.he) + " ", nk = norm(src);
    const ph = h.glossary.flatMap(([keys, he, tr, , ru]) => keys.split("|").map((k) => ({ k, ru, he, tr })))
      .filter((p) => /\s/.test(p.k) && !/[–—]/.test(p.he) && norm(p.k) !== nk && ns.includes(" " + norm(p.k) + " ") && (" " + norm(p.k) + " ").includes(" " + nk + " "));
    if (ph.length) { const p = ph.sort((a, b) => a.k.length - b.k.length)[0]; return { ru: p.ru, he: p.he, tr: p.tr }; }
    return { ru: sn.ru, he: sn.he, tr: sn.tr };
  }
  // разбить выделение на известные фразы/слова (сначала самые длинные)
  function lookup(h, text) {
    const words = norm(text).split(" ").filter(Boolean), out = [];
    for (let i = 0; i < words.length;) {
      let hit = null, len = 0;
      for (let n = Math.min(5, words.length - i); n >= 1 && !hit; n--) {
        const e = h._map.get(words.slice(i, i + n).join(" "));
        if (e) { hit = e; len = n; }
      }
      // иврит: слово с приставкой (והבלמשכ) — ищем без неё
      if (!hit && h.lang === "he") for (let p = 1; p <= 3 && !hit; p++) {
        const w = words[i];
        if (w.length - p >= 2 && /^[והבלמשכ]+$/.test(w.slice(0, p)) && h._map.get(w.slice(p))) { hit = h._map.get(w.slice(p)); len = 1; }
      }
      if (hit) { out.push(hit); i += len; } else { out.push({ ru: words[i], missing: true }); i++; }
    }
    return out;
  }
  const pop = document.createElement("div");
  pop.className = "hint-pop"; pop.hidden = true; document.body.appendChild(pop);
  const hideHint = () => (pop.hidden = true);
  const gtLink = (t) => isHebrew(t) ? `https://translate.google.com/?sl=iw&tl=ru&text=${encodeURIComponent(t)}` : `https://translate.google.com/?sl=ru&tl=iw&text=${encodeURIComponent(t)}`;
  let popEntries = [], popSource = "", popPhrase = null, popH = null, popSent = null, popSentHe = null, popLesson = null;
  const whereTo = () => { const l = popLesson && popLesson !== LOOSE && findLesson(popLesson); return l ? `в «${l.title}»` : "в «Мои слова»"; };
  const hasExample = (ctx) => ctx && exList().some((y) => bareHe0(y.he) === bareHe0(ctx.he));
  const addBtn = (e) => {
    const L = lemmaOf(popH, e), ctx = e.src ? contextForHe(popH, popSent, e.src) : contextFor(popH, popSent?.ru, e.ru);
    const dw = dictWord(L) || dictWord(e) || WORDS.find((w) => w.mine && w.he === L.he && w.ru === L.ru);
    const i = popEntries.push({ e, L, ctx, dw }) - 1;
    const exBtn = ctx && !hasExample(ctx) ? ` <button class="hp-add" data-addex="${i}" title="${esc(ctx.ru)} — ${esc(ctx.he)}">+ пример</button>` : "";
    if (dw || inDict(L)) return dw
      ? `<span><a class="hp-added" href="#/w/${encodeURIComponent(dw.key)}" title="${esc(findLesson(dw.lessonId)?.title || "")}">✓ в словаре →</a>${exBtn}</span>`
      : `<span class="hp-added">✓ в словаре</span>`;
    return `<button class="hp-add" data-add="${i}" title="Добавить «${esc(L.ru)}» ${esc(whereTo())}${ctx ? ` и пример «${esc(ctx.ru)}»` : ""}">+ в словарь</button>`;
  };
  const lemmaLine = (e) => { const L = lemmaOf(popH, e); return L.ru !== e.ru ? `<div class="hp-lemma">в словарь: <b>${esc(L.ru)}</b> · <span class="he">${esc(L.he)}</span></div>` : ""; };
  const hintRow = (e) => e.missing
    ? (isHebrew(e.ru)
      ? `<div class="hp-row hp-miss"><span class="he">${esc(e.ru)}</span> <span class="item-meta">— нет в подсказках</span> ${manualBtn(e.ru)}</div>`
      : `<div class="hp-row hp-miss"><span>${esc(e.ru)}</span> <span class="item-meta">— нет в подсказках</span></div>`)
    : e.src ? `<div class="hp-row">
        <div class="hp-he"><span class="he">${esc(e.src)}</span> <button class="icon" data-hsay="${esc(e.src)}" title="Послушать">🔊</button></div>
        <div class="hp-ru">${esc(e.ru)}</div>
        ${bareHe0(e.he) !== bareHe0(e.src) ? `<div class="hp-lemma">в словарь: <span class="he">${esc(e.he)}</span></div>` : ""}
        <div class="hp-tr">${esc(e.tr)}</div>
        ${e.note ? `<div class="hp-note">${bidi(e.note)}</div>` : ""}
        <div class="hp-actions">${addBtn(e)} ${fixLink({ ru: e.ru, he: e.he, tr: e.tr }, popSource, "fix-link hp-fix")}</div>
      </div>`
    : `<div class="hp-row">
        <div class="hp-ru">${esc(e.ru)}</div>
        <div class="hp-he"><span class="he">${esc(e.he)}</span> <button class="icon" data-hsay="${esc(e.he)}" title="Послушать">🔊</button></div>
        <div class="hp-tr">${esc(e.tr)}</div>
        ${e.note ? `<div class="hp-note">${bidi(e.note)}</div>` : ""}
        ${lemmaLine(e)}
        <div class="hp-actions">${addBtn(e)} ${fixLink(e, popSource, "fix-link hp-fix")}</div>
      </div>`;
  const exAddBtn = (x) => { const i = popEntries.push({ ex: x }) - 1; return hasExample(x) ? `<span class="hp-added">✓ уже в примерах</span>` : `<button class="hp-add" data-exsent="${i}" title="Добавить как пример к словам из словаря">+ как пример</button>`; };
  const sentRow = (sn) => `
      <div class="hp-row hp-sent">
        <div class="hp-he"><span class="he">${esc(sn.he)}</span> <button class="icon" data-hsay="${esc(sn.he)}" title="Послушать">🔊</button></div>
        ${popH?.lang === "he" ? `<div class="hp-ru">${esc(sn.ru)}</div>` : ""}
        <div class="hp-tr">${esc(sn.tr)}</div>
        <div class="hp-actions">${exAddBtn({ ru: sn.ru.replace(/[А-ЯЁ]{2,}/g, (m) => m.toLowerCase()), he: sn.he, tr: sn.tr })} ${fixLink({ ru: sn.ru, he: sn.he, tr: sn.tr }, popSource, "fix-link hp-fix")}</div>
      </div>`;
  // слово на иврите без подсказки — добавить вручную (перевод пишешь сама), с примером из предложения
  const textFormWord = (t) => WORDS.find((w) => (w.textForms || []).some((f) => bareHe0(f) === bareHe0(t))) || dictWord({ he: t, ru: "" })
    || (!/\s/.test(t.trim()) && WORDS.find((w) => [...w.forms, ...(w.textForms || [])].some((f) => isHebrew(f) && heHasForm(t, f)))) || null;
  const manualBtn = (he) => {
    const dw = textFormWord(he);
    if (dw) return `<a class="hp-added" href="#/w/${encodeURIComponent(dw.key)}">✓ в словаре: ${esc(dw.ru)} →</a>`;
    const i = popEntries.push({ manual: he }) - 1;
    return `<button class="hp-add" data-manual="${i}">+ в словарь</button><div class="hp-manual-box" data-box="${i}" hidden></div>`;
  };
  const manualFormHtml = (he, sentHe) => `
    ${aiKey() ? "" : `<div class="hp-note">Глагол запиши как «инфинитив – форма из текста», существительное — в начальной форме.</div>`}
    ${sentHe && bareHe0(sentHe) !== bareHe0(he) ? `<div class="af-details" ${aiKey() ? "hidden" : ""}><div class="hp-note">Пример из текста — заполни перевод, чтобы сохранить его:</div>
      <div class="stack man-ex"><input type="text" class="he-input mx-he" dir="rtl" value="${esc(sentHe)}"><input type="text" class="mx-ru" placeholder="Перевод примера (необязательно)"></div></div>` : ""}
    ${addFormHtml({ he })}`;
  function bindManualForm(box, he) {
    box.querySelector(".af-save").addEventListener("click", async (ev) => {
      ev.stopImmediatePropagation();
      const v = (c) => (box.querySelector(c)?.value || "").trim();
      const e = { he: v(".af-he"), ru: v(".af-ru"), tr: v(".af-tr"), note: v(".af-note"), root: v(".af-root"), textForms: [he] };
      if (!e.he) return toast("Нужен иврит");
      if (inDict(e)) return toast("Это уже есть в словаре");
      await addUserWord(e, popSource, popLesson);
      const xr = v(".mx-ru"), xh = v(".mx-he");
      if (xr && xh) await addExample({ ru: xr, he: xh, source: popSource }, [mineKey(e)]);
      box.innerHTML = `<span class="hp-added">✓ добавлено ${esc(whereTo())}: ${esc(e.ru)}${xr ? " + пример" : ""}</span>`;
      toast("Добавлено в словарь"); refreshMineMarks();
    }, true);
  }
  function showHint(sel) {
    const box = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement).closest(".ex-text");
    const text = sel.toString().trim();
    if (!box || !text || !box.contains(sel.focusNode)) return;
    const h = glossaryFor(box.dataset.ex);
    popEntries = []; popSource = findExercise(box.dataset.ex)?.title || ""; popH = h; popLesson = findExercise(box.dataset.ex)?.lessonId || null;
    const sentEl = (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement).closest(".sent");
    const sent = h && sentEl ? h._sent.get(norm(sentEl.dataset.s)) : null;
    popSent = sent;
    let html;
    popSentHe = sentEl && isHebrew(sentEl.dataset.s) ? sentEl.dataset.s : null;
    if (!h && isHebrew(text)) {
      html = `<div class="hp-row">
        <div class="hp-he"><span class="he">${esc(text)}</span> <button class="icon" data-hsay="${esc(text)}" title="Послушать">🔊</button></div>
        <div class="item-meta">Подсказок к этому тексту пока нет — перевод можно посмотреть в Google или попросить Claude добавить подсказки.</div>
        <a class="hp-link" href="${gtLink(text)}" target="_blank" rel="noopener">Google Переводчик →</a>
        <div class="hp-actions">${manualBtn(text)}</div></div>`;
    } else if (!h) {
      html = `<div class="hp-row"><div class="hp-ru">${esc(text)}</div><div class="item-meta">Для этого текста подсказок пока нет — пришли его Claude, и он добавит.</div>
        <a href="${gtLink(text)}" target="_blank" rel="noopener">Открыть в Google Переводчике →</a></div>`;
    } else {
      // выделено целое предложение (или несколько) — показываем перевод предложений
      const whole = [...box.querySelectorAll(".sent")].filter((el) => sel.containsNode(el, true) && (sel.containsNode(el, false) || norm(text).includes(norm(el.dataset.s))));
      if (whole.length) {
        html = whole.map((el) => sentRow(h._sent.get(norm(el.dataset.s)))).join("");
      } else {
        const parts = lookup(h, text);
        html = parts.map(hintRow).join("");
        // несколько слов — можно добавить всю фразу целиком (с проверкой)
        if (parts.length > 1) {
          const known = parts.filter((p) => !p.missing);
          popPhrase = h.lang === "he"
            ? { he: text.replace(/\s+/g, " "), ru: known.map((p) => p.ru).join(" "), tr: known.map((p) => p.tr).join(" ") }
            : { ru: text.replace(/\s+/g, " ").replace(/[А-ЯЁ]{2,}/g, (m) => m.toLowerCase()), he: known.map((p) => p.he).join(" "), tr: known.map((p) => p.tr).join(" ") };
          html += `<button class="hp-phrase">+ фраза как пример</button><div class="hp-phrase-box" hidden></div>`;
        }
        if (parts.some((p) => p.missing)) html += `<a class="hp-link" href="${gtLink(text)}" target="_blank" rel="noopener">Google Переводчик →</a>`;
        if (sent) html += `<button class="hp-whole">Всё предложение ↓</button><div class="hp-sent-box" hidden>${sentRow(sent)}</div>`;
      }
    }
    pop.innerHTML = `<button class="icon hp-close" title="Закрыть">✕</button>${html}`;
    pop.hidden = false;
    const r = sel.getRangeAt(0).getBoundingClientRect();
    const w = Math.min(360, window.innerWidth - 16);
    pop.style.width = w + "px";
    pop.style.left = Math.max(8, Math.min(r.left + window.scrollX, window.scrollX + window.innerWidth - w - 8)) + "px";
    pop.style.top = r.bottom + window.scrollY + 10 + "px";
  }
  pop.addEventListener("click", (e) => {
    const say = e.target.closest("[data-hsay]"); if (say) return speak(say.dataset.hsay);
    if (e.target.closest(".hp-close")) return hideHint();
    const add = e.target.closest("[data-add]");
    if (add) {
      const { L, ctx } = popEntries[+add.dataset.add];
      (async () => {
        await addUserWord(L, popSource, popLesson);
        const key = mineKey(L);
        if (ctx) await addExample({ ...ctx, source: popSource }, [key]);
        add.outerHTML = `<span class="hp-added">✓ добавлено ${esc(whereTo())}: ${esc(L.ru)}${ctx ? ` + пример` : ""}</span>`;
        toast(`В словаре: ${L.ru}${ctx ? ` · пример «${ctx.ru}»` : ""}`); refreshMineMarks();
      })();
      return;
    }
    const addex = e.target.closest("[data-addex]");
    if (addex) {
      const { ctx, dw } = popEntries[+addex.dataset.addex];
      addExample({ ...ctx, source: popSource }, dw ? [dw.key] : []).then(() => { addex.outerHTML = `<span class="hp-added">✓ пример</span>`; toast(`Пример «${ctx.ru}» добавлен`); });
      return;
    }
    const man = e.target.closest("[data-manual]");
    if (man) {
      const he = popEntries[+man.dataset.manual].manual, box = pop.querySelector(`[data-box="${man.dataset.manual}"]`);
      man.remove(); box.hidden = false; box.innerHTML = manualFormHtml(he, popSentHe); bindManualForm(box, he);
      bindAiButton(box.querySelector(".add-form"), popSentHe); bindCompactForm(box, popSentHe);
      if (aiKey()) aiFillForm(box, he, popSentHe); else box.querySelector(".ai-status").innerHTML = `<button class="icon" data-ai-setup>✨ Подключить автоперевод</button>`;
      return;
    }
    const exs = e.target.closest("[data-exsent]");
    if (exs) {
      const { ex } = popEntries[+exs.dataset.exsent];
      const ws = wordsOfEx(ex);
      if (!ws.length) return toast("В этом предложении пока нет слов из твоего словаря — сначала добавь слово");
      addExample({ ...ex, source: popSource }).then(() => { exs.outerHTML = `<span class="hp-added">✓ пример к: ${esc(ws.map((w) => w.ru).join(", "))}</span>`; });
      return;
    }
    const ph = e.target.closest(".hp-phrase");
    if (ph) {
      ph.remove();
      const box = pop.querySelector(".hp-phrase-box"); box.hidden = false;
      box.innerHTML = exFormHtml(popPhrase, popH?.lang === "he" ? "Перевод собран из отдельных слов — поправь его." : "Иврит собран из отдельных слов — проверь порядок и окончания (на иврите прилагательное идёт после существительного).");
      bindExForm(box.querySelector(".ex-form"), [], popSource, (ws) => { box.innerHTML = `<span class="hp-added">✓ пример добавлен к: ${esc(ws.map((w) => w.ru).join(", "))}</span>`; });
      return;
    }
    const whole = e.target.closest(".hp-whole");
    if (whole) { whole.remove(); pop.querySelector(".hp-sent-box").hidden = false; }
  });
  document.addEventListener("mousedown", (e) => { if (!pop.hidden && !pop.contains(e.target)) hideHint(); });
  document.addEventListener("touchstart", (e) => { if (!pop.hidden && !pop.contains(e.target)) hideHint(); }, { passive: true });
  let selTimer, lastSelSig = "";
  document.addEventListener("selectionchange", () => {
    clearTimeout(selTimer);
    selTimer = setTimeout(() => {
      const sel = getSelection(); if (!sel.rangeCount || sel.isCollapsed) return;
      // то же выделение, окно уже открыто (например, поле в окне заполнилось переводом) — не перерисовываем
      const r = sel.getRangeAt(0), sig = sel.toString() + "|" + r.startOffset + "|" + r.endOffset;
      if (!pop.hidden && sig === lastSelSig) return;
      if (pop.contains(sel.anchorNode)) return;
      lastSelSig = sig; showHint(sel);
    }, 350);
  });

  // ---------- раздел «Практика» ----------
  const LEVELS = ["Алеф", "Бет", "Гимель", "Далет", "Хей"];
  function renderPracticeList() {
    const list = allExercises();
    const byLevel = {};
    for (const e of list) (byLevel[e.level || "Без уровня"] ||= []).push(e);
    const order = [...LEVELS, ...Object.keys(byLevel).filter((l) => !LEVELS.includes(l))].filter((l) => byLevel[l]);
    const deckSize = WORDS.filter((w) => inPractice(w.key)).length;
    app.innerHTML = `
      <div class="section cards-entry">
        <div>
          <h3>🃏 Практиковать слова</h3>
          <p class="hint" style="margin:0">Карточки в случайном порядке — все слова с галочкой «практиковать» (${deckSize}).</p>
        </div>
        <a class="btn primary" href="#/cards">Начать</a>
      </div>
      <details class="section add-ex">
        <summary style="cursor:pointer"><strong>+ Добавить задание</strong></summary>
        <div class="stack" style="margin-top:12px">
          <input type="text" id="exTitle" placeholder="Название (например: Рассказ про море)">
          <div class="grid2">
            <select id="exLevel">${LEVELS.map((l) => `<option>${l}</option>`).join("")}</select>
            <select id="exLesson"><option value="">К какому уроку</option>${LESSONS.map((l) => `<option value="${esc(l.id)}">${esc(l.title)}</option>`).join("")}<option value="__new">+ Новый урок…</option></select>
          </div>
          <input type="text" id="exNewLesson" placeholder="Название нового урока" hidden>
          <div class="lesson-words" id="exWords">
            <div class="add-title" style="margin-top:4px">Слова урока <span class="item-meta">— необязательно; глагол: «инфинитив – форма», существительное в начальной форме</span></div>
            <div id="exWordRows"></div>
            <div><button class="icon" id="exWordMore">+ ещё слово</button></div>
          </div>
          <input type="text" id="exKind" placeholder="Что сделать (например: Устный перевод на иврит)">
          <textarea id="exText" dir="auto" placeholder="Текст задания — или текст на иврите для чтения…" style="min-height:140px"></textarea>
          <textarea id="exAnswer" dir="auto" placeholder="Ответ / эталон для самопроверки (необязательно)"></textarea>
          <div><button class="primary" id="exAdd">Сохранить задание</button></div>
        </div>
      </details>
      ${list.length ? order.map((lvl) => `
        <section class="lesson">
          <div class="lesson-head"><h2>Уровень: ${esc(lvl)}</h2><span class="progress">${byLevel[lvl].filter((e) => get(exKey(e.id)).learned).length}/${byLevel[lvl].length} сделано</span></div>
          ${byLevel[lvl].map((e) => {
            const st = get(exKey(e.id)), l = findLesson(e.lessonId);
            const n = st.recordings.length + st.sentences.length;
            return `
            <a class="ex-row ${st.learned ? "learned" : ""}" href="#/p/${encodeURIComponent(e.id)}">
              <span class="ex-done">${st.learned ? "✓" : "○"}</span>
              <span><strong>${esc(e.title)}</strong><small>${esc(e.kind || "")}${l ? ` · слова: ${esc(l.title)}` : ""}</small></span>
              <span>${n ? `<span class="badge">🎙 ${n}</span>` : ""}</span>
            </a>`;
          }).join("")}
        </section>`).join("") : `<div class="empty">Пока нет заданий.</div>`}`;
    const wordRow = () => aiKey()
      ? `<div class="ew-row ew-compact"><input type="text" class="he-input ew-he" dir="rtl" placeholder="Слово на иврите — перевод подставит Claude">
          <div class="ew-preview item-meta"></div>
          <div class="grid3 ew-fields" hidden><input type="text" class="ew-ru" placeholder="Перевод"><input type="text" class="ew-tr" placeholder="Произношение"><span></span></div></div>`
      : `<div class="grid3 ew-row"><input type="text" class="he-input ew-he" dir="rtl" placeholder="Иврит"><input type="text" class="ew-ru" placeholder="Перевод (можно потом)"><input type="text" class="ew-tr" placeholder="Произношение"></div>`;
    $("#exWordRows").addEventListener("click", (e) => {
      const b = e.target.closest(".ew-edit"); if (!b) return;
      const row = b.closest(".ew-row"); row.querySelector(".ew-fields").hidden = false; row.querySelector(".ew-preview").hidden = true;
    });
    $("#exWordRows").innerHTML = wordRow();
    $("#exWordMore").addEventListener("click", () => $("#exWordRows").insertAdjacentHTML("beforeend", wordRow()));
    // автоперевод слова урока, когда ушла из поля иврита, а перевод пустой
    $("#exWordRows").addEventListener("focusout", async (e) => {
      const inp = e.target.closest(".ew-he"); if (!inp || !aiKey()) return;
      const row = inp.closest(".ew-row"), he = inp.value.trim(), ru = row.querySelector(".ew-ru");
      if (!he || ru.value.trim() || row.dataset.aiFor === he) return;
      row.dataset.aiFor = he; ru.placeholder = "✨ Claude переводит…";
      const pv = row.querySelector(".ew-preview"); if (pv) pv.textContent = "✨ Claude переводит…";
      try {
        const a = await aiTranslate(he);
        if (!ru.value.trim()) ru.value = a.ru;
        const tr = row.querySelector(".ew-tr"); if (!tr.value.trim()) tr.value = a.tr;
        inp.value = a.he || he; row.dataset.note = a.note || ""; row.dataset.root = a.root || ""; row.dataset.aiFor = inp.value;
        if (pv) pv.innerHTML = `<b>${esc(ru.value)}</b> · ${esc(tr.value)}${a.root ? ` · корень <bdi dir="rtl" class="he-inline">${esc(a.root)}</bdi>` : ""} <button class="icon ew-edit" type="button">✎ поправить</button>`;
      } catch (err) { toast(err.message); if (pv) { pv.textContent = ""; row.querySelector(".ew-fields").hidden = false; } }
      ru.placeholder = "Перевод (можно потом)";
    });
    $("#exLesson").addEventListener("change", (e) => {
      const nl = $("#exNewLesson"), isNew = e.target.value === "__new";
      nl.hidden = !isNew;
      if (isNew) { const d = new Date(); nl.value = nl.value || `Урок ${d.getDate()}/${d.getMonth() + 1}/${d.getFullYear()}`; nl.focus(); nl.select(); }
    });
    $("#exAdd").addEventListener("click", async () => {
      const text = $("#exText").value.trim(), title = $("#exTitle").value.trim();
      if (!title || !text) return toast("Нужны название и текст");
      const newWords = [...app.querySelectorAll(".ew-row")].map((r) => ({ he: r.querySelector(".ew-he").value.trim(), ru: r.querySelector(".ew-ru").value.trim(), tr: r.querySelector(".ew-tr").value.trim(), note: r.dataset.note || "", root: r.dataset.root || "" }));
      if (newWords.some((w) => !w.he && w.ru)) return toast("У слова нужен иврит");
      const words = newWords.filter((w) => w.he);
      if (words.length && !$("#exLesson").value) return toast("Выбери урок для слов или создай новый");
      if ($("#exLesson").value === "__new") {
        const lt = $("#exNewLesson").value.trim();
        if (!lt) return toast("Напиши название нового урока");
        const l = await createLesson(lt);
        $("#exLesson").insertAdjacentHTML("beforeend", `<option value="${esc(l.id)}">${esc(l.title)}</option>`);
        $("#exLesson").value = l.id;
      }
      const id = uid();
      await update(exKey(id), (v) => (v.def = {
        title, text, level: $("#exLevel").value, kind: $("#exKind").value.trim(),
        lessonId: $("#exLesson").value || null, answer: $("#exAnswer").value.trim(), date: new Date().toISOString().slice(0, 10),
      }));
      for (const w of words) await addUserWord(w, title, $("#exLesson").value, true);
      location.hash = `#/p/${encodeURIComponent(id)}`;
    });
  }

  // совпадение формы слова с токеном, с учётом приставок ו ה ב ל מ ש כ
  function tokenMatches(text, form) {
    const tokens = text.match(/[֐-׿"'״׳]+/g) || [];
    const bare = (x) => x.replace(/[֑-ׇ]/g, "");
    const f = bare(form);
    return tokens.some((t) => { t = bare(t); return t === f || (t.length > f.length && t.endsWith(f) && /^[והבלמשכ]{1,3}$/.test(t.slice(0, t.length - f.length))); });
  }

  function highlight(text, forms) {
    const out = esc(text);
    if (!forms.length) return out;
    return out.replace(/[֐-׿"'״׳]+/g, (tok) => (forms.some((f) => tokenMatches(tok, f)) ? `<mark class="hl">${tok}</mark>` : tok));
  }

  function renderRecordings(list, readonly = false) {
    if (!list.length) return readonly ? "" : `<div class="empty">Пока нет записей.</div>`;
    return list.map((r) => `
      <div class="item" data-rec="${r.id}">
        <div class="item-head">
          <div class="item-text">${esc(r.text) || `<span class="item-meta">без текста</span>`}</div>
          <div class="inline">
            ${r.text ? `<button class="icon" data-say="${esc(r.text)}" title="Как звучит правильно">🔊</button>` : ""}
            ${readonly ? "" : `<button class="icon danger" data-rec-del="${r.id}" title="Удалить">✕</button>`}
          </div>
        </div>
        <audio controls preload="metadata" data-rec-audio="${r.id}"></audio>
        <div class="item-meta">${fmtDate(r.date)}</div>
      </div>`).join("");
  }
  const blobUrls = new Map();
  const blobUrl = (r) => { if (!blobUrls.has(r.id)) blobUrls.set(r.id, URL.createObjectURL(r.blob)); return blobUrls.get(r.id); };
  function allRecordings(key) {
    const w = findWord(key);
    return [...get(key).recordings, ...(w ? get(lessonKey(w.lessonId)).recordings : [])];
  }
  function bindRecordingList(key) {
    const recs = allRecordings(key);
    app.querySelectorAll("[data-rec-audio]").forEach((a) => { const r = recs.find((x) => x.id === a.dataset.recAudio); if (r) a.src = blobUrl(r); });
    app.querySelectorAll("#recList [data-say]").forEach((el) => el.addEventListener("click", () => speak(el.dataset.say)));
    app.querySelectorAll("[data-rec-del]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await ask("Удалить запись?"))) return;
      await update(key, (v) => (v.recordings = v.recordings.filter((r) => r.id !== b.dataset.recDel)));
      b.closest(".item").remove();
    }));
  }

  function renderSentences(list) {
    if (!list.length) return "";
    return list.map((x) => `
      <div class="item">
        <div class="item-head">
          <div class="item-text">${esc(x.text)}</div>
          <div class="inline">
            <button class="icon" data-say="${esc(x.text)}" title="Послушать">🔊</button>
            <button class="icon" data-sent-rec="${esc(x.text)}" title="Записать это предложение">🎙</button>
            <button class="icon" data-sent-edit="${x.id}" title="Исправить">✎</button>
            <button class="icon danger" data-sent-del="${x.id}" title="Удалить">✕</button>
          </div>
        </div>
        <div class="item-meta">${fmtDate(x.date)}${x.edited ? ` · исправлено ${fmtDate(x.edited)}` : ""}</div>
      </div>`).join("");
  }
  function bindSentences(key) {
    const box = $("#sentList");
    box.querySelectorAll("[data-say]").forEach((el) => el.addEventListener("click", () => speak(el.dataset.say)));
    box.querySelectorAll("[data-sent-rec]").forEach((el) => el.addEventListener("click", () => { $("#recText").value = el.dataset.sentRec; $("#recSection").scrollIntoView({ behavior: "smooth" }); }));
    // исправить сохранённое предложение прямо в списке
    box.querySelectorAll("[data-sent-edit]").forEach((b) => b.addEventListener("click", () => {
      const id = b.dataset.sentEdit, item = b.closest(".item");
      const x = get(key).sentences.find((y) => y.id === id); if (!x) return;
      item.innerHTML = `<textarea class="he-input sent-edit" dir="rtl">${esc(x.text)}</textarea>
        <div class="inline" style="margin-top:6px"><button class="icon" data-say-edit>🔊 Послушать</button><button class="primary" data-save-edit>Сохранить</button><button class="ghost" data-cancel-edit>Отмена</button></div>`;
      const ta = item.querySelector("textarea"); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
      const rerenderList = () => { box.innerHTML = renderSentences(get(key).sentences); bindSentences(key); };
      item.querySelector("[data-say-edit]").addEventListener("click", () => speak(ta.value));
      item.querySelector("[data-cancel-edit]").addEventListener("click", rerenderList);
      item.querySelector("[data-save-edit]").addEventListener("click", async () => {
        const t = ta.value.trim(); if (!t) return toast("Пустое предложение — если не нужно, удали его ✕");
        await update(key, (v) => { const y = v.sentences.find((z) => z.id === id); if (y && y.text !== t) { y.text = t; y.edited = Date.now(); } });
        rerenderList(); toast("Исправлено");
      });
    }));
    box.querySelectorAll("[data-sent-del]").forEach((b) => b.addEventListener("click", async () => {
      await update(key, (v) => (v.sentences = v.sentences.filter((x) => x.id !== b.dataset.sentDel)));
      b.closest(".item").remove();
    }));
  }

  function renderLink(l, tag) {
    const id = ytId(l.url);
    const range = l.start != null || l.end != null ? ` · отрывок ${fmtTime(l.start ?? 0)}${l.end != null ? "–" + fmtTime(l.end) : ""}` : "";
    return `
      <div class="item" data-link="${l.id}">
        <div class="item-head">
          <div><a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.title || l.url)}</a> ${tag}<span class="item-meta">${range}</span></div>
          ${l.own ? `<button class="icon danger" data-link-del="${l.id}" data-k="${esc(l._k || "")}" title="Удалить${l.rootShared ? " (у всех однокоренных)" : ""}">✕</button>` : ""}
        </div>
        ${l.lyric ? `<div class="item-text" style="margin-top:6px">${esc(l.lyric)} <button class="icon" data-say="${esc(l.lyric)}">🔊</button></div>` : ""}
        ${id && !LOCAL ? `<div class="item-meta">Плеер и сравнение с записью — в локальной версии; здесь ссылка открывается на YouTube.</div>` : ""}
        ${id && LOCAL ? `
          <div class="yt-wrap"><div id="yt-${l.id}"></div></div>
          <div class="compare">
            <button data-frag="${l.id}">▶ Отрывок</button>
            <button data-mine="${l.id}">▶ Моя последняя запись</button>
            <button data-both="${l.id}">▶ Отрывок → моя запись</button>
            <button class="rec" data-after="${l.id}" data-label="⏺ Отрывок → записать себя">⏺ Отрывок → записать себя</button>
          </div>` : ""}
      </div>`;
  }
  function bindLinks(key, links) {
    app.querySelectorAll("[data-link-del]").forEach((b) => b.addEventListener("click", async () => {
      if (!(await ask("Удалить ссылку?"))) return;
      await update(b.dataset.k || key, (v) => (v.links = v.links.filter((x) => x.id !== b.dataset.linkDel)));
      b.closest(".item").remove();
    }));
    app.querySelectorAll("#linkList [data-say]").forEach((el) => el.addEventListener("click", () => speak(el.dataset.say)));
    const ytLinks = LOCAL ? links.filter((l) => ytId(l.url)) : [];
    if (!ytLinks.length) return;
    loadYT().then((YT) => {
      for (const l of ytLinks) {
        const el = document.getElementById("yt-" + l.id); if (!el) continue;
        const p = new YT.Player(el, { videoId: ytId(l.url), playerVars: { start: Math.floor(l.start || 0), rel: 0, playsinline: 1 } });
        players.set(l.id, p);
      }
    });
    const byId = (id) => links.find((x) => x.id === id);
    const lastRec = () => allRecordings(key)[0];
    const playMine = () => new Promise((res) => {
      const r = lastRec(); if (!r) { toast("Пока нет записей"); return res(); }
      const a = new Audio(blobUrl(r)); a.onended = res; a.play();
    });
    app.querySelectorAll("[data-frag]").forEach((b) => b.addEventListener("click", () => { const l = byId(b.dataset.frag); playFragment(l.id, l.start, l.end); }));
    app.querySelectorAll("[data-mine]").forEach((b) => b.addEventListener("click", playMine));
    app.querySelectorAll("[data-both]").forEach((b) => b.addEventListener("click", async () => {
      const l = byId(b.dataset.both);
      if (l.end == null) return toast("Укажи конец отрывка, чтобы проиграть их подряд");
      await playFragment(l.id, l.start, l.end); await playMine();
    }));
    app.querySelectorAll("[data-after]").forEach((b) => b.addEventListener("click", async () => {
      if (recorder.mr) return stopRecording();
      const l = byId(b.dataset.after);
      if (l.end == null) return toast("Укажи конец отрывка");
      await playFragment(l.id, l.start, l.end);
      const ok = await startRecording(async (blob) => {
        await update(key, (v) => (v.recordings = [{ id: uid(), blob, text: l.lyric || ("Повтор: " + (l.title || "отрывок")), date: Date.now() }, ...v.recordings]));
        toast("Запись сохранена"); const y = window.scrollY; route(); window.scrollTo(0, y);
      });
      if (ok) { b.classList.add("on"); b.textContent = "⏹ Стоп"; }
    }));
  }

  function renderMaterial(m, forms, tag) {
    const rtl = isHebrew(m.text);
    return `
      <details class="item" ${(m.own || m.seed) && !m.collapsed ? "open" : ""}>
        <summary class="item-head" style="cursor:pointer">
          <strong>${esc(m.title || "Без названия")} ${tag}</strong>
          <span class="inline">
            ${rtl ? `<button class="icon" data-mat-say="${m.id}" title="Прочитать вслух">🔊</button>` : ""}
            ${m.own ? `<button class="icon danger" data-mat-del="${m.id}" data-k="${esc(m._k || "")}" title="Удалить${m.rootShared ? " (у всех однокоренных)" : ""}">✕</button>` : ""}
          </span>
        </summary>
        <div class="material-body ${rtl ? "rtl" : ""}">${highlight(m.text, forms)}</div>
      </details>`;
  }

  // ---------- резервная копия ----------
  const blobToDataURL = (b) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });
  // Chrome/Edge: один раз выбираешь файл — дальше кнопка перезаписывает его. Shift+клик — выбрать другой файл.
  // Safari и др.: скачивается hebrew-backup.json (браузер сам решает, перезаписать или добавить номер).
  const meta = (mode, fn) => new Promise((res, rej) => {
    const tx = db.transaction("meta", mode); const req = fn(tx.objectStore("meta"));
    tx.oncomplete = () => res(req?.result); tx.onerror = () => rej(tx.error);
  });
  const BACKUP_NAME = "hebrew-backup.json";
  async function backupData() {
    const out = {};
    for (const [k, v] of cache) out[k] = { ...v, recordings: await Promise.all(v.recordings.map(async (r) => ({ ...r, blob: await blobToDataURL(r.blob) }))) };
    return new Blob([JSON.stringify({ app: "hebrew", version: 1, date: Date.now(), data: out })], { type: "application/json" });
  }
  let restoring = false;
  async function restoreFrom(j) {
    if (j.app !== "hebrew") throw new Error("это не резервная копия приложения");
    restoring = true;
    try {
      for (const [k, v] of Object.entries(j.data)) {
        v.recordings = await Promise.all((v.recordings || []).map(async (r) => ({ ...r, blob: await (await fetch(r.blob)).blob() })));
        await put(k, { ...blank(), ...v });
      }
    } finally { restoring = false; }
    refreshUserWords(); route();
  }

  // --- копия в закрытый репозиторий GitHub (katy-lesnova/hebrew-data), автоматически после изменений ---
  const DATA_REPO = "katy-lesnova/hebrew-data", DATA_FILE = "backup.json";
  const ghToken = () => localStorage.getItem("ghToken") || "";
  const ghUrl = `https://api.github.com/repos/${DATA_REPO}/contents/${DATA_FILE}`;
  const ghHeaders = (accept = "application/vnd.github+json") => ({ Authorization: `Bearer ${ghToken()}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28" });
  const syncEl = $("#syncState");
  let syncTimer = null, syncing = false, syncAgain = false;
  function setSync(state) {
    const t = localStorage.getItem("lastCloud");
    syncEl.textContent = !ghToken() ? "" : state === "saving" ? "· сохраняю…" : state === "error" ? "· ошибка" : state === "pending" ? "· есть изменения" : t ? `· ${new Date(+t).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" })}` : "";
    syncEl.className = "sync-state " + (state || "");
  }
  function scheduleSync() {
    if (restoring || !LOCAL || !ghToken()) return;
    clearTimeout(syncTimer); setSync("pending");
    syncTimer = setTimeout(() => cloudSave().catch(() => {}), 30000);
  }
  async function cloudSave() {
    if (!ghToken()) return;
    clearTimeout(syncTimer); syncTimer = null;
    if (syncing) { syncAgain = true; return; }
    syncing = true; setSync("saving");
    try {
      const content = (await blobToDataURL(await backupData())).split(",")[1];
      let sha;
      const g = await fetch(ghUrl, { headers: ghHeaders(), cache: "no-store" });
      if (g.ok) sha = (await g.json()).sha; else if (g.status !== 404) throw new Error(`GitHub ${g.status}`);
      const r = await fetch(ghUrl, { method: "PUT", headers: ghHeaders(), body: JSON.stringify({ message: `Копия ${new Date().toLocaleString("ru-RU")}`, content, sha }) });
      if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.json().catch(() => ({}))).message || ""}`);
      localStorage.setItem("lastCloud", Date.now()); setSync("ok");
    } catch (e) { setSync("error"); throw e; }
    finally { syncing = false; if (syncAgain) { syncAgain = false; scheduleSync(); } }
  }
  async function cloudRestore() {
    const r = await fetch(ghUrl, { headers: ghHeaders("application/vnd.github.raw+json"), cache: "no-store" });
    if (r.status === 404) throw new Error("в GitHub пока нет копии");
    if (!r.ok) throw new Error(`GitHub ${r.status}`);
    await restoreFrom(await r.json());
  }
  // уходишь со страницы с несохранёнными изменениями — пробуем сохранить сразу
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden" && syncTimer) cloudSave().catch(() => {}); });
  setSync();

  // --- файл: Chrome/Edge перезаписывают один выбранный файл, Safari скачивает в «Загрузки» ---
  async function fileSave(pickNew) {
    if ("showSaveFilePicker" in window) {
      let h = pickNew ? null : await meta("readonly", (st) => st.get("backupFile"));
      if (h && (await h.queryPermission({ mode: "readwrite" })) !== "granted" && (await h.requestPermission({ mode: "readwrite" })) !== "granted") h = null;
      if (!h) {
        h = await window.showSaveFilePicker({ suggestedName: BACKUP_NAME, types: [{ description: "Резервная копия", accept: { "application/json": [".json"] } }] });
        await meta("readwrite", (st) => st.put(h, "backupFile"));
      }
      const w = await h.createWritable(); await w.write(await backupData()); await w.close();
      return `Копия обновлена: ${h.name}`;
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await backupData()); a.download = BACKUP_NAME; a.click();
    return "Копия сохранена в «Загрузки»";
  }

  // --- окно «Копия» ---
  function openBackup() {
    const d = document.createElement("div");
    d.className = "modal";
    const t = localStorage.getItem("lastCloud");
    d.innerHTML = `<div class="modal-box wide">
      <button class="icon hp-close" data-close>✕</button>
      <h3>☁ Резервная копия</h3>
      ${ghToken() ? `
        <p>Автосохранение <b>включено</b>: через полминуты после изменений всё сохраняется в твой закрытый репозиторий
          <a href="https://github.com/${DATA_REPO}" target="_blank" rel="noopener">hebrew-data</a> на GitHub.
          ${t ? `Последняя копия: ${fmtDate(+t)}.` : ""}</p>
        <div class="inline">
          <button class="primary" data-act="save">Сохранить сейчас</button>
          <button data-act="restore">Восстановить из GitHub</button>
          <button class="ghost danger" data-act="off">Отключить</button>
        </div>` : `
        <p>Подключи GitHub — и копия будет сохраняться сама после каждого изменения в закрытый репозиторий
          <a href="https://github.com/${DATA_REPO}" target="_blank" rel="noopener">hebrew-data</a> (его видишь только ты).
          Оттуда же можно восстановить всё на другом устройстве.</p>
        <ol class="steps">
          <li>Открой <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">создание токена на GitHub</a>.</li>
          <li><b>Token name</b>: «hebrew app», <b>Expiration</b>: подольше (например, 1 год).</li>
          <li><b>Repository access</b> → «Only select repositories» → выбери <b>hebrew-data</b>.</li>
          <li><b>Permissions</b> → Repository permissions → <b>Contents</b>: «Read and write».</li>
          <li>Нажми <b>Generate token</b>, скопируй его и вставь сюда:</li>
        </ol>
        <div class="inline"><input type="password" id="tokIn" placeholder="github_pat_…" autocomplete="off" style="flex:1 1 240px;width:auto"><button class="primary" data-act="connect">Подключить</button></div>
        <p class="hint" style="margin-top:6px">Токен хранится только в этом браузере и даёт доступ лишь к репозиторию hebrew-data.</p>`}
      <hr>
      <p class="hint">Или файлом:</p>
      <div class="inline">
        <button data-act="file">Сохранить файлом</button>
        <label class="file-btn">Восстановить из файла<input type="file" id="importInput" accept=".json" hidden></label>
      </div>
    </div>`;
    document.body.appendChild(d);
    const close = () => d.remove();
    d.addEventListener("click", async (e) => {
      if (e.target === d || e.target.closest("[data-close]")) return close();
      const b = e.target.closest("[data-act]"); if (!b) return;
      const act = b.dataset.act;
      try {
        if (act === "connect") {
          const tok = d.querySelector("#tokIn").value.trim(); if (!tok) return toast("Вставь токен");
          const r = await fetch(`https://api.github.com/repos/${DATA_REPO}`, { headers: { Authorization: `Bearer ${tok}`, Accept: "application/vnd.github+json" } });
          if (!r.ok) return toast(r.status === 401 ? "Токен не подошёл — проверь, что скопирован целиком" : `Нет доступа к hebrew-data (GitHub ${r.status}) — проверь шаг 3`);
          localStorage.setItem("ghToken", tok); close();
          toast("GitHub подключён, сохраняю копию…"); await cloudSave(); toast("Копия сохранена в GitHub ✓");
        }
        if (act === "save") { close(); await cloudSave(); toast("Копия сохранена в GitHub ✓"); }
        if (act === "restore") {
          if (!(await ask("Загрузить копию из GitHub? Данные в этом браузере заменятся данными из копии.", "Восстановить"))) return;
          close(); await cloudRestore(); toast("Восстановлено из GitHub");
        }
        if (act === "off") { localStorage.removeItem("ghToken"); clearTimeout(syncTimer); setSync(); close(); toast("Автосохранение в GitHub отключено"); }
        if (act === "file") { const msg = await fileSave(e.shiftKey); localStorage.setItem("lastBackup", Date.now()); toast(msg); }
      } catch (err) { if (err.name !== "AbortError") toast("Не получилось: " + err.message); }
    });
    d.querySelector("#importInput").addEventListener("change", async (e) => {
      const f = e.target.files[0]; if (!f) return;
      try { await restoreFrom(JSON.parse(await f.text())); close(); toast("Восстановлено"); } catch (err) { toast("Не получилось: " + err.message); }
    });
  }
  $("#backupBtn").addEventListener("click", openBackup);
  $("#aiBtn").addEventListener("click", openAI);

  // ---------- старт ----------
  openDB().then((d) => { db = d; return loadAll(); }).then(migrateLessons).then(migrateUserWords).then(() => { refreshUserLessons(); refreshUserWords(); return mergeRootDuplicates(); }).then(route).catch((e) => { app.innerHTML = `<p>Ошибка хранилища: ${esc(e.message)}</p>`; });
})();
