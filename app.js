(() => {
  'use strict';

  const { pinyin } = window.pinyinPro;
  const LRCLIB_SEARCH = 'https://lrclib.net/api/search';
  const LRCLIB_GET = 'https://lrclib.net/api/get';
  const MAX_SAVED = 200;

  // ---------- 漢字の変換表 ----------
  const pairMap = (s) => {
    const cps = [...s];
    const m = new Map();
    for (let i = 0; i + 1 < cps.length; i += 2) m.set(cps[i], cps[i + 1]);
    return m;
  };
  const T2S = pairMap(window.HANZI_MAP.t2s);
  const JP2T = pairMap(window.HANZI_MAP.jp2t);
  // 歌詞でよく出るのに文字表だけでは読みがずれる字
  const EXTRA_T2S = new Map([['妳', '你'], ['祢', '你'], ['牠', '它']]);
  const ZHU_NEXT = '名作称稱述书書';
  const ZHU_PREV = '显顯土卓名巨原编編论論专專昭';

  // 繁体字 → 簡体字（1文字ずつ。文字数は変わらない）
  function toSimplifiedChars(chars) {
    return chars.map((c, i) => {
      if (c === '著') {
        // 歌詞の「著」はほぼ「着(zhe)」。著名・显著などの zhù はそのまま
        if (ZHU_NEXT.includes(chars[i + 1] || '') || ZHU_PREV.includes(chars[i - 1] || '')) return '著';
        return '着';
      }
      return EXTRA_T2S.get(c) || T2S.get(c) || c;
    });
  }

  // 検索キーワード：そのまま簡体字化したものと、日本の新字体を中国の字に直したものの 2 通り
  function queryVariants(text) {
    const chars = [...text.trim().replace(/\s+/g, ' ')];
    const a = toSimplifiedChars(chars).join('');
    const b = toSimplifiedChars(chars.map((c) => JP2T.get(c) || c)).join('');
    return a === b ? [b] : [b, a];
  }

  const hasTraditional = (text) => [...text].some((c) => T2S.has(c));

  function normalize(text) {
    const chars = [...(text || '').toLowerCase()].map((c) => JP2T.get(c) || c);
    return toSimplifiedChars(chars).join('').replace(/[\s\p{P}\p{S}]/gu, '');
  }
  const stripBrackets = (t) => (t || '').replace(/[（(《【\[].*?[）)》】\]]/g, '');

  // ---------- 保存 ----------
  const store = {
    get(key, fallback) {
      try {
        const v = localStorage.getItem(key);
        return v == null ? fallback : JSON.parse(v);
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch (e) {
        /* 容量オーバーやプライベートモード。表示には影響させない */
      }
    },
  };

  let songs = store.get('ktv.songs', []);
  if (!Array.isArray(songs)) songs = [];
  const prefs = Object.assign(
    { fontScale: 1, toneColor: false, simplified: false, showPinyin: true },
    store.get('ktv.prefs', {}),
  );
  const saveSongs = () => store.set('ktv.songs', songs);
  const savePrefs = () => store.set('ktv.prefs', prefs);

  function upsertSong(song) {
    const old = songs.find((s) => s.id === song.id);
    if (old && !song.overrides) song.overrides = old.overrides;
    if (old && !song.synced && old.synced) song.synced = old.synced;
    songs = [song, ...songs.filter((s) => s.id !== song.id)].slice(0, MAX_SAVED);
    saveSongs();
  }

  // ---------- 歌詞の解析 ----------
  const LRC_TAG = /\[(?:\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?|[a-z]+:[^\]]*)\]|<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/gi;

  function cleanLyrics(text) {
    const lines = (text || '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.replace(LRC_TAG, '').trimEnd());
    while (lines.length && !lines[0].trim()) lines.shift();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    // 空行が続くときは 1 行にまとめる
    return lines.filter((l, i) => l.trim() || (i > 0 && lines[i - 1].trim()));
  }

  // ---------- 歌詞の時間情報（カラオケモード用） ----------
  const TIME_TAG = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;

  // 「[01:23.45] 歌詞」の形を { t: 秒, text } の並びにする。text が空の行は「ここで歌が途切れる」の印
  function parseSynced(lrc) {
    const entries = [];
    for (const raw of (lrc || '').split(/\r\n?|\n/)) {
      const times = [...raw.matchAll(TIME_TAG)].map((m) => Number(m[1]) * 60 + Number(m[2].replace(':', '.')));
      const text = raw.replace(LRC_TAG, '').replace(/<\d+:[\d.:]+>/g, '').trim();
      for (const t of times) entries.push({ t, text });
    }
    return entries.sort((a, b) => a.t - b.t);
  }

  // 表示する行と時間情報の行が、順番も中身も同じか（繁体字・簡体字や空白の違いは無視）
  function sameLines(texts, entries) {
    return texts.length === entries.length && texts.every((t, i) => normalize(t) === normalize(entries[i].text));
  }

  const syncedOf = (song) => song.synced || (song.lyrics.match(TIME_TAG) ? song.lyrics : '');

  // 曲名だけの行や「作词：…」の行。歌わないので、歌い出しの行には選ばない
  const NOT_SUNG = /^(?:作?曲|作?[词詞]|填[词詞]|[编編]曲|演唱|歌手|原唱|[制製監监]作?人?|混音|[录錄]音|和[声聲音]|吉他)[^:：]{0,10}[:：]/;
  function firstSungCue(cues, lines, song) {
    const title = normalize(song.title);
    const isHeading = (text) => title && normalize(text).replace(title, '').replace(normalize(song.artist), '') === '';
    let i = 0;
    while (i < cues.length - 1) {
      const text = lines[cues[i].lines[0]].trim();
      if (!NOT_SUNG.test(text) && !(isHeading(text) && cues[i + 1].t - cues[i].t > 8)) return i;
      i++;
    }
    return 0;
  }

  // 表示する行（文字列）と、歌うタイミング（cue）を作る。
  // cue = { t: 歌い出し, end: 歌い終わり, rest: 次の歌い出しまで間奏があるか, lines: 光らせる行番号 }
  const REST_MIN = 5; // これより長く空いたら間奏としてカウントダウンする（秒）
  const SYNCED_ENOUGH = 0.6; // 時間情報の付いた歌詞がこれより短ければ、途中で欠けているとみなして使わない
  function buildKaraoke(song) {
    const plain = cleanLyrics(song.lyrics);
    const entries = parseSynced(syncedOf(song));
    const sung = entries.filter((e) => e.text);
    if (new Set(sung.map((e) => e.t)).size < 3) return null;
    const amount = (texts) => normalize(texts.join('')).length;
    const coverage = amount(sung.map((e) => e.text)) / Math.max(1, amount(plain));
    if (coverage < SYNCED_ENOUGH) return null;

    let lines = plain;
    let sungLines = plain.map((_, l) => l).filter((l) => plain[l].trim());
    if (!sameLines(sungLines.map((l) => plain[l]), sung)) {
      // 時間情報の付いた歌詞と行の分け方などが違うときは、カラオケモードの間だけ時間情報のほうの行で表示する
      lines = entries.map((e) => e.text).filter((t, i, all) => t || (i > 0 && all[i - 1]));
      sungLines = lines.map((_, l) => l).filter((l) => lines[l]);
    }

    const cues = [];
    sung.forEach((e, i) => {
      const last = cues[cues.length - 1];
      if (last && last.t === e.t) last.lines.push(sungLines[i]);
      else cues.push({ t: e.t, lines: [sungLines[i]] });
    });
    // 歌い終わりの印がない間奏は、1文字あたりの長さから歌い終わりを見積もって見つける
    const size = (c) => Math.max(1, normalize(lines[c.lines[0]]).length);
    const paces = cues.slice(1).map((c, i) => (c.t - cues[i].t) / size(cues[i])).sort((a, b) => a - b);
    const pace = paces[Math.floor(paces.length / 2)];
    cues.forEach((c, i) => {
      const next = cues[i + 1] ? cues[i + 1].t : Infinity;
      const mark = entries.find((e) => !e.text && e.t > c.t && e.t < next);
      c.end = mark ? mark.t : Math.min(next, c.t + Math.max(4, size(c) * pace * 1.6));
      c.rest = next - c.end >= REST_MIN;
    });
    return { lines, cues, start: firstSungCue(cues, lines, song), partial: coverage < 0.9 };
  }

  function analyzeLine(text) {
    const chars = [...text];
    const simp = toSimplifiedChars(chars);
    let res = pinyin(simp.join(''), { type: 'all' });
    if (res.length !== chars.length) {
      res = simp.map((c) => pinyin(c, { type: 'all' })[0] || { isZh: false, pinyin: c, polyphonic: [] });
    }
    return {
      text,
      cells: chars.map((ch, i) => ({
        ch,
        simp: simp[i],
        zh: !!res[i].isZh,
        auto: res[i].pinyin,
        alts: res[i].polyphonic || [],
      })),
    };
  }

  const TONE_MARKS = [
    'āēīōūǖ',
    'áéíóúǘḿń',
    'ǎěǐǒǔǚň',
    'àèìòùǜǹ',
  ];
  function toneOf(py) {
    for (let t = 0; t < TONE_MARKS.length; t++) {
      for (const m of TONE_MARKS[t]) if (py.includes(m)) return t + 1;
    }
    return 5;
  }

  // ---------- 表示 ----------
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isPunct = (s) => /^[\p{P}\p{S}]+$/u.test(s);
  const isOpening = (s) => /^[\p{Ps}\p{Pi}]/u.test(s);

  let current = null; // { song, lines, cues, start, peek }

  function overrideKey(lineText, i) {
    return `${i}@${lineText}`;
  }
  // ピンインを隠しているときに、タップして一時的に見せている字（行番号:文字位置）
  const peekKey = (l, i) => `${l}:${i}`;
  // ピンインを隠しているか。電波が弱くて古い index.html（ボタンが無い）が出たときは、
  // 戻すボタンが無くなるので常に表示にする
  const pinyinHidden = () => !prefs.showPinyin && !!$('pinyin-toggle');

  function renderLine(line, l) {
    const { song } = current;
    // 1. 文字をまとまり（漢字1字 / 漢字以外の連続 / 空白）に分ける
    const tokens = [];
    line.cells.forEach((cell, i) => {
      if (/\s/.test(cell.ch)) {
        if (!tokens.length || tokens[tokens.length - 1].kind !== 'space') tokens.push({ kind: 'space' });
      } else if (cell.zh) {
        tokens.push({ kind: 'zh', cell, i });
      } else {
        const last = tokens[tokens.length - 1];
        if (last && last.kind === 'text') last.text += cell.ch;
        else tokens.push({ kind: 'text', text: cell.ch });
      }
    });

    // 2. 1つのまとまりを「ピンイン＋文字」の縦並びにする
    const unitHtml = (t) => {
      if (t.kind === 'zh') {
        const py = song.overrides[overrideKey(line.text, t.i)] || t.cell.auto;
        const edited = py !== t.cell.auto ? ' edited' : '';
        const peek = pinyinHidden() && current.peek.has(peekKey(l, t.i)) ? ' peek' : '';
        const hz = prefs.simplified ? t.cell.simp : t.cell.ch;
        return `<span class="u zh t${toneOf(py)}${edited}${peek}" data-i="${t.i}"><span class="py">${esc(py)}</span><span class="hz">${esc(hz)}</span></span>`;
      }
      return `<span class="u tx"><span class="py">&nbsp;</span><span class="hz">${esc(t.text)}</span></span>`;
    };

    // 3. 句読点は前の字と一緒にし、行頭に来ないようにする
    let html = '';
    let group = [];
    let openPending = false;
    const flush = () => {
      if (group.length === 1) html += group[0];
      else if (group.length > 1) html += `<span class="grp">${group.join('')}</span>`;
      group = [];
    };
    for (const t of tokens) {
      if (t.kind === 'space') {
        flush();
        openPending = false;
        html += ' ';
        continue;
      }
      const punct = t.kind === 'text' && isPunct(t.text);
      if (punct && isOpening(t.text)) {
        flush();
        group.push(unitHtml(t));
        openPending = true;
      } else if (punct || openPending) {
        group.push(unitHtml(t));
        openPending = false;
      } else {
        flush();
        group.push(unitHtml(t));
      }
    }
    flush();
    return `<div class="line" data-l="${l}">${html}</div>`;
  }

  function renderLyrics() {
    if (!current) return;
    const html = current.lines
      .map((line, l) => (line.text.trim() ? renderLine(line, l) : '<div class="line gap"></div>'))
      .join('');
    const el = $('lyrics');
    el.innerHTML = html || '<p class="empty">歌詞がありません。</p>';
    el.lang = prefs.simplified || !hasTraditional(current.song.lyrics) ? 'zh-Hans' : 'zh-Hant';
    el.classList.toggle('tone-color', prefs.toneColor);
    el.classList.toggle('hide-pinyin', pinyinHidden());
    document.documentElement.style.setProperty('--lyric-scale', prefs.fontScale);
    if ($('pinyin-toggle')) $('pinyin-toggle').setAttribute('aria-pressed', String(!pinyinHidden()));
    if ($('lyrics-hint')) {
      $('lyrics-hint').textContent = pinyinHidden()
        ? '読めない字はタップするとピンインが見えます（もう一度タップで隠す）'
        : '読みが違う字はタップすると切り替わります（多音字）';
    }
    $('tone-toggle').setAttribute('aria-pressed', String(prefs.toneColor));
    $('simp-toggle').setAttribute('aria-pressed', String(prefs.simplified));
    renderSongHeader();
    paintKaraoke();
  }

  function renderSongHeader() {
    const { song } = current;
    const title = song.title || '（無題）';
    $('song-title').textContent = prefs.simplified ? toSimplifiedChars([...title]).join('') : title;
    $('song-title').lang = $('lyrics').lang;
    $('song-artist').textContent = [song.artist, song.album].filter(Boolean).join(' · ');
    document.title = `${song.title} | 中国語KTV`;
  }

  // ふだんは歌詞の全文を、カラオケモードでは時間情報に合わせた行（timed）を表示する
  function setCurrent(song, timed) {
    const { lines, cues, start } = timed || { lines: cleanLyrics(song.lyrics), cues: [], start: 0 };
    current = { song, lines: lines.map(analyzeLine), cues, start, peek: new Set() };
  }

  function openSong(id) {
    exitKaraoke();
    karaokeMessage('');
    const song = songs.find((s) => s.id === id);
    if (!song) {
      location.replace('#/');
      return;
    }
    song.overrides = song.overrides || {};
    setCurrent(song);
    $('song-source').innerHTML =
      song.source === 'lrclib'
        ? '歌詞データ：<a href="https://lrclib.net/" target="_blank" rel="noopener">LRCLIB</a>'
        : '貼り付けた歌詞';
    renderLyrics();
    window.scrollTo(0, 0);
  }

  $('lyrics').addEventListener('click', (e) => {
    if (karaoke.on) {
      // カラオケモード中は、タップした行に合わせ直す（読みは変えない）
      const tapped = e.target.closest('.line[data-l]');
      const i = tapped ? current.cues.findIndex((c) => c.lines.includes(Number(tapped.dataset.l))) : -1;
      if (i >= 0) syncTo(i);
      return;
    }
    const u = e.target.closest('.u.zh');
    const lineEl = e.target.closest('.line');
    if (!u || !lineEl || !current) return;
    const line = current.lines[Number(lineEl.dataset.l)];
    const i = Number(u.dataset.i);
    if (pinyinHidden()) {
      // 練習中：その字のピンインだけ見せる／隠す（読みは変えない）
      const key = peekKey(lineEl.dataset.l, i);
      if (current.peek.has(key)) current.peek.delete(key);
      else current.peek.add(key);
      u.classList.toggle('peek', current.peek.has(key));
      return;
    }
    const cell = line.cells[i];
    const cands = [...new Set([cell.auto, ...cell.alts])];
    if (cands.length < 2) {
      u.classList.remove('nope');
      void u.offsetWidth;
      u.classList.add('nope');
      return;
    }
    const key = overrideKey(line.text, i);
    const now = current.song.overrides[key] || cell.auto;
    const next = cands[(cands.indexOf(now) + 1) % cands.length];
    if (next === cell.auto) delete current.song.overrides[key];
    else current.song.overrides[key] = next;
    saveSongs();
    renderLyrics();
  });

  $('font-down').addEventListener('click', () => {
    prefs.fontScale = Math.max(0.6, Math.round((prefs.fontScale - 0.1) * 10) / 10);
    savePrefs();
    renderLyrics();
  });
  $('font-up').addEventListener('click', () => {
    prefs.fontScale = Math.min(2.4, Math.round((prefs.fontScale + 0.1) * 10) / 10);
    savePrefs();
    renderLyrics();
  });
  // 古い index.html と混ざったときにボタンが無くても、ほかの機能は止めない
  if ($('pinyin-toggle')) {
    $('pinyin-toggle').addEventListener('click', () => {
      prefs.showPinyin = !prefs.showPinyin;
      if (current) current.peek.clear(); // 隠し直したときは全部隠れた状態から
      savePrefs();
      renderLyrics();
    });
  }
  $('tone-toggle').addEventListener('click', () => {
    prefs.toneColor = !prefs.toneColor;
    savePrefs();
    renderLyrics();
  });
  $('simp-toggle').addEventListener('click', () => {
    prefs.simplified = !prefs.simplified;
    savePrefs();
    renderLyrics();
  });

  // ---------- カラオケモード ----------
  // 時計は「anchorAt（実際の時刻）に曲の anchorT 秒目だった」という形で持つ。
  // 画面を離れて戻っても、ずれずに続きから表示できる。
  const LEAD = 0.2; // 歌い出しより少しだけ早く光らせる（秒）
  const karaoke = {
    on: false, state: 'ready', // ready（歌い出し待ち） / playing / paused / done
    anchorT: 0, anchorAt: 0, tapped: -1, timer: 0, shown: '', scrolledAt: 0,
  };
  const songNow = () =>
    karaoke.anchorT + (karaoke.state === 'playing' ? (Date.now() - karaoke.anchorAt) / 1000 : 0);
  function setClock(t) {
    karaoke.anchorT = t;
    karaoke.anchorAt = Date.now();
  }

  function karaokeMessage(text) {
    if ($('karaoke-msg')) $('karaoke-msg').textContent = text;
  }

  // いま光らせる cue と、次に歌う cue
  function karaokePosition() {
    const { cues, start } = current;
    if (karaoke.state === 'ready' || karaoke.state === 'done') return { now: -1, next: start, wait: 0 };
    const t = songNow();
    let i = -1;
    while (i + 1 < cues.length && cues[i + 1].t <= t + LEAD) i++;
    const next = i + 1 < cues.length ? i + 1 : -1;
    const wait = next >= 0 ? cues[next].t - t : 0;
    if (i >= 0 && !(cues[i].rest && t >= cues[i].end)) return { now: i, next, wait: 0 };
    return { now: -1, next, wait };
  }

  function paintKaraoke() {
    if (!karaoke.on || !current) return;
    const { now, next, wait } = karaokePosition();
    const { cues } = current;
    const moving = karaoke.state === 'playing' || karaoke.state === 'paused';
    const waiting = moving && now < 0 && next >= 0;

    let status = '';
    if (karaoke.state === 'ready') status = '印の付いた行の歌い出しでタップ';
    else if (karaoke.state === 'done') status = 'おつかれさまでした！';
    else if (karaoke.state === 'paused') status = '一時停止中';
    else if (waiting) status = `歌い出しまで <b>${Math.max(1, Math.ceil(wait))}</b> 秒`;
    else status = 'ずれたら、歌っている行をタップ';
    if ($('k-status').innerHTML !== status) $('k-status').innerHTML = status;

    $('k-tap').textContent = karaoke.state === 'ready' ? '歌い出しでスタート'
      : karaoke.state === 'done' ? 'もう一度' : waiting ? '歌い出しでタップ' : '次の行へ';
    $('k-tap').disabled = moving && next < 0;
    $('k-pause').hidden = !moving;
    $('k-pause').textContent = karaoke.state === 'paused' ? '再開' : '一時停止';
    $('k-slower').disabled = $('k-faster').disabled = !moving;
    $('lyrics').classList.toggle('k-playing', moving);

    const nowLines = now >= 0 ? cues[now].lines : [];
    const nextLines = now < 0 && next >= 0 && karaoke.state !== 'done' ? cues[next].lines : [];
    for (const el of $('lyrics').querySelectorAll('.line[data-l]')) {
      const l = Number(el.dataset.l);
      el.classList.toggle('k-now', nowLines.includes(l));
      el.classList.toggle('k-next', nextLines.includes(l));
    }
    const focus = nowLines.length ? nowLines[0] : nextLines.length ? nextLines[0] : -1;
    const key = `${karaoke.state}:${focus}`;
    if (focus >= 0 && key !== karaoke.shown) scrollToLine(focus);
    karaoke.shown = key;
  }

  function scrollToLine(l) {
    // 自分でスクロールして先の歌詞を見ている間は、画面を動かさない
    if (Date.now() - karaoke.scrolledAt < 3000) return;
    const el = $('lyrics').querySelector(`.line[data-l="${l}"]`);
    if (!el) return;
    const space = window.innerHeight - $('karaoke').offsetHeight;
    const top = el.getBoundingClientRect().top + window.scrollY - space * 0.35;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: Math.max(0, top), behavior: calm ? 'auto' : 'smooth' });
  }

  function tickKaraoke() {
    if (karaoke.state !== 'playing' || !current) return;
    if (songNow() > current.cues[current.cues.length - 1].end + 2) karaoke.state = 'done';
    paintKaraoke();
  }

  // cue i の歌い出しが「いま」だとして時計を合わせる
  function syncTo(i) {
    karaoke.state = 'playing';
    karaoke.tapped = i;
    karaoke.scrolledAt = 0;
    setClock(current.cues[i].t);
    paintKaraoke();
  }

  function enterKaraoke(timed) {
    if (timed) setCurrent(current.song, timed);
    karaoke.on = true;
    karaoke.state = 'ready';
    karaoke.shown = '';
    karaoke.scrolledAt = 0;
    if (timed) karaokeMessage(timed.partial ? '時間情報のある行だけを表示しています。「終了」で全文に戻ります。' : '');
    $('karaoke').hidden = false;
    $('karaoke-btn').hidden = true;
    $('song').classList.add('k-on');
    $('lyrics-hint').hidden = true;
    clearInterval(karaoke.timer);
    karaoke.timer = setInterval(tickKaraoke, 100);
    renderLyrics();
  }

  function exitKaraoke() {
    clearInterval(karaoke.timer);
    karaoke.on = false;
    if (!$('karaoke')) return;
    $('karaoke').hidden = true;
    $('karaoke-btn').hidden = false;
    $('karaoke-btn').disabled = false;
    $('song').classList.remove('k-on');
    $('lyrics').classList.remove('k-playing');
    $('lyrics-hint').hidden = false;
    for (const el of $('lyrics').querySelectorAll('.k-now, .k-next')) el.classList.remove('k-now', 'k-next');
  }

  // 古い index.html と混ざったときは、カラオケモードだけ使えない状態にする
  if ($('karaoke')) {
    $('karaoke-btn').addEventListener('click', async () => {
      const { song } = current;
      let timed = buildKaraoke(song);
      if (!timed) {
        $('karaoke-btn').disabled = true;
        karaokeMessage('歌うタイミングの情報を探しています…');
        let found = false;
        let failed = false;
        try {
          found = await findTimes(song);
        } catch (e) {
          failed = true;
        }
        if (!current || current.song.id !== song.id) return; // 待っている間に別の画面へ移った
        $('karaoke-btn').disabled = false;
        if (found) timed = buildKaraoke(current.song);
        if (!timed) {
          karaokeMessage(failed
            ? '通信できませんでした。電波のよいところでもう一度押してください。'
            : 'この曲には歌うタイミングの情報がないため、カラオケモードは使えません。');
          return;
        }
      }
      enterKaraoke(timed);
    });
    $('k-exit').addEventListener('click', () => {
      exitKaraoke();
      karaokeMessage('');
      setCurrent(current.song);
      renderLyrics();
    });
    $('k-tap').addEventListener('click', () => {
      if (karaoke.state === 'done') {
        enterKaraoke();
        return;
      }
      const { cues } = current;
      const { now, next } = karaokePosition();
      // 自動で進んだ直後のタップは「いまの行の歌い出し」のつもりなので、もう1行進めない
      const justMoved = now >= 0 && now !== karaoke.tapped && songNow() - cues[now].t < 1;
      if (justMoved) syncTo(now);
      else if (next >= 0) syncTo(next);
    });
    $('k-pause').addEventListener('click', () => {
      setClock(songNow());
      karaoke.state = karaoke.state === 'paused' ? 'playing' : 'paused';
      paintKaraoke();
    });
    const nudge = (sec) => {
      setClock(songNow() + sec);
      paintKaraoke();
    };
    $('k-slower').addEventListener('click', () => nudge(-0.5));
    $('k-faster').addEventListener('click', () => nudge(0.5));
    for (const type of ['touchmove', 'wheel']) {
      window.addEventListener(type, () => { karaoke.scrolledAt = Date.now(); }, { passive: true });
    }
  }

  // 時間情報を LRCLIB から取る。見つかったら保存して true を返す
  async function loadOwnTimes(id) {
    const row = await fetchJson(`${LRCLIB_GET}/${id.replace('lrclib:', '')}`, 8000);
    const song = songs.find((s) => s.id === id); // 待っている間に消されたり開き直されたりする
    if (!song) return false;
    song.synced = song.synced || (row && row.syncedLyrics) || '';
    saveSongs();
    return !!song.synced;
  }

  async function findTimes(song) {
    if (song.source === 'lrclib' && song.synced === undefined && (await loadOwnTimes(song.id))) return true;
    // この登録に時間情報がなければ、同じ歌詞のほかの登録から借りる
    const texts = cleanLyrics(song.lyrics).filter((l) => l.trim());
    const queries = new Set([`${song.title} ${song.artist}`, song.title].map((q) => queryVariants(q)[0]));
    for (const q of queries) {
      const rows = await fetchSearch(q, 8000);
      const hit = rows.find((r) => r.syncedLyrics && sameLines(texts, parseSynced(r.syncedLyrics).filter((e) => e.text)));
      const saved = songs.find((s) => s.id === song.id);
      if (!hit || !saved) continue;
      saved.synced = hit.syncedLyrics;
      saveSongs();
      return true;
    }
    return false;
  }

  // 以前に保存した曲には時間情報が入っていない。電波の弱い店でも使えるように、一度だけまとめて取っておく
  let fillingTimes = false;
  async function fillSavedTimes() {
    if (fillingTimes) return;
    fillingTimes = true;
    try {
      for (const { id } of songs.filter((s) => s.source === 'lrclib' && s.synced === undefined)) {
        try {
          await loadOwnTimes(id);
        } catch (e) {
          if (e.status !== 404) throw e;
          const song = songs.find((s) => s.id === id); // LRCLIB から消えた登録
          if (song) song.synced = '';
          saveSongs();
        }
      }
    } catch (e) {
      /* 電波がないときなど。次に開いたときに続きから取る */
    } finally {
      fillingTimes = false;
    }
  }

  // ---------- 曲名と歌手名の逆転を直す ----------
  // LRCLIB は有志の登録なので、曲名と歌手名が逆の曲や「曲名-歌手名」が片方の欄に入った曲がある。
  // ほかの登録でその名前が曲名と歌手名のどちらに多く使われているかを数えて、正しい向きを推測する。
  const nameKey = (t) => normalize(stripBrackets(t)) || normalize(t);
  const CREDIT = /^\s*(?:作?曲|作?[词詞]|[编編]曲|演唱|歌手|原唱)\s*[:：]\s*/;

  const nameRows = new Map(); // LRCLIB の id → { title, artist }（比較用にそろえた名前）
  function addNameRows(items) {
    for (const it of items) nameRows.set(it.id, { title: nameKey(it.trackName), artist: nameKey(it.artistName) });
  }

  // その名前が歌手名として使われた回数 − 曲名として使われた回数（自分自身の登録は数えない）
  function artistLean(name, selfId) {
    const key = nameKey(name);
    if (!key) return 0;
    const hit = (field) => (key.length > 1 ? field.includes(key) : field === key);
    let lean = 0;
    for (const [id, row] of nameRows) {
      if (id !== selfId) lean += hit(row.artist) - hit(row.title);
    }
    return lean;
  }

  // 「A - B」の片方が name なら、もう片方を返す
  function otherPart(text, name) {
    const key = nameKey(name);
    if (!key) return '';
    for (const m of text.matchAll(/[-–—－]/g)) {
      const left = text.slice(0, m.index).replace(/^\s*\d{1,3}[\s._]+/, '').trim();
      const right = text.slice(m.index + 1).trim();
      if (!nameKey(left) || !nameKey(right)) continue;
      if (nameKey(left) === key) return right;
      if (nameKey(right) === key) return left;
    }
    return '';
  }

  // 1つの欄に曲名と歌手名が両方入っているものを分ける（向きは fixNames で決める）
  function splitNames(title, artist) {
    if (nameKey(title) === nameKey(artist)) {
      const m = title.match(/^(.+?)\s+[-–—－]\s+(.+)$/) || title.match(/^([^-–—－]+)[-–—－]([^-–—－]+)$/);
      return m && nameKey(m[1]) && nameKey(m[2]) ? { title: m[2].trim(), artist: m[1].trim() } : { title, artist };
    }
    const fromTitle = otherPart(title, artist);
    if (fromTitle) return { title: fromTitle, artist };
    const fromArtist = otherPart(artist, title);
    if (fromArtist) return { title, artist: fromArtist };
    return { title, artist };
  }

  function fixNames(rawTitle, rawArtist, selfId) {
    const credited = CREDIT.test(rawTitle || ''); // 「作曲：朴树」など。曲名ではない
    const { title, artist } = splitNames((rawTitle || '').replace(CREDIT, ''), rawArtist || '');
    if (credited) {
      if (artistLean(title, selfId) > 0 && artistLean(artist, selfId) <= 0) return { title: artist, artist: title };
      return { title: rawTitle, artist: rawArtist };
    }
    // 両方の名前がそろって「逆」を示すときだけ入れ替える
    if (artistLean(title, selfId) > 0 && artistLean(artist, selfId) < 0) {
      return { title: artist, artist: title.replace(/\s*[[【].*?[\]】]/g, '') || title };
    }
    return { title, artist };
  }

  // 手がかりが足りない名前を LRCLIB で調べる
  const lookedUp = new Set();
  async function lookUpName(name) {
    const text = stripBrackets(name.replace(CREDIT, '')).trim() || name;
    const key = nameKey(text);
    if (!key || lookedUp.has(key)) return;
    const rows = await fetchSearch(queryVariants(text)[0], 8000);
    if (Array.isArray(rows)) addNameRows(rows);
    lookedUp.add(key);
  }

  // 以前に保存した曲も、1曲につき一度だけ確かめて直す
  let checkingSaved = false;
  async function fixSavedNames() {
    if (checkingSaved) return;
    checkingSaved = true;
    try {
      for (const { id } of songs.filter((s) => s.source === 'lrclib' && !s.namesChecked)) {
        const before = songs.find((s) => s.id === id);
        if (!before) continue;
        const split = splitNames(before.title || '', before.artist || '');
        await lookUpName(split.title);
        await lookUpName(split.artist);
        const song = songs.find((s) => s.id === id); // 待っている間に消されたり開き直されたりする
        if (!song) continue;
        const fixed = fixNames(song.title, song.artist, Number(id.replace('lrclib:', '')));
        const changed = fixed.title !== song.title || fixed.artist !== song.artist;
        Object.assign(song, fixed, { namesChecked: true });
        saveSongs();
        if (!changed) continue;
        if (current && current.song.id === id) {
          Object.assign(current.song, fixed);
          renderSongHeader();
        } else if (!current) {
          renderSaved();
        }
      }
    } catch (e) {
      /* 電波がないときなど。次に開いたときに続きから確かめる */
    } finally {
      checkingSaved = false;
    }
  }

  // ---------- 一覧 ----------
  const fmtDuration = (sec) => {
    if (!sec) return '';
    const s = Math.round(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  const firstLine = (lyrics) => cleanLyrics(lyrics).find((l) => l.trim()) || '';

  function songItemHtml({ title, artist, meta, preview, attrs, removable }) {
    return `<li class="song-item">
      <button type="button" class="song-open" ${attrs}>
        <span class="song-name" lang="zh">${esc(title || '（無題）')}</span>
        <span class="song-sub">${esc([artist, meta].filter(Boolean).join(' · '))}</span>
        ${preview ? `<span class="song-preview" lang="zh">${esc(preview)}</span>` : ''}
      </button>
      ${removable ? `<button type="button" class="song-remove" ${attrs} aria-label="削除">×</button>` : ''}
    </li>`;
  }

  function renderSaved() {
    $('saved-list').innerHTML = songs
      .map((s) =>
        songItemHtml({
          title: s.title,
          artist: s.artist,
          attrs: `data-id="${esc(s.id)}"`,
          removable: true,
        }),
      )
      .join('');
    $('saved-empty').hidden = songs.length > 0;
  }

  $('saved-list').addEventListener('click', (e) => {
    const open = e.target.closest('.song-open');
    const remove = e.target.closest('.song-remove');
    if (remove) {
      const song = songs.find((s) => s.id === remove.dataset.id);
      if (song && confirm(`「${song.title}」を削除しますか？`)) {
        songs = songs.filter((s) => s.id !== song.id);
        saveSongs();
        renderSaved();
      }
    } else if (open) {
      const song = songs.find((s) => s.id === open.dataset.id);
      if (song) upsertSong(song); // 最近開いた順に並べる
      location.hash = `#/song/${encodeURIComponent(open.dataset.id)}`;
    }
  });

  // ---------- 同じ曲を1つにまとめる ----------
  // LRCLIB には同じ曲が何度も登録されていて、サビの繰り返しを省いた歌詞や途中までの歌詞も混ざっている。
  // 歌詞の中身が重なるものを同じ曲とみなし、いちばん最後まで書かれている歌詞だけを残す。
  // 別の歌手のカバーは別の曲として残す。
  const HAN = /\p{Script=Han}/gu;
  const CREDIT_LINE = /^\s*(?:作?曲|作?[词詞]|[编編]曲|演唱|歌手|原唱|[制製]作人|[监監][制製]|[词詞]曲)[^:：]{0,6}[:：]/;
  const FULL_ENOUGH = 0.97; // 書き起こしの細かな違い（1行くらい）は同じ長さとみなす
  const SAME_RECORDING_SEC = 2;

  function lyricProfile(item) {
    const lines = cleanLyrics(item.plainLyrics || item.syncedLyrics).filter((l) => l.trim() && !CREDIT_LINE.test(l));
    // 合いの手の (…) は、書く人と書かない人がいるので数えない
    const text = normalize(stripBrackets(lines.join('\n'))) || normalize(lines.join(''));
    const han = text.match(HAN) || [];
    const chars = han.length >= 50 ? han : [...text];
    const pairs = new Set();
    for (let i = 0; i + 1 < chars.length; i++) pairs.add(chars[i] + chars[i + 1]);
    // ピンインや英訳の行が混ざった歌詞は、ほかにあれば選ばない
    const foreign = lines.filter((l) => /\p{L}/u.test(l) && !l.match(HAN)).length;
    const mixed = han.length >= 50 && foreign > lines.length * 0.3;
    return { text, pairs, length: chars.length * (mixed ? 0.9 : 1) };
  }

  // 短いほうの歌詞が、長いほうにほとんど含まれているか
  function sameLyrics(a, b) {
    if (a.text === b.text) return true;
    const [small, large] = a.pairs.size <= b.pairs.size ? [a.pairs, b.pairs] : [b.pairs, a.pairs];
    if (small.size < 12) return false;
    let shared = 0;
    for (const p of small) if (large.has(p)) shared++;
    return shared / small.size >= 0.7;
  }

  function sameArtist(a, b) {
    if (a === b) return true;
    if (Math.min(a.length, b.length) >= 2 && (a.includes(b) || b.includes(a))) return true;
    const [x, y] = [[...a], [...b]];
    // 姓と名の順だけが違うローマ字（Faye Wong / Wong, Faye）
    if (x.length >= 5 && x.length === y.length && x.slice().sort().join('') === y.slice().sort().join('')) return true;
    // 1文字だけの誤字（周华健 / 周华建）
    return x.length >= 3 && x.length === y.length && x.filter((c, i) => c !== y[i]).length === 1;
  }

  // 同じ歌詞の登録を歌手ごとに分ける
  function splitByArtist(items, qTitle) {
    const groups = [];
    const unclear = []; // 漢字の歌手名がないもの（Jay Chou、文字化け、歌手名の欄に曲名など）
    const put = (list, item) => {
      const g = list.find((members) => members.some((m) => sameArtist(m._artistKey, item._artistKey)));
      if (g) g.push(item);
      else list.push([item]);
    };
    for (const item of items) {
      item._artistKey = nameKey(item._artist);
      const known = item._artistKey.match(HAN) && item._artistKey !== qTitle;
      put(known ? groups : unclear, item);
    }
    // 漢字名のない歌手は、録音の長さがいちばんよく合う歌手と同じ人とみなす
    const named = groups.slice();
    const near = (x, list) => list.some((y) => Math.abs(x.duration - y.duration) <= SAME_RECORDING_SEC);
    for (const members of unclear) {
      const matches = (g) => members.filter((m) => near(m, g)).length;
      const support = (g) => g.filter((x) => near(x, members)).length;
      const best = named.slice().sort((g, h) => matches(h) - matches(g) || support(h) - support(g))[0];
      const nameless = !members[0]._artistKey || members[0]._artistKey === qTitle;
      if (best && (matches(best) >= members.length / 2 || nameless)) best.push(...members);
      else groups.push(members);
    }
    return groups;
  }

  // まとめた中から、表示する1件を選ぶ
  function pickFullest(members, qTitle) {
    members.sort((x, y) => y._score - x._score || x._idx - y._idx);
    const longest = Math.max(...members.map((m) => m._lyric.length));
    // 同じくらいなら、時間情報つきで、曲の長さがほかの登録とよく合うもの
    const agreeing = (m) => members.filter((x) => Math.abs(x.duration - m.duration) <= SAME_RECORDING_SEC).length;
    const best = members.filter((m) => m._lyric.length >= longest * FULL_ENOUGH)
      .sort((x, y) => !!y.syncedLyrics - !!x.syncedLyrics || agreeing(y) - agreeing(x))[0];

    // 曲名と歌手名は、歌詞を選んだ登録ではなく、いちばんきちんとした登録のものを使う
    const count = (m) => members.filter((x) => x._artistKey === m._artistKey).length;
    const known = members.filter((m) => m._artistKey.match(HAN) && m._artistKey !== qTitle);
    const artist = (known.length ? known : members).slice().sort((x, y) => count(y) - count(x))[0];
    // 漢字名とまとめたローマ字名は、別人だったときにも気づけるよう一覧に添える
    const roman = members.filter((m) => /^[\x20-\x7e]*[a-z]{3}[\x20-\x7e]*$/i.test(m._artist) && !normalize(artist._artist).includes(m._artistKey))
      .sort((x, y) => count(y) - count(x))[0];
    const topTitles = members.filter((m) => m._titleScore === Math.max(...members.map((x) => x._titleScore)));
    const title = topTitles.slice().sort((x, y) => x._title.length - y._title.length)[0];
    return Object.assign(best, {
      _title: title._title,
      _artist: artist._artist,
      _roman: known.length && roman ? roman._artist : '',
      _score: members[0]._score,
      _idx: members[0]._idx,
    });
  }

  function mergeSameSongs(items, qTitle) {
    const songsFound = [];
    for (const item of items) {
      item._lyric = lyricProfile(item);
      const g = songsFound.find((members) => members.some((m) => sameLyrics(m._lyric, item._lyric)));
      if (g) g.push(item);
      else songsFound.push([item]);
    }
    return songsFound
      .flatMap((members) => splitByArtist(members, qTitle))
      .map((members) => pickFullest(members, qTitle))
      .sort((x, y) => y._score - x._score || x._idx - y._idx);
  }

  // ---------- 検索 ----------
  let results = [];
  let searchSeq = 0;

  const fetchSearch = (q, timeoutMs) => fetchJson(`${LRCLIB_SEARCH}?q=${encodeURIComponent(q)}`, timeoutMs);

  async function fetchJson(url, timeoutMs) {
    const abort = new AbortController();
    const timer = timeoutMs && setTimeout(() => abort.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: abort.signal,
      });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function search(title, artist) {
    const titleVariants = queryVariants(title);
    const artistVariants = artist ? queryVariants(artist) : [''];
    const queries = [...new Set(titleVariants.flatMap((t) => artistVariants.map((a) => `${t} ${a}`.trim())))];
    const settled = await Promise.allSettled(queries.map((q) => fetchSearch(q)));
    if (settled.every((r) => r.status === 'rejected')) throw settled[0].reason;

    const qTitle = normalize(title);
    const qArtist = normalize(artist);
    const seen = new Set();
    const merged = [];
    for (const r of settled) {
      if (r.status !== 'fulfilled' || !Array.isArray(r.value)) continue;
      addNameRows(r.value);
      for (const item of r.value) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        if (item.instrumental || !(item.plainLyrics || item.syncedLyrics)) continue;
        if (/(?:&#x?[\da-f]+;\s*){4}/i.test(item.plainLyrics || '')) continue; // 文字が壊れている歌詞
        merged.push(item);
      }
    }
    const applyNames = () => merged.forEach((item) => {
      const fixed = fixNames(item.trackName, item.artistName, item.id);
      item._title = fixed.title;
      item._artist = fixed.artist;
    });
    applyNames();
    // 歌手名の欄に探している曲名が残っているものは、もう片方が歌手名かどうかを調べてから決め直す
    const doubtful = merged.filter((item) => nameKey(item._artist) === qTitle && nameKey(item._title) !== qTitle
      && artistLean(item._artist, item.id) <= 0);
    const names = [...new Set(doubtful.map((item) => item._title))].slice(0, 3);
    if (names.length) {
      await Promise.allSettled(names.map(lookUpName));
      applyNames();
    }

    const titleScore = (item) => {
      const t = nameKey(item._title);
      return t === qTitle ? 100 : t.startsWith(qTitle) ? 60 : t.includes(qTitle) ? 40 : 0;
    };
    const score = (item) => {
      let s = item._titleScore;
      if (qArtist && normalize(item._artist).includes(qArtist)) s += 30;
      if (item.syncedLyrics) s += 2;
      // 同じ歌詞なら、もともと正しく登録されているほうを残す
      if (item._title !== item.trackName || item._artist !== item.artistName) s -= 3;
      return s;
    };
    merged.forEach((item, idx) => {
      item._titleScore = titleScore(item);
      item._score = score(item);
      item._idx = idx;
    });
    merged.sort((x, y) => y._score - x._score || x._idx - y._idx);

    return mergeSameSongs(merged, qTitle).slice(0, 30);
  }

  function renderResults(state, message) {
    $('results').hidden = false;
    $('results-note').textContent = message || '';
    if (state === 'loading') {
      $('result-list').innerHTML = '<li class="loading">検索しています…</li>';
      return;
    }
    if (state === 'error') {
      $('result-list').innerHTML = '';
      return;
    }
    $('result-list').innerHTML = results
      .map((r, idx) =>
        songItemHtml({
          title: r._title,
          artist: r._artist,
          meta: [r._roman, r.albumName && r.albumName !== r._title ? r.albumName : '', fmtDuration(r.duration)].filter(Boolean).join(' · '),
          preview: firstLine(r.plainLyrics || r.syncedLyrics),
          attrs: `data-idx="${idx}"`,
        }),
      )
      .join('');
  }

  $('search-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('q-title').value.trim();
    const artist = $('q-artist').value.trim();
    if (!title) return;
    document.activeElement.blur();
    const seq = ++searchSeq;
    const shown = [queryVariants(title)[0], artist && queryVariants(artist)[0]].filter(Boolean).join(' ');
    const searchedAs = shown !== [title, artist].filter(Boolean).join(' ') ? `「${shown}」で検索しました。` : '';
    renderResults('loading');
    $('search-btn').disabled = true;
    try {
      const found = await search(title, artist);
      if (seq !== searchSeq) return;
      results = found;
      if (!results.length) {
        renderResults('done', `${searchedAs}見つかりませんでした。曲名の表記を変えるか、歌手名を入れて試してください。`);
      } else {
        renderResults('done', `${searchedAs}${results.length}曲見つかりました。歌詞の1行目を見て選んでください。`);
      }
    } catch (err) {
      if (seq !== searchSeq) return;
      renderResults('error', navigator.onLine === false
        ? 'ネットにつながっていません。保存した曲は開けます。'
        : `検索できませんでした（${err.message}）。少し待ってからもう一度試してください。`);
    } finally {
      if (seq === searchSeq) $('search-btn').disabled = false;
    }
  });

  // 曲名欄を空にしたら検索結果を消す（検索中なら結果を捨てる）
  function clearResults() {
    searchSeq++;
    results = [];
    $('results').hidden = true;
    $('result-list').innerHTML = '';
    $('results-note').textContent = '';
    $('search-btn').disabled = false;
  }
  $('q-title').addEventListener('input', () => {
    if (!$('q-title').value.trim()) clearResults();
  });

  $('result-list').addEventListener('click', (e) => {
    const btn = e.target.closest('.song-open');
    if (!btn) return;
    const r = results[Number(btn.dataset.idx)];
    if (!r) return;
    const id = `lrclib:${r.id}`;
    upsertSong({
      id,
      title: r._title,
      artist: r._artist,
      album: r.albumName || '',
      lyrics: r.plainLyrics || r.syncedLyrics,
      synced: r.syncedLyrics || '',
      source: 'lrclib',
      savedAt: Date.now(),
    });
    location.hash = `#/song/${encodeURIComponent(id)}`;
  });

  // ---------- 貼り付け ----------
  $('paste-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const lyrics = $('p-lyrics').value;
    if (!lyrics.trim()) return;
    const title = $('p-title').value.trim() || firstLine(lyrics).slice(0, 20);
    const id = `paste:${Date.now().toString(36)}`;
    upsertSong({ id, title, artist: '', album: '', lyrics, source: 'paste', savedAt: Date.now() });
    $('p-title').value = '';
    $('p-lyrics').value = '';
    location.hash = `#/song/${encodeURIComponent(id)}`;
  });

  // ---------- 画面を消さない（歌っている間） ----------
  let wakeLock = null;
  async function keepAwake(on) {
    try {
      if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => {
          wakeLock = null;
        });
      } else if (!on && wakeLock) {
        await wakeLock.release();
        wakeLock = null;
      }
    } catch (e) {
      wakeLock = null;
    }
  }
  document.addEventListener('visibilitychange', () => keepAwake(!$('song').hidden));

  // ---------- 画面の切り替え ----------
  function route() {
    const m = location.hash.match(/^#\/song\/(.+)$/);
    if (m) {
      $('home').hidden = true;
      $('song').hidden = false;
      openSong(decodeURIComponent(m[1]));
      keepAwake(true);
    } else {
      $('song').hidden = true;
      $('home').hidden = false;
      document.title = '中国語KTV';
      exitKaraoke();
      current = null;
      renderSaved();
      keepAwake(false);
      fixSavedNames();
      fillSavedTimes();
    }
  }
  window.addEventListener('hashchange', route);
  route();

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
